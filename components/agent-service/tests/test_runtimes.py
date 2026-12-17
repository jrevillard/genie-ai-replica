# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The runtime-selection surface: ``AGENT_RUNTIME_ID`` names the driver the
orchestrator serves. The knob is REQUIRED — an unset value refuses, there is
no default runtime to fall back to — and an unknown name refuses too, so a
deployment that asks for a runtime the image does not carry must not boot
into another one silently."""

import json
import sys

import pytest
from conftest import REQUIRED_KNOBS, FakePauseStore, FakeRunStore
from fixtures.local_lane import LocalLane

import app as app_module
from agent.orchestrator import default_runtime_factory
from agent.runtimes import RUNTIME_REGISTRY, runtime_factory_from_env


def test_the_registry_serves_the_shipped_runtimes():
    """The shipped registry carries exactly the shipped runtimes — the s05
    pipeline probe asserts the same identity, so a new entry lands only
    with an adapter that satisfies the port."""
    assert list(RUNTIME_REGISTRY) == ["custom-minimal-loop", "deep-agents", "pydantic-ai"]
    assert RUNTIME_REGISTRY["custom-minimal-loop"] is default_runtime_factory


def test_the_deep_agents_factory_imports_lazily():
    """The heavy harness deps (langchain, deepagents) load only when the
    factory is INVOKED — resolving the id imports nothing, so an
    environment that never runs the driver never pays for the imports and
    the default runtime boots without them installed.

    The proof runs in a FRESH interpreter: in-process pop-then-assert is
    blind to an eager top-level import, because the import already ran at
    collection time and the pop only erases the evidence — an eager
    ``from .deep_agents import ...`` at ``agent/runtimes/__init__.py``
    module scope passes that shape identically."""
    import subprocess
    import sys
    from pathlib import Path

    service_root = Path(__file__).resolve().parents[1]
    probe = (
        "import sys\n"
        "import agent.runtimes\n"
        "agent.runtimes.runtime_factory_from_env({'AGENT_RUNTIME_ID': 'deep-agents'})\n"
        "loaded = [\n"
        "    name for name in sys.modules\n"
        "    if name == 'agent.runtimes.deep_agents'\n"
        "    or name.startswith(('deepagents', 'langchain'))\n"
        "]\n"
        "sys.exit(f'harness modules imported at resolve time: {loaded}' if loaded else 0)\n"
    )
    result = subprocess.run(
        [sys.executable, "-c", probe],
        capture_output=True,
        text=True,
        cwd=service_root,
        timeout=60,
    )
    assert result.returncode == 0, result.stderr or result.stdout


def test_an_unset_env_refuses_naming_the_knob():
    """The knob is REQUIRED: a deployment that names no runtime refuses
    instead of serving the base loop. The refusal names the knob and the
    runtimes this image serves, so the operator can act on it — and a
    blank value refuses the same way (the strip happens before the
    check), so a whitespace-only row cannot sneak past the requirement."""
    for env in ({}, {"AGENT_RUNTIME_ID": "   "}):
        with pytest.raises(ValueError) as refusal:
            runtime_factory_from_env(env)
        assert "AGENT_RUNTIME_ID" in str(refusal.value)
        assert "custom-minimal-loop" in str(refusal.value)


def test_a_known_id_selects_from_the_registry():
    factory = runtime_factory_from_env({"AGENT_RUNTIME_ID": "custom-minimal-loop"})
    assert factory is RUNTIME_REGISTRY["custom-minimal-loop"]


def test_the_selected_id_is_stripped_before_resolution():
    """The knob's value is normalised: surrounding whitespace (a stray
    space in an env file) resolves to the KNOWN id it names — the strip is
    part of the selection contract, and a refactor that drops it turns
    every whitespace-bearing deployment into a refusal."""
    factory = runtime_factory_from_env({"AGENT_RUNTIME_ID": "  pydantic-ai  "})
    assert factory is RUNTIME_REGISTRY["pydantic-ai"]


def test_an_unknown_id_refuses_at_assembly_naming_the_served_set():
    """Fail closed: a typo'd AGENT_RUNTIME_ID must refuse at the assembly,
    naming what was asked and what is served — never serve the default
    runtime the operator did not choose."""
    with pytest.raises(ValueError) as refusal:
        runtime_factory_from_env({"AGENT_RUNTIME_ID": "no-such-runtime"})
    assert "no-such-runtime" in str(refusal.value)
    assert "custom-minimal-loop" in str(refusal.value)


def test_a_runtime_whose_dependency_this_image_lacks_refuses_naming_it(monkeypatch):
    """The base image does not install the pydantic-ai runtime's dependency
    (the operator ruling of 2026-12-03: the base image's weight stays
    untouched). Asked for that runtime, the deployment refuses at the
    selection and NAMES the package it does not carry — the fail-closed
    contract descends from the runtime id to the dependency."""
    # The package is not installed: Python's own "not importable" signal.
    monkeypatch.setitem(sys.modules, "pydantic_ai", None)
    with pytest.raises(ValueError) as refusal:
        runtime_factory_from_env({"AGENT_RUNTIME_ID": "pydantic-ai"})
    assert "pydantic_ai" in str(refusal.value)
    assert "pydantic-ai" in str(refusal.value)


def test_the_pydantic_ai_factory_refuses_an_image_without_the_package(monkeypatch):
    """The registry's factory refuses on its own too: a DIRECT call of the
    factory — the path that skips the selection's own dependency check —
    must not escape as a bare ``ModuleNotFoundError``. The refusal names
    the knob and the missing package, the same shape the deep-agents
    factory refuses with."""
    monkeypatch.delitem(sys.modules, "agent.runtimes.pydantic_ai", raising=False)
    monkeypatch.setitem(sys.modules, "pydantic_ai", None)
    with pytest.raises(ValueError) as refusal:
        RUNTIME_REGISTRY["pydantic-ai"]()
    assert "AGENT_RUNTIME_ID" in str(refusal.value)
    assert "pydantic_ai" in str(refusal.value)


def test_the_assembly_carries_the_env_chosen_factory(monkeypatch, tmp_path):
    """The real assembly wires AGENT_RUNTIME_ID through: the built
    orchestrator's factory is the registry's product, and an unknown name
    refuses at the ASSEMBLY (the assembly raises) — never a silent default.
    The budget knobs are satisfied the way every assembly test satisfies them;
    the catalog is this test's own tmp file, never the shipped one."""
    catalog = tmp_path / "tool-catalog-runtimes.json"
    catalog.write_text(
        json.dumps(
            {
                "version": 2,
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
        scope_resolver=None,
    )
    monkeypatch.setattr(app_module, "build_stateless_adapters", lambda env=None: fake_adapters)
    # The RUN surface's own stores build beside the lane: both stubbed (the
    # test pins the runtime wiring, not the stores).
    monkeypatch.setattr(app_module, "build_admission_lane", lambda env=None: LocalLane(1))
    monkeypatch.setattr(app_module, "build_pause_store", lambda env=None: FakePauseStore())
    monkeypatch.setattr(app_module, "build_run_store", lambda env=None: FakeRunStore())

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
    monkeypatch.setattr(app_module, "build_admission_lane", lambda env=None: LocalLane(1))
    monkeypatch.setattr(app_module, "_MCP_DISCOVERY", {})

    orchestrator = app_module._build_orchestrator({**env, "AGENT_RUNTIME_ID": "custom-minimal-loop"})
    assert orchestrator._runtime_factory is RUNTIME_REGISTRY["custom-minimal-loop"]

    with pytest.raises(ValueError) as refusal:
        app_module._build_orchestrator({**env, "AGENT_RUNTIME_ID": "no-such-runtime"})
    assert "no-such-runtime" in str(refusal.value)
