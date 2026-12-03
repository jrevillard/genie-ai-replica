# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The memory port's pins.

Mutation-sensitive: every pin here goes red when its production line in
``capabilities/memory.py`` breaks (the house rule). The scope predicate's
denial-by-default is the security pin — a filter that admits an unknown
identity is the leak the ADR's §6 exists to close.
"""

import pytest
from pydantic import ValidationError

from capabilities.contract import AuthorizedIdentities
from capabilities.memory import MemoryItem, MemoryKind, MemoryProvenance, MemoryScope, MemoryStore, scope_admits


def _item(**overrides):
    parts = dict(
        kind=MemoryKind.EPISODIC,
        text="Answered run run-1: 2 steps, 1 tool calls, 1 citations. Question: renewal",
        provenance=MemoryProvenance(run_id="run-1", tool_calls=1, citations=(("repo-a", "c-1"),)),
        scope=MemoryScope(user_id="u-1", repo_ids=("repo-a",)),
    )
    parts.update(overrides)
    return MemoryItem(**parts)


def test_a_memory_item_refuses_the_fields_it_does_not_know():
    with pytest.raises(ValidationError):
        _item(score=0.5)


def test_a_memory_item_refuses_an_empty_text():
    with pytest.raises(ValidationError):
        _item(text="")


def test_both_kinds_exist_and_no_third():
    assert {kind.value for kind in MemoryKind} == {"episodic", "semantic"}


def test_the_scope_predicate_admits_when_every_named_scope_is_authorized():
    item = _item(scope=MemoryScope(user_id="u-1", repo_ids=("repo-a",), graph_names=("GRAPH",)))
    assert (
        scope_admits(item, AuthorizedIdentities(repo_ids=frozenset({"repo-a"}), graph_names=frozenset({"GRAPH"})))
        is True
    )


def test_the_scope_predicate_denies_by_default_on_an_unknown_entry():
    # One entry the caller's authorized set does not name — a repository
    # outside it, or any compartment it does not carry — refuses the WHOLE
    # item. A memory naming a repository the caller may not read is not
    # returned (ADR §6); a filter that passed the known entries and
    # quietly dropped only the unknown one would leak the item's text.
    item = _item(scope=MemoryScope(user_id="u-1", repo_ids=("repo-a", "mystery")))
    assert (
        scope_admits(item, AuthorizedIdentities(repo_ids=frozenset({"repo-a"}), graph_names=frozenset({"GRAPH"})))
        is False
    )


def test_an_item_naming_no_compartment_is_admitted_on_the_scope_axis():
    assert (
        scope_admits(
            _item(scope=MemoryScope(user_id="u-1")), AuthorizedIdentities(repo_ids=frozenset(), graph_names=frozenset())
        )
        is True
    )


def test_a_shared_string_never_crosses_the_namespace_boundary():
    """The #2329 shape at the predicate's own boundary: a repository id
    and a graph name spelling the SAME string each answer only their own
    namespace — authorizing one admits nothing scoped by the other,
    in either direction."""
    shared = "GRAPH"
    repo_scoped = _item(scope=MemoryScope(user_id="u-1", repo_ids=(shared,)))
    graph_scoped = _item(scope=MemoryScope(user_id="u-1", graph_names=(shared,)))
    repo_only = AuthorizedIdentities(repo_ids=frozenset({shared}), graph_names=frozenset())
    graph_only = AuthorizedIdentities(repo_ids=frozenset(), graph_names=frozenset({shared}))
    assert scope_admits(repo_scoped, repo_only) is True
    assert scope_admits(repo_scoped, graph_only) is False
    assert scope_admits(graph_scoped, graph_only) is True
    assert scope_admits(graph_scoped, repo_only) is False


def test_the_store_protocol_declares_recall_and_write():
    methods = {name for name in MemoryStore.__dict__ if not name.startswith("_")}
    assert methods == {"recall", "write"}
