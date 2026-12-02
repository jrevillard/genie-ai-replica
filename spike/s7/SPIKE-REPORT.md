# S7 spike — REPORT

**Question (S7):** can the agent harness be swapped by configuration — a
second harness (pydantic-ai, then LangChain Deep Agents) driving the SAME
port, the SAME governance and the SAME wire — without renaming anything,
and at what cost?

**Verdict: YES, proven for both candidate harnesses on the offline rails;
pydantic-ai is the recommended in-tree second runtime; Deep Agents is
feasible but carries three reservations.**

Evidence: `spike/s7/` — `pydantic_ai_driver.py` + `deep_agents_driver.py`
(the adapters), `test_pydantic_ai_driver_smoke.py` (6), 
`test_deep_agents_driver_smoke.py` (6), `test_pydantic_ai_wire_contract.py`
(4, three-way), `SPIKE-PLAN.md` (the measured API facts). 16/16 green.

## The proof

One governed wiring (`_governed_loop`, the core-guarantees suite's own)
drives THREE runtimes over the SAME scripted multihop model:

- the reference loop (`custom-minimal-loop`),
- `PydanticAiLoop` (pydantic-ai 2.78.0),
- `DeepAgentsLoop` (deepagents 0.7.44).

The three-way gate asserts, per run:

1. **Event-payload equality** — identical `(kind, payload)` event streams
   (the BFF frames are their projection; kinds alone would let a payload
   mutation through green).
2. **Message-shape equality** — the same role sequence with the same
   tool-call envelopes (name, id, arguments-json) reaches the model
   whichever harness drives it.
3. **Budget-outcome parity** — a one-call budget over a two-call script
   ends every runtime `budget_exhausted` with the same call count.
4. **Cancellation parity** — a cancelled token raises the same
   `asyncio.CancelledError` from every runtime.
5. **The paused record** — the approval pause is the reference loop's own
   builder (same `paused` record, same `pending_calls`, the runtime emits
   NOTHING) on both adapters, from their native channels (pydantic-ai:
   the dispatcher's `ApprovalRequired`; deep-agents: the registry's
   static approval fact → `interrupt_on` stops the graph before the tool
   runs).

Everything rides the S7a surface already merged (!1210): one
`AGENT_RUNTIME_ID`, one `RUNTIME_REGISTRY`, fail-closed boot refusal.

## The costs, measured

| | pydantic-ai | Deep Agents |
|---|---|---|
| Image delta (isolated venvs) | **~18 MB** over base → base-image candidate | **~149 MB** → optional extra only |
| Adapter | ~300 lines | ~300 lines |
| Model seam | `Model.request` — instructions in `instruction_parts`, tools all EXTERNAL (`ExternalToolset`), deferred round-trip native | `BaseChatModel._agenerate` — tools execute IN the graph (wrapped `StructuredTool`s route through `dispatch_measured`), approval pre-execution via `interrupt_on` |
| Bugs found by the audit round, invisible to the first tests | 3 (question dropped when turns non-empty; text dropped beside tool calls; empty final text crashing out of the port) — all fixed with pins | same class of seam risk: harness tool surface + duplicate system prompt cut at the model seam (found by the wire gate) |
| Harness noise to cut at the model seam | none | its own filesystem/task tool surface and a duplicate system instruction — the declared set only reaches the prompt |
| Known upstream issue | none hit | **langchain-core cannot carry a CancelledError through its agenerate fan-out** (it reads `.generations` on every non-Exception result — the AttributeError swallows the cancellation); the adapter carries it in a private exception and re-raises at the port boundary. Upstream material. |

## Reservations on Deep Agents (why not in-tree now)

1. **Weight**: ~149 MB only makes sense as an optional extra, and the
   boot refusal (S7a) already names the missing extra — fine, but the
   value it buys over pydantic-ai (planning/sub-agents) is NOT exercised
   by this port's scenarios; the harness surface is deliberately cut.
2. **Approval is static-only**: deep-agents decides pre-execution from a
   per-tool fact. The core's registry approval facts ARE static per name,
   so parity holds today — a dynamic approval decision (operator-timed)
   would need a new channel that deep-agents does not expose cleanly.
3. **Deferred resume unproven**: the pydantic-ai adapter proves the
   deferred-tools round-trip; the deep-agents equivalent (graph resume via
   `Command(resume=...)` + checkpointer) is landing-time work, probed but
   not gated.
4. **Sub-agent delegation does NOT integrate cleanly — measured.** The
   probed delegation run (parent calls `task` → the child graph runs →
   parent final) shows: the model wrapper IS shared (all three model
   calls flow through one instance, so the budget counts the child
   turns — good), BUT the child's tool (`worker`) executes inside
   deep-agents, outside the core dispatcher (no events, no approval, no
   tool budget); the `bind_tools` declared-set filter would cut `task`
   itself, so the choice is "delegation dead" or "delegation outside
   governance" — no third option; and the child's model turns are
   indistinguishable from normal turns at the wrapper (`system, human`),
   so the wire cannot report sub-step progress and the pending-call
   stash races across levels. Real integration needs LangChain
   callback instrumentation, a sub-step event channel in the runtime
   port, and an in-child approval decision — a dedicated story, not a
   registry-surface registration.

## Honest mutation residual

Budget and cancellation families are gated by the parity scenarios.
`record_usage` and the span counters need usage-serving model doubles and
a spans-capturing tracer — **the venue round's fixtures**. Killing one of
the belt-and-suspenders gate calls survives by design: its twin carries
the behavior, and the parity scenarios pin the BEHAVIOR.

## The parity roadmap — the operator's directive (2026-12-02)

The architecture must match Deep Agents' capability set, integrated
cleanly into the core contract — "play in the same league". The
capability grid, each row with its clean-integration path:

| Deep-agents capability | Core state | Clean integration path | Size |
|---|---|---|---|
| Virtual filesystem (`ls`/`read_file`/`write_file`/`edit_file`/`delete`/`glob`/`grep`, StateBackend) | none | register the fs surface IN the core `ToolRegistry` — definitions + executors delegating to the backend; budget/approval/events come free | story |
| Permissions (`interrupt_on`) | DONE | already integrated: registry approval facts → pre-execution pause (this spike, venue-green) | done |
| Provider/harness profiles (`register_harness_profile`) | DONE | the S7a runtime registry (`AGENT_RUNTIME_ID`, fail-closed boot) is the same shape | done |
| Memory middleware | MemoryStore exists (recall/write, budgeted) | align the memory leg's surface with deep-agents' semantics where a scenario needs it | small |
| Summarization middleware (auto context compaction) | `run_compacted` exists on the BFF side | align the compaction trigger/thresholds with the harness's; the envelope stays the core's | small |
| Skills | none | a registry-registered tool family with a skills catalog file (the tool catalog pattern already exists) | story |
| Sub-agent delegation (`task`, `SubAgentMiddleware`) | none | THE league entry: (a) a sub-step event channel in the runtime port (the wire reports child progress), (b) child tools execute through the core dispatcher (governance inherited), (c) an in-child approval decision. Needs LangChain callback instrumentation on the deep-agents side. | the real work |

Order: filesystem first (governance comes free, proves the pattern),
then the sub-step event channel (a port extension, contract-sized),
then governed delegation. Compaction/memory alignment rides along.
The end state: deep-agents mounts on the port WITH its full surface
governed — same league, same rules.

## What remains before declaring the migration finished

- **Venue round (row 8)**: the tool-calling matrix against the REAL
  vLLM endpoint (both harnesses, real tool schemas, real re-prompting),
  the usage-serving and spans-capturing fixtures above.
- **The acceptance E2E**: demo-seed provisioning, operator-piloted
  browser session, telemetry/tracing/log verification at the right
  moments, UI comprehensibility check.
- The operator's GO `prd` → `main` (!938 family) — outside this spike.

## Status addendum (session 3, audit round) — the deep-agents diff audited

The simplify/test-audit round ran on the deep-agents diff (the same
process the pydantic-ai adapter went through). Findings applied, with
their mutation evidence:

- **Tool-definition fidelity** (both rounds found it from two sides):
  `bind_tools` now emits the DECLARED function dicts verbatim — the
  previous shape re-derived the schema through a lossy pydantic
  round-trip (property types, descriptions and `required` dropped), so
  the real model saw a degraded schema while the report claimed parity.
  The wire gate now compares the tool definitions per request too.
- **The tool id and the tool-name set are pinned now**: the gate's
  message shape carries `tool_call_id` on tool results (a null id
  mutation passed everything before — the audit killed it with the
  strengthened `roles()`), and the declared-set `bind_tools` filter has
  its pin (a leaked harness surface diverges the definitions
  comparison).
- **The venue matrix reports honestly**: the error column read a
  nonexistent attribute (`error_message`) and was permanently null —
  `RunResult.error` now flows through; rows carry an EXERCISED marker
  (dispatch proven only when the tool actually ran, approval only when
  the run ended paused) — a matrix run must not cite unexercised rows
  as green.
- **The `_registry` reach-through closed**: the dispatcher exposes a
  read-only `registry` property (the port's own contract says the
  runtime reaches the corpus through the dispatcher and nothing else —
  the spike now honors it).
- Simplify: dead `_description_of` removed, the parity assertions
  generic over the runtime count, the runtime set iterated as instances
  (one copy, not three), stale docstrings updated, `dataclasses.replace`
  for the turns-carrying inputs in both smokes, the report's line
  counts made real.
- **Honest limits recorded**: the `_own_systems` filter cuts NOTHING on
  deepagents 0.7.44 (probed: `system_prompt` REPLACES the prompt, the
  harness composes no extra system content) — it is version-bump
  insurance, and no smoke should be cited as protecting it. The
  empty-final-text pins are checklist parity; the INHERITED `_answered`
  guard is the real catcher (the core's loop suite owns it).
- Pins validated live by the audit's mutations: the carried cancellation
  (M6: bare `raise` reproduces exactly the langchain-core AttributeError
  the carrier exists for), the approval interrupt (M5), the budget gates
  (M7), the history order (M4b), the evidence-bytes invariant.

## Status addendum (session 3, venue re-run) — parity holds with verbatim schemas

The venue matrix re-ran after the schema fix (the declared function
dicts now reach the real endpoint verbatim): dispatch AND approval rows
EXERCISED and green across all three runtimes — the granite model
tool-calls through the faithful schema exactly as it did through the
degraded one, and the pre-execution pause is unchanged. Suites: spike
16/16, core 1305/1305 (the dispatcher's read-only `registry` property
is additive).
