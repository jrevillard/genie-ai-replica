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
from agent.budget import RunBudgetMonitor  # noqa: E402
from agent.loop import AgentLoop  # noqa: E402
from agent.cancellation import CancellationToken  # noqa: E402
from agent.dispatcher import ToolDispatcher  # noqa: E402
from agent.events import EventEmitter  # noqa: E402
from agent.registry import ToolDefinition, ToolRegistry  # noqa: E402
from agent.runtime import BoundedModelClient, RunInputs  # noqa: E402
from capabilities.adapters.httpx import HttpxTransport  # noqa: E402
from capabilities.adapters.vllm import VllmModelClient  # noqa: E402
from conftest import run_budget  # noqa: E402
from noagent.config import NoAgentConfig  # noqa: E402

INSTRUCTION = (
    "You answer questions about the corpus. When a tool is offered and the "
    "question needs it, call the tool ONCE, then answer from its result. "
    "Answer in English, in one short sentence."
)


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


async def _build(model_client, executor, emitter_sink, *, approval=False, question=None):
    monitor = RunBudgetMonitor(budget=run_budget())
    token = CancellationToken()
    emitter = EventEmitter(run_id="venue", sink=emitter_sink)
    registry = _registry(executor, approval=approval)
    inputs = RunInputs(
        question=question or "Please echo the phrase: THE-VENUE-PROBE-42",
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


async def _run_scenario(runtime_id, model_client, *, approval=False):
    executor = _EchoExecutor()
    sink: list = []
    inputs, monitor, _token = await _build(model_client, executor, sink.append, approval=approval)
    if runtime_id == "custom-minimal-loop":
        runtime = AgentLoop()
    elif runtime_id == "pydantic-ai":
        runtime = pydantic_ai_driver.PydanticAiLoop()
    else:
        runtime = deep_agents_driver.DeepAgentsLoop()
    result = await runtime.run(inputs)
    kinds = [kind for kind, _payload in _events(sink)]
    row = {
        "outcome": result.outcome,
        "final": (result.final_text or "")[:120],
        "executor_calls": executor.calls,
        "model_calls": monitor.model_calls,
        "tool_events": kinds.count("tool_call_finished"),
        "error": getattr(result, "error_message", None),
    }
    if result.outcome == "paused":
        row["paused"] = getattr(result.paused, "name", None)
    return row


async def main():
    env = dict(os.environ)
    env.setdefault("OPEA_SSL_SKIP_VERIFY", "1")
    config = NoAgentConfig.load(env).model_config()
    transport = HttpxTransport(config.tls_verify)
    client = VllmModelClient(config, transport)
    identity = await client.model_identity()
    print(f"endpoint: {config.generation_endpoint} | model: {identity[1]} (source={identity[0]})")

    runtimes = ("custom-minimal-loop", "pydantic-ai", "deep-agents")
    results = {}
    approvals = {}
    for runtime_id in runtimes:
        print(f"--- {runtime_id} ...", flush=True)
        try:
            results[runtime_id] = await _run_scenario(runtime_id, client)
        except Exception as exc:  # the matrix reports, it does not crash
            results[runtime_id] = {"outcome": "EXCEPTION", "error": f"{type(exc).__name__}: {exc}"}
        try:
            approvals[runtime_id] = await _run_scenario(runtime_id, client, approval=True)
        except Exception as exc:
            approvals[runtime_id] = {"outcome": "EXCEPTION", "error": f"{type(exc).__name__}: {exc}"}

    print("\n=== venue matrix — dispatch (echo tool against the real endpoint) ===")
    for runtime_id, row in results.items():
        print(f"{runtime_id}: {json.dumps(row, ensure_ascii=False)}")
    print("\n=== venue matrix — approval (the registry's approval fact) ===")
    for runtime_id, row in approvals.items():
        print(f"{runtime_id}: {json.dumps(row, ensure_ascii=False)}")


if __name__ == "__main__":
    asyncio.run(main())
