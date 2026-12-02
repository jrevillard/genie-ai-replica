# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The S7 venue matrix: the runtime adapters against the REAL vLLM
endpoint (row 8 of SPIKE-PLAN.md). SPIKE-ONLY, run from a shell with:

    VLLM_LLM_ENDPOINT=... VLLM_API_KEY=... VLLM_LLM_MODEL_ID=... \
      .venv/bin/python ../../spike/s7/venue_matrix.py

The endpoint serves the deployment's own model; nothing in the cluster is
repointed, no stack resource is consumed beyond the model calls the
matrix makes. Every scenario runs on every runtime (the reference loop,
pydantic-ai, deep-agents) and the matrix reports the outcomes side by
side — the offline wire gate's equality claims re-read against a real
model that tool-calls, re-prompts and tokenizes on its own.

Rows carry an EXERCISED/NOT-EXERCISED marker: the dispatch scenario only
proves dispatch when the real model actually called the tool, and the
approval scenario only proves the pause when the run ended paused — a
model that answered without calling must not be read as a green row for
the behavior under test.
"""

import asyncio
import json
import os
import sys
from pathlib import Path

SERVICE_ROOT = Path(__file__).resolve().parents[2] / "components" / "agent-service"
for entry in (str(SERVICE_ROOT), str(SERVICE_ROOT / "tests")):
    if entry not in sys.path:
        sys.path.insert(0, entry)

import deep_agents_driver  # noqa: E402
import pydantic_ai_driver  # noqa: E402
from conftest import run_budget  # noqa: E402

from agent.budget import RunBudgetMonitor  # noqa: E402
from agent.cancellation import CancellationToken  # noqa: E402
from agent.dispatcher import ToolDispatcher  # noqa: E402
from agent.events import EventEmitter  # noqa: E402
from agent.loop import AgentLoop  # noqa: E402
from agent.registry import ToolDefinition, ToolRegistry  # noqa: E402
from agent.runtime import BoundedModelClient, RunInputs  # noqa: E402
from capabilities.adapters.httpx import HttpxTransport  # noqa: E402
from capabilities.adapters.vllm import VllmModelClient  # noqa: E402
from noagent.config import NoAgentConfig  # noqa: E402

INSTRUCTION = (
    "You answer questions about the corpus. When a tool is offered and the "
    "question needs it, call the tool ONCE, then answer from its result. "
    "Answer in English, in one short sentence."
)
QUESTION = "Please echo the phrase: THE-VENUE-PROBE-42"


class _EchoExecutor:
    def __init__(self):
        self.calls: list[dict] = []

    async def __call__(self, arguments: dict):
        self.calls.append(dict(arguments))
        return {"echoed": arguments.get("text", "")}


def _registry(executor, *, approval: bool = False):
    registry = ToolRegistry()
    registry.register(
        ToolDefinition(
            name="echo",
            description="Echoes the given text back inside a JSON object "
            '{"echoed": "<text>"}. Use it whenever the user asks you to '
            "repeat, echo or relay a phrase verbatim.",
            parameters={
                "type": "object",
                "properties": {"text": {"type": "string", "description": "the text to echo"}},
                "required": ["text"],
            },
        ),
        executor,
        approval=approval,
    )
    return registry


async def _build(model_client, executor, emitter_sink, *, approval=False):
    monitor = RunBudgetMonitor(budget=run_budget())
    token = CancellationToken()
    emitter = EventEmitter(run_id="venue", sink=emitter_sink)
    registry = _registry(executor, approval=approval)
    inputs = RunInputs(
        question=QUESTION,
        instruction=INSTRUCTION,
        tools=registry.definitions(),
        model=BoundedModelClient(model_client, monitor),
        dispatcher=ToolDispatcher(registry=registry, monitor=monitor, token=token, emitter=emitter),
        monitor=monitor,
        token=token,
        emitter=emitter,
    )
    return inputs, monitor, token


def _events(sink):
    return [(event.kind.value, event.payload) for event in sink]


async def _run_scenario(runtime, model_client, *, approval=False):
    executor = _EchoExecutor()
    sink: list = []
    inputs, monitor, _token = await _build(model_client, executor, sink.append, approval=approval)
    result = await runtime.run(inputs)
    kinds = [kind for kind, _payload in _events(sink)]
    row = {
        "outcome": result.outcome,
        "final": (result.final_text or "")[:120],
        "executor_calls": executor.calls,
        "model_calls": monitor.model_calls,
        "tool_events": kinds.count("tool_call_finished"),
        "error": result.error,
    }
    if result.outcome == "paused":
        row["paused"] = getattr(result.paused, "name", None)
    # The behavior-under-test marker: dispatch is proven only when the
    # real model actually called the tool; approval, only when the run
    # ended paused. An unexercised row is NOT a green row.
    if approval:
        row["exercised"] = result.outcome == "paused"
    else:
        row["exercised"] = bool(executor.calls)
    return row


async def main():
    env = dict(os.environ)
    env.setdefault("OPEA_SSL_SKIP_VERIFY", "1")
    config = NoAgentConfig.load(env).model_config()
    transport = HttpxTransport(config.tls_verify)
    client = VllmModelClient(config, transport)
    identity = await client.model_identity()
    print(f"endpoint: {config.generation_endpoint} | model: {identity[1]} (source={identity[0]})")

    runtimes = (AgentLoop(), pydantic_ai_driver.PydanticAiLoop(), deep_agents_driver.DeepAgentsLoop())
    scenarios = (("dispatch", {}), ("approval", {"approval": True}))
    results = {}
    for runtime in runtimes:
        for scenario_name, kwargs in scenarios:
            label = f"{runtime.runtime_id}:{scenario_name}"
            print(f"--- {label} ...", flush=True)
            try:
                results[label] = await _run_scenario(runtime, client, **kwargs)
            except Exception as exc:  # the matrix reports, it does not crash
                results[label] = {"outcome": "EXCEPTION", "error": f"{type(exc).__name__}: {exc}"}

    for scenario_name, _kwargs in scenarios:
        print(f"\n=== venue matrix — {scenario_name} (echo tool against the real endpoint) ===")
        for runtime in runtimes:
            label = f"{runtime.runtime_id}:{scenario_name}"
            print(f"{label}: {json.dumps(results[label], ensure_ascii=False)}")
    unexercised = [label for label, row in results.items() if not row.get("exercised", False)]
    if unexercised:
        print("\nNOT-EXERCISED rows (do not cite as green for the behavior under test):", unexercised)


if __name__ == "__main__":
    asyncio.run(main())
