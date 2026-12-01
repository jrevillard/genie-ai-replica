# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The server-side tool registry — the authorization surface.

Mutation-sensitive pins: an unregistered name is refused BEFORE any
resolution (the executor never runs — nothing unregistered is callable),
a duplicate registration is refused (one name, one tool), and the
model-facing definitions carry the exact OpenAI function-tool shape.
The approval fact is a REGISTRATION fact: ``build_registry`` marks it,
``approval_required`` reads it, and ``scoped()`` — which shares the
registrations whole — carries it mechanically.
"""

import asyncio

import pytest

from agent.registry import ApprovalRequired, ToolDefinition, ToolRegistry, UnregisteredToolError, build_registry


def _definition(name="search_knowledge", *, kind=None):
    return ToolDefinition(
        name=name,
        description="Search the authorized corpus.",
        parameters={"type": "object", "properties": {"query": {"type": "string"}}, "required": ["query"]},
        kind=kind,
    )


async def _executor(arguments):
    return {"echo": arguments}


def _registry_with_recording_executor():
    calls = []

    async def recording_executor(arguments):
        calls.append(arguments)
        return {"ok": True}

    registry = ToolRegistry()
    registry.register(_definition(), recording_executor)
    return registry, calls


# ---------------------------------------------------------------------
# The refusal: before any resolution
# ---------------------------------------------------------------------


def test_dispatch_refuses_an_unregistered_name_before_any_resolution():
    registry, calls = _registry_with_recording_executor()
    with pytest.raises(UnregisteredToolError, match="not registered"):
        asyncio.run(registry.dispatch("unregistered_tool", {"query": "x"}))
    assert calls == []  # the executor was never consulted


def test_dispatch_is_name_exact_so_a_casing_variant_is_not_the_tool():
    registry, calls = _registry_with_recording_executor()
    with pytest.raises(UnregisteredToolError):
        asyncio.run(registry.dispatch("Search_Knowledge", {"query": "x"}))
    assert calls == []


def test_an_empty_registry_dispatches_nothing():
    with pytest.raises(UnregisteredToolError):
        asyncio.run(ToolRegistry().dispatch("search_knowledge", {}))


def test_the_refusal_names_the_tool_and_carries_it():
    error = UnregisteredToolError("nope")
    assert error.name == "nope"
    assert "nope" in str(error)


# ---------------------------------------------------------------------
# Registration and dispatch
# ---------------------------------------------------------------------


def test_a_registered_tool_dispatches_to_its_executor_with_copied_arguments():
    registry, calls = _registry_with_recording_executor()
    arguments = {"query": "grievance process"}
    result = asyncio.run(registry.dispatch("search_knowledge", arguments))
    assert result == {"ok": True}
    assert calls == [{"query": "grievance process"}]
    # The executor received its own copy: mutating it cannot reach back
    # into the caller's dict.
    assert arguments == {"query": "grievance process"}


def test_a_duplicate_registration_is_refused():
    registry = ToolRegistry()
    registry.register(_definition(), _executor)
    with pytest.raises(ValueError, match="already registered"):
        registry.register(_definition(), _executor)


def test_a_registration_without_a_name_is_refused():
    with pytest.raises(ValueError, match="non-empty name"):
        ToolRegistry().register(_definition(name=""), _executor)


def test_names_report_the_registered_set():
    registry, _ = _registry_with_recording_executor()
    assert registry.names() == ("search_knowledge",)


# ---------------------------------------------------------------------
# The approval fact: a registration fact
# ---------------------------------------------------------------------


def test_an_approved_write_intercepts_before_the_started_event_through_scoped():
    """The dispatcher intercepts an approved write BEFORE
    ``tool_call_started`` — the executor never runs, the pending call is
    the model's with its arguments as written, and the audit never reads a
    started without a finished. The interception rides the registration:
    a scoped registry still intercepts (a registry-level side set would
    lose the fact in ``scoped()``), and a name outside the approval set
    carries none."""
    executed = []

    async def _executor(arguments):
        executed.append(arguments)
        return {"ok": True}

    pairs = (
        (ToolDefinition(name="book_slot", description="d", parameters={"type": "object"}), _executor),
        (ToolDefinition(name="list_slots", description="d", parameters={"type": "object"}), _executor),
    )
    registry = build_registry(pairs, approval={"book_slot": None})
    assert registry.approval_required("book_slot")
    assert not registry.approval_required("list_slots")
    # The scoped view KEEPS the fact: the registrations are shared whole.
    scoped = registry.scoped(("book_slot",))
    assert scoped.approval_required("book_slot")
    with pytest.raises(ApprovalRequired) as paused:
        asyncio.run(scoped.dispatch("book_slot", {"slot": "s9"}))
    assert paused.value.name == "book_slot"
    assert paused.value.arguments == {"slot": "s9"}
    assert executed == []


# ---------------------------------------------------------------------
# The model-facing definitions
# ---------------------------------------------------------------------


def test_definitions_carry_the_openai_function_tool_shape():
    registry, _ = _registry_with_recording_executor()
    definitions = registry.definitions()
    assert definitions == (
        {
            "type": "function",
            "function": {
                "name": "search_knowledge",
                "description": "Search the authorized corpus.",
                "parameters": {
                    "type": "object",
                    "properties": {"query": {"type": "string"}},
                    "required": ["query"],
                },
            },
        },
    )


# ---------------------------------------------------------------------
# The declared kind: the registration carries it, the registry reads it
# ---------------------------------------------------------------------


def test_the_registry_reads_back_the_declared_kind():
    registry = ToolRegistry()
    registry.register(_definition(kind="fact"), _executor)
    assert registry.kind_of("search_knowledge") == "fact"


def test_a_registered_tool_without_a_declared_kind_declares_none():
    registry = ToolRegistry()
    registry.register(_definition(), _executor)
    assert registry.kind_of("search_knowledge") is None


def test_a_name_the_registry_does_not_carry_declares_no_kind():
    registry = ToolRegistry()
    assert registry.kind_of("never_registered") is None


def test_the_scoped_view_carries_the_declared_kind_mechanically():
    registry = ToolRegistry()
    registry.register(_definition("book_slot", kind="fact"), _executor)
    registry.register(_definition("list_slots", kind="fact"), _executor)
    scoped = registry.scoped(("book_slot",))
    assert scoped.kind_of("book_slot") == "fact"
    assert scoped.kind_of("list_slots") is None
