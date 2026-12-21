# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The scoped view over a run's registry (ADR agentic-006 §5.2): a step
sees only its declared tools — filtered at assembly, executors shared."""

import pytest

from agent.registry import ToolDefinition, ToolRegistry, UnregisteredToolError


def _registry_with(*names):
    registry = ToolRegistry()

    def _make(name):
        async def executor(arguments):
            return {"name": name}

        return executor

    for name in names:
        registry.register(
            ToolDefinition(name=name, description=f"the {name} tool", parameters={"type": "object", "properties": {}}),
            _make(name),
        )
    return registry


def test_scoped_view_carries_only_the_named_tools():
    registry = _registry_with("search_knowledge", "web_search")
    scoped = registry.scoped(("web_search",))
    names = [d["function"]["name"] for d in scoped.definitions()]
    assert names == ["web_search"]


def test_scoped_refuses_an_unknown_name_at_assembly():
    registry = _registry_with("search_knowledge")
    with pytest.raises(UnregisteredToolError):
        registry.scoped(("web_search",))


def test_scoped_dispatch_runs_the_same_executor():
    import asyncio

    registry = _registry_with("a", "b")
    scoped = registry.scoped(("b",))
    result = asyncio.run(scoped.dispatch("b", {}))
    assert result == {"name": "b"}
