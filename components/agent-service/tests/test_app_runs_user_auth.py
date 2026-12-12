# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The ``/v1/runs`` ingress under the #2369 user-bearer delegation.

These tests keep the REAL gate wired (no ``service_auth_bypass``) and hold
the runtime UNCONFIGURED — which turns "the request got past the ingress"
into the honest, deterministic 503 the fail-closed assembly answers with
(``budget_configuration_missing`` / ``run_surface_unconfigured``). A 503 of
either code IS the auth-pass sentinel; a 401 means the gate held.

The credential rides the RUN BODY (``bearer``) — the very value the BFF
already forwards for the tool adapters' egress. The gate reads the SAME
value: nothing new travels the wire (ADR agentic-015, Decision 2 revised
2026-12-07).

Acceptance criterion (b) of issue #2369 lives here: a continuation minted
by the shipped mint code — the pre-change format, untouched by this change —
resumes over an authenticated leg (it reaches the orchestrator's own
resume validation), and the same continuation without a bearer is refused
with a clean client-facing 401. Never a hang, never a silent failure.

Issue #2502 closes the rule the ingress gate started: the run body carries
NO identity. The context refuses ``user_id`` as an unknown field (the
planted violation), and the identity the run carries is derived once at
the ingress from the validated claims — the ``iss#sub`` composite the
backend stores.
"""

import pytest
from conftest import unusable_jwks_fetch
from fastapi.testclient import TestClient

import app as app_module
from agent.continuation import serialize_continuation
from agent.pause import mint_continuation

BODY = {
    "question": "How are complaints handled?",
    "deadline_ms": 5000,
    "context": {"requested_graph_names": ["GRAPH"]},
    "language": "en",
}

AUTH_PASS_CODES = {"budget_configuration_missing", "run_surface_unconfigured"}


def _bearer(service_auth) -> str:
    """The caller's own user bearer, in the header form the BFF forwards
    (``Bearer <jwt>``)."""
    return f"Bearer {service_auth.mint(service_auth.claims())}"


def _body_with_bearer(service_auth) -> dict:
    return {**BODY, "bearer": _bearer(service_auth)}


def _minted_continuation(service_auth) -> str:
    """A continuation in the SHIPPED mint format — minted and signed by the
    code this change does not touch. The binding is the ``iss#sub`` composite
    the PRE-change body carried (the backend sent exactly this value), which
    is also what the ingress now derives: an in-flight pause from before the
    deploy resumes over the authenticated leg."""
    continuation = mint_continuation(
        pipeline="doc-qa",
        step_index=2,
        pending_calls=(("calendar_tool", {"action": "book"}),),
        question=BODY["question"],
        user_id=service_auth.identity(),
        run_id="run-pre-deploy",
        lifetime_s=3600,
        kind="approval",
    )
    return serialize_continuation(continuation, secret="test-pause-secret")


def _resume_body(raw: str, *, bearer: str | None = None) -> dict:
    body = {**BODY, "resume": {"continuation": raw, "decisions": [{"call_index": 0, "approve": True}]}}
    if bearer is not None:
        body["bearer"] = bearer
    return body


def _is_auth_pass(response) -> bool:
    """Past the door = the fail-closed assembly's own 503 sentinel."""
    if response.status_code != 503:
        return False
    return response.json().get("error") in AUTH_PASS_CODES


def test_a_tokenless_call_is_refused_401(service_auth):
    """The ingress owns the door: a caller that presents no bearer gets
    the 401, and no run starts."""
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=BODY)
    assert response.status_code == 401
    assert response.json()["error"] == "unauthorized"
    assert response.headers["www-authenticate"] == "Bearer"


def test_a_malformed_bearer_is_refused_401(service_auth):
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json={**BODY, "bearer": "Bearer not-a-jwt"})
    assert response.status_code == 401
    assert response.json()["error"] == "unauthorized"


def test_a_body_carrying_context_user_id_is_refused_422(service_auth):
    """#2502 planted violation: a body that carries an identity in its
    context is refused as an unknown field — a 422 at the parse, before
    the ingress even runs. The body cannot name a user, so no caller can
    serve a valid bearer with another user's identity."""
    body = _body_with_bearer(service_auth)
    body["context"] = {**BODY["context"], "user_id": "somebody-else"}
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=body)
    assert response.status_code == 422


def test_a_body_carrying_context_user_id_is_refused_422_without_a_bearer(service_auth):
    """The INGRESS ORDER is load-bearing (#2505): the body is validated
    BEFORE the bearer is read, so a claim-bearing body is refused with the
    claim's 422 even on a leg that carries NO bearer — the protocol's
    identity-claim probe measures there. A 401 on a claim-bearing body
    would mean the body contract did NOT refuse the claim.

    The refusal names the field, so the protocol can tell the claim's 422
    from a 422 the body contract raised for another field."""
    body = {**BODY, "context": {**BODY["context"], "user_id": "somebody-else"}}
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=body)
    assert response.status_code == 422
    detail = response.json()["detail"]
    assert any(list(entry["loc"][-2:]) == ["context", "user_id"] for entry in detail), (
        f"the refusal must name the claimed field, got {detail}"
    )


@pytest.mark.parametrize("shape", ["unreachable", "unusable_document"])
def test_an_idp_outage_answers_503_not_401(service_auth, monkeypatch, shape):
    """A Keycloak outage with an empty cache is 503-class (identity_provider_
    unavailable) — never misread as a bad token. BOTH outage shapes carry
    it: the realm unreachable, and the realm ANSWERING with a document no
    key can be read from (#2508). The route answers on the exception
    TYPE, but the two shapes carry different messages — a route that
    discriminates them must still answer 503 for both."""
    import auth as auth_module

    async def _broken_fetch():
        raise ConnectionError("keycloak unreachable")

    # Explicit dispatch: a shape name added without its stub fails the
    # case loudly instead of silently re-running the unusable one.
    fetch_by_shape = {"unreachable": _broken_fetch, "unusable_document": unusable_jwks_fetch}
    monkeypatch.setattr(auth_module, "_fetch_jwks_http", fetch_by_shape[shape])
    body = _body_with_bearer(service_auth)
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=body)
    assert response.status_code == 503
    assert response.json()["error"] == "identity_provider_unavailable"


def test_a_pre_deploy_continuation_resumes_over_the_authenticated_leg(service_auth):
    """Acceptance (b) of #2369: a continuation minted by the pre-#2502
    code — its binding is the ``iss#sub`` composite the old body field
    carried — crosses the ingress on a resume and reaches the
    orchestrator's own resume validation (the binding stays a consistency
    check there, not an ingress decision); the ingress treats a resume
    like any run. The forged-identity variant this test used to carry is
    impossible since #2502: a body that names a user is refused at the
    parse (``test_a_body_carrying_context_user_id_is_refused_422``)."""
    body = _resume_body(_minted_continuation(service_auth), bearer=_bearer(service_auth))
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=body)
    assert _is_auth_pass(response)


def test_the_same_continuation_without_a_bearer_is_refused_cleanly(service_auth):
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=_resume_body(_minted_continuation(service_auth)))
    assert response.status_code == 401
    assert response.json()["error"] == "unauthorized"


def test_the_run_request_carries_the_bearer_and_the_derived_identity(service_auth, monkeypatch, tmp_path):
    """The validated bearer is handed to the run itself (the tool adapters'
    egress reads it from the request), and the identity the run carries is
    the one DERIVED at the ingress from the validated claims — the
    ``iss#sub`` composite — never a body field (there is none)."""
    from test_app_runs import ScriptedLoopModel, _runtime, multihop_turns

    from agent.orchestrator import AgentRunRequest

    captured = {}
    real_init = AgentRunRequest.__init__

    def _capturing_init(self, *args, **kwargs):
        real_init(self, *args, **kwargs)
        captured["bearer"] = self.bearer
        captured["caller_identity"] = self.caller_identity

    async def _fake_runtime():
        return _runtime(ScriptedLoopModel(multihop_turns()), tmp_path)

    monkeypatch.setattr(AgentRunRequest, "__init__", _capturing_init)
    monkeypatch.setattr(app_module, "_runtime_off_loop", _fake_runtime)
    body = _body_with_bearer(service_auth)
    with TestClient(app_module.app) as client:
        client.post("/v1/runs", json=body)
    assert captured["bearer"] == body["bearer"]
    assert captured["caller_identity"] == service_auth.identity()
