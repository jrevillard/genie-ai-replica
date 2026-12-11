# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The scope authority's adapter: the caller's traversable corpus scope.

One call, with the CALLER's own bearer: the scope authority's read-side
resolver answers the graph names this caller may traverse and the
repository-to-graph rows that go with them. The adapter is the only thing in
the service that reaches for it.

**The deployment-scoped half rides along.** The authority answers the
PER-USER scope; the deployment's declared corpus (the graphs that carry no
per-user rights, ADR agentic-017 P5) is added to it — in legacy mode that
corpus IS the whole scope, and in OKF mode it is the half no per-user right
governs. The request's ceiling still decides which of the two the run may
search, so the union widens nothing the caller did not earn.

**Single-flight, keyed on scope equivalence.** The cache entry is keyed on
the scope-equivalence key the core derives from the validated claims — the
tenant, the parsed scope set and the privilege posture. Two callers whose
grants agree share one upstream attempt per window; the subject is never
the key and the raw bearer never is (unbounded memory, and a revoked grant
would ride an entry minted before it).

**A joiner never inherits another caller's refusal.** The shared attempt
runs with the INITIATOR's bearer, so a refusal it earns says nothing about
the joiner's own credential: a joiner that sees one runs its OWN attempt,
outside the cache.

**Fail-closed.** An authority that cannot answer — an outage, a garbled
body, a credential the two validators disagree on — raises
:class:`~agent.scope.ScopeUnavailable`: the scope is unknown, and an
unknown scope is never a wider one. A caller the authority refuses
outright (no read scope) raises :class:`~agent.scope.ScopeRefused`.
"""

import asyncio
import time
from dataclasses import dataclass
from typing import Any

from agent.scope import (
    DeclaredScope,
    DerivedScope,
    ScopeKey,
    ScopeMode,
    ScopeRefused,
    ScopeUnavailable,
    union_deployment_corpus,
)
from capabilities.adapters.http import HttpTransport, RequestsTransport, TransportError
from capabilities.contract import AuthorizedRepo

# The scope cache's window — the authority's own serving-set skew bound
# (the resolver's SERVING_TTL_MS, 30 s). The adapter mirrors that bound as
# its own ceiling: the entry never outlives the authority's answer it
# mirrors.
SCOPE_CACHE_TTL_MS = 30_000

# The per-call bound on the authority's answer.
SCOPE_REQUEST_TIMEOUT_S = 10.0


class _CredentialRefused(Exception):
    """The authority refused the credential the attempt carried.

    Internal: the joiner reads it to tell "the shared attempt's credential
    was refused" from "the authority is down" — the two lead to different
    next steps (our own attempt, or the refusal travelling).
    """


@dataclass
class _Entry:
    """One cache entry: the attempt (settled or in flight) and the moment
    its answer goes stale. An in-flight entry never expires — it is the
    attempt every concurrent caller awaits."""

    promise: "asyncio.Future[DerivedScope]"
    expires_at: float = float("inf")


class OkfScopeResolver:
    """The scope authority's answer for one caller, with the single-flight
    cache in front of it."""

    mode = ScopeMode.OKF

    def __init__(
        self,
        base_url: str,
        *,
        declared: DeclaredScope | None = None,
        transport: HttpTransport | None = None,
        timeout_s: float = SCOPE_REQUEST_TIMEOUT_S,
        ttl_ms: int = SCOPE_CACHE_TTL_MS,
        clock=time.monotonic,
    ) -> None:
        self._base_url = base_url.rstrip("/")
        self._transport: HttpTransport = transport if transport is not None else RequestsTransport()
        self._timeout_s = timeout_s
        # The deployment-scoped half of the scope: the graphs the
        # deployment declares, which carry no per-user rights. It rides
        # along with the authority's per-user answer.
        self._declared = declared if declared is not None else DeclaredScope()
        # The window in the CLOCK's unit (seconds — ``time.monotonic``);
        # the knob is named in milliseconds because that is how the
        # authority's own skew bound is published.
        self._ttl_s = ttl_ms / 1000
        self._clock = clock
        self._entries: dict[ScopeKey, _Entry] = {}

    async def resolve(self, key: ScopeKey, bearer: str | None) -> DerivedScope:
        """The caller's scope: the authority's per-user answer plus the
        deployment's declared corpus."""
        entry = self._entries.get(key)
        if entry is not None and entry.expires_at > self._clock():
            try:
                return await entry.promise
            except _CredentialRefused:
                # The shared attempt ran with the INITIATOR's bearer: its
                # refusal says nothing about ours. Our own attempt, outside
                # the cache — where it can neither join another caller's
                # attempt nor be joined by one.
                return await self._own_attempt(bearer)
        scope = await self._resolve_through_cache(key, bearer)
        self._prune()
        return scope

    async def _resolve_through_cache(self, key: ScopeKey, bearer: str | None) -> DerivedScope:
        """One attempt per key per window: the attempt is published BEFORE it
        settles, so concurrent misses await THAT attempt instead of each
        burning its own call."""
        attempt = asyncio.ensure_future(self._attempt(bearer))
        entry = _Entry(promise=attempt)
        self._entries[key] = entry
        try:
            scope = await attempt
        except _CredentialRefused as refused:
            # A failure is never retained: the next caller attempts again (a
            # recovered authority is picked up at once).
            self._discard(key, entry)
            # The authority and the ingress disagree about the caller's
            # credential: a deployment fact, never the caller's rights.
            raise ScopeUnavailable("the scope authority refused the caller's credential") from refused
        except BaseException:
            self._discard(key, entry)
            raise
        entry.expires_at = self._clock() + self._ttl_s
        return scope

    async def _own_attempt(self, bearer: str | None) -> DerivedScope:
        """One attempt outside every cache — the joiner's own credential,
        tested by the authority itself."""
        try:
            return await self._attempt(bearer)
        except _CredentialRefused as refused:
            raise ScopeUnavailable("the scope authority refused the caller's credential") from refused

    def _prune(self) -> None:
        """Drop the entries that went stale — the memory bound. Only the
        strictly stale ones go: an entry a concurrent caller published in the
        current window survives."""
        now = self._clock()
        for key, entry in list(self._entries.items()):
            if entry.expires_at <= now:
                del self._entries[key]

    def _discard(self, key: ScopeKey, entry: _Entry) -> None:
        """Drop one entry — but only if it is still the one published (a
        concurrent caller may have replaced it in the meantime)."""
        if self._entries.get(key) is entry:
            del self._entries[key]

    async def _attempt(self, bearer: str | None) -> DerivedScope:
        """One upstream attempt, outside every cache."""
        url = f"{self._base_url}/api/okf/authz/graphs"
        try:
            status, body = await asyncio.to_thread(self._transport.get_json, url, bearer, self._timeout_s)
        except TransportError as error:
            raise ScopeUnavailable(f"the scope authority could not be reached: {error}") from error
        if status == 200:
            return self._scope_from(body)
        if status == 403:
            # The credential is valid and grants no read scope: a rights
            # fact, not an outage.
            raise ScopeRefused("the scope authority grants this caller no read scope")
        if status == 401:
            raise _CredentialRefused("the scope authority refused the caller's credential")
        raise ScopeUnavailable(f"the scope authority answered with status {status}")

    def _scope_from(self, body: Any) -> DerivedScope:
        """The authority's answer, read against the shape it publishes.

        A garbled body is an outage, never a scope: it is the one answer
        that must not be read as "the caller may read nothing" (that would
        be indistinguishable from a rights fact) nor as "the caller may read
        everything" (that would be a widening).

        The deployment's declared corpus is added to the answer — the
        deployment-scoped half, which no per-user right governs.
        """
        if not isinstance(body, dict):
            raise ScopeUnavailable("the scope authority served a non-object body")
        raw_graphs = body.get("graph_names")
        if not isinstance(raw_graphs, list) or not all(isinstance(graph, str) for graph in raw_graphs):
            raise ScopeUnavailable("the scope authority served a body without a graph-name list")
        graph_names = tuple(dict.fromkeys(raw_graphs))
        known = frozenset(graph_names)
        raw_repos = body.get("repos")
        if raw_repos is None:
            raw_repos = []
        if not isinstance(raw_repos, list):
            raise ScopeUnavailable("the scope authority served a body without a repository list")
        repos = []
        for row in raw_repos:
            if not isinstance(row, dict):
                raise ScopeUnavailable("the scope authority served a repository row that is not an object")
            repo_id = row.get("repo_id")
            graph_name = row.get("graph_name")
            if not isinstance(repo_id, str) or not isinstance(graph_name, str) or not repo_id or not graph_name:
                raise ScopeUnavailable("the scope authority served a repository row without an identity")
            if graph_name not in known:
                # The authority contradicts itself: a repository whose graph
                # is outside the very set it published. Fail-closed — the
                # scope cannot be trusted, and a scope that cannot be
                # trusted is never a wider one.
                raise ScopeUnavailable(
                    f"the scope authority served a repository bound to a graph outside its own set: {graph_name!r}"
                )
            repos.append(AuthorizedRepo(repo_id=repo_id, graph_name=graph_name))
        return union_deployment_corpus(DerivedScope(graph_names=graph_names, repos=tuple(repos)), self._declared)
