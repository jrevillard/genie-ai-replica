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
resumes over an authenticated leg, and the SAME continuation presented by
another caller is refused with a clean client-facing 401. Never a hang,
never a silent failure.
"""

from fastapi.testclient import TestClient

import app as app_module
from agent.continuation import serialize_continuation
from agent.pause import mint_continuation

BODY = {
    "question": "How are complaints handled?",
    "deadline_ms": 5000,
    "context": {"user_id": "u-1", "authorized_graph_names": ["GRAPH"]},
    "language": "en",
}

AUTH_PASS_CODES = {"budget_configuration_missing", "run_surface_unconfigured"}


def _bearer(service_auth) -> str:
    """The caller's own user bearer, in the header form the BFF forwards
    (``Bearer <jwt>``)."""
    return f"Bearer {service_auth.mint(service_auth.claims())}"


def _body_with_bearer(service_auth, *, user_id: str | None = None) -> dict:
    body = {**BODY, "bearer": _bearer(service_auth)}
    if user_id is not None:
        body["context"] = {**BODY["context"], "user_id": user_id}
    return body


def _minted_continuation() -> str:
    """A continuation in the SHIPPED mint format — minted and signed by the
    code this change does not touch, exactly what an in-flight pause from
    before the deploy carries."""
    continuation = mint_continuation(
        pipeline="doc-qa",
        step_index=2,
        pending_calls=(("calendar_tool", {"action": "book"}),),
        question=BODY["question"],
        user_id="u-1",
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


def test_a_caller_asserting_another_subject_is_refused_401(service_auth):
    """The operator's NEW refusal: the asserted ``context.user_id`` must
    be the bearer's subject. A caller asserting somebody else's identity
    is refused even though its bearer is a real user token."""
    body = _body_with_bearer(service_auth, user_id="somebody-else")
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=body)
    assert response.status_code == 401
    assert response.json()["error"] == "unauthorized"


def test_the_bare_subject_is_accepted(service_auth):
    """A direct caller asserting the subject itself is the same identity."""
    body = _body_with_bearer(service_auth, user_id=service_auth.subject())
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=body)
    assert _is_auth_pass(response)


def test_the_bff_iss_sub_form_is_accepted(service_auth):
    """The BFF stamps ``${iss}#${sub}`` — that is the form every product
    run carries in ``context.user_id``."""
    asserted = f"{service_auth.public_issuer()}#{service_auth.subject()}"
    body = _body_with_bearer(service_auth, user_id=asserted)
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=body)
    assert _is_auth_pass(response)


def test_an_idp_outage_answers_503_not_401(service_auth, monkeypatch):
    """A Keycloak outage with an empty cache is 503-class (identity_provider_
    unavailable) — never misread as a bad token."""
    import auth as auth_module

    async def _broken_fetch():
        raise ConnectionError("keycloak unreachable")

    monkeypatch.setattr(auth_module, "_fetch_jwks_http", _broken_fetch)
    body = _body_with_bearer(service_auth, user_id=service_auth.subject())
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=body)
    assert response.status_code == 503
    assert response.json()["error"] == "identity_provider_unavailable"


def test_a_pre_deploy_continuation_resumes_over_the_authenticated_leg(service_auth):
    """Acceptance (b), the authenticated half: a continuation minted by the
    pre-change code (format untouched) crosses the gate on a resume — the
    ingress treats a resume like any run."""
    body = _resume_body(_minted_continuation(), bearer=_bearer(service_auth))
    body["context"] = {**BODY["context"], "user_id": service_auth.subject()}
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=body)
    assert _is_auth_pass(response)


def test_the_same_continuation_presented_by_another_caller_is_refused_cleanly(service_auth):
    """Acceptance (b), the boundary half: the pre-deploy continuation
    presented by a caller whose bearer is NOT the continuation's owner is
    a CLEAN client-facing 401 — never a hang, never a silent failure."""
    body = _resume_body(_minted_continuation(), bearer=_bearer(service_auth))
    body["context"] = {**BODY["context"], "user_id": "somebody-else"}
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=body)
    assert response.status_code == 401
    assert response.json()["error"] == "unauthorized"


def test_the_same_continuation_without_a_bearer_is_refused_cleanly(service_auth):
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=_resume_body(_minted_continuation()))
    assert response.status_code == 401
    assert response.json()["error"] == "unauthorized"
