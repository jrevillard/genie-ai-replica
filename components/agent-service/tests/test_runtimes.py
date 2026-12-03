# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The runtime-selection surface: ``AGENT_RUNTIME_ID`` names the driver the
orchestrator serves, and an unknown name refuses at assembly — a deployment
that asks for a runtime the image does not carry must not boot into the
default one silently."""

import json

import pytest
from conftest import REQUIRED_KNOBS

import app as app_module
from agent.orchestrator import default_runtime_factory
from agent.runtimes import RUNTIME_REGISTRY, runtime_factory_from_env


def test_the_registry_serves_the_custom_loop_by_default():
    """The shipped registry carries exactly the shipped runtimes — the s05
    pipeline probe asserts the same identity, so a new entry lands only
    with an adapter that satisfies the port."""
    assert list(RUNTIME_REGISTRY) == ["custom-minimal-loop", "deep-agents"]
    assert RUNTIME_REGISTRY["custom-minimal-loop"] is default_runtime_factory


def test_the_deep_agents_factory_imports_lazily():
    """The heavy harness deps (langchain, deepagents) load only when the
    factory is INVOKED — resolving the id imports nothing, so an
    environment that never runs the driver never pays for the imports and
    the default runtime boots without them installed."""
    import sys

    saved = {
        name: sys.modules.pop(name)
        for name in list(sys.modules)
        if name == "agent.deep_agents_driver" or name.startswith(("deepagents", "langchain"))
    }
    try:
        runtime_factory_from_env({"AGENT_RUNTIME_ID": "deep-agents"})
        assert "agent.deep_agents_driver" not in sys.modules
    finally:
        sys.modules.update(saved)


def test_unset_env_selects_the_custom_loop():
    assert runtime_factory_from_env({}) is default_runtime_factory


def test_a_known_id_selects_from_the_registry():
    factory = runtime_factory_from_env({"AGENT_RUNTIME_ID": "custom-minimal-loop"})
    assert factory is RUNTIME_REGISTRY["custom-minimal-loop"]


def test_an_unknown_id_refuses_at_assembly_naming_the_served_set():
    """Fail closed: a typo'd AGENT_RUNTIME_ID must stop the deployment at
    startup, naming what was asked and what is served — never boot into the
    default runtime the operator did not choose."""
    with pytest.raises(ValueError) as refusal:
        runtime_factory_from_env({"AGENT_RUNTIME_ID": "pydantic-ai "})
    assert "pydantic-ai" in str(refusal.value)
    assert "custom-minimal-loop" in str(refusal.value)


def test_the_assembly_carries_the_env_chosen_factory(monkeypatch, tmp_path):
    """The real assembly wires AGENT_RUNTIME_ID through: the built
    orchestrator's factory is the registry's product, and an unknown name
    stops the BOOT (the assembly raises) — never a silent default. The
    budget knobs are satisfied the way every assembly test satisfies them;
    the catalog is this test's own tmp file, never the shipped one."""
    catalog = tmp_path / "tool-catalog-runtimes.json"
    catalog.write_text(
        json.dumps(
            {
                "version": 1,
                "tools": [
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
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    # The heavy neighbors are faked (the way test_adapters_memory builds the
    # real assembly): this slice pins the RUNTIME wiring, not the adapters.
    from types import SimpleNamespace

    fake_adapters = SimpleNamespace(
        bind_executor=staticmethod(lambda context, bearer: None),
        docrepo=object(),
        okf=object(),
        legacy_graph_name="GRAPH",
        memory_store=None,
    )
    monkeypatch.setattr(app_module, "build_stateless_adapters", lambda env=None: fake_adapters)

    # The builder's env mapping carries EVERYTHING the assembly reads —
    # the knobs ride it too (the config load honors this mapping).
    env = {knob: "5000" for knob in REQUIRED_KNOBS}
    env["AGENT_TOOL_CATALOG_PATH"] = str(catalog)
    env["AGENT_DOCREPO_URL"] = "http://docrepo.invalid"
    env["AGENT_OKF_URL"] = "http://okf.invalid"
    env["TEI_EMBEDDING_ENDPOINT"] = "http://tei.invalid/embed"
    env["TEI_RERANKING_ENDPOINT"] = "http://tei.invalid/rerank"
    env["VLLM_ENDPOINT"] = "http://vllm.invalid/v1"
    env["AGENT_MEMORY_STORE_URL"] = "http://memory.invalid"

    monkeypatch.setattr(app_module, "_RUNTIME", None)
    monkeypatch.setattr(app_module, "_MCP_DISCOVERY", {})

    orchestrator = app_module._build_orchestrator({**env, "AGENT_RUNTIME_ID": "custom-minimal-loop"})
    assert orchestrator._runtime_factory is RUNTIME_REGISTRY["custom-minimal-loop"]

    with pytest.raises(ValueError) as refusal:
        app_module._build_orchestrator({**env, "AGENT_RUNTIME_ID": "no-such-runtime"})
    assert "no-such-runtime" in str(refusal.value)
