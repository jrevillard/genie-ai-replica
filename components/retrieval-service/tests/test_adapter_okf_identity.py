# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The okf-server batched identity client: token reuse, 500-pair slicing,
the resolved/unresolved mapping, the honest raise on an endpoint failure."""

import asyncio
import json

import httpx
import pytest

from retrieval_service.adapters.okf_identity import OkfIdentityAdapter

_QUAD = {
    "url": "http://okf.test/api/okf/concepts/resolve-repos",
    "client_id": "retrieval-service",
    "client_secret": "secret",
    "token_url": "http://keycloak.test/token",
}


class _CountingTransport(httpx.AsyncBaseTransport):
    """Canned responder that records every request it sees."""

    def __init__(self, token_calls=1, resolve_responses=None):
        self.token_calls_left = token_calls
        self.resolve_responses = resolve_responses or []
        self.requests: list[httpx.Request] = []

    async def handle_async_request(self, request):
        self.requests.append(request)
        if request.url.path.endswith("/token"):
            assert self.token_calls_left > 0, "unexpected extra token mint"
            self.token_calls_left -= 1
            return httpx.Response(200, json={"access_token": "tok-1", "expires_in": 300})
        response = self.resolve_responses.pop(0)
        if isinstance(response, Exception):
            raise response
        return response

    # Sync counterpart for completeness (the adapter only drives async).
    def handle_request(self, request):
        raise NotImplementedError


def _resolve_response(results):
    return httpx.Response(200, json={"results": results})


def _run(adapter, concept_ids, graph="OKF_par_v1"):
    return asyncio.run(adapter.resolve(graph, concept_ids))


def test_token_minted_once_then_reused():
    transport = _CountingTransport(
        token_calls=1,
        resolve_responses=[
            _resolve_response([{"concept_id": "f1", "resolved": True, "repo_id": "r1"}]) for _ in range(2)
        ],
    )
    adapter = OkfIdentityAdapter(transport=transport, **_QUAD)
    _run(adapter, ["f1"])
    _run(adapter, ["f1"])
    token_posts = [r for r in transport.requests if r.url.path.endswith("/token")]
    assert len(token_posts) == 1


def test_pairs_carry_the_graph_and_dedupe_per_concept():
    transport = _CountingTransport(
        resolve_responses=[
            _resolve_response([{"concept_id": "f1", "resolved": True, "repo_id": "r1", "bundle_version": 3}])
        ]
    )
    adapter = OkfIdentityAdapter(transport=transport, **_QUAD)
    out = _run(adapter, ["f1", "f1", "f2"])
    body = json.loads([r for r in transport.requests if r.url.path.endswith("resolve-repos")][0].content)
    # Unique pairs only: one row per concept id.
    assert body["pairs"] == [
        {"graph_name": "OKF_par_v1", "concept_id": "f1"},
        {"graph_name": "OKF_par_v1", "concept_id": "f2"},
    ]
    assert out["f1"] == _resolved("f1", "r1", 3)
    assert "f2" not in out


def _resolved(fid, repo, bundle):
    from retrieval_service.ports import ResolvedIdentity

    return ResolvedIdentity(concept_id=fid, repo_id=repo, bundle_version=bundle)


def test_unresolved_rows_contribute_nothing():
    transport = _CountingTransport(
        resolve_responses=[
            _resolve_response(
                [
                    {"graph_name": "g", "concept_id": "f1", "resolved": False},
                    {"graph_name": "g", "concept_id": "f2", "resolved": True, "repo_id": "r9", "bundle_version": None},
                ]
            )
        ]
    )
    adapter = OkfIdentityAdapter(transport=transport, **_QUAD)
    out = _run(adapter, ["f1", "f2"])
    assert "f1" not in out
    assert out["f2"].repo_id == "r9"
    assert out["f2"].bundle_version is None


def test_batch_sliced_at_500_pairs():
    transport = _CountingTransport(resolve_responses=[_resolve_response([]) for _ in range(3)])
    adapter = OkfIdentityAdapter(transport=transport, **_QUAD)
    ids = [f"f{i}" for i in range(1200)]
    _run(adapter, ids)
    batch_posts = [r for r in transport.requests if r.url.path.endswith("resolve-repos")]
    sizes = [len(json.loads(r.content)["pairs"]) for r in batch_posts]
    assert sizes == [500, 500, 200]


def test_empty_concept_set_skips_the_call_entirely():
    transport = _CountingTransport()
    adapter = OkfIdentityAdapter(transport=transport, **_QUAD)
    out = _run(adapter, [])
    assert out == {}
    assert not any(r.url.path.endswith("resolve-repos") for r in transport.requests)


def test_endpoint_failure_raises_for_the_caller_to_degrade():
    transport = _CountingTransport(resolve_responses=[httpx.Response(503, text="down")])
    adapter = OkfIdentityAdapter(transport=transport, **_QUAD)
    with pytest.raises(httpx.HTTPStatusError):
        _run(adapter, ["f1"])
