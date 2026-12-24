# Agent budget & deadline pairs (story 2.3 — consumed by V08)

How the two budget owners split one request's lifetime, which knobs carry
the numbers, and the timeout/deadline pair the V08 rollback rehearsal
(Epic 3, story 3.3) validates. Story 2.3 delivers the contract and the
counting surface; the BFF-side timeout configuration itself lands with the
agent-leg HTTP client (story 2.4) under the `AGENT_UPSTREAM_TIMEOUT_MS`
name specified here.

## Two-level budget ownership (AD-6)

One client request has exactly two budget owners:

| Owner | Owns | Communicated by |
|---|---|---|
| **The BFF** | the true END-TO-END request deadline — agent phase + translation + finalization. The only component alive for the whole lifecycle. | computes the agent-phase sub-budget and sends it with the request |
| **The agent orchestrator** | the AGENT-PHASE sub-budget: step cap, wall clock, token budget, model/tool call counts, evidence volume. | enforces it server-side, fail-closed |

The agent-phase wall clock is the deadline the request COMMUNICATES,
capped by the deployment's configured ceiling — never wider than
configured:

```
effective_wall_clock = min(AGENT_RUN_MAX_WALL_CLOCK_SECONDS, deadline_ms / 1000)
```

`deadline_ms` is a REMAINING duration in milliseconds (clock-skew-free —
no absolute timestamps cross the wire). It is required on every run
request; an absent or non-positive value is a `422`, never a default.

The BFF derives `deadline_ms` from its end-to-end deadline minus the
reserves translation and finalization will need — that derivation is what
the pair below formalizes.

## The knob table

All agent-side budget knobs are REQUIRED configuration, read fail-closed
at the run surface: a missing, empty or non-positive knob is answered
`503` naming every knob that failed — no run starts unbounded, and no
numeric default exists anywhere in the enforcement path. The knobs are
WHOLE numbers: the run surface's readers parse them as integers (a
decimal spelling is refused outright, and the backend's translation
allowances would be truncated by their reader), so the chart refuses one
at render, by name, rather than letting a budget change silently.

### Agent-side (the run surface, `components/agent-service`)

| Knob | Meaning |
|---|---|
| `AGENT_RUN_MAX_STEPS` | loop iterations (one iteration = one model call plus its tool dispatches) |
| `AGENT_RUN_MAX_MODEL_CALLS` | model dispatches — the FLEET budget: loop calls and auxiliary calls (judge, classification, preparation translation) spend the same budget, aux tallied separately |
| `AGENT_RUN_MAX_TOOL_CALLS` | tool dispatches (bounded independently, so a tool-heavy step cannot hide behind the step cap) |
| `AGENT_RUN_MAX_TOTAL_TOKENS` | served token usage (prompt + completion as the endpoint reports; never a local estimate) |
| `AGENT_RUN_MAX_EVIDENCE_BYTES` | executed tool-result bytes (each result already truncated by `AGENT_TOOL_MAX_RESULT_BYTES`) |
| `AGENT_RUN_MAX_WALL_CLOCK_SECONDS` | the deployment ceiling on every run's wall clock (the `min()` above) |
| `AGENT_TOOL_TIMEOUT_MS` | per-tool-operation deadline (the port's `OperationBudget.timeout_ms`) |
| `AGENT_TOOL_MAX_RESULTS` | per-operation result count (the port's `OperationBudget.max_results`) |
| `AGENT_TOOL_MAX_RESULT_BYTES` | per-operation result size, truncate-and-flag (the port's `OperationBudget.max_result_bytes`) |
| `AGENT_RUN_SYSTEM_PROMPT` | optional two-tier prompt override; empty = the governed default |
| `AGENT_LANE_SLOTS`, `AGENT_LANE_HEARTBEAT_MS`, `AGENT_LANE_LEASE_FRESH_MS` | the admission lane: the GLOBAL slot count, and the lease heartbeat pair — how often a run renews its claim, and how long an unrenewed claim stays unstealable (declared by the deployment — compose, the `env` template, ansible; on Kubernetes the chart values `agent.laneSlots` / `agent.laneHeartbeatMs` / `agent.laneLeaseFreshMs`; shared by every request mode) |

Everything counts on the enforcing side: retries, tool calls and
auxiliary model calls all claim the same monitor, and a refused dispatch
increments nothing. Enforcement is check-then-count: the NEXT dispatch is
refused at the boundary, the call itself rides `max_tokens` = the
remaining token allowance (omitted when the endpoint discards usage —
logged once, never guessed), and a run that hits a budget ends honestly
(`run_error` with `budget_exhausted`, no fabricated answer) with its
partial usage record intact.

One lower-bound caveat: the preparation translation's served tokens are
not reportable through the agent seam (the preparation module returns
text only), so the usage record's token totals are a LOWER bound of true
spend; the residual translation plan's bound accounts recorded spend only.

### BFF-side (specified here for story 2.4)

| Knob (name reserved for 2.4) | Meaning |
|---|---|
| `AGENT_UPSTREAM_TIMEOUT_MS` | the BFF's upstream timeout on the agent leg. **Pair rule: `AGENT_UPSTREAM_TIMEOUT_MS >= deadline_ms + translation reserve + finalization reserve` (see the derivation).** |
| `AGENT_VERDICT_JUDGE_TIMEOUT_MS` (story 2.6) | the grounding judge's hard bound — the one finalize-time call that can extend the agent phase past its wall clock, by at most its own timeout |
| `AGENT_TRANSLATION_MAX_TOKENS` | the translation leg's token allowance: `{maxTokens}` the translation plans against after the run's usage record (story 2.10; REQUIRED, fail-closed — the CODE guesses no number). The allowance is the TURN's budget: the run's own usage is spent from it, so it covers the run's cap AND the translation's pass |
| `AGENT_TRANSLATION_MAX_CALLS` | the translation leg's call allowance: `{maxCalls}` — the number of vLLM calls the leg may spend after the run (story 2.10; REQUIRED, fail-closed — the CODE guesses no number). Same shape: the run's calls are spent from it — and the run's CHARGED calls are more than its fleet tally (see *Sizing the two knobs*) |

**Landed (story 2.4).** `AGENT_UPSTREAM_TIMEOUT_MS` ships with a `3600000`
default (1 h; the legacy chatqna stream timeout `CHATQNA_STREAM_TIMEOUT`
templates at `300000` — 5 min — the two are independent knobs), passed
through to the backend in `docker-compose.yaml` and documented in the `env`
template. The BFF derives the run's deadline as

```
deadline_ms = AGENT_UPSTREAM_TIMEOUT_MS − TRANSLATION_RESERVE_MS − FINALIZATION_MARGIN_MS   (floor 1000 ms)
```

with the reserves as named module constants beside the derivation in
`components/gov-chat-backend/services/agent-run-contract.js` (the shared
agent-run vocabulary module; story 2.4b moved the derivation there so the
streaming frame writer and the non-streaming JSON consumer read ONE home):

`TRANSLATION_RESERVE_MS = 30000` (the GPU translator's own hard timeout in
`gpu-translate-backend.js`) and `FINALIZATION_MARGIN_MS = 5000` (metadata
persistence + frame write + SSE teardown on the streaming path; on the
non-streaming JSON path the same margin covers metadata persistence + JSON
response assembly — no SSE teardown there). The pair rule holds whenever the
timeout exceeds the reserves; a configured timeout at or below the reserves
plus the floor (≤ 36000 ms on the shipped numbers) cannot — the resolution
absorbs it (one warning names `AGENT_UPSTREAM_TIMEOUT_MS`, the 3600000
default applies to EVERY consumer of the pair: the deadline derivation, the
wire-level timeout of the leg, and the stream's wall-clock bound) instead of
shipping a deadline one thing paces against and another aborts ahead of —
the BFF-attributed abort. The judge-overrun ceiling
(`AGENT_VERDICT_JUDGE_TIMEOUT_MS`) is NOT part of the derivation yet: the
run surface bounds its own wall clock and answers honestly, so a long run
surfaces as the agent's own `budget_exhausted`/`run_error`, never as a BFF
timeout. Story 2.10 revisits the reserves when the translation-leg
allowances land. Story 2.4b: the non-streaming JSON path consumes the SAME
derivation — `resolveUpstreamTimeoutMs`/`deriveDeadlineMs` serve both query
entries from the one home, so the pair cannot drift between them.

## The timeout/deadline pair — the V08 derivation

```
BFF end-to-end budget = deadline_ms            (agent phase)
                      + translation reserve    (the residual the translator plans within)
                      + finalization margin    (metadata persistence, frame write, SSE teardown)
                      + judge overrun ceiling  (story 2.6: the grounding judge is wall-clock-checked
                                                BEFORE it starts, but the call itself is bounded by
                                                AGENT_VERDICT_JUDGE_TIMEOUT_MS — the agent phase can
                                                overrun deadline_ms by at most that timeout)

AGENT_UPSTREAM_TIMEOUT_MS >= deadline_ms + translation reserve + finalization margin
                              + AGENT_VERDICT_JUDGE_TIMEOUT_MS
```

Why the `>=` matters: the agent service enforces its own wall clock and
ends the run honestly when it trips, so a timeout that fires BEFORE the
agent-phase deadline turns a bounded run into a BFF-attributed abort —
the misattribution CM-3 forbids and V08 (Epic 3, story 3.3) validates.
The BFF computes `deadline_ms` as its end-to-end budget minus the two
reserves, so the pair holds by construction when the timeout is set from
the same numbers. A long agent run must surface as the agent's own honest
`budget_exhausted`/`run_error`, never as a BFF timeout.

## One store, one pool, the 429

The admission bound is the slot pool in the agent's OWN ArangoDB store
(ADR-017 D7, issue #2406): `AGENT_LANE_SLOTS` slot docs in the
`agentLaneSlots` collection, one pool shared by EVERY replica. A run
claims a slot by conditional write (its own, or one past its freshness
window — lazy reclaim, no reaper), renews it on a heartbeat
(`AGENT_LANE_HEARTBEAT_MS`) keyed on the owner token (replica id + claim
nonce), and release removes the claim by owner at run end. A renewal
matching nothing means the lease was lost (stolen or expired-past-claim)
and the run aborts through its own cancellation path — never continuing
on a slot another replica owns. A run whose renewal cannot reach the
store retries: nobody can steal while the store cannot answer either
side. The chart serves the fixed TWO-replica posture (ADR-018 R1) behind
a PodDisruptionBudget, with a 90-second stop grace so a rollout lets the
current turn finish.

Saturation behavior: when every slot is held, `POST /v1/runs` answers
**`429`** (JSON `{"error": "admission_refused", ...}`, `Retry-After: 1`)
BEFORE any stream byte or stage runs. Refusal, never queueing — the
slots turn over with the runs they bound, and the honest signal is "busy
now". A caller retries on the `Retry-After` hint. The bound is GLOBAL:
replicas share it and do not multiply it.

**Sizing the lane.** The pool is sized by the deployment: the knobs are
declared in every deployment channel, so an operator sizes the lane where
the lane is configured (`AGENT_LANE_SLOTS` the GLOBAL slot count;
per-replica fairness is `laneSlots / replicas`, and every replica can
carry the whole bound alone — HPA is deferred). Values below `1` are
clamped up to `1` by the code — `AGENT_LANE_SLOTS=0` does NOT take the
lane offline; a deployment that wants no runs scales the agent-service
itself (drop the `agent` profile / set the replicas gate to `0`).

Two rules follow, and both are measured:

- **The concurrent workers stay strictly below the slot count.** The pool
  is shared by every request mode, so a worker fleet sized AT the slot
  count leaves the other modes no slot to take: the W3/W2 campaign's first
  loaded phase ran 4 workers against a 4-slot lane and starved the legacy
  measurement 72/72 before any stage ran (the same venue's 2-worker
  measurement against the same 4 slots passed; recorded in
  `docs/baselines/s4-exit-checklist.md`).
- **The shipped default admits one run at a time.** `AGENT_LANE_SLOTS`
  defaults to `1` — the code's own default, so the deployment declares
  what the service does today. A deployment that runs concurrent workers
  raises the count and keeps the workers strictly below it.

## The usage record — the shared counters

The run surface's terminal stream frame carries the run's shared
counters, the state translation budgets against:

```json
{
  "usage_record": {
    "run_id": "...", "outcome": "answered | error | budget_exhausted",
    "steps": 3, "model_calls": 3, "aux_model_calls": 0, "tool_calls": 2,
    "evidence_bytes": 1234, "prompt_tokens": 90, "completion_tokens": 30,
    "wall_clock_seconds": 4.2, "error": null
  }
}
```

`error` is null on a normally-terminated run and carries the truncated
failure message on an errored one (including `budget_exhausted`, where it
names the dimension that stopped the run).

A cancelled run emits NO terminal event and NO usage record — the partial
counts ride the service's evidence log line instead (cancellation is the
loop's existing contract). The BFF's residual contract
(`components/gov-chat-backend/services/agent-residual-budget.js`) plans
`translate` within the remaining token/call allowance when the record is
available, and `skip` with the recorded status when it is not — the
English answer stays, the allowance is never exceeded. Story 2.10 wires
the consumption; story 2.4 the stream.

## The translation leg's contract (story 2.10)

The leg (`components/gov-chat-backend/services/translation/agentic-translation-leg.js`)
consumes the residual contract on the agentic path:

- **GPU-only, routing-keyed.** The leg is constructed with the routing
  decision as an explicit input and serves only the agentic one, always
  against the vLLM GPU backend — never the CPU model, never the overlay's
  translation image, never a probe fallback. A GPU that is unconfigured or
  fails at request time is a skip with the recorded reason
  (`gpu_not_configured` / `gpu_init_failed` in the accounting's
  `configError`): the English answer stays.
- **Fail-closed knobs.** `AGENT_TRANSLATION_MAX_TOKENS` and
  `AGENT_TRANSLATION_MAX_CALLS` are REQUIRED. A missing or unusable knob
  means translation cannot be bounded: skip, the knob named in an ERROR log
  and in the accounting (`configError`). No numeric default in the CODE —
  the reader guesses nothing. The DEPLOYMENT surfaces (Compose, the chart,
  Ansible) ship a reference allowance since #3127 Phase 1, because the
  agentic path is the default answering path and a deployment that sizes
  nothing must still answer.
- **Residual discipline.** No call starts beyond the remaining deadline
  (per-call `timeoutMs` = the time left at call start); `max_tokens` rides
  the request at the remaining allowance; the caller's `AbortSignal`
  destroys the downstream call and records `cancelled`, with no retry.
  Mid-pass budget stops are failed requests (timeout-classified), never
  skips — something was attempted.
- **Usage returned or estimated.** The vLLM-served counts are returned
  verbatim; an endpoint that discards them gets the chars/4 estimate —
  an APPROXIMATION of the work that was done (dense-token scripts
  under-count it), so what holds the allowance on the estimated path is
  the per-request `max_tokens` bound, not the estimate. The estimate
  never widens a bound, and the run's own usage is never estimated up to
  the allowance (`usage_unavailable` skips). `estimated: true` means at
  least one call of the pass was estimated: mixed served/estimated totals
  are flagged, not broken down.
- **Sizing the two knobs.** The allowance is the TURN's budget: the
  residual contract subtracts the run's terminal usage record from it, so
  it must cover the run's own spend AND the translation's pass.
  `AGENT_TRANSLATION_MAX_TOKENS` ≈ the run's token cap + one full-answer
  translation of the longest expected answer (prompt + translated text
  per core call, summed over the pass's cores, plus margin);
  `AGENT_TRANSLATION_MAX_CALLS` ≈ the run's CHARGED calls + that pass's
  core count (one model call per text-leaf core, one pass per unit in
  streaming mode) — sized from a measured long answer, never guessed by
  the code. The run's CHARGED calls are not its fleet tally: the residual
  contract charges `model_calls + aux_model_calls`, and the run's fleet
  tally counts its auxiliary calls (the grounding judge, the preparation
  translation) in BOTH counters — so a run that spends its whole fleet
  cap is charged for it twice over (12 + 12 = 24 against a 12-call fleet
  budget). The tokens are counted once, so the token side needs no such
  term. An allowance below the run's own spend leaves the
  translation nothing to spend: the leg skips (`token_allowance_spent`
  / `call_allowance_spent`) and the answer silently stays English. The
  shipped reference is exactly that sum: 40000 tokens (the run cap 30000
  plus the pass 10000) and 34 calls (the run's charged 24 plus the pass's
  10).
- **Skip is not failure.** The four frozen `SKIP_STATUSES` are the recorded
  skip reasons; `done.translationFailed` stays false on a skip and true
  only for attempted-and-failed translations. The V05
  `query_translation_status` vocabulary is reused verbatim, never extended.
  The accounting block (backend, decision, status, outcome,
  queryTranslationStatus, usage with its estimate flag, configError, mode)
  is the shape story 2.4 persists into the `queries` metadata execution
  record.

## The execution-version record and the honest outcome (story 2.11)

Every admitted run is attributable — including the ones whose final frame
never arrives (AD-11, FR-17). Two writes onto the existing `queries` doc's
`metadata.agent_run` block (AD-12: no new stores, no new shapes):

1. **AT START.** Agent-service builds the execution-version record at run
   assembly and carries it on the `run_started` seam event's payload as
   `execution_versions`; the BFF persists
   `metadata.agent_run = {run_id, execution_versions, started_at}`
   immediately (`query-service.js persistAgentRunStart`). The record:

   ```json
   {
     "implementation": {"version": "0.1.0"},
     "model": {"id": "<resolved-or-configured>", "source": "override|discovered|unresolved"},
     "prompt": {"version": "prod-1|override", "sha256": "<12 hex of the effective prompt>"},
     "configuration": {"sha256": "<12 hex over canonical JSON>", "values": {"<resolved knobs>"}}
   }
   ```

   Ids and fingerprints only — never credentials, never a prompt body (the
   hash is the identity), never question/answer text. A model id that
   cannot be resolved at assembly degrades to `source: "unresolved"` with a
   truncated note; the run proceeds.

2. **AT END — exactly one honest outcome**, in
   `metadata.agent_run.outcome` (+ `finished_at`):

   | Outcome | Written by | Fact |
   |---|---|---|
   | `answered` | the success finalize | the agent terminal |
   | `error` / `budget_exhausted` | the seam `run_error` path | the agent's own verdict, verbatim the usage record's outcome |
   | `cancelled` | the client-disconnect path | the client went away mid-run |
   | `timed_out` | the BFF deadline abort | the BFF-attributed wall-clock bound fired |
   | `interrupted` | the upstream error/close path | the stream died before the final metadata |

   The first outcome fact wins (a deadline fire's `timed_out` is never
   overwritten by the stream teardown it caused). `isAnswered` never flips
   true outside the success finalize; the start write is never clobbered —
   a finalize that never arrives leaves versions + outcome intact, which IS
   the cancelled-run guarantee. `answer_interrupted` keeps its ADR
   agentic-003 semantics; `outcome` is strictly additive alongside it.

**Observability.** The compose↔source pair (`ENABLE_OBSERVABILITY`,
`OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_SERVICE_NAME=agent-service` — the
backend block's convention) turns on the OTel SDK; the run path emits
`agent.run` (parent) with `agent.model_call` / `agent.tool_call` /
`agent.verify_finalize` / `agent.grounding_judge` children (attributes are
counters/ids only), and the outbound httpx (model endpoint, TEI) and
requests (doc-repo, okf-server) hops are instrumented for W3C traceparent
propagation behind the same gate. Container logs reach VictoriaLogs through
the existing fluentd anchor. `service-health` and the RAG trace waterfall
discover agent-service by the `service_name` label from the http-server
duration series the FastAPI instrumentation already emits — no dashboard
edit. The two outbound instrumentation pins
(`opentelemetry-instrumentation-httpx`, `opentelemetry-instrumentation-requests`)
carry their licence/defaults audit in
`docs/dependencies/agent-service-dependency-evidence.json` like every other
pin.
