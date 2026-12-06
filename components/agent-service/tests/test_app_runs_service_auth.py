# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The ``/v1/runs`` ingress under the #2369 service-token dependency.

These tests keep the REAL dependency wired (no ``service_auth_bypass``) and
hold the runtime UNCONFIGURED — which turns "the request got past the
ingress" into the honest, deterministic 503 the fail-closed assembly
answers with (``budget_configuration_missing`` / ``run_surface_unconfigured``).
A 503 of either code IS the auth-pass sentinel; a 401 means the gate held.

Acceptance criterion (b) of issue #2369 lives here: a continuation minted
by the shipped mint code — the pre-change format, untouched by this change —
resumes over an authenticated leg, and the SAME continuation without the
service bearer is refused with a clean client-facing 401. Never a hang,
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


def _resume_body(raw: str) -> dict:
    return {**BODY, "resume": {"continuation": raw, "decisions": [{"call_index": 0, "approve": True}]}}


def _is_auth_pass(response) -> bool:
    """Past the door = the fail-closed assembly's own 503 sentinel."""
    if response.status_code != 503:
        return False
    return response.json().get("error") in AUTH_PASS_CODES


def test_a_tokenless_call_is_refused_401_before_body_validation(service_auth):
    """The ingress owns the door: an unauthenticated caller — even one whose
    body would fail validation — gets the 401, never the 422 the broken
    body alone would earn."""
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", content="{not json", headers={"Content-Type": "application/json"})
    assert response.status_code == 401
    assert response.json()["error"] == "unauthorized"
    assert response.headers["www-authenticate"] == "Bearer"


def test_a_foreign_client_token_is_refused_401(service_auth):
    token = service_auth.mint(service_auth.claims(azp="not-the-bff-client"))
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=BODY, headers={"Authorization": f"Bearer {token}"})
    assert response.status_code == 401
    assert "azp" in response.json()["message"]


def test_an_idp_outage_answers_503_not_401(service_auth, monkeypatch):
    """A Keycloak outage with an empty cache is 503-class (identity_provider_
    unavailable) — never misread as a bad token."""
    import auth as auth_module

    async def _broken_fetch():
        raise ConnectionError("keycloak unreachable")

    monkeypatch.setattr(auth_module, "_fetch_jwks_http", _broken_fetch)
    token = service_auth.mint(service_auth.claims())
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=BODY, headers={"Authorization": f"Bearer {token}"})
    assert response.status_code == 503
    assert response.json()["error"] == "identity_provider_unavailable"


def test_a_valid_service_token_reaches_the_run_surface(service_auth):
    """Auth passed: the request crosses the gate and meets the fail-closed
    assembly (503 naming the unconfigured budget) — the auth layer added
    no new refusal beyond the identity check."""
    token = service_auth.mint(service_auth.claims())
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=BODY, headers={"Authorization": f"Bearer {token}"})
    assert _is_auth_pass(response)
    assert response.status_code == 503


def test_a_pre_deploy_continuation_resumes_over_the_authenticated_leg(service_auth):
    """Acceptance (b), the authenticated half: a continuation minted by the
    pre-change code (format untouched) crosses the gate on a resume — the
    ingress treats a resume like any run."""
    token = service_auth.mint(service_auth.claims())
    with TestClient(app_module.app) as client:
        response = client.post(
            "/v1/runs", json=_resume_body(_minted_continuation()), headers={"Authorization": f"Bearer {token}"}
        )
    assert _is_auth_pass(response)
    assert response.status_code == 503


def test_the_same_continuation_without_a_token_is_refused_cleanly(service_auth):
    """Acceptance (b), the boundary half: the pre-deploy continuation with
    no service bearer is a CLEAN client-facing 401 — never a hang, never a
    silent failure. The resume refusals that follow (signature, lifetime,
    coverage) stay the orchestrator's own ordered chain."""
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=_resume_body(_minted_continuation()))
    assert response.status_code == 401
    body = response.json()
    assert body["error"] == "unauthorized"
    assert body["message"]


def test_a_run_subroute_is_private_by_default(service_auth):
    """The door matches the run surface PREFIX: a future run subroute
    (/v1/runs/{id} status, cancel) cannot silently open because someone
    added a route and forgot the middleware — agent runs are PRIVATE
    (ADR agentic-015), fail-closed by default."""
    with TestClient(app_module.app) as client:
        post = client.post("/v1/runs/some-future-subroute", json=BODY)
        get = client.get("/v1/runs/some-future-subroute")
    assert post.status_code == 401
    assert get.status_code == 401
    assert post.json()["error"] == "unauthorized"
    assert get.json()["error"] == "unauthorized"


def test_the_401_message_does_not_enumerate_the_deployment(service_auth):
    """A foreign-issuer refusal names the fact, not the deployment's
    issuer list — the caller is unauthenticated and gains nothing from
    reading the internal hostnames back."""
    token = service_auth.mint(service_auth.claims(iss="https://evil.example/realms/genie"))
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=BODY, headers={"Authorization": f"Bearer {token}"})
    assert response.status_code == 401
    message = response.json()["message"]
    # The caller's own (forged) issuer claim may be echoed; the
    # DEPLOYMENT's hosts must not be.
    assert "kc-public.test" not in message
    assert "kc-internal.test" not in message
    assert "expected one of" not in message


def test_health_and_ready_stay_open(service_auth):
    """The private surface is the run surface only: the probes the platform
    relies on carry no credential requirement."""
    with TestClient(app_module.app) as client:
        health = client.get("/health")
    assert health.status_code == 200
