# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The scope resolver's assembly pins (ADR agentic-017 D9/P5).

The composition is the HOST's: the OKF-mode resolver is the authority's
per-user answer wrapped with the deployment's declared corpus, and a
declared corpus that names an OKF repository graph is refused at assembly —
the declared half carries no per-user rights, and a repository graph is
per-user governed.
"""

import asyncio

import pytest

from agent.scope import DeclaredScope, DerivedScope, ScopeKey
from assembly import _ScopePlusDeclaredCorpus, build_scope_resolver


def _env(**overrides) -> dict:
    source = {"AGENT_OKF_URL": "http://okf.invalid", "AGENT_AUTHORIZED_GRAPHS": "GRAPH"}
    source.update(overrides)
    return source


class _AnsweringResolver:
    """The inner double: the authority's per-user answer, nothing more."""

    async def resolve(self, key, bearer):
        return DerivedScope(graph_names=("OKF_a_v1",))


def test_the_okf_mode_resolver_answers_the_declared_corpus_plus_the_authority():
    """The host composes: the authority's per-user answer plus the
    deployment's declared corpus — the deployment-scoped half rides along
    (ADR agentic-017 P5), and the per-user half is exactly what the
    authority answered."""
    resolver = _ScopePlusDeclaredCorpus(_AnsweringResolver(), DeclaredScope(graph_names=("GRAPH",)))
    derived = asyncio.run(resolver.resolve(ScopeKey(tenant="t", scopes=frozenset(), superadmin=False), "bearer"))
    assert derived.graph_names == ("GRAPH", "OKF_a_v1")


def test_a_declared_okf_repository_graph_is_refused_at_assembly():
    """The declared corpus is the half that carries no per-user rights; an
    OKF repository's working graph is per-user governed, and declaring it
    here would let any request that names it read the repository past the
    authority's answer."""
    with pytest.raises(ValueError) as refused:
        build_scope_resolver(_env(AGENT_AUTHORIZED_GRAPHS="GRAPH,OKF_a_v1"), okf_enabled=True)
    assert "OKF_a_v1" in str(refused.value)


def test_the_legacy_mode_still_answers_the_declaration_alone():
    """Legacy mode: no pillar, no authority call — the declared corpus IS
    the authorization."""
    resolver = build_scope_resolver(_env(AGENT_AUTHORIZED_GRAPHS="GRAPH"), okf_enabled=False)
    derived = asyncio.run(resolver.resolve(ScopeKey(tenant="t", scopes=frozenset(), superadmin=False), "bearer"))
    assert derived.graph_names == ("GRAPH",)
