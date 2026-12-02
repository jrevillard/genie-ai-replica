# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The run filesystem source's tests: the seven declared tools, each
executing the source's OWN state (one state per run — two sources never
share), under the per-tool budget the host hands in."""

import asyncio

import pytest

from agent.sources import RunFilesystemToolSource
from capabilities.contract import CallerContext, OperationBudget

BUDGET = OperationBudget(timeout_ms=1000, max_results=10, max_result_bytes=64000)
CONTEXT = CallerContext(user_id="u", authorized_graph_names=())


@pytest.fixture
def source() -> RunFilesystemToolSource:
    return RunFilesystemToolSource(BUDGET)


def _executor_for(source: RunFilesystemToolSource, name: str):
    pairs = {definition.name: executor for definition, executor in source.tools(CONTEXT, None)}
    return pairs[name]


def test_the_source_declares_the_seven_filesystem_tools(source: RunFilesystemToolSource):
    names = {definition.name for definition, _executor in source.tools(CONTEXT, None)}
    assert names == {
        "runfs_write",
        "runfs_read",
        "runfs_ls",
        "runfs_glob",
        "runfs_grep",
        "runfs_delete",
        "runfs_edit",
    }


def test_every_definition_declares_the_scratch_kind_and_a_parameters_schema(source: RunFilesystemToolSource):
    for definition, _executor in source.tools(CONTEXT, None):
        assert definition.kind == "scratch"
        assert definition.parameters.get("type") == "object"
        assert definition.description


def test_the_write_and_read_executors_roundtrip_the_same_state(source: RunFilesystemToolSource):
    written = asyncio.run(_executor_for(source, "runfs_write")({"path": "notes.md", "content": "the scratch"}))
    assert written == {"written": "notes.md"}
    assert asyncio.run(_executor_for(source, "runfs_read")({"path": "notes.md"})) == {"content": "the scratch"}


def test_two_sources_never_share_a_state():
    """The state is the RUN's: one source instance per run means one state
    per run — a second source's writes are invisible to the first."""
    first, second = RunFilesystemToolSource(BUDGET), RunFilesystemToolSource(BUDGET)
    asyncio.run(_executor_for(first, "runfs_write")({"path": "x.md", "content": "first"}))
    result = asyncio.run(_executor_for(second, "runfs_read")({"path": "x.md"}))
    assert "error" in result


def test_the_backend_limit_refusal_rides_the_result_not_a_crash():
    """The executor maps the backend's ValueError to structured tool data —
    the loop feeds it to the model, never crashes the run."""
    bounded = RunFilesystemToolSource(BUDGET, max_file_chars=10)
    result = asyncio.run(_executor_for(bounded, "runfs_write")({"path": "big.md", "content": "x" * 50}))
    assert "error" in result
    assert "per-file" in result["error"] or "limit" in result["error"]


def test_ls_glob_grep_edit_delete_roundtrip(source: RunFilesystemToolSource):
    asyncio.run(_executor_for(source, "runfs_write")({"path": "notes/todo.md", "content": "buy milk\nship it"}))
    assert asyncio.run(_executor_for(source, "runfs_ls")({})) == {"files": ["notes/todo.md"]}
    assert asyncio.run(_executor_for(source, "runfs_glob")({"pattern": "notes/*.md"})) == {"matches": ["notes/todo.md"]}
    assert asyncio.run(_executor_for(source, "runfs_glob")({"pattern": "*.md"})) == {"matches": []}
    assert asyncio.run(_executor_for(source, "runfs_grep")({"needle": "ship"})) == {
        "hits": [["notes/todo.md", "ship it"]]
    }
    edited = asyncio.run(
        _executor_for(source, "runfs_edit")({"path": "notes/todo.md", "old_text": "buy milk", "new_text": "buy oat"})
    )
    assert edited == {"edited": "notes/todo.md"}
    assert asyncio.run(_executor_for(source, "runfs_read")({"path": "notes/todo.md"})) == {
        "content": "buy oat\nship it"
    }
    assert asyncio.run(_executor_for(source, "runfs_delete")({"path": "notes/todo.md"})) == {"deleted": "notes/todo.md"}
    assert asyncio.run(_executor_for(source, "runfs_ls")({})) == {"files": []}


def test_an_oversized_result_is_clamped_to_the_budget(source: RunFilesystemToolSource):
    """The scratch result clamps to the tool's budget like every sibling
    executor's — a grep matching a large state does not swallow the
    model's context; the truncation envelope is the MCP executor's own
    shape."""
    from agent.sources import _make_runfs_executor

    asyncio.run(_executor_for(source, "runfs_write")({"path": "log.md", "content": "needle " + "x" * 5000}))
    operation = lambda arguments: {  # noqa: E731 — the probe's own op, the executor wraps it
        "hits": [list(hit) for hit in source._state.grep(arguments.get("needle"))]
    }
    tiny_budget = OperationBudget(timeout_ms=1000, max_results=10, max_result_bytes=64)
    executor = _make_runfs_executor(operation, tiny_budget)
    result = asyncio.run(executor({"needle": "needle"}))
    assert result.get("truncated") is True
    assert len(result["payload"].encode("utf-8")) <= 64
