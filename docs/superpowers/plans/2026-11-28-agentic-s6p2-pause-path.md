# S6-plan-2: The Pause Path — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Light up the approval pause in the agent-service core — a write tool that requires approval ends the segment with `pause_requested` + `run_paused`, the continuation rides to the BFF, and a resume request executes the recorded call exactly once through the same dispatcher.

**Architecture:** The approval fact travels catalog-entry → MCP binding → registry approval set; the loop intercepts an approved-write dispatch BEFORE execution, emits the two seam events, cancels through the token, and the orchestrator serializes the continuation (a core model, opaque to the BFF — AD-12: no new persistence on this side). The resume request (`RunRequestBody.resume`) validates the continuation's bindings and lifetime, rebuilds the state, and executes the pending call as the resumed segment's step. The errand pipeline (find → pause → execute → confirm) is the first consumer. BFF frames, the decision endpoint and client surfaces are plan-3 — this plan ships the CORE contract only.

**Tech Stack:** Python 3.11, pydantic v2, pytest (no pytest-asyncio — `asyncio.run(_scenario())` idiom), ruff.

**Spec:** `docs/adr/agentic-006-pipelines-and-pause-as-run-outcome.md` (Decision §3–§6, §8 errand), `docs/superpowers/specs/2026-11-25-agentic-iteration-2-architecture-design.md` §5 (pipelines and pause), §5.5 (continuation), §6.1–§6.3 (wire contract core half), §8.4 (unknown write outcome → confirm reads). The ADR argues; the spec details — executors read both.

## Global Constraints

- **No write without approval, ever.** A `risk: write` entry whose `requires_approval` is false is a loader refusal (the lie rule). Only `requires_approval: true` entries load into the approval route.
- **The write happens exactly once** — the pause records the pending call; the resumed segment's execute step IS that call, through the dispatcher. No step calls a write tool by itself.
- **The dispatcher is the only path to a tool.** The resume executes through `ToolRegistry.dispatch` — never a direct executor call.
- **AD-12**: no new persistence in the core. The continuation is serialized INTO the emitted events; storing it on the turn is the BFF's job (plan-3).
- **AD-5/AD-8**: the event vocabulary is closed and seam-owned; additions are additive seam kinds (`pause_requested`, `run_paused`) — never BFF frame names (the vocabulary guard enforces).
- **Everything counts** (AD-6): the resumed segment has its own monitor; a cross-segment total is the BFF's sum. Usage records carry `pipeline_id` (S5 landed it).
- **Decision value safety**: an input decision outside the declared options is refused with an error — it never reaches the tool's arguments.
- The pin idiom is `asyncio.run(_scenario())` (no pytest-asyncio in this component). Ruff clean after every task.
- Every new assertion names the production change that flips it (mutation gate).

---

### Task 1: The seam events — `pause_requested` and `run_paused`

**Files:**
- Modify: `components/agent-service/agent/events.py` (EventKind, terminal-set logic)
- Test: `components/agent-service/tests/test_agent_events.py`

**Interfaces:**
- Consumes: the existing `EventKind` (StrEnum), the vocabulary guard `_vocabulary_never_carries_a_bff_frame_name`.
- Produces: `EventKind.PAUSE_REQUESTED = "pause_requested"`, `EventKind.RUN_PAUSED = "run_paused"`; `run_paused` recognized as TERMINAL by whatever the loop/envelope consults for terminal kinds (the same helper that treats `run_finished`/`run_error`).

- [ ] **Step 1: the failing test** — in `test_agent_events.py`, add:

```python
def test_the_pause_pair_is_seam_owned_and_terminal():
    """ADR agentic-006 §3: a pause ends a segment. pause_requested carries
    the pause for display; run_paused is the TERMINAL event of a paused
    segment — the same rank as run_finished/run_error (never a mid-stream
    kind), and run_finished keeps its meaning (an answer was delivered)."""
    kinds = {kind.value for kind in EventKind}
    assert "pause_requested" in kinds
    assert "run_paused" in kinds
    assert _terminal_kinds() >= {"run_finished", "run_error", "run_paused"}
```

(Read `test_agent_events.py` first: if the terminal set is asserted inline rather than through a helper, pin against the SAME expression the module itself uses — extend, do not invent a second source of truth. If no helper exists, this task adds one in `events.py` and the test consumes it.)

- [ ] **Step 2: run it red** — `cd components/agent-service && python -m pytest tests/test_agent_events.py -q` → FAIL (the two kinds absent).
- [ ] **Step 3: implement** — the two members next to `STEP_FINISHED`; the vocabulary guard picks them up mechanically (it iterates the enum). Add `run_paused` to the terminal set where `run_finished`/`run_error` are enumerated; the docstring names ADR agentic-006 §3 (`run_paused` terminal of a paused segment; `run_finished` keeps its meaning).
- [ ] **Step 4: green** — the events suite passes; the BFF `agent-frame-writer.test.js` pins stay green UNTOUCHED (the writer ignores unknown kinds at debug level — that is the plan-3 seam's forward compatibility, already true).
- [ ] **Step 5: commit** — `feat(pause): the seam's pause pair (run_paused terminal)`.

---

### Task 2: The loader lights approval — reads-and-approved-writes

**Files:**
- Modify: `components/agent-service/tool_catalog.py` (`_refusal`, module docstring)
- Test: `components/agent-service/tests/test_tool_catalog.py`

**Interfaces:**
- Consumes: the existing `_refusal` branch `if entry.risk == RISK_WRITE or entry.requires_approval: return "it is a write or an approval tool: no approval path is deployed yet"`; `CatalogEntry` unchanged.
- Produces: `requires_approval: true` entries LOAD (any risk); `risk: write` with `requires_approval: false` is refused with `it is a write without an approval: no write reaches a tool outside the approval pause`; `risk: read` + `requires_approval: false` unchanged (the default).

- [ ] **Step 1: failing tests** — three pins in `test_tool_catalog.py`:

```python
def test_an_approved_write_entry_loads(tmp_path):
    """Plan-2 lights the approval route: requires_approval: true loads —
    the pause path (ADR agentic-006 §3) is the enforcement, so a refused
    entry would be a lie in the other direction."""
    path = _write(tmp_path, [_entry(name="book_slot", source="mcp", server="scheduler", risk="write", requires_approval=True)])
    catalog = load_catalog(
        path,
        served_names={"document": SERVED["document"], "mcp": frozenset({"book_slot"})},
        ceiling=CEILING,
        server_scoped_sources=frozenset({"mcp"}),
    )
    assert catalog.entry("book_slot") is not None


def test_a_write_without_approval_is_refused(tmp_path, caplog):
    """The lie rule, kept: risk: write with requires_approval: false is
    refused — a write that would run unapproved is exactly what the
    loader exists to refuse."""
    path = _write(tmp_path, [_entry(name="book_slot", source="mcp", server="scheduler", risk="write", requires_approval=False)])
    with caplog.at_level(logging.ERROR, logger="tool_catalog"):
        catalog = load_catalog(
            path,
            served_names={"document": SERVED["document"], "mcp": frozenset({"book_slot"})},
            ceiling=CEILING,
            server_scoped_sources=frozenset({"mcp"}),
        )
    assert catalog.entries == ()
    assert "without an approval" in caplog.text


def test_an_approval_entry_on_a_read_is_also_routed(tmp_path):
    """requires_approval on a read is legal (the pause step's candidate
    call may be a read the pipeline wants confirmed) — it loads and rides
    the same approval set."""
    path = _write(tmp_path, [_entry(name="list_slots", source="mcp", server="scheduler", risk="read", requires_approval=True)])
    catalog = load_catalog(
        path,
        served_names={"document": SERVED["document"], "mcp": frozenset({"list_slots"})},
        ceiling=CEILING,
        server_scoped_sources=frozenset({"mcp"}),
    )
    assert catalog.entry("list_slots") is not None
```

- [ ] **Step 2: run red** — the first and third FAIL (loader refuses approval entries today), the second PASSES (already refused — keep it as the regression pin with its new message assertion; adjust the assertion to the new message in the same commit).
- [ ] **Step 3: implement** — replace the wholesale refusal:

```python
    if entry.risk == RISK_WRITE and not entry.requires_approval:
        return "it is a write without an approval: no write reaches a tool outside the approval pause"
```

Update the module docstring's refusal list ("a write or an approval (no approval path yet)" → "a write without an approval (the approval pause is the only write path)"). The refusal text names ADR agentic-006 §3.
- [ ] **Step 4: green** — `pytest tests/test_tool_catalog.py tests/test_mcp_tool_source.py -q`. **The source-side guard must move WITH the loader**: the real path now builds approval bindings, so the raise in `McpToolSource.tools()` (the S6p1 tripwire at sources.py:408-418) would break every approval entry. In this same commit, DELETE the guard block AND its test (`test_a_requires_approval_binding_reaching_the_source_raises`); `McpToolBinding.requires_approval` STAYS (the fact travels to the registry in Task 3). The tripwire's intent — no unenforceable write reaches a registry — survives as Task 3's registry interception (the interim window inside this task's commit is safe: the registry refuses dispatch of an unregistered approval route the same way it refuses any unregistered name, and no shipped catalog carries an approval entry until Task 8).
- [ ] **Step 5: commit** — `feat(pause): the loader lights approval — a write without approval is still a refusal`.

---

### Task 3: The registry routes approval — the interception point

**Files:**
- Modify: `components/agent-service/agent/registry.py` (approval set on build; `ApprovalRequired`; dispatch interception)
- Modify: `components/agent-service/agent/sources.py` (bindings expose the fact to `build_registry`)
- Test: `components/agent-service/tests/test_registry_scoped.py` (or a new `test_registry_approval.py` — colocate with the scoped pins)

**Interfaces:**
- Consumes: `McpToolBinding.requires_approval` (exists, field :348); `build_registry(pairs)`.
- Produces: `class ApprovalRequired(Exception)` with `.name` and `.arguments` (the model's call, verbatim); `ToolRegistry.approval_required(name) -> bool`; `build_registry` gains an optional `approval_names: frozenset[str] = frozenset()`; `McpToolSource.tools()` returns pairs whose names are derivable — the SOURCE exposes `approval_tool_names(context, bearer) -> frozenset[str]` so the host's factory can hand the set to `build_registry`.

- [ ] **Step 1: failing test**:

```python
def test_an_approved_write_intercepts_before_execution():
    """ADR agentic-006 §3: the dispatcher INTERCEPTS a write call that
    requires approval — the executor never runs, the pending call is the
    model's with its arguments as written. The interception precedes
    argument validation too (an unapproved path must not even validate)."""
    executed = []

    async def _executor(arguments):
        executed.append(arguments)
        return {"ok": True}

    pairs = (
        (ToolDefinition(name="book_slot", description="d", parameters={"type": "object"}),
         _executor),
        (ToolDefinition(name="list_slots", description="d", parameters={"type": "object"}),
         _executor),
    )
    registry = build_registry(pairs, approval_names=frozenset({"book_slot"}))
    with pytest.raises(ApprovalRequired) as paused:
        asyncio.run(registry.dispatch("book_slot", {"slot": "s9"}))
    assert paused.value.name == "book_slot"
    assert paused.value.arguments == {"slot": "s9"}
    assert executed == []  # the write never ran


def test_an_unapproved_tool_dispatches_untouched():
    registry = build_registry(pairs, approval_names=frozenset())
    result = asyncio.run(registry.dispatch("list_slots", {}))
    assert result == {"ok": True}
```

- [ ] **Step 2: run red** — `build_registry` takes no `approval_names`.
- [ ] **Step 3: implement** — `ApprovalRequired(BaseException)` (BaseException, not Exception: it must traverse the executor error handling untouched, like CancelledError); `dispatch` checks the set FIRST (before the unregistered refusal? NO — the unregistered refusal precedes everything per its docstring; the approval check rides second, before argument copying/validation); `McpToolSource.tools()` passes through, and the host's `build_tool_source_factory` (tool_catalog.py) collects `source.approval_tool_names(...)` into the `build_registry` call it does NOT own — check where the host assembles the registry from the factory's pairs (app-level assembly; grep `build_registry(` in app.py/assembly.py) and hand the union set there. The Task-2-deleted source guard test's replacement pin lives here: an approval binding reaching the source now RESOLVES (assert `approval_tool_names` carries the name).
- [ ] **Step 4: green** — registry + source suites.
- [ ] **Step 5: commit** — `feat(pause): the registry intercepts approved writes before execution`.

---

### Task 4: The loop ends the segment with a pause

**Files:**
- Modify: `components/agent-service/agent/loop.py` (catch `ApprovalRequired` → events → token cancel → paused outcome)
- Modify: `components/agent-service/agent/runtime.py` (outcome constant `OUTCOME_PAUSED`)
- Test: `components/agent-service/tests/test_agent_loop.py` (or the loop pins' home)

**Interfaces:**
- Consumes: `ApprovalRequired`; `EventEmitter`; `CancellationToken`; the loop's outcome vocabulary (`OUTCOME_ANSWERED`, ...).
- Produces: `OUTCOME_PAUSED = "paused"`; `LoopResult` carries `pending_calls` (tuple of `(name, arguments)`) on the paused outcome; the loop emits `pause_requested` (payload: `pause_id` (uuid4 hex), `kind: "approval"`, items `[{tool, label, argument_summary, risk}]` — argument_summary is a BOUNDED repr, `MESSAGE_TRUNCATION`-cut, no raw secret-sized dump) then `run_paused`, then cancels `inputs.token`.

- [ ] **Step 1: failing test**:

```python
def test_an_approved_write_pauses_the_segment():
    """ADR agentic-006 §3: on an approved-write dispatch the loop records
    the pending call, emits pause_requested then run_paused (terminal),
    cancels the token — the run ends PAUSED, never run_error, never a
    partial answer."""
    # fixture: a registry whose book_slot is approval-routed, a scripted
    # model whose first turn calls it (the existing loop fixtures' shape)
    events = []
    token = CancellationToken()
    result = asyncio.run(AgentLoop().run(_paused_inputs(registry, events, token)))
    assert result.outcome == OUTCOME_PAUSED
    assert result.pending_calls == (("book_slot", {"slot": "s2"}),)
    kinds = [e["kind"] for e in events]
    assert kinds.index("pause_requested") < kinds.index("run_paused")
    assert kinds[-1] == "run_paused"
    assert token.is_cancelled
```

- [ ] **Step 2: run red** — `OUTCOME_PAUSED` undefined.
- [ ] **Step 3: implement** — in the loop's dispatch site (grep the `dispatch(` call in loop.py): catch `ApprovalRequired` around the dispatch; emit the two events; `token.cancel()`; return the paused `LoopResult`. The emitter payload rides the SAME envelope as every seam event (read how `tool_call_started` payloads are built — same helper).
- [ ] **Step 4: green** — loop suite; the run_lifecycle pins (a cancelled run emits neither terminal) stay green.
- [ ] **Step 5: commit** — `feat(pause): the loop ends a paused segment with the pair and the token`.

---

### Task 5: The continuation — the core's serialized, bound model

**Files:**
- Create: `components/agent-service/agent/continuation.py`
- Test: `components/agent-service/tests/test_continuation.py`

**Interfaces:**
- Consumes: `StepRecord`/pipeline state (S5), the run's caller context.
- Produces:

```python
class PendingCall(BaseModel):
    """One call waiting for its decision (ADR agentic-006 §5.4)."""
    tool: str
    arguments: dict          # as written — the approval case
    kind: Literal["approval", "input"]
    label: str               # human-readable, no raw secret-sized dump
    argument_summary: str    # bounded
    risk: Literal["read", "write"]
    options: tuple[str, ...] = ()   # input kind: the slot's declared options
    template_slot: str | None = None  # input kind: the one-slot argument name

class Continuation(BaseModel):
    """The paused segment's serialized state (§5.5) — a core model,
    opaque to the BFF. Bound to the user and the originating run; refused
    on mismatch. Lifetime is a deployment knob, carried at serialisation
    so the resume validates against the SAME value it was minted with."""
    version: Literal[1]
    pipeline: str            # simple runs pause too: "simple" is the id
    step_index: int
    pending_calls: tuple[PendingCall, ...]
    step_outputs: tuple[str, ...]   # bounded by the evidence budget
    user_id: str
    run_id: str
    minted_at: float         # time.time() at serialisation
    lifetime_s: int          # AGENT_PAUSE_TTL, deployment knob

    def expired(self, now: float) -> bool: ...
    def refuses(self, *, user_id: str, run_id: str) -> str | None:
        """The mismatch reason, or None — ONE home for the resume-side check."""

def serialize_continuation(c: Continuation) -> str: ...
def parse_continuation(raw: str) -> Continuation | None: ...   # None: unusable, never a crash
```

`serialize_continuation` is compact JSON (base64-free — the BFF stores it as a string; opaqueness is the CONTRACT, not encoding).

- [ ] **Step 1: failing tests** — binding refusal (wrong user → reason names the user), expiry (minted_at - lifetime → expired), parse of a truncated/corrupt payload → None, round-trip equality of pending_calls.
- [ ] **Step 2: run red** — module absent.
- [ ] **Step 3: implement** — the models + the two functions; `parse_continuation` wraps `model_validate_json` in `except (ValidationError, ValueError)` → None.
- [ ] **Step 4: green** — the new suite.
- [ ] **Step 5: commit** — `feat(pause): the continuation model — bound, expiring, parse-safe`.

---

### Task 6: The resume request — one decision per pending call, the call runs once

**Files:**
- Modify: `components/agent-service/app.py` (`RunRequestBody.resume`; the run surface's resume branch)
- Modify: `components/agent-service/agent/orchestrator.py` (resume path: validate → rebuild → execute → continue)
- Modify: `components/agent-service/pipelines/runner.py` (a resumed segment starts AT `step_index`, carrying the continuation's outputs)
- Test: `components/agent-service/tests/test_app_runs.py` (+2 pins), `tests/test_agent_orchestrator.py` (+resume path)

**Interfaces:**
- Consumes: `Continuation`; `ApprovalRequired` route; `RunRequestBody` (extra="forbid").
- Produces:

```python
class PauseDecision(BaseModel):
    """One decision per pending call (§5.4). For an approval: approve.
    For an input: the chosen option — refused outside the options."""
    call_index: int
    approve: bool | None = None
    chosen_option: str | None = None

class ResumeBody(BaseModel):
    continuation: str
    decisions: tuple[PauseDecision, ...]
```

`RunRequestBody.resume: ResumeBody | None = None`. The orchestrator's resume branch: parse the continuation (None → `run_error` ONE terminal, like a bad plan); check `expired()` (→ `run_error` naming the lifetime); check `refuses(user_id=..., run_id=...)` — **the run_id binding on a resume is the ORIGINATING run's id (the continuation carries it; the request does not re-name it)**, the user binding is the CALLER's. Decisions must cover every pending call exactly once (count mismatch → `run_error` naming the indices); an input decision outside `options` → `run_error` naming the option set (the value never reaches the tool). Then the pending call executes THROUGH `registry.dispatch` (Task 3's path — approval_names empty on resume: the decision IS the approval), its result feeds the continued pipeline segment.

- [ ] **Step 1: failing wire pins** (`test_app_runs.py`):

```python
def test_a_resume_executes_the_recorded_call_exactly_once():
    """ADR agentic-006 §5: the resumed segment's execute step IS the
    pending call — through the dispatcher, with the recorded arguments.
    The write counter trips on a second dispatch: there is none."""

def test_a_decision_outside_the_options_never_reaches_the_tool():
    """§5.4: a value outside the options is refused with an error — the
    tool's arguments are never built from it (the executor counter stays
    at zero AND the run ends run_error naming the options)."""
```

(Executor counters via the loop fixtures' recording executor — the same shape the "exactly once" budget pins already use.)
- [ ] **Step 2: run red.**
- [ ] **Step 3: implement** — the models, the resume branch (ordered checks: parse → expired → bindings → decision coverage → option membership), the runner's start-at-index support. The non-streaming entry answers `paused: true` + the pause summary when the RESUMED segment pauses again (a pause may chain — the second pending call is a new continuation).
- [ ] **Step 4: green** — app + orchestrator + runner suites.
- [ ] **Step 5: commit** — `feat(pause): the resume path — one decision per call, the write dispatched once`.

---

### Task 7: The pause step — input pauses with a one-slot template

**Files:**
- Modify: `components/agent-service/pipelines/base.py` (`StepSpec` gains `pause: PauseSpec | None = None`; new `PauseSpec` dataclass)
- Modify: `components/agent-service/pipelines/steps.py` (`run_pause_step`)
- Test: `components/agent-service/tests/test_pipeline_steps.py`

**Interfaces:**
- Produces:

```python
@dataclass(frozen=True)
class PauseSpec:
    """The pipeline-declared pause (§5.4 input kind): the tool whose call
    is pending, the ONE argument slot the decision fills (everything else
    is fixed by the template), and the options the decision must name."""
    tool: str
    template: dict            # the call's arguments, ONE value a {slot} marker
    slot: str
    options: Callable[..., tuple[str, ...]]   # evaluated at pause time from step outputs
    label: str
```

`run_pause_step` builds the `PendingCall` (kind="input", `template_slot=slot`, options evaluated from the prior step's output), emits `pause_requested`/`run_paused` (the loop's Task-4 helper, extracted to a shared `agent/pause.py` if the loop inline grew — ONE emit home for both triggers), cancels the token, and the runner records the pause as the segment outcome with `pending_calls` + continuation.

- [ ] **Step 1: failing test** — a two-step pipeline (agent → pause) runs the pause step after the agent output exists; the PendingCall's template carries the fixed args; options evaluated from the agent step's output (the scripted model returns a slot list; the options callable parses it — the errand's real shape, Task 8).
- [ ] **Step 2: run red.** **Step 3: implement.** **Step 4: green** — pipelines suites.
- [ ] **Step 5: commit** — `feat(pause): the pause step — input pauses with a one-slot template`.

---

### Task 8: The errand pipeline — find, pause, execute, confirm

**Files:**
- Create: `components/agent-service/pipelines/errand.py`
- Test: `components/agent-service/tests/test_errand_pipeline.py`

**Interfaces:**
- Consumes: `PipelineSpec`, the pause step (Task 7), the resume path (Task 6).
- Produces: `ERRAND_SPEC: PipelineSpec` registered in the plan table (`pipelines/__init__.py` or wherever `plan` resolves — grep `PLAN`/`PIPELINES` registry from S5) as `"errand"`.

Per §5.6: `find` (agent step, tools `scheduler.list_slots`, `search_knowledge`, required, carries its instruction) → pause (input: `scheduler.book_slot`, template `{slot: "{chosen_slot}", ...fixed args}`, options = the slot ids parsed from find's output) → `execute` (resume step — the recorded call through the dispatcher; required) → `confirm` (direct step calling `scheduler.get_appointment` with the booked id, then a short agent verdict; required — the read-after-write settles an unknown write outcome, §8.4).

- [ ] **Step 1: failing test** — the FULL round-trip on scripted doubles: find answers with slot ids → pause emits the pair + a continuation whose input options are exactly the found ids → resume with a valid option dispatches `book_slot` ONCE (executor counter = 1) → confirm dispatches `get_appointment` → run_finished. Mutation gates: delete the resume-side "exactly once" (execute the call eagerly at pause time) → the counter pin red; widen option validation → the outside-option pin red.
- [ ] **Step 2: run red.** **Step 3: implement.** **Step 4: green.**
- [ ] **Step 5: commit** — `feat(pause): the errand pipeline — find, pause, execute, confirm`.

---

### Task 9: The deployment knob — `AGENT_PAUSE_TTL` across the four channels

**Files:**
- Modify: `components/agent-service/app.py` (knob read; default `86400` s), `docker-compose.yaml` (agent-service env row), `deploy/ansible/templates/env.j2`, `env` (root template row), `deploy/ansible/…/group_vars/all.yml` (follow the `agent_mcp_server_scheduler_url` precedent)
- Test: `tests/config-validator/__tests__/agent-service.test.js` (+1 test)

- [ ] **Step 1: failing JS pin** — the knob's documentation-channel coverage (env, env.j2, group_vars), the compose leg in the sibling pin (the established pattern, the S6p1 knob test renamed for it).
- [ ] **Step 2: run red.** **Step 3: wire the four channels** (the compose default EMPTY-ish: `AGENT_PAUSE_TTL=${AGENT_PAUSE_TTL:-86400}`; the knob feeds `Continuation.lifetime_s` at mint AND the resume's expiry check reads the CONTINUATION's carried value — a knob change never strands an existing pause mid-lifetime).
- [ ] **Step 4: green** — validator suite + the continuation tests (a minted-at-24h continuation still expiring under a carried lifetime).
- [ ] **Step 5: commit** — `feat(pause): the AGENT_PAUSE_TTL knob across the four channels`.

---

### Task 10: The architecture ratchet + the honest accounting

**Files:**
- Modify: `components/agent-service/tests/test_architecture.py` (no new stdlib imports; the pause modules classified)
- Modify: `components/agent-service/tests/test_measurement_s05_comparison.py` if the errand pipeline must join the declared-caps table (read it; extend ONLY if the harness enumerates pipelines)

- [ ] **Step 1:** run `pytest tests/test_architecture.py -q` — fix whatever the new modules/imports break (classification lists).
- [ ] **Step 2:** the errand's declared caps join the fit-check surface (the same discipline S5's caps table holds: `find` + `execute` + `confirm` model calls sum ≤ the segment minus `SEGMENT_STEP_RESERVE`).
- [ ] **Step 3:** full component suite + ruff.
- [ ] **Step 4: commit** — `chore(pause): the architecture ratchet and the errand's declared caps`.

---

## What this plan does NOT build (the plan-3 boundary)

- **BFF frames**: the `agent_pause` client frame, `agent_activity.step`, the non-streaming envelope's BFF rendering — the CORE emits seam kinds; the frame projection is the BFF's (the writer already ignores unknown kinds at debug level — the forward-compat pin exists).
- **The decision endpoint** `POST /api/chat/queries/:queryId/agent-pause/:pauseId/decision` — ownership, single use (the turn's state), storage on the `queries` record.
- **Web + mobile surfaces** and the E2E round-trip over the real stack.
- **The mock's write lanes in CI** — no new image lanes; the mock already ships the four tools.

The structural pins this plan must leave TRUE at merge (the inverse of S6p1's Task 7 pin): `EventKind` CARRIES the pause pair; `RunRequestBody` CARRIES `resume`; the catalog of the SHIPPED deployment MAY carry `requires_approval: true` — but the shipped `configs/agent/tool-catalog.json` adds `book_slot` ONLY in this plan's compose/catalog task scope (Task 8's pipeline needs it — decide at Task 8 whether the shipped catalog carries it from this slice; plan-3's E2E needs it live).

## Self-review notes

- §6.3's non-streaming `paused: true` is split: the CORE returns the flag (Task 6); the BFF contract test that pins it is plan-3.
- The source-side approval guard (S6p1's tripwire) is DELETED in Task 2 — its intent (no unenforceable write reaches a registry) survives as Task 3's registry interception pin; the keep-vs-delete decision the r2 review recorded is superseded by the pause path existing.
- Tasks 5 and 6 are the risk pair: the continuation's binding semantics (originating-run id on a resume) must read ADR agentic-006 §4 + §5.5 verbatim before coding — the resumed run is a NEW run carrying the OLD run's id in the continuation, and `refuses()` checks the CALLER against `user_id` only at the wire; the run binding guards against a continuation replayed into a DIFFERENT pipeline's resume.
