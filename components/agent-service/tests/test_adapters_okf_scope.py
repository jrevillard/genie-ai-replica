# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The scope adapter's pins (ADR agentic-017 D9).

Mutation-sensitive: every pin names the production line whose break turns
it red. The properties the adapter exists for:

* the single-flight: N concurrent callers with the same key cost ONE
  upstream call;
* the key separation: a different grant, a different privilege posture or
  a different realm never shares an entry;
* the joiner's rule: a shared attempt's refusal of the INITIATOR's
  credential says nothing about the joiner's own;
* the fail-closed shape: an authority that cannot answer yields an
  unavailable scope, never a wider one.
"""

import asyncio

import pytest

from agent.scope import ScopeKey, ScopeRefused, ScopeUnavailable
from capabilities.adapters.http import TransportError
from capabilities.adapters.okf_scope import SCOPE_CACHE_TTL_MS, OkfScopeResolver


class FakeTransport:
    """The transport double: it records the calls and answers with the
    queued responses (or raises)."""

    def __init__(self, *responses):
        self._responses = list(responses)
        self.calls: list[tuple[str, str | None]] = []

    def get_json(self, url, bearer, timeout_s):
        self.calls.append((url, bearer))
        answer = self._responses.pop(0) if self._responses else (200, {"graph_names": ["GRAPH"], "repos": []})
        if isinstance(answer, Exception):
            raise answer
        return answer


def _key(scopes=frozenset({"okf:t:a:read"}), tenant="t", superadmin=False) -> ScopeKey:
    return ScopeKey(tenant=tenant, scopes=scopes, superadmin=superadmin)


def _resolver(transport, **kwargs) -> OkfScopeResolver:
    return OkfScopeResolver("http://okf.invalid", transport=transport, **kwargs)


def test_the_authority_is_asked_for_the_callers_graphs():
    """One call, with the caller's own bearer, on the authority's read-side
    resolver."""
    transport = FakeTransport((200, {"graph_names": ["GRAPH", "OKF_a_v1"], "repos": []}))
    resolver = _resolver(transport)
    derived = asyncio.run(resolver.resolve(_key(), "Bearer tok"))
    assert derived.graph_names == ("GRAPH", "OKF_a_v1")
    assert transport.calls == [("http://okf.invalid/api/okf/authz/graphs", "Bearer tok")]


def test_the_repository_rows_ride_their_graph():
    """The repository-to-graph mapping travels with the scope."""
    transport = FakeTransport(
        (200, {"graph_names": ["OKF_a_v1"], "repos": [{"repo_id": "r-1", "graph_name": "OKF_a_v1"}]})
    )
    resolver = _resolver(transport)
    derived = asyncio.run(resolver.resolve(_key(), "Bearer tok"))
    assert derived.repos[0].repo_id == "r-1"
    assert derived.repos[0].graph_name == "OKF_a_v1"


def test_a_refusal_by_the_authority_is_a_refused_scope():
    """A caller the authority refuses outright (no read scope) is a rights
    fact, not an outage."""
    transport = FakeTransport((403, {"error": "forbidden"}))
    resolver = _resolver(transport)
    with pytest.raises(ScopeRefused):
        asyncio.run(resolver.resolve(_key(), "Bearer tok"))


def test_an_unreachable_authority_is_an_unavailable_scope():
    """An outage yields an unavailable scope — never a wider one."""
    transport = FakeTransport(TransportError("connection refused"))
    resolver = _resolver(transport)
    with pytest.raises(ScopeUnavailable):
        asyncio.run(resolver.resolve(_key(), "Bearer tok"))


def test_a_garbled_body_is_an_unavailable_scope():
    """A body that is not the shape the authority publishes is an outage:
    it must not be read as "the caller may read nothing" nor as "the
    caller may read everything"."""
    transport = FakeTransport((200, {"graph_names": "GRAPH"}))
    resolver = _resolver(transport)
    with pytest.raises(ScopeUnavailable):
        asyncio.run(resolver.resolve(_key(), "Bearer tok"))


def test_a_repository_bound_outside_the_published_set_is_refused():
    """The authority contradicting itself is not a scope to trust."""
    transport = FakeTransport(
        (200, {"graph_names": ["OKF_a_v1"], "repos": [{"repo_id": "r-1", "graph_name": "OTHER"}]})
    )
    resolver = _resolver(transport)
    with pytest.raises(ScopeUnavailable):
        asyncio.run(resolver.resolve(_key(), "Bearer tok"))


def test_one_window_one_call_for_concurrent_callers():
    """The single-flight: N concurrent callers with the same key await ONE
    upstream attempt."""
    transport = FakeTransport((200, {"graph_names": ["GRAPH"], "repos": []}))
    resolver = _resolver(transport)

    async def _run():
        return await asyncio.gather(*(resolver.resolve(_key(), "Bearer tok") for _ in range(5)))

    scopes = asyncio.run(_run())
    assert all(scope.graph_names == ("GRAPH",) for scope in scopes)
    assert len(transport.calls) == 1


def test_a_different_grant_never_shares_the_entry():
    """Two callers whose grants differ never share the attempt."""
    transport = FakeTransport(
        (200, {"graph_names": ["GRAPH"], "repos": []}),
        (200, {"graph_names": ["OKF_a_v1"], "repos": []}),
    )
    resolver = _resolver(transport)

    async def _run():
        await asyncio.gather(
            resolver.resolve(_key(scopes=frozenset({"okf:t:a:read"})), "Bearer tok"),
            resolver.resolve(_key(scopes=frozenset({"okf:t:b:read"})), "Bearer tok"),
        )

    asyncio.run(_run())
    assert len(transport.calls) == 2


def test_a_different_realm_never_shares_the_entry():
    """Two callers with the same grants under different realms never share
    the attempt — the tenant is part of the key."""
    transport = FakeTransport(
        (200, {"graph_names": ["GRAPH"], "repos": []}),
        (200, {"graph_names": ["GRAPH"], "repos": []}),
    )
    resolver = _resolver(transport)

    async def _run():
        await asyncio.gather(
            resolver.resolve(_key(tenant="realm-a"), "Bearer tok"),
            resolver.resolve(_key(tenant="realm-b"), "Bearer tok"),
        )

    asyncio.run(_run())
    assert len(transport.calls) == 2


def test_the_entry_goes_stale_after_the_window():
    """The cache window is the authority's own skew bound; past it the
    next caller asks again."""
    transport = FakeTransport(
        (200, {"graph_names": ["GRAPH"], "repos": []}),
        (200, {"graph_names": ["GRAPH"], "repos": []}),
    )
    now = [0.0]
    resolver = _resolver(transport, clock=lambda: now[0])

    asyncio.run(resolver.resolve(_key(), "Bearer tok"))
    now[0] = SCOPE_CACHE_TTL_MS / 1000 + 1
    asyncio.run(resolver.resolve(_key(), "Bearer tok"))
    assert len(transport.calls) == 2


def test_a_repeated_repository_id_is_an_outage_not_a_contract_error():
    """An answer that serves one repository twice is untrustworthy: it
    would die later as an untyped contract error INSIDE a run — here it is
    the outage the adapter's own rule names (epic review round 3, nit)."""
    transport = FakeTransport(
        (
            200,
            {
                "graph_names": ["OKF_a_v1"],
                "repos": [
                    {"repo_id": "r-1", "graph_name": "OKF_a_v1"},
                    {"repo_id": "r-1", "graph_name": "OKF_a_v1"},
                ],
            },
        )
    )
    resolver = _resolver(transport)
    with pytest.raises(ScopeUnavailable):
        asyncio.run(resolver.resolve(_key(), "Bearer tok"))


def test_the_memory_bound_is_enforced_on_the_hit_path_too():
    """A key nobody asks for anymore is dropped by the NEXT resolve — even
    when that resolve is a HIT for another key (a miss-path-only prune
    would let stale entries linger indefinitely on a mostly-hit pattern)."""
    ticks = {"now": 1000.0}

    def clock():
        return ticks["now"]

    transport = FakeTransport(
        (200, {"graph_names": ["OKF_a_v1"], "repos": []}),
        (200, {"graph_names": ["OKF_b_v1"], "repos": []}),
    )
    resolver = _resolver(transport, ttl_ms=1000, clock=clock)  # the window is 1.0 in the clock's unit
    asyncio.run(resolver.resolve(_key(scopes=frozenset({"okf:t:a:read"})), "Bearer tok"))
    ticks["now"] += 0.5  # the first entry is inside its last half-window
    asyncio.run(resolver.resolve(_key(scopes=frozenset({"okf:t:b:read"})), "Bearer tok"))
    ticks["now"] += 0.5  # the first entry is exactly stale; the second is a hit
    derived = asyncio.run(resolver.resolve(_key(scopes=frozenset({"okf:t:b:read"})), "Bearer tok"))
    assert derived.graph_names == ("OKF_b_v1",)
    # The hit-path prune dropped the stale neighbour: the dict holds only
    # the live entry.
    assert len(resolver._entries) == 1


def test_a_joiner_runs_its_own_attempt_when_the_shared_one_is_refused():
    """The shared attempt ran with the INITIATOR's bearer: its refusal says
    nothing about the joiner's own credential, so the joiner asks again —
    outside the cache."""
    transport = FakeTransport(
        (401, {"error": "token invalid"}),
        (200, {"graph_names": ["GRAPH"], "repos": []}),
    )
    resolver = _resolver(transport)

    async def _run():
        first = asyncio.ensure_future(resolver.resolve(_key(), "Bearer initiator"))
        await asyncio.sleep(0)
        second = asyncio.ensure_future(resolver.resolve(_key(), "Bearer joiner"))
        return await asyncio.gather(first, second, return_exceptions=True)

    results = asyncio.run(_run())
    # The initiator's refusal travels; the joiner got its own answer.
    assert isinstance(results[0], ScopeUnavailable)
    assert results[1].graph_names == ("GRAPH",)
    assert len(transport.calls) == 2


def test_a_failure_is_not_retained():
    """A failure is never cached: the next caller attempts again, so a
    recovered authority is picked up at once."""
    transport = FakeTransport(
        TransportError("connection refused"),
        (200, {"graph_names": ["GRAPH"], "repos": []}),
    )
    resolver = _resolver(transport)
    with pytest.raises(ScopeUnavailable):
        asyncio.run(resolver.resolve(_key(), "Bearer tok"))
    derived = asyncio.run(resolver.resolve(_key(), "Bearer tok"))
    assert derived.graph_names == ("GRAPH",)
