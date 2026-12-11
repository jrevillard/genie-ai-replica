# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The scope derivation's pins (ADR agentic-017 D9, ADR agentic-018 T12/R8).

Mutation-sensitive: every pin names the production line whose break turns
it red. The three properties the slice exists for:

* the key separates callers (the tenant, the scopes, the privilege
  posture) — never the subject alone, never the raw bearer;
* the request narrows the derived scope and never widens it;
* the legacy mode's authority is the deployment's declared corpus, and it
  costs no call.
"""

import asyncio

import pytest

from agent.scope import (
    DeclaredScope,
    DeclaredScopeResolver,
    DerivedScope,
    ScopeKey,
    ScopeRefused,
    ScopeUnavailable,
    derive_caller_context,
    is_privileged_posture,
    narrow_to_requested,
    parse_okf_scopes,
    scope_key_from_claims,
)
from capabilities.contract import AuthorizedRepo, RequestedScope


def _claims(**overrides) -> dict:
    payload = {"iss": "https://kc.example/realms/genie", "sub": "user-1"}
    payload.update(overrides)
    return payload


def test_the_key_carries_the_tenant_the_scopes_and_the_posture():
    """The scope-equivalence key: the realm that signed, the parsed scope
    set and the privilege posture — the subject is NOT part of it (a
    revoked grant would ride a stale entry)."""
    key = scope_key_from_claims(
        _claims(okf_scopes=["okf:t:repo-a:read"]),
        tenant="https://kc.example/realms/genie",
    )
    assert key.tenant == "https://kc.example/realms/genie"
    assert key.scopes == frozenset({"okf:t:repo-a:read"})
    assert key.superadmin is False


def test_the_scope_set_reads_the_three_sources_the_authority_reads():
    """The claim, the standard scope claim and the realm roles that ARE
    scope strings — the same three sources the scope authority reads."""
    claims = _claims(
        okf_scopes=["okf:t:a:read"],
        scope="openid profile okf:t:b:read",
        realm_access={"roles": ["okf:t:c:read", "analyst"]},
    )
    assert parse_okf_scopes(claims) == frozenset({"okf:t:a:read", "okf:t:b:read", "okf:t:c:read"})


def test_a_space_joined_scope_claim_is_split():
    """One attribute may hold several grants; each is a grant."""
    assert parse_okf_scopes(_claims(okf_scopes="okf:t:a:read okf:t:b:admin")) == frozenset(
        {"okf:t:a:read", "okf:t:b:admin"}
    )


def test_a_non_scope_string_is_not_a_grant():
    """Only scope-shaped entries count — a role named 'analyst' grants
    nothing."""
    assert parse_okf_scopes(_claims(realm_access={"roles": ["analyst", "admin"]})) == frozenset()


def test_the_privilege_posture_is_the_role_or_the_admin_wildcard():
    """The bootstrap role OR the admin wildcard — the same predicate the
    scope authority reads. A READ wildcard is not privilege."""
    assert is_privileged_posture(_claims(realm_access={"roles": ["tools-admin"]})) is True
    assert is_privileged_posture(_claims(okf_scopes=["okf:*:*:admin"])) is True
    assert is_privileged_posture(_claims(okf_scopes=["okf:*:*:read"])) is False
    assert is_privileged_posture(_claims()) is False


def test_two_callers_with_the_same_grants_share_one_key():
    """The scope-equivalence derivation: same tenant, same grants, same
    posture — one key, so one cache entry."""
    first = scope_key_from_claims(_claims(sub="user-1", okf_scopes=["okf:t:a:read"]), tenant="t")
    second = scope_key_from_claims(_claims(sub="user-2", okf_scopes=["okf:t:a:read"]), tenant="t")
    assert first == second


def test_two_callers_with_different_grants_never_share_a_key():
    """Different scopes, or a different posture, or a different realm — a
    different key, so never a shared entry."""
    base = scope_key_from_claims(_claims(okf_scopes=["okf:t:a:read"]), tenant="t")
    other_scope = scope_key_from_claims(_claims(okf_scopes=["okf:t:b:read"]), tenant="t")
    other_tenant = scope_key_from_claims(_claims(okf_scopes=["okf:t:a:read"]), tenant="t2")
    privileged = scope_key_from_claims(
        _claims(okf_scopes=["okf:t:a:read"], realm_access={"roles": ["tools-admin"]}), tenant="t"
    )
    assert base != other_scope
    assert base != other_tenant
    assert base != privileged


def test_the_request_narrows_the_derived_scope():
    """The request is a CEILING: the derived scope minus what the request
    did not ask for."""
    derived = DerivedScope(
        graph_names=("GRAPH", "OKF_a_v1"), repos=(AuthorizedRepo(repo_id="r-1", graph_name="OKF_a_v1"),)
    )
    narrowed = narrow_to_requested(derived, RequestedScope(requested_graph_names=("GRAPH",)))
    assert narrowed.graph_names == ("GRAPH",)
    # The repository whose graph fell out of the narrowed set goes with it:
    # the mapping may never resolve into a scope wider than the one it names.
    assert narrowed.repos == ()


def test_an_empty_request_narrows_nothing():
    """A request that names no scope asks for the whole derived scope."""
    derived = DerivedScope(graph_names=("GRAPH", "OKF_a_v1"))
    assert narrow_to_requested(derived, RequestedScope()).graph_names == ("GRAPH", "OKF_a_v1")


def test_a_request_outside_the_derived_scope_is_refused():
    """The names outside the derived scope are dropped; a request whose
    names are ALL outside it narrows to an empty intersection, which is a
    refusal."""
    derived = DerivedScope(graph_names=("GRAPH",))
    with pytest.raises(ScopeRefused):
        narrow_to_requested(derived, RequestedScope(requested_graph_names=("OKF_a_v1",)))


def test_a_partial_outside_request_narrows_to_the_inside():
    """A request naming one graph inside and one outside keeps the inside
    one — the narrowing direction."""
    derived = DerivedScope(graph_names=("GRAPH",))
    narrowed = narrow_to_requested(derived, RequestedScope(requested_graph_names=("GRAPH", "OKF_a_v1")))
    assert narrowed.graph_names == ("GRAPH",)


def test_the_requested_repositories_narrow_the_mapping():
    """The request names the repositories it asks for; the others go."""
    derived = DerivedScope(
        graph_names=("OKF_a_v1", "OKF_b_v1"),
        repos=(
            AuthorizedRepo(repo_id="r-a", graph_name="OKF_a_v1"),
            AuthorizedRepo(repo_id="r-b", graph_name="OKF_b_v1"),
        ),
    )
    narrowed = narrow_to_requested(
        derived,
        RequestedScope(requested_repos=(AuthorizedRepo(repo_id="r-a", graph_name="OKF_a_v1"),)),
    )
    assert narrowed.repos == (AuthorizedRepo(repo_id="r-a", graph_name="OKF_a_v1"),)


def test_the_derived_context_carries_the_requested_labels():
    """The labels are the request's own narrowing and ride the context the
    search capability reads."""
    context = derive_caller_context(
        DerivedScope(graph_names=("GRAPH",)),
        RequestedScope(requested_graph_names=("GRAPH",), requested_labels=("crops",)),
    )
    assert context.authorized_graph_names == ("GRAPH",)
    assert context.requested_labels == ("crops",)


def test_the_declared_corpus_is_the_deployment_own_declaration():
    """The legacy mode's authority: the deployment's declared graph set and
    its repository pairs — the probe's knob, promoted."""
    declared = DeclaredScope.from_env(
        {"AGENT_AUTHORIZED_GRAPHS": "GRAPH, OKF_a_v1", "AGENT_AUTHORIZED_REPOS": "r-1:OKF_a_v1"}
    )
    assert declared.graph_names == ("GRAPH", "OKF_a_v1")
    assert declared.repos == (AuthorizedRepo(repo_id="r-1", graph_name="OKF_a_v1"),)


def test_a_malformed_repository_pair_is_refused():
    """A pair that is not ``repo_id:graph_name`` is a deployment defect,
    named."""
    with pytest.raises(ValueError):
        DeclaredScope.from_env({"AGENT_AUTHORIZED_REPOS": "r-1"})


def test_the_legacy_resolver_costs_no_call_and_answers_the_declaration():
    """Legacy mode: the deployment's declared corpus, and no call at all."""
    resolver = DeclaredScopeResolver(DeclaredScope(graph_names=("GRAPH",)))
    derived = asyncio.run(resolver.resolve(ScopeKey(tenant="t", scopes=frozenset(), superadmin=False), "bearer"))
    assert derived.graph_names == ("GRAPH",)


def test_the_legacy_resolver_refuses_a_deployment_that_declares_nothing():
    """No declared corpus is a deployment fact, never a caller's rights."""
    resolver = DeclaredScopeResolver(DeclaredScope(graph_names=()))
    with pytest.raises(ScopeUnavailable):
        asyncio.run(resolver.resolve(ScopeKey(tenant="t", scopes=frozenset(), superadmin=False), "bearer"))
