# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The run filesystem source on the PRODUCTION assembly path: the knob
declares the source, the catalog exposes its entries, and the write
family's entries carry the approval fact onto the registration — the
loader refuses a write without one, the dispatcher intercepts an
approved one. The shipped-posture pin: the knob unset costs the entries
(opt-in, like the web source), never a refusal."""

import json

from conftest import (
    REQUIRED_KNOBS,
    FakeConceptSource,
    FakeMetadataSource,
    FakePauseStore,
    FakeRunStore,
    FakeScopeResolver,
    ScriptedLoopModel,
)
from fixtures.local_lane import LocalLane

import app as app_module
from agent.registry import build_registry
from agent.sources import ToolSourceContext
from capabilities.contract import CallerContext, OperationBudget
from capabilities.model import ModelTurn

RUN_FS_TOOLS = (
    "runfs_write",
    "runfs_read",
    "runfs_ls",
    "runfs_glob",
    "runfs_grep",
    "runfs_edit",
    "runfs_delete",
)
RUN_FS_WRITES = ("runfs_write", "runfs_edit", "runfs_delete")


def _fs_entry(name):
    return {
        "name": name,
        "source": "run_fs",
        "server": None,
        "tool": None,
        "allow": True,
        "risk": "write" if name in RUN_FS_WRITES else "read",
        "requires_approval": name in RUN_FS_WRITES,
        "egress": "internal",
        "scopes": [],
    }


def _write_catalog(tmp_path, extra_tools):
    entries = [
        {
            "name": "search_knowledge",
            "source": "document",
            "server": None,
            "tool": None,
            "allow": True,
            "risk": "read",
            "requires_approval": False,
            "egress": "internal",
            "scopes": [],
        },
        {
            "name": "read_source",
            "source": "document",
            "server": None,
            "tool": None,
            "allow": True,
            "risk": "read",
            "requires_approval": False,
            "egress": "internal",
            "scopes": [],
        },
        *extra_tools,
    ]
    path = tmp_path / "tool-catalog-run-fs.json"
    path.write_text(json.dumps({"version": 2, "tools": entries}), encoding="utf-8")
    return path


def _assembled(monkeypatch, tmp_path, extra_tools):
    """The production `_build_orchestrator` over fakes; the catalog is the
    test's own tmp file. The caller sets the fs knob."""
    for knob in REQUIRED_KNOBS:
        monkeypatch.setenv(knob, "5000")
    monkeypatch.setenv("AGENT_TOOL_CATALOG_PATH", str(_write_catalog(tmp_path, extra_tools)))
    monkeypatch.delenv("AGENT_MCP_SERVER_SCHEDULER_URL", raising=False)
    monkeypatch.setattr(app_module, "_RUNTIME", None)
    monkeypatch.setattr(app_module, "build_admission_lane", lambda env=None: LocalLane(1))
    monkeypatch.setattr(app_module, "build_pause_store", lambda env=None: FakePauseStore())
    monkeypatch.setattr(app_module, "build_run_store", lambda env=None: FakeRunStore())
    monkeypatch.setattr(app_module, "_MCP_DISCOVERY", {})

    model = ScriptedLoopModel(
        (ModelTurn(content="the answer"), ModelTurn(content='{"verdict": "grounded"}')),
    )
    monkeypatch.setattr(
        app_module,
        "build_stateless_adapters",
        lambda config, env=None: type(
            "Adapters",
            (),
            {
                "bind_executor": staticmethod(lambda context, bearer: None),
                "docrepo": FakeMetadataSource(),
                "okf": FakeConceptSource(),
                "legacy_graph_name": "GRAPH",
                "memory_store": None,
                "scope_resolver": FakeScopeResolver(),
            },
        )(),
    )
    monkeypatch.setattr(app_module, "VllmModelClient", lambda config, transport=None: model)
    return model


def _bundle():
    context = CallerContext(authorized_graph_names=("GRAPH",))
    return ToolSourceContext(
        context=context,
        bearer=None,
        operation_budget=OperationBudget(timeout_ms=20000, max_results=5, max_result_bytes=262144),
    )


def _fs_registry(monkeypatch, tmp_path, tools):
    model = _assembled(monkeypatch, tmp_path, tools)
    monkeypatch.setenv("AGENT_RUN_FS_ENABLED", "1")
    orchestrator = app_module._build_orchestrator()
    del model
    # The approval map rides the ORCHESTRATOR's (the run path reads
    # self._approval at registry build) — a plain build_registry call
    # would answer unmarked by construction, not by wiring.
    return build_registry(
        orchestrator._tool_source_factory(_bundle()),
        approval=dict(orchestrator._approval),
    )


def test_the_knob_declares_the_source_and_the_registry_carries_the_seven_tools(monkeypatch, tmp_path):
    registry = _fs_registry(monkeypatch, tmp_path, [_fs_entry(name) for name in RUN_FS_TOOLS])
    for name in RUN_FS_TOOLS:
        assert name in registry.names(), name
    assert registry.kind_of("runfs_write") == "scratch"


def test_the_write_family_registers_with_the_approval_fact(monkeypatch, tmp_path):
    """The loader refuses a run_fs write entry without requires_approval —
    a registered one DISPATCHES APPROVED (the map rides the catalog's
    declaration onto the registration)."""
    registry = _fs_registry(monkeypatch, tmp_path, [_fs_entry(name) for name in RUN_FS_TOOLS])
    for name in RUN_FS_WRITES:
        assert registry.approval_required(name), name
        assert registry.risk_of(name) == "write"
    for name in ("runfs_read", "runfs_ls", "runfs_glob", "runfs_grep"):
        assert not registry.approval_required(name), name


def test_a_write_entry_without_the_approval_fact_costs_the_entry(monkeypatch, tmp_path, caplog):
    """The loader's rule on THIS source too: a run_fs write entry that
    declares no approval is a loud per-entry ERROR, the tool is absent,
    the deployment serves the rest."""
    import logging

    tools = [
        _fs_entry("runfs_read"),
        {
            "name": "runfs_write",
            "source": "run_fs",
            "risk": "write",
            "requires_approval": False,
            "egress": "internal",
            "scopes": [],
            "server": None,
            "tool": None,
            "allow": True,
        },
    ]
    _assembled(monkeypatch, tmp_path, tools)
    monkeypatch.setenv("AGENT_RUN_FS_ENABLED", "1")
    with caplog.at_level(logging.ERROR):
        orchestrator = app_module._build_orchestrator()
    assert "runfs_write" in caplog.text
    registry = build_registry(orchestrator._tool_source_factory(_bundle()))
    assert "runfs_write" not in registry.names()
    assert "runfs_read" in registry.names()


def test_the_knob_unset_costs_the_entries_the_shipped_posture(monkeypatch, tmp_path, caplog):
    """Opt-in, like the web source: the knob unset (the shipped posture)
    declares no run_fs source — a catalog entry naming it takes the
    undeclared-source refusal (the loud per-entry cost), the run answers
    on the document tools."""
    import logging

    tools = [_fs_entry(name) for name in RUN_FS_TOOLS]
    model = _assembled(monkeypatch, tmp_path, tools)
    monkeypatch.delenv("AGENT_RUN_FS_ENABLED", raising=False)
    with caplog.at_level(logging.ERROR):
        orchestrator = app_module._build_orchestrator()
    registry = build_registry(orchestrator._tool_source_factory(_bundle()))
    for name in RUN_FS_TOOLS:
        assert name not in registry.names(), name
    assert "search_knowledge" in registry.names()
    del model
