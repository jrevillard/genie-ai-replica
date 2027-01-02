# The agentic wire contract — the BFF ↔ agent-service seam

**Status:** FROZEN. Every byte of this contract is pinned by a test on the
side that owns it. A change to any of it is an operator decision, recorded
in an ADR under `docs/adr/` — never a side effect of a refactor.

**Scope:** the seam between the GENIE.AI backend (the BFF) and the
agent service. The contract is INTERNAL to the deployment: the client
speaks the BFF's frames, never the seam's.

**Read also:** `docs/superpowers/specs/2026-11-25-agentic-iteration-2-architecture-design.md`
§6 (the design of this contract), ADR-005 (the vocabulary is closed and
seam-owned), ADR agentic-006 (the client frames are additive and versioned).

---

## 1. The run request

`POST /v1/runs` — the agent service's only run entry point
(`components/agent-service/app.py`).

```json
{
  "question": "How are complaints handled?",
  "deadline_ms": 5000,
  "context": { "requested_graph_names": ["GRAPH"], "requested_repos": [] },
  "bearer": "…",
  "language": "fr",
  "turns": [
    { "role": "user", "content": "what is the policy?" },
    { "role": "assistant", "content": "it is in the handbook." }
  ]
}
```

| Field | Required | Meaning |
|---|---|---|
| `question` | yes | the question; non-empty text |
| `deadline_ms` | yes | the agent phase's REMAINING budget, in milliseconds — a duration, not a deadline; the deployment's ceiling caps it |
| `context` | yes | the scope REQUEST, assembled server-side by the BFF — never by the model (`capabilities/contract.py`, `RequestedScope`). It carries NO identity (#2502, ADR agentic-018 P9/T12) — a body that carries `context.user_id` is refused as an unknown field. It grants NOTHING: the agent derives the caller's own scope at its ingress (ADR agentic-017 D9) and intersects it with this request; a request naming a graph outside the derived scope narrows to an empty intersection and the run is refused (403), and a request naming NO corpus is refused too (503 `scope_unavailable` — nothing was asked for that the caller may read, and a scope request that names nothing is never a wider one; over a caller who holds no scope at all the answer is the 403 row instead) |
| `bearer` | no | the caller's bearer, forwarded only to the services that validate their own callers. The caller's IDENTITY is derived once at the ingress from the validated claims — the `iss#sub` composite the backend stores — and the run carries it outside the body's context; the memory scope, the pause binding and the resumed run's record all read the derived identity |
| `language` | no | the UI locale the answer is displayed in; the BFF's translation leg translates on the same terms as any answer |
| `turns` | no | the bounded prior dialogue (user/assistant, plain text); the service truncates keeping the MOST RECENT within `AGENT_TURNS_MAX_MESSAGES` / `AGENT_TURNS_MAX_CHARS` (defaults 8 / 12000); history tokens count against the run's token budget through the served `prompt_tokens` and the bounded client's room estimate (ADR agentic-010) |
| `plan` | no | names a pipeline to run INSTEAD of the simple run; absent = a simple run (today's behavior, byte-identical at the envelope level). Declared values: `extended_research` (plan → fan-out web search → synthesize, `pipelines/extended_research.py`). An unknown or empty name is the run's honest `run_error` terminal through the orchestrator's existing build-failure path — never a silent fallback to the simple run (ADR agentic-006 §2). The terminal usage record names the plan in `pipeline_id` (`None` for a simple run, the raw string on a build failure). The declared pipeline's step instructions are code-declared constants (ADR agentic-006: fixed pipelines first) — `AGENT_RUN_SYSTEM_PROMPT` governs the SIMPLE run only and does NOT reach a plan's steps; the run must also fit the deployment's segment budget (`AGENT_RUN_MAX_MODEL_CALLS`/`AGENT_RUN_MAX_STEPS`): a plan whose declared caps exceed the knobs fails at build naming both — raise the knobs to serve pipelines |
| `turn_id` | no | the run's turn identity (the BFF's queries doc key), carried on EVERY run request so a retried turn names one identity. The pause mint feeds it to the idempotency key's derivation, where it REPLACES the user as the turn's identity (§4.9); absent keeps the `(user_id, question)` identity. The identity is PER RUN REQUEST: a resumed segment is its own turn (the BFF's fresh doc key), never the paused doc's |
| `resume` | no | the resumed segment's body (ADR-017 D3): `{"pause_id": …, "decisions": [{"call_index": 0, "approve": true} \| {"call_index": 0, "chosen_option": "…"}]}` — the PAUSE_ID of the stored record and one decision per pending call. The continuation itself never travels: the agent loads it from its own store by the pause_id, validates against the record (the record's user binding, its minted lifetime on the agent's one clock, the pipeline that paused, the decisions' coverage and options) and consumes it atomically before the stream opens. The gate's statuses are the §1 refusal rows (404/409/410/422); a refusal consumes nothing |

The body is `extra="forbid"` (`app.py`, `RunRequestBody`): an unknown field
is a 422, never a silent ignore.

**No budget value rides the request.** The bounds are server configuration
(`AGENT_RUN_*`, `AGENT_TOOL_*`, `AGENT_VERDICT_*`); the request carries
only the deadline the caller communicated.

### The refusals — before any stream byte

| Status | Body | When |
|---|---|---|
| 429 | `{"error": "admission_refused", "message": …}` + `Retry-After: 1` | every admission-lane slot is held |
| 503 | `{"error": "budget_configuration_missing", "message": …, "missing_knobs": [...]}` | a required budget knob is missing or unusable — the refusal names EVERY knob |
| 503 | `{"error": "run_surface_unconfigured", "message": …}` | the port assembly's own fail-closed read refused (a missing doc-repo / TEI URL, or the okf-server URL on a deployment that RUNS the OKF pillar) |
| 403 | `{"error": "scope_refused", "message": …}` | the request and the derived scope do not overlap — the request names graphs outside the caller's scope (or the caller holds none): an authorization terminal, never an availability one |
| 503 | `{"error": "scope_unavailable", "message": …}` | the scope could not be derived — the authority unreachable or garbled, or the request names no corpus (the shape an unreadable deployment posture produces — unless the client's last-known-good copy still carries the deployment's own mode, ADR-017 D15: an unreadable scope is never a wider one; the mode's own scope applies again, so a `legacy` or `hybrid` deployment names its legacy corpus and an `okf_only` one names nothing) |
| 404 | `{"error": "PAUSE_NOT_FOUND", "message": …}` | the request carries a `resume` whose `pause_id` names no stored record (ADR-017 D3: never minted, or swept past its grace) |
| 409 | `{"error": "PAUSE_ALREADY_DECIDED", "message": "this pause was already decided — single use"}` | the record is consumed — the store's single-use fact, or the losing side of a racing pair of decisions |
| 410 | `{"error": "PAUSE_EXPIRED", "message": …}` | the record is past its minted lifetime, judged ONCE by the agent on its own clock |
| 503 | `{"error": "pause_store_unavailable", "message": …}` | the pause store did not answer — an outage, never a refused pause; nothing was consumed |
| 422 | `{"error": "resume_refused", "message": …}` | the request carries a `resume` whose validation refused (ADR-017 D3: the ordered refusals — an unset pause secret, an unwired store, a foreign record binding, a corrupt stored blob, a pipeline mismatch, a decision-coverage gap, an option outside the set). The stream never opens on a refused resume, and a refusal CONSUMES nothing: the pause stays decidable |

The admission claim is taken BEFORE the response starts: a saturated lane
answers 429 with no stream byte written (`app.py`, `runs`). The same holds
for every resume refusal: the claim is released by the refusal, and a
caller that repairs the request is admitted again — nothing was consumed
(a refusal never consumes; only a fully validated resume does).

**The residual stranded-pause window (accepted, bounded).** The gate
consumes the record BEFORE the stream object exists, and a pause whose
run never delivered a terminal is re-armed on three of the four no-outcome
exits: the gate's own interrupted consume, the cancelled run, and the
stream generator's teardown before any terminal. The fourth — the caller
(or its proxy) vanishing in the instant between the consume committing and
the stream's first byte, with the cancellation never reaching the
generator — has no live handler left to re-arm it. That window is the
same class as a process crash (no loop survives to re-arm); both are
BOUNDED, not covered: the record erases at the TTL
(`minted_at + lifetime_s + PAUSE_RECORD_GRACE_S`), and until then a retry
answers the honest 409. A deploy that lands while a caller has a live
paused turn minted by the previous build reads the same way — the new
agent store holds no record under the old pause's id, so the decision
answers 404 `PAUSE_NOT_FOUND` even while the old TTL had hours left;
the in-flight pauses of a deploy window die with it.

## 2. The stream — the seam envelope

`text/event-stream`. Every frame is one `data:` line:

```
data: {"run_id":"…","call_id":null,"seq":0,"kind":"run_started","payload":{…}}

data: {"usage_record":{…}}
```

The envelope is `{run_id, call_id, seq, kind, payload}` — owned by the
seam (`components/agent-service/agent/events.py`, `AgentEvent`). `seq` is
the emitter's monotonic per-run counter: a consumer that replays or
reorders events reconstructs the run's order from it, never from arrival
order. `call_id` names the tool call whose effect the event reports; the
run-level and text-message events carry `null`.

The LAST line of the stream is the terminal usage record
(`{"usage_record": {…}}`) — the shared counters the BFF's residual-budget
contract consumes:

| Field | Meaning |
|---|---|
| `run_id`, `outcome` | the run's identity and its outcome (`answered`, `error`, `budget_exhausted`) |
| `steps`, `model_calls`, `aux_model_calls`, `tool_calls` | the run's counts; the auxiliary calls (the grounding judge, the preparation translation) are tallied separately from the runtime's own |
| `evidence_bytes` | the executed tool-result bytes |
| `prompt_tokens`, `completion_tokens` | the SERVED usage — `null` when the endpoint discarded it, never a local estimate |
| `wall_clock_seconds` | the run's wall clock |
| `error`, `language`, `preparation_status`, `injection_findings` | the failure text (truncated), the requested display locale, the first query's preparation status, the taint scan's finding count |

## 3. The seam kinds

The vocabulary is CLOSED and seam-owned (ADR-005). A kind is never a client
frame name — a module-level guard fails the import the day a kind value
collides with one (`components/agent-service/agent/events.py`, `BFF_FRAME_NAMES`).

| Kind | Payload | Meaning |
|---|---|---|
| `run_started` | `{"question": …, "execution_versions": {…}}` | the handshake. The execution-version record is persisted AT START, so a cancelled, timed-out or crashed run keeps its versions. `execution_versions` is absent on the probe-shaped path. |
| `tool_call_started` | `{"name": …, "arguments": {…}}` | one dispatched tool call begins. The checks precede it, so a refused dispatch never announces a call that will not run. |
| `tool_call_finished` | `{"result": {…}}` or `{"error": {"code": …, "operation": …, "message": …}}` | one dispatched tool call ended — successfully or not. |
| `text_message_started` | `{"role": "assistant"}` | the answer's text begins. |
| `text_message_content` | `{"text": …}` | one chunk of the DELIVERED text. |
| `text_message_finished` | `{}` | the answer's text ended. |
| `verdict` | the verification payload | the citation verdict, after the last text event and before the terminal. |
| `run_finished` | `{"outcome": "answered"}` | the terminal: an answer was delivered. |
| `run_error` | `{"code": …, "message": …}` | the terminal: the run failed honestly. `code` is the outcome (`error`, `budget_exhausted`). |

**The wire order is pinned:** `run_started` → the tool events →
`text_message_started`, `text_message_content`, `text_message_finished` →
`verdict` → `run_finished`.

**The contents may stream.** When the deployment's streaming switch is on
(`STREAMING_TRANSLATION_ENABLED`, the same var the BFF's translation relay
reads — default on), the answer's `text_message_content` events arrive as
the model's text deltas, DURING the runtime call — token-by-token, like
the legacy ChatQNA relay. A tool-call turn whose text rides beside the
calls (a preamble) streams its text the same way, so its deltas INTERLEAVE
with that turn's tool events; the final answer's deltas follow. The
whole-text single-event shape remains what a run delivers when its drafted
text was HELD by the insufficiency gate (zero characters of a replaced
draft ever stream) or when the switch is off. The pipeline runtimes never
stream: their steps are JSON-shaped model calls, and they hold the raw
client, not the run's bounded one.

**A cancelled run has NO terminal event.** The cancellation propagates
untouched (`asyncio.CancelledError`), the BFF's own teardown finalizes the
turn, and no terminal state is fabricated for a run whose outcome is
"stopped" (`components/agent-service/agent/governance.py`, `components/agent-service/agent/cancellation.py`).

## 4. The execution-version record

The handshake's `execution_versions` — five axes, all ids and fingerprints:

```json
{
  "implementation": {"version": "0.1.0"},
  "model": {"id": "served-model", "source": "discovered", "note": "…"},
  "prompt": {"version": "prod-1", "sha256": "d7ed66b8bcaf"},
  "configuration": {"sha256": "0823eae7cdf1", "values": {…}},
  "runtime": {"id": "custom-minimal-loop"}
}
```

| Axis | What it identifies |
|---|---|
| `implementation` | the agent service's code |
| `model` | the model the run called — the id, its resolution source (`override`, `discovered`, `unresolved`) and, when the resolution was not clean, a clamped note |
| `prompt` | the EFFECTIVE prompt — its version name and the hash of the text. The prompt body never rides the record. |
| `configuration` | the resolved, non-secret knob values and their fingerprint. No credential has a path into the record. |
| `runtime` | the runtime that drove the run |

The fingerprints are SHORT (12 hex): they identify, they do not attest.

The record's shape NEVER varies: the degraded fallback (a record whose
build failed) carries the same five axes (`components/agent-service/agent/version_record.py`).

## 5. The client frames — the BFF's

The agent service writes NO client frame. The BFF parses the seam stream
and writes every client frame itself
(`components/gov-chat-backend/services/agent-frame-writer.js`).

| Frame | Written when |
|---|---|
| `chunk` | one `text_message_content` — the answer's text |
| `agent_activity` (version 1) | one `tool_call_started` / `tool_call_finished` — `status` is `started`, `completed` or `failed` |
| `agent_verdict` (version 1) | the terminal, after the last chunk and before the metadata |
| `agent_pause` (version 1) | one `pause_requested` — the turn's decision surface; it carries the turn's `queryId` (the decision endpoint is keyed by query + pause id, and the terminal `done` that also carries it may be preempted by a newer send); the continuation never rides it (ADR-017 D3: the blob is the agent store's record keyed by the pause_id — the event carries the display fields only) |
| `metadata` | the terminal (the run's attribution) |
| `translation` | the terminal, when the answer is translated |
| `done` | the terminal, ALWAYS last |
| `error` | a genuine failure — the error frame then the end: no `done`, no metadata |

The five legacy client types are byte-compatible with the pre-agentic
dialect. The three additive types (`agent_activity`, `agent_verdict`,
`agent_pause`) are ignored by a client that does not know them.

**A seam kind the BFF does not know is IGNORED, at debug level** — the
envelope is additive by design, so a newer agent service does not break an
older BFF. The pair is deployed together.

## 6. The versioning policy

1. The seam's vocabulary is CLOSED (ADR-005): a kind is added, never
   renamed, never repurposed.
2. The BFF's frames are ADDITIVE and VERSIONED (ADR agentic-006): a new frame
   carries its version; an existing frame's fields are only added.
3. The agent service never speaks a client frame name; the BFF never
   renames a seam kind.
4. The two components are deployed TOGETHER: the forward compatibility is
   real, and it is not a substitute for a paired deployment.

## 7. Who pins what

| Contract | Pinned by |
|---|---|
| the request's shape and the refusals | `components/agent-service/tests/test_app_runs.py` |
| the envelope and the closed vocabulary | `components/agent-service/tests/test_agent_events.py` |
| the wire order and the byte-identical stream | `components/agent-service/tests/test_event_stream_gate.py` (the recorded fixture) |
| the record's five axes | `components/agent-service/tests/test_version_record.py` |
| the seam kinds the BFF projects, and the unknown-kind behaviour | `components/agent-service/tests/test_wire_contract.py` and `components/gov-chat-backend/__tests__/routes/agent-frame-writer.test.js` |
| the streamed delta shape (an armed run streams its deltas; the held draft and the switch-off keep the whole-text shape) | `components/agent-service/tests/test_governed_streaming.py`, `components/agent-service/tests/test_agent_orchestrator.py` (the production-wiring armed/off/held tests) and `components/agent-service/tests/test_runtime_streaming.py` (the every-runtime parity pin) |
| the RAG capability's behavior (unchanged by any of the above) | `components/agent-service/tests/test_equivalence_v02.py` |

## 8. Not in this contract

- **The pause surface** (the design's §5.4): RESOLVED — `pause_requested` and `run_paused` are in the seam vocabulary since S6p2 (ADR agentic-006), and the `agent_pause` client frame (version 1) and the decision endpoint (`POST /api/queries/:queryId/agent-pause/:pauseId/decision`) are in the wire since plan-3; additive versioned frames throughout, so the §5 unknown-kind rule still covers an older BFF facing them. The UX decision that remains is which surfaces carry the card, not whether the wire speaks it.
- **The pipelines' request fields** (`plan`, `resume`): the design's §6.1 proposes them; they are not in the request body today, and `extra="forbid"` refuses them. (`turns` was on this list and is RESOLVED: `turns` is in the request since S4 — ADR agentic-010. `plan` and `resume` are RESOLVED too: both are in the request since S5 — see the §1 field table.) **The amendment record (additive axis):** §6.1 proposed THREE optional request fields and the request now carries FOUR — `turn_id` (the turn identity, §4.9) joined after them, a deliberate divergence recorded here and on the field's docstring (`app.py`, `RunRequestBody`). Additive on purpose: absent on every request that does not name a turn, `extra="forbid"` still holds, and an older caller that never sends it keeps today's byte-identical behavior. The additive claim holds in ONE direction only: a NEW BFF against a core older than the `turn_id` amendment is refused with 422 on EVERY agentic turn — the core's `extra="forbid"` rejects the unknown field. A BFF that sends `turn_id` requires a core at this commit or later; the lockstep deployment of §6 (rule 4) is mandatory, not optional.
