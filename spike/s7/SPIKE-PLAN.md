# S7 — the harness-swap spike (pydantic-ai first, then LangChain Deep Agents)

Status: in progress. Branch `spike/s7-pydantic-ai` (spike code lives here,
NOT merged; the report + the in-tree landing notes are what merge).

## The question (the operator's exit extension)

Can the deployment switch harness BY CONFIGURATION — and what does each
candidate harness cost against the port?

## Measured API facts (2026-12-02, pydantic-ai 2.78.0)

- `pydantic_ai.models.Model.request(self, messages: list[ModelMessage],
  model_settings, model_request_parameters) -> ModelResponse` — THE
  insertion point: the adapter implements this protocol over the core's
  `BoundedModelClient` (the bounded client stays the only model path; the
  output bound stays structural).
- Deferred tools exist (`pydantic_ai.tools.DeferredToolRequests/Results`):
  all core tools register as deferred → pydantic-ai never executes them;
  the adapter maps each deferred call to the core's `dispatch_measured`
  and feeds `DeferredToolResults`. The pause: when the dispatcher raises
  `ApprovalRequired`, the adapter abandons the pydantic-ai run and returns
  the core's paused outcome with the `PauseTrigger` — the same shape the
  reference loop (agent/loop.py) produces.
- `Agent.iter` gives the graph loop; usage counters ride
  `result.usage()` — the adapter must NOT let pydantic-ai count for the
  budget (the core's monitor is the single counter home); usage numbers
  flow one way: ModelTurn tokens → monitor.record_usage (the loop's
  existing path), pydantic-ai's own usage tally is ignored.

## The adapter's contract checklist (each = a spike-report row)

1. Model: bounded client in, ModelResponse out; token bound respected
   (structural — the wrapper owns it).
2. Tools: deferred registration from the core's OpenAI function-tool
   definitions; dispatch through `dispatch_measured` ONLY.
3. Pause: ApprovalRequired → paused outcome + PauseTrigger (arguments AS
   WRITTEN), no further dispatch.
4. Cancellation: the token cancels the model call (run_cancellable) —
   CancelledError propagates untouched.
5. Budget: begin_step/check_tokens/take_model_call per iteration; usage
   recorded per turn; budget_exhausted outcome.
6. Spans: agent.model_call per dispatched call, counters only (no text).
7. Wire contract: byte-identical BFF stream with the custom loop on the
   scripted harness (the S1 gate re-run with AGENT_RUNTIME_ID=pydantic-ai).
8. Tool-calling matrix on the venue's vLLM (the D03 axis).
9. Image delta: pydantic-ai measured (base-image candidate); deep-agents
   measured (optional-extra candidate + boot refusal naming the extra).

## Landing path (what merges)

- IN TREE (this branch): `agent/runtimes.py` + AGENT_RUNTIME_ID (merged:
  !1210) — the selection surface, fail-closed at boot.
- IN TREE (after the spike proves it): the registry entry + the adapter
  module + the wire-gate run — ONLY with the checklist green.
- SPIKE-ONLY (never merged): the adapter under `spike/s7/`, the matrix
  run logs, the deep-agents probe.
