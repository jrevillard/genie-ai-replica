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

## Measured API facts, round 2 (the dataclasses)

- `RequestUsage` fields: input_tokens / output_tokens (+ cache/audio
  variants) — the adapter maps ModelTurn.prompt_tokens/completion_tokens
  onto these when building ModelResponse.usage.
- `ToolDefinition` carries name / parameters_json_schema / description —
  the core's OpenAI function-tool dict maps directly
  ({"type":"function","function":{...}} → name/description/parameters).
- `DeferredToolRequests` fields: calls, approvals — deferred tools make
  `agent.run` return requests; results go back via `DeferredToolResults`.
- `ModelRequestParameters` is a dataclass (tool_defs, declared_function_tools,
  output_mode...) — the adapter converts its tool_defs into the core's
  OpenAI shape for the bounded client inside Model.request.
- Terminal reuse: `AgentLoop._answered/_paused/_terminal/_failed` are
  stateless instance methods — the adapter SUBCLASSES AgentLoop and reuses
  them verbatim (the pause shape, the answered shape, the evidence counter
  stay one code path). Only the model-call machinery is pydantic-ai's.

## Adapter sketch (spike/s7/pydantic_ai_driver.py, next session)

class PydanticAiLoop(AgentLoop):
    runtime_id = "pydantic-ai"
    delivers_declared_output = False

    async def run(self, inputs):
        # One pydantic-ai Agent per RUN (the inputs are per-run) — no
        # shared agent state between runs (the port's statelessness rule).
        # The reference while-loop collapses into agent.run + the deferred
        # round-trips; the budget gates (begin_step/check_tokens/
        # take_model_call) run INSIDE the Model.request wrapper —
        # pydantic-ai cannot reach the model except through it.

class _CoreModel(Model):
    # request(): pydantic-ai ModelMessage list → core OpenAI-shape
    # messages → run_cancellable(token, model.complete(messages, tools))
    # → ModelTurn → ModelResponse(parts=[Text|ToolCall...], usage=RequestUsage).

The deferred round-trip per tool batch: the agent's deferred calls map to
ToolCallRequest(name, arguments, call_id) → dispatch_measured → results
into DeferredToolResults; ApprovalRequired mid-batch → abandon the
pydantic-ai run, return self._paused(...) (the reference builder).

## Status (2026-12-02, session 1)

The adapter EXISTS and the smoke is green (3/3) over the real core machinery
(scripted model double, real registry/dispatcher/monitor/token):

- answered path: pydantic-ai's final text → the loop's `_answered` builder;
- tool path: every call external → `dispatch_measured` → the executor ran,
  the budget counted the tool call, and the recorded evidence bytes equal
  the tool message the model received (the loop's ONE-serialization
  invariant);
- pause path: `ApprovalRequired` → `_paused` (the reference record:
  pending_calls + PauseTrigger), token cancelled.

Fixtures/learnings for the next session:
- `Agent(output_type=[str, DeferredToolRequests])` is REQUIRED (else the
  run errors on its own deferral);
- `ModelRequestParameters.tool_defs` is a DICT (name → ToolDefinition);
- `_to_core_message` must FLATTEN (one OpenAI tool message per ToolReturnPart);
- the scripted double records on `.requests` (the BOUNDED wrapper carries
  no `.requests`);
- `PYDANTIC_AI_NO_BANNER=1` silences the banner in tests;
- usage warning is benign (the scripted double serves no token counts —
  the degrades-to-lower-bound warning is the core's honest behavior).

REMAINING checklist rows: 7 (the wire contract — run test_runtime_contract's
guarantees with `runtime=PydanticAiLoop()` through the LoopRunner's
plug-in point), 8 (the venue tool-calling matrix), 9 (the image deltas),
the mutation gates on the smoke assertions, the simplify/test-audit round.

## Status (2026-12-02, session 2) — the wire gate is GREEN

`spike/s7/test_pydantic_ai_wire_contract.py`: the pydantic-ai runtime and
the custom loop, over the SAME scripted multihop turns through the SAME
governed wiring (search → read → answer, the verification pipeline, the
authorized-repos gate), produce the IDENTICAL event stream and the same
final text. The BFF frames are the events' projections — equal events =
equal wire. Checklist row 7: PROVEN offline.

Fixture learnings: the governed wiring needs a canned READ result (a None
read crashes in the port's provenance dump — the fixture's
`canned_read_result()`), and `authorized_repos` rides `_governed_loop`,
not the port.

REMAINING: rows 8 (venue tool-calling matrix) + 9 (image deltas), the
mutation gates on the spike tests, the simplify/test-audit round, then
the deep-agents adapter on the same rails.

## Status addendum (session 2, cont.) — the gate strengthened + mutations

- The wire gate now asserts MESSAGE-SHAPE equality too (role sequences +
  tool-call envelopes off the scripted double's recorded requests) — the
  event stream alone could not see a prompt-shape mutation.
- The instructions plumbing measured: pydantic-ai carries agent
  instructions in `ModelRequestParameters.instruction_parts`, NOT in the
  message list — the wrapper injects them as the core's system messages.
- Mutations killed live: the instruction injection (the wire gate diverges
  on the role sequence), `take_model_call` (the smoke's monitor count).
- Image delta MEASURED for pydantic-ai (isolated venvs): base
  httpx+pydantic = 11 MB; + pydantic-ai-slim = 29 MB → **~18 MB** — a
  base-image candidate confirmed (row 9's pydantic-ai half).
- 5/5 spike tests green (smoke 3 + wire 2).

REMAINING: row 8 (the venue tool-calling matrix), row 9's deep-agents
half (the extra + boot-refusal weight), the simplify/test-audit round on
the spike diff, then the deep-agents adapter.

## Status addendum (session 2, fin) — the audit round applied

The simplify/test-audit round ran on the spike diff; ALL findings applied:

- 3 BUGS (probe-confirmed, invisible to the pre-audit tests): the question
  dropped whenever turns were non-empty (the wire gate ran turns=());
  tool-call turns dropping the drafted text; empty final text crashing out
  of the port instead of the honest ERROR record. Each now carries its
  own pin (the turns+question shape, the text-beside-calls envelope, the
  empty-output ERROR through the boundary guard).
- Simplify: the span counters copy dropped (the loop's static helper
  called directly), the unreachable tracing fallback dropped, direct
  attribute access on the pinned pydantic-ai dataclasses, the smoke's
  imports hoisted.
- Test-audit: the wire gate compares EVENT PAYLOADS (kinds alone let a
  payload mutation through green), roles() carries arguments-json and
  content, the cancellation pin names asyncio.CancelledError, budget
  parity and cancellation parity tests added (both runtimes, outcomes
  compared).
- Mutation gates: `take_model_call` and the instruction injection were
  already gated; the budget-parity scenario now gates the budget family.
  HONEST RESIDUAL: `raise_if_cancelled`/`begin_step`/`check_tokens` are
  the belt-and-suspenders pair of behaviors the parity tests pin — killing
  ONE call survives because its twin carries the behavior (verified
  manually). `record_usage` and the span counters need a usage-serving
  model double / a spans-capturing tracer = the VENUE round's fixtures.
- 10/10 spike tests green.

## Status addendum (session 3) — row 8 GREEN, the venue matrix

The venue matrix (`venue_matrix.py`) ran against the deployment's real
vLLM endpoint (granite-4.1-8b, 65536 window, the GPU node's `/llm`
route) — no stack resource repointed, nothing but the matrix's own model
calls. Two scenarios × three runtimes:

- **dispatch**: every runtime `answered` with the SAME shape — 2 model
  calls, 1 real tool call relaying the exact probe phrase through the
  declared schema, 1 `tool_call_finished` event. The adapters'
  schema/message translations hold against a model that tool-calls,
  re-prompts and tokenizes on its own.
- **approval**: every runtime `paused` on the registry's approval fact —
  the executor never ran, no events emitted, the paused record names
  `echo`, 1 model call. The pre-execution pause (reference dispatch
  interception; deep-agents `interrupt_on`) is identical in real
  conditions.
- The usage-serving side effect: `record_usage` consumed the endpoint's
  real token counts across all runs without a warning — the offline
  residual's usage leg exercised by the venue run itself.

Checklist state: rows 1-8 GREEN (row 9's both halves measured + adapters
delivered). The spike's remaining open item is only the acceptance E2E
(the demo-seed corpus + operator-piloted session) — the migration-level
item, not a spike gap.
