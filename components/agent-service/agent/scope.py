# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The scope derivation: the corpus scope the agent derives FOR ITSELF.

ADR agentic-017 D9 and ADR agentic-018 T12/R8. The run body used to carry
the caller's authorized graph set as an ASSERTION, and the agent enforced
that assertion by construction — the authorization was transported, not
derived. This module is the derivation's decision half:

* **The mode is bimodal (P5).** With the OKF pillar deployed, the caller's
  per-user scope comes from the scope authority (one call, with the caller's
  own bearer, fail-closed on an outage); without it, there are no per-user
  data rights and the DEPLOYMENT's declared graph set is the authorization.
* **The declared corpus is the deployment-scoped half.** The graphs the
  deployment declares carry NO per-user rights (P5) — they are the
  deployment's own corpus, readable by every caller the deployment serves.
  In legacy mode they ARE the whole scope; in OKF mode they ride ALONGSIDE
  the authority's per-user scope, and the request's ceiling decides which
  of them the run may search. The per-user half stays per-user: the
  ceiling drops every graph the caller has no right to.
* **The key is a scope-equivalence derivation.** Two callers whose tokens
  carry the same scopes and the same privilege posture share one cache
  entry; the subject alone is never the key (a revoked grant would ride a
  stale entry) and the raw bearer never is (unbounded memory). The tenant —
  the realm that signed, normalised so several aliases of one realm are one
  partition — rides along, so two callers with the same subject under
  different issuers never share an entry.
* **The request is a ceiling, never a grant.** The derived scope is
  intersected with the request the body carries, and an empty intersection
  is a refusal — INCLUDING the empty request (a request that names no
  corpus at all), which is the shape an unreadable deployment posture
  produces (ADR agentic-017 D15: a scope that could not be read is never
  the wider scope).
* **Fail-closed.** A resolver that cannot answer refuses the run (503):
  the scope is unknown, and an unknown scope is never a wider one. There is
  no path from a failure to a wider scope.

This module DECIDES and reaches nothing: the port it declares
(:class:`ScopeResolver`) is implemented by a leaf adapter, and the host
injects it.
"""

import os
from dataclasses import dataclass
from enum import StrEnum
from typing import Protocol

from capabilities.contract import AuthorizedRepo, CallerContext, RequestedScope, authorized_repo_ids

# The scope grammar's prefix: only a scope-shaped string is a grant.
OKF_SCOPE_PREFIX = "okf:"

# The bootstrap privilege: the realm role that makes a caller privileged.
TOOLS_ADMIN_ROLE = "tools-admin"

# The admin wildcard — a scope-shaped grant of the same privilege. The
# posture is the role OR the wildcard, exactly as the scope authority
# reads it (a read wildcard is NOT privilege: it grants reading, not the
# steward class).
# The admin wildcard's SHAPE (the authority ignores the tenant and matches
# the repo segment ``*`` with the admin level): kept for documentation and
# for the tests that pin the shape.
ADMIN_WILDCARD_SCOPE = "okf:*:*:admin"

# The working-graph-name prefix a published OKF repository carries (the
# versioned ``OKF_<slug>_v<N>`` the authority serves). A name with this
# prefix in the DECLARED corpus is a per-user-governed repository, and the
# declared corpus is the half that carries no per-user rights — the host
# refuses the combination.
OKF_GRAPH_PREFIX = "OKF_"


class ScopeUnavailable(Exception):
    """The scope authority could not answer — an outage, a garbled answer, a
    deployment that declares no corpus. The run is refused (503): the scope
    is unknown, and an unknown scope is never a wider one."""


class ScopeRefused(Exception):
    """The caller's scope is empty, or the request asks for something outside
    it. The run is refused (403): the caller has no right to what was asked."""


@dataclass(frozen=True)
class ScopeKey:
    """The scope-equivalence key — what two callers must share to share a
    derived-scope cache entry.

    ``tenant`` is the realm that signed the validated bearer, normalised so
    that several issuer aliases of one realm are one partition (ADR
    agentic-018 R8). It is read at the ingress and never written anywhere:
    no tenant field exists until the first partition consumer does.

    ``scopes`` is the PARSED scope set — the grant strings the token
    carries, whatever the claim they arrived in. The subject is NOT part of
    the key: a revoked grant changes the scope set, so the entry cannot go
    stale; a subject-only key would let a revocation ride an entry minted
    before it.

    ``superadmin`` is the privilege posture — the same predicate the scope
    authority reads, so a caller's key and their authority agree.
    """

    tenant: str
    scopes: frozenset[str]
    superadmin: bool


@dataclass(frozen=True)
class DerivedScope:
    """The scope the agent derived for this caller: the graph names it may
    search and the repository-to-graph mapping it may resolve inside them."""

    graph_names: tuple[str, ...]
    repos: tuple[AuthorizedRepo, ...] = ()


class ScopeMode(StrEnum):
    """The two modes the derivation runs in (ADR agentic-017 P5).

    ``OKF`` — the pillar is deployed, so the caller's per-user scope comes
    from the scope authority. ``LEGACY`` — there are no per-user data
    rights to derive, and the deployment's declared graph set is the
    authorization.
    """

    OKF = "okf"
    LEGACY = "legacy"


class ScopeResolver(Protocol):
    """The port the derivation reaches through. The leaf adapter implements
    it; the host injects it (ADR agentic-009, F2)."""

    mode: ScopeMode
    """Which mode this resolver answers in — the deployment's posture, read
    once at the assembly."""

    async def resolve(self, key: ScopeKey, bearer: str | None) -> DerivedScope:
        """The caller's scope, derived from the validated claims' key.

        The answer is the scope IN THE MODE'S TERMS: in legacy mode the
        deployment's declared corpus (there are no per-user rights to
        derive); in OKF mode the authority's per-user scope PLUS the
        deployment's declared corpus (the deployment-scoped half, which
        carries no per-user rights).

        Raises :class:`ScopeUnavailable` when the authority could not answer.
        """
        ...


def parse_okf_scopes(claims: dict) -> frozenset[str]:
    """The scope set the validated claims carry.

    Three sources, in the scope authority's order: the ``okf_scopes`` claim
    (an array or a space-joined string), the standard ``scope`` claim, and
    the realm roles that ARE scope strings (a grant made through a group
    lands in the roles). Only scope-shaped entries count, and a grant that
    appears twice is one grant.
    """
    payload = claims or {}

    def push(entry: object) -> None:
        if isinstance(entry, str) and entry.startswith(OKF_SCOPE_PREFIX):
            found.add(entry)

    found: set[str] = set()
    raw_scopes = payload.get("okf_scopes")
    if isinstance(raw_scopes, list):
        for element in raw_scopes:
            if isinstance(element, str):
                for part in element.split():
                    push(part)
            else:
                push(element)
    elif isinstance(raw_scopes, str):
        for part in raw_scopes.split():
            push(part)
    raw_claim = payload.get("scope")
    if isinstance(raw_claim, str):
        for part in raw_claim.split():
            push(part)
    realm_access = payload.get("realm_access")
    if isinstance(realm_access, dict) and isinstance(realm_access.get("roles"), list):
        for role in realm_access["roles"]:
            push(role)
    return frozenset(found)


def is_privileged_posture(scopes: frozenset[str], roles: list[str] | None = None) -> bool:
    """Whether the caller carries the privilege posture.

    The bootstrap realm role OR the admin wildcard, read from the ALREADY
    PARSED scope set and realm roles. The wildcard is any
    ``okf:<tenant>:*:admin`` grant, exactly as the scope authority reads it
    (``scope-authz-service.js``: the repo segment ``*`` with the admin level,
    the tenant ignored) — a literal-match-only test would diverge from the
    authority whose posture this key exists to mirror. A read wildcard is
    NOT privilege: it grants reading, not the steward class.
    """
    if isinstance(roles, list) and TOOLS_ADMIN_ROLE in roles:
        return True
    return any(scope.startswith(OKF_SCOPE_PREFIX) and scope.endswith(":*:admin") for scope in scopes)


def scope_key_from_claims(claims: dict, *, tenant: str) -> ScopeKey:
    """The scope-equivalence key of a validated caller.

    ``tenant`` is the realm that signed the token, already normalised by the
    ingress (the issuer aliases of one realm are one partition). The claims
    are parsed ONCE: both the scope set and the posture read the same parse.
    """
    scopes = parse_okf_scopes(claims)
    realm_access = (claims or {}).get("realm_access")
    roles = realm_access.get("roles") if isinstance(realm_access, dict) else None
    return ScopeKey(tenant=tenant, scopes=scopes, superadmin=is_privileged_posture(scopes, roles))


def narrow_to_requested(derived: DerivedScope, requested: RequestedScope) -> DerivedScope:
    """The derived scope, narrowed by the request's ceiling.

    A request that names a scope narrows it — the names outside the derived
    scope are dropped (the narrowing direction), and a request whose names
    are ALL outside it narrows to an empty intersection, which is a refusal.

    A request that names NOTHING narrows everything away: the intersection
    with an empty request is empty, and an empty intersection is a refusal
    (ADR agentic-017 D9). That is the shape an unreadable deployment
    posture produces — the request carries no corpus — and D15's
    fail-closed is exactly that: the run is refused, never answered from a
    corpus nobody named. Which refusal it is depends on what the agent
    knows: an empty derived scope is a rights fact (403), a derived scope
    the request simply did not name is an unreadable scope request (503).

    The repository rows follow the same ceiling, and a row whose graph fell
    out of the narrowed graph set is dropped with it: the mapping may never
    resolve into a scope wider than the one it names.
    """
    if not requested.requested_graph_names and not requested.requested_repos:
        if not derived.graph_names:
            raise ScopeRefused("the caller's scope is empty and the request names no corpus: there is nothing to read")
        raise ScopeUnavailable(
            "the request names no corpus: nothing was asked for that the caller may read, "
            "and a scope request that names nothing is never a wider one"
        )
    graphs = derived.graph_names
    repos = derived.repos
    if requested.requested_graph_names:
        allowed = frozenset(requested.requested_graph_names)
        graphs = tuple(graph for graph in graphs if graph in allowed)
    narrowed_graphs = frozenset(graphs)
    # The contract's ONE derivation of a repo-id set (never a second inline
    # projection that could drift from the executor's); None = the request
    # names no repositories, so only the graph-follows rule applies.
    allowed_repo_ids = authorized_repo_ids(requested.requested_repos) if requested.requested_repos else None
    repos = tuple(
        repo
        for repo in repos
        if repo.graph_name in narrowed_graphs and (allowed_repo_ids is None or repo.repo_id in allowed_repo_ids)
    )
    if not graphs:
        raise ScopeRefused(
            "the request and the caller's scope do not overlap: the request names graphs "
            "outside the scope the caller holds (or the caller holds no scope at all)"
        )
    return DerivedScope(graph_names=graphs, repos=repos)


def derive_caller_context(derived: DerivedScope, requested: RequestedScope) -> CallerContext:
    """The trusted caller context: the derived scope, narrowed by the
    request's ceiling, with the request's own labels carried through.

    The labels travel with the context because the search capability reads
    them there — the narrowing belongs to the request, and the context is
    what every consumer of the scope reads.
    """
    narrowed = narrow_to_requested(derived, requested)
    return CallerContext(
        authorized_graph_names=narrowed.graph_names,
        authorized_repos=narrowed.repos,
        requested_labels=requested.requested_labels,
    )


@dataclass(frozen=True)
class DeclaredScope:
    """The deployment's declared corpus — the deployment-scoped half.

    The graphs a deployment declares carry NO per-user rights (ADR
    agentic-017 P5): they are the deployment's own corpus, readable by every
    caller the deployment serves. In legacy mode (no OKF pillar) the
    declared set IS the whole authorization — there are no per-user data
    rights to derive; in OKF mode it rides alongside the authority's
    per-user scope, and the request's ceiling decides which of them the run
    may search.

    The knob is the probe's own, promoted to the mode's authority.
    """

    graph_names: tuple[str, ...] = ()
    repos: tuple[AuthorizedRepo, ...] = ()

    @classmethod
    def from_env(cls, env=None) -> "DeclaredScope":
        """The declared corpus, read from the environment.

        ``AGENT_AUTHORIZED_GRAPHS`` names the graph(s), comma-separated;
        ``AGENT_AUTHORIZED_REPOS`` names the repository-to-graph pairs, also
        comma-separated, each ``repo_id:graph_name``. An unset knob declares
        no corpus — the deployment's fact, never a caller's.
        """
        source = os.environ if env is None else env
        graph_names = tuple(
            graph.strip() for graph in str(source.get("AGENT_AUTHORIZED_GRAPHS", "")).split(",") if graph.strip()
        )
        repos = []
        for pair in str(source.get("AGENT_AUTHORIZED_REPOS", "")).split(","):
            pair = pair.strip()
            if not pair:
                continue
            repo_id, _, graph_name = pair.partition(":")
            repo_id, graph_name = repo_id.strip(), graph_name.strip()
            if not repo_id or not graph_name:
                raise ValueError(f"AGENT_AUTHORIZED_REPOS entries are repo_id:graph_name pairs, got {pair!r}")
            repos.append(AuthorizedRepo(repo_id=repo_id, graph_name=graph_name))
        return cls(graph_names=graph_names, repos=tuple(repos))


def union_deployment_corpus(derived: DerivedScope, declared: DeclaredScope) -> DerivedScope:
    """The derived scope plus the deployment's declared corpus.

    The declared corpus carries no per-user rights (P5), so adding it is
    not a widening of the caller's rights: the request's ceiling keeps
    every graph inside what the caller may read, and the per-user half
    stays exactly what the authority answered.

    The repository rows are NOT unioned: in OKF mode the authority owns
    the repository-to-graph mapping (it is the per-caller one), and a
    deployment-level row would be a mapping the caller never earned.

    The DECLARED graphs come FIRST: the deployment's own corpus leads the
    search. The order is load-bearing downstream (the capability iterates
    the graph names, ``capabilities/search_knowledge.py``), so it is a
    contract stated here, in the core's own terms.
    """
    names = tuple(dict.fromkeys(tuple(declared.graph_names) + tuple(derived.graph_names)))
    return DerivedScope(graph_names=names, repos=derived.repos)


class DeclaredScopeResolver:
    """The legacy mode's resolver: the deployment's declared corpus, and
    no call at all.

    A deployment without the OKF pillar has no per-user data rights to
    derive (ADR agentic-017 P5), so the deployment's declared graph set IS
    the authorization — the same set for every caller, which is exactly
    what "no per-user rights" means. The key and the bearer are accepted
    and ignored: there is nothing per-caller to look up.
    """

    mode = ScopeMode.LEGACY

    def __init__(self, declared: DeclaredScope) -> None:
        self._declared = declared
        # The answer is a pure function of immutable attributes: build it
        # once, not once per request.
        self._answer = DerivedScope(graph_names=declared.graph_names, repos=declared.repos)

    async def resolve(self, key: ScopeKey, bearer: str | None) -> DerivedScope:
        """The deployment's declared corpus."""
        if not self._declared.graph_names:
            raise ScopeUnavailable(
                "the deployment declares no corpus graph: AGENT_AUTHORIZED_GRAPHS names the graphs the agent may read"
            )
        return self._answer
