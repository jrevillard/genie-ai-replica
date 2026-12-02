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

from capabilities.memory import MemoryItem, MemoryKind, MemoryProvenance, MemoryScope, MemoryStore, scope_admits


def _item(**overrides):
    parts = dict(
        kind=MemoryKind.EPISODIC,
        text="Answered run run-1: 2 steps, 1 tool calls, 1 citations. Question: renewal",
        provenance=MemoryProvenance(run_id="run-1", tool_calls=1, citations=(("repo-a", "c-1"),)),
        scope=MemoryScope(user_id="u-1", repos=("repo-a",)),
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


def test_the_scope_predicate_refuses_a_repository_outside_the_authorized_set():
    item = _item(scope=MemoryScope(user_id="u-1", repos=("repo-a", "repo-b")))
    assert scope_admits(item, frozenset({"repo-a"}), frozenset()) is False


def test_the_scope_predicate_admits_when_every_named_scope_is_authorized():
    item = _item(scope=MemoryScope(user_id="u-1", repos=("repo-a", "GRAPH")))
    assert scope_admits(item, frozenset({"repo-a"}), frozenset({"GRAPH"})) is True


def test_the_scope_predicate_denies_by_default_on_an_unknown_entry():
    # One entry the caller's set does not name (neither repo nor graph)
    # refuses the WHOLE item — a filter that passed the known entries and
    # quietly dropped only the unknown one would leak the item's text.
    item = _item(scope=MemoryScope(user_id="u-1", repos=("repo-a", "mystery")))
    assert scope_admits(item, frozenset({"repo-a"}), frozenset({"GRAPH"})) is False


def test_an_item_naming_no_repository_is_admitted_on_the_scope_axis():
    assert scope_admits(_item(scope=MemoryScope(user_id="u-1")), frozenset(), frozenset()) is True


def test_the_store_protocol_declares_recall_and_write():
    methods = {name for name in MemoryStore.__dict__ if not name.startswith("_")}
    assert methods == {"recall", "write"}
