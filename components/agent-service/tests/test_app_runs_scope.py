# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The scope derivation at the run ingress (ADR agentic-017 D9/D15).

The run body carries a REQUEST; the agent derives the caller's own scope
and intersects it with that request. These pins hold the two refusals
(an authority that cannot answer, and a request the caller's scope does
not cover) and the claim they release.
"""

from conftest import FakeConceptSource, FakeMetadataSource, orchestrator_config
from fastapi.testclient import TestClient
from fixtures.local_lane import LocalLane

import app as app_module
from agent.orchestrator import RequestOrchestrator
from agent.scope import DerivedScope, ScopeUnavailable
from capabilities.contract import AuthorizedRepo

BODY = {
    "question": "How are complaints handled?",
    "deadline_ms": 5000,
    "context": {"requested_graph_names": ["GRAPH"]},
    "language": "en",
}


class RefusingResolver:
    """The resolver that cannot answer — the authority is down."""

    async def resolve(self, key, bearer):
        raise ScopeUnavailable("the scope authority could not be reached")


class OutOfScopeResolver:
    """The resolver whose scope does not cover what the request asks for."""

    async def resolve(self, key, bearer):
        return DerivedScope(graph_names=("OKF_a_v1",), repos=(AuthorizedRepo(repo_id="r-1", graph_name="OKF_a_v1"),))


def _orchestrator(scope_resolver, lane=None):
    return RequestOrchestrator(
        config=orchestrator_config(),
        lane=lane if lane is not None else LocalLane(1),
        model_client=object(),
        tool_source_factory=lambda bundle: (),
        metadata_source=FakeMetadataSource(),
        concept_source=FakeConceptSource(),
        scope_resolver=scope_resolver,
    )


def test_a_request_outside_the_derived_scope_is_refused_403(monkeypatch, service_auth_bypass):
    """The request is a ceiling: what it names outside the caller's own
    scope narrows to an empty intersection, and the run is refused — before
    any stream byte."""
    monkeypatch.setattr(app_module, "_RUNTIME", _orchestrator(OutOfScopeResolver()))
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=BODY)
    assert response.status_code == 403
    assert response.json()["error"] == "scope_refused"


def test_an_unavailable_authority_answers_503(monkeypatch, service_auth_bypass):
    """An authority that cannot answer yields an empty derived set — the
    run is refused, never widened."""
    monkeypatch.setattr(app_module, "_RUNTIME", _orchestrator(RefusingResolver()))
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=BODY)
    assert response.status_code == 503
    assert response.json()["error"] == "scope_unavailable"


def test_a_refused_scope_holds_no_admission_slot(monkeypatch, service_auth_bypass):
    """The refusal releases the claim it took: the next run is admitted,
    never queued behind a refused one."""
    lane = LocalLane(1)
    monkeypatch.setattr(app_module, "_RUNTIME", _orchestrator(OutOfScopeResolver(), lane=lane))
    with TestClient(app_module.app) as client:
        first = client.post("/v1/runs", json=BODY)
        second = client.post("/v1/runs", json=BODY)
    assert first.status_code == 403
    # The second run reaches the scope derivation too — it is not refused
    # by a saturated lane.
    assert second.status_code == 403
    assert second.json()["error"] == "scope_refused"


def test_the_run_is_handed_the_derived_scope_and_not_the_request(monkeypatch, service_auth_bypass):
    """The context the run carries is the DERIVED one: the request names a
    graph the caller's scope does not cover, and that name is DROPPED — the
    request never becomes the scope."""
    seen = {}

    class RecordingResolver:
        async def resolve(self, key, bearer):
            return DerivedScope(graph_names=("GRAPH",))

    runtime = _orchestrator(RecordingResolver())
    resolved = runtime.resolve_scope

    async def spy(**kwargs):
        context = await resolved(**kwargs)
        seen["graph_names"] = context.authorized_graph_names
        return context

    monkeypatch.setattr(runtime, "resolve_scope", spy)
    monkeypatch.setattr(app_module, "_RUNTIME", runtime)
    with TestClient(app_module.app) as client:
        response = client.post(
            "/v1/runs",
            json={**BODY, "context": {"requested_graph_names": ["GRAPH", "OKF_outside_v1"]}},
        )
    assert seen["graph_names"] == ("GRAPH",)
    # The run reached the surface (the tool wiring is a stub, so the run
    # itself fails later) — it was not refused.
    assert response.status_code not in (403, 503)


def test_the_derived_scope_narrows_the_request(monkeypatch, service_auth_bypass):
    """The derived scope is the ceiling: the request asks for ONE of the
    two graphs the caller's scope covers, and the run carries exactly that
    narrowed set — not the whole derived scope, not the request's names."""
    seen = {}

    class RecordingResolver:
        async def resolve(self, key, bearer):
            seen["key"] = key
            return DerivedScope(graph_names=("GRAPH", "OKF_a_v1"))

    runtime = _orchestrator(RecordingResolver())
    resolved = runtime.resolve_scope

    async def spy(**kwargs):
        context = await resolved(**kwargs)
        seen["graph_names"] = context.authorized_graph_names
        return context

    monkeypatch.setattr(runtime, "resolve_scope", spy)
    monkeypatch.setattr(app_module, "_RUNTIME", runtime)
    with TestClient(app_module.app) as client:
        response = client.post(
            "/v1/runs",
            json={**BODY, "context": {"requested_graph_names": ["GRAPH"]}},
        )
    # The narrowing is observable: the run's context is the intersection,
    # never the whole derived scope and never the request verbatim.
    assert seen["graph_names"] == ("GRAPH",)
    assert response.status_code not in (403, 503)
    # The key the derivation ran on: the realm that signed, the parsed
    # grants and the privilege posture — the subject is never the key.
    assert seen["key"].tenant
    assert seen["key"].scopes == frozenset()
    assert seen["key"].superadmin is False


def test_a_declared_corpus_that_lacks_the_requested_graph_is_refused_403(monkeypatch, service_auth_bypass):
    """The REAL legacy wiring against a BFF-shaped request: the deployment
    declares a corpus that does not hold the graph the request names, and
    every run is refused 403 — the misconfiguration the review named, and
    the failure an operator must be able to read from the answer."""
    from agent.scope import DeclaredScope, DeclaredScopeResolver

    resolver = DeclaredScopeResolver(DeclaredScope(graph_names=("FOO",)))
    monkeypatch.setattr(app_module, "_RUNTIME", _orchestrator(resolver))
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=BODY)
    assert response.status_code == 403
    body = response.json()
    assert body["error"] == "scope_refused"


def test_a_request_that_names_no_corpus_is_refused_503(monkeypatch, service_auth_bypass):
    """A request that names NO corpus is an empty intersection, and the
    run is refused — the shape an unreadable deployment posture produces
    (ADR agentic-017 D15: a scope that could not be read is never the
    wider one)."""

    class RecordingResolver:
        async def resolve(self, key, bearer):
            return DerivedScope(graph_names=("GRAPH",))

    monkeypatch.setattr(app_module, "_RUNTIME", _orchestrator(RecordingResolver()))
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json={**BODY, "context": {}})
    assert response.status_code == 503
    assert response.json()["error"] == "scope_unavailable"
