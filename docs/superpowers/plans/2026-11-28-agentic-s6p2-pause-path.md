# S6-plan-2: The Pause Path — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Light up the approval pause in the agent-service core — a write tool that requires approval ends the segment with `pause_requested` + `run_paused`, the continuation (carrying the write's idempotency key) rides to the BFF, and a resume request executes the recorded call exactly once through the same dispatcher.

**Architecture:** The approval fact is a REGISTRATION fact (it rides `_RegisteredTool`, so `scoped()` carries it mechanically) that the dispatcher intercepts BEFORE its started-event — mirroring the unregistered-refusal precedent. The trigger records the pending call and cancels the token; the CORE (never a runtime, never a step executor) emits `pause_requested` then `run_paused` at the paused outcome, through ONE emit home; governance recognizes `paused` as a non-failure terminal. The continuation is a core model, serialized into the events (opaque to the BFF — AD-12). The resume request validates user binding and plan binding, removes the decided names from the resumed approval set (the decision IS the approval — no re-pause loop), and dispatches the carried idempotency key. The errand pipeline (find → pause → execute → confirm) is the first consumer. BFF frames, the decision endpoint and client surfaces are plan-3.

**Tech Stack:** Python 3.11, pydantic v2, pytest (no pytest-asyncio — `asyncio.run(_scenario())` idiom), ruff.

**Spec:** `docs/adr/agentic-006-pipelines-and-pause-as-run-outcome.md` (Decision §3–§6, §8 errand), `docs/superpowers/specs/2026-11-25-agentic-iteration-2-architecture-design.md` §3.2 (what a runtime may NEVER emit), §5 (pipelines and pause), §5.5 (continuation), §6.1–§6.3 (wire contract core half), §8.4 (unknown write outcome → confirm reads; retry safety). The ADR argues; the spec details — executors read both. Review r1 (2026-11-28) verified the anchors against the code: governance.py `_CORE_OUTCOMES`/:102-115, dispatcher.py:84/:122, registry.py `scoped()`:111-120, app.py `_mcp_bindings`:447-457 + `_TERMINAL_EVENT_KINDS`:77, mock server.py idempotency.

## Global Constraints

- **No write without approval, ever.** A `risk: write` entry whose `requires_approval` is false is a loader refusal (the lie rule). Only `requires_approval: true` entries load into the approval route.
- **The write happens exactly once** — the pause records the pending call WITH its idempotency key (minted at pause, carried in the continuation); the resumed segment's execute step IS that call, through the dispatcher, transmitting the CARRIED key. No step calls a write tool by itself; a retried resume hits the mock's dedupe, not a second write.
- **The dispatcher is the only path to a tool**, and it intercepts approval BEFORE `tool_call_started` (no started-without-finished — contract C4; the §7.4 audit never reads a crashed call).
- **The runtime never emits** `run_started`/`run_finished`/`run_paused`/`run_error`/`verdict` (design §3.2 — `run_paused` named explicitly). The trigger records + cancels; the CORE emits the pair at the paused outcome. ONE emit home for both triggers (approval + input pause). Executors never emit (the runner is the pipeline's only emitter — C4's pin).
- **AD-12**: no new persistence in the core. The continuation is serialized INTO the emitted events; storing it on the turn is the BFF's job (plan-3).
- **AD-5/AD-8**: the event vocabulary is closed and seam-owned; additions are additive seam kinds (`pause_requested`, `run_paused`) — never BFF frame names (the vocabulary guard enforces mechanically — it iterates the enum).
- **Everything counts** (AD-6): the resumed segment has its own monitor; usage records carry `pipeline_id` (S5 landed it); the resumed usage outcome is `paused` when it pauses again.
- **Decision value safety**: an input decision outside the declared options is refused with an error — it never reaches the tool's arguments.
- **The approval fact survives `scoped()`**: stored on `_RegisteredTool`, never a registry-level side set (a step's scoped registry would otherwise dispatch an approval write unapproved).
- The pin idiom is `asyncio.run(_scenario())` (no pytest-asyncio). Ruff clean after every task. Every new assertion names the production change that flips it (mutation gate).

---

### Task 1: The seam events — `pause_requested`, `run_paused`, and the ONE terminal-kinds helper

**Files:**
- Modify: `components/agent-service/agent/events.py` (EventKind; a `_terminal_kinds()` frozenset helper)
- Modify: `components/agent-service/app.py` (`_TERMINAL_EVENT_KINDS`:77 consumes the helper — one source of truth)
- Test: `components/agent-service/tests/test_agent_events.py`

**Interfaces:**
- Produces: `EventKind.PAUSE_REQUESTED = "pause_requested"`, `EventKind.RUN_PAUSED = "run_paused"`; `events.terminal_kinds() -> frozenset[EventKind]` (PUBLIC — governance, the driver and the app's terminal set consume THIS; app.py's `_TERMINAL_EVENT_KINDS` becomes a consumer, not a second hand-set). `run_paused` is terminal (the same rank as `run_finished`/`run_error`); `run_finished` keeps its meaning (an answer was delivered).

- [ ] **Step 1: the failing test** — in `test_agent_events.py`:

```python
def test_the_pause_pair_is_seam_owned_and_terminal():
    """ADR agentic-006 §3: a pause ends a segment. pause_requested carries
    the pause for display; run_paused is the TERMINAL event of a paused
    segment — the same rank as run_finished/run_error — and the helper
    (not a hand-set) is what the governance, the driver and the app's
    terminal set read. Neither name collides with a BFF frame (the guard
    below enforces mechanically)."""
    from agent import events
    kinds = {kind.value for kind in EventKind}
    assert "pause_requested" in kinds
    assert "run_paused" in kinds
    values = {k.value for k in events.terminal_kinds()}
    assert {"run_finished", "run_error", "run_paused"} <= values


def test_the_app_terminal_set_is_the_helpers_consumer():
    """One source of truth: app._TERMINAL_EVENT_KINDS reads the helper —
    a hand-edited second set would drift the first time a terminal kind
    is added (r1 finding 1)."""
    import app as app_module
    from agent import events
    assert app_module._TERMINAL_EVENT_KINDS == events.terminal_kinds()
```

(If app.py's terminal set is spelled differently today — read :77 first — the test asserts the EQUALITY after the consumer swap, which is the pin.)
- [ ] **Step 2: run red** — `pytest tests/test_agent_events.py -q` → FAIL (kinds absent, helper absent).
- [ ] **Step 3: implement** — the two members; the public `terminal_kinds()`; app.py consumes it. Docstrings name ADR agentic-006 §3.
- [ ] **Step 4: green** — events + app suites; the BFF `agent-frame-writer.test.js` pins stay UNTOUCHED and green (the writer ignores unknown kinds at debug level — plan-3's forward compat, already true).
- [ ] **Step 5: commit** — `feat(pause): the seam's pause pair and the one terminal-kinds helper`.

---

### Task 2: The interception mechanism — registration fact, dispatcher check, adapter meta hop

**Files:**
- Modify: `components/agent-service/agent/registry.py` (`_RegisteredTool.approval: bool`; `build_registry` param; `approval_required(name)`)
- Modify: `components/agent-service/capabilities/adapters/dispatcher.py` (the interception: BEFORE the started emission — the docstring's "one exception" becomes two)
- Modify: `components/agent-service/app.py` (`_mcp_bindings` passes `requires_approval=entry.requires_approval` into `McpToolBinding` — r1 finding 4: today the fact dies at :447-457)
- Modify: `components/agent-service/capabilities/adapters/mcp.py` (`McpServerAdapter.call(tool, arguments, timeout, *, meta=None)` — the `_meta` pass-through the mock's writes require)
- Test: `components/agent-service/tests/test_registry_scoped.py` (+ the scoped pin), `tests/test_adapters_mcp.py` or the adapter pins' home (the meta hop)

**The loader STAYS REFUSING in this task** (zero behavior change: the mechanism lands complete while the loader still refuses approval entries — the shipped catalog carries none). Task 3 lights it.

**Interfaces:**
- Consumes: `McpToolBinding.requires_approval` (exists, field :348); `ToolDispatcher.dispatch` (budget/token checks precede emission — read dispatcher.py:84's ordering first).
- Produces: `class ApprovalRequired(BaseException)` with `.name` + `.arguments` (BaseException: traverses executor error handling untouched, like CancelledError); `_RegisteredTool` carries `approval: bool = False`; `ToolRegistry.approval_required(name) -> bool` reads the registration; `scoped()` carries the flag mechanically (it rebuilds registrations — verify the build path carries the field, that IS the pin); the dispatcher raises `ApprovalRequired` after the budget/token checks, BEFORE emitting `tool_call_started`; its docstring names TWO pre-emission exceptions (unregistered, approval-required).

- [ ] **Step 1: failing tests**:

```python
def test_an_approved_write_intercepts_before_the_started_event():
    """ADR agentic-006 §3 + contract C4: the dispatcher intercepts an
    approved write BEFORE tool_call_started — the executor never runs,
    the pending call is the model's with its arguments as written, and
    the audit never reads a started without a finished. The interception
    rides the registration (a scoped registry still intercepts — a
    registry-level side set would lose the flag in scoped())."""
    executed = []

    async def _executor(arguments):
        executed.append(arguments)
        return {"ok": True}

    pairs = (
        (ToolDefinition(name="book_slot", description="d", parameters={"type": "object"}), _executor),
        (ToolDefinition(name="list_slots", description="d", parameters={"type": "object"}), _executor),
    )
    registry = build_registry(pairs, approval_names=frozenset({"book_slot"}))
    assert registry.approval_required("book_slot")
    assert not registry.approval_required("list_slots")
    # the scoped view KEEPS the fact (r1 finding 5)
    scoped = registry.scoped(("book_slot",))
    assert scoped.approval_required("book_slot")
    with pytest.raises(ApprovalRequired) as paused:
        asyncio.run(scoped.dispatch("book_slot", {"slot": "s9"}))
    assert paused.value.arguments == {"slot": "s9"}
    assert executed == []


def test_the_interception_fires_before_the_started_emission():
    """C4: a dispatcher whose emitter records the kinds shows NO
    tool_call_started for an intercepted call (the events list carries
    none — the emission ordering is the pin; the r1 finding 3)."""
```

(the emitter-recording fixture is the loop/dispatcher tests' existing shape — read how `tool_call_started` pins capture emissions, reuse it.)
- [ ] **Step 2: run red** — `build_registry` takes no `approval_names`; `approval_required` absent.
- [ ] **Step 3: implement** — the registration field; the dispatcher check (after budget/token, before emission; `raise ApprovalRequired(name=..., arguments=dict(arguments))`); `_mcp_bindings` passes the fact (the binding's `requires_approval` finally reaches `build_registry` via the host factory — grep where the factory's pairs reach `build_registry` and thread `approval_names` from the sources' bindings); the adapter's `meta=` keyword (pass-through to `call_tool(..., meta=meta)` — the mcp SDK's ClientSession accepts it; NO caller transmits a key yet — Task 6 mints and carries it).
- [ ] **Step 4: green** — registry, dispatcher, adapter, app suites. The S6p1 tripwire test (`test_a_requires_approval_binding_reaching_the_source_raises`) conflicts NOW (the loader still refuses → the real path never builds approval bindings → the source guard stays CORRECT in this task) — it stays green, untouched; its deletion belongs to Task 3.
- [ ] **Step 5: commit** — `feat(pause): the registration-fact interception — before the started event, through scoped()`.

---

### Task 3: The loader lights approval — the whole chain enforcement-complete

**Files:**
- Modify: `components/agent-service/tool_catalog.py` (`_refusal`, module docstring)
- Modify: `components/agent-service/agent/sources.py` (DELETE the source guard block in `McpToolSource.tools()` — the real path now builds approval bindings legitimately; `McpToolBinding.requires_approval` STAYS, the fact travels)
- Test: `components/agent-service/tests/test_tool_catalog.py`, `tests/test_mcp_tool_source.py`

- [ ] **Step 1: failing tests** (loader):

```python
def test_an_approved_write_entry_loads(tmp_path):
    """Plan-2 lights the approval route: requires_approval: true loads —
    the dispatcher's interception (Task 2) is the enforcement, so a
    refused entry would be a lie in the other direction."""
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


def test_an_approval_on_a_read_is_also_routed(tmp_path):
    """requires_approval on a read is legal (a pipeline may want a read
    confirmed) — it loads and rides the same registration fact."""
    path = _write(tmp_path, [_entry(name="list_slots", source="mcp", server="scheduler", risk="read", requires_approval=True)])
    catalog = load_catalog(
        path,
        served_names={"document": SERVED["document"], "mcp": frozenset({"list_slots"})},
        ceiling=CEILING,
        server_scoped_sources=frozenset({"mcp"}),
    )
    assert catalog.entry("list_slots") is not None
```

- [ ] **Step 2: run red** — first and third FAIL (loader refuses approval entries today); second PASSES (already refused — keep as the regression pin, adjust its message assertion).
- [ ] **Step 3: implement** — `_refusal`:

```python
    if entry.risk == RISK_WRITE and not entry.requires_approval:
        return "it is a write without an approval: no write reaches a tool outside the approval pause"
```

Module docstring: "a write without an approval (the approval pause is the only write path — ADR agentic-006 §3)". Delete the source guard block AND its test (the registry's Task-2 pin is the successor — the intent survives).
- [ ] **Step 4: green** — catalog + source + registry + app suites (the full chain: a catalogued approved write now loads, binds, registers, and intercepts — pin the CHAIN once in `test_assembly_mcp_source.py` with a temp catalog carrying an approval entry: the registry reports `approval_required("book_slot")`).
- [ ] **Step 5: commit** — `feat(pause): the loader lights approval — a write without approval is still a refusal`.

---

### Task 4: The paused segment — the trigger records, the CORE emits

**Files:**
- Modify: `components/agent-service/agent/runtime.py` (`OUTCOME_PAUSED = "paused"`; `LoopResult.pending_calls`)
- Modify: `components/agent-service/agent/loop.py` (on `ApprovalRequired`: record the pending call, cancel the token, end with the paused outcome — NO emission here)
- Modify: `components/agent-service/agent/governance.py` (`_CORE_OUTCOMES` gains `paused`; `governed_run` returns it WITHOUT `_fail` — r1 finding 1: today any non-ANSWERED outcome becomes run_error AFTER the fact)
- Modify: `components/agent-service/pipelines/driver.py` + `runner.py` (a paused outcome propagates as the segment outcome, not an error)
- Modify: `components/agent-service/agent/orchestrator.py` (the ONE emit home: at the paused outcome, emit `pause_requested` then `run_paused`, assemble + serialize the continuation — r1 finding 2: a runtime may NEVER emit run_paused, design §3.2)
- Test: `tests/test_agent_loop.py` (trigger side), `tests/test_agent_orchestrator.py` (emission side + the full-path pin)

**Interfaces:**
- Consumes: Task 1's `terminal_kinds()`; `Continuation` (Task 5 — Task 4 lands BEFORE Task 5 in file order but the orchestrator's serialization imports it; land Task 5 FIRST if the worker tasks run strictly in order — the DEPENDENCY ORDER is 1, 2, 3, 5, then 4. The task numbers below keep the plan's reading order; the executor runs 4 after 5.)
- Produces: `OUTCOME_PAUSED`; `RunResult.pending_calls: tuple[tuple[str, dict], ...]` (the loop's result class is `RunResult` in runtime.py — r2's naming note); the orchestrator emits both events through the SAME payload helper every seam event uses; the continuation mint lives in ONE home (`agent/pause.py`: `mint_continuation(...)` + `emit_pause(...)` — the pause STEP of Task 7 consumes the same two functions; r1 finding 9 assigns the mint site HERE).

- [ ] **Step 1: failing tests** — the loop-side pin (the trigger records + cancels, emits NOTHING):

```python
def test_an_approved_write_ends_the_segment_paused_without_emitting():
    """ADR agentic-006 §3 + design §3.2: the loop RECORDS the pending
    call and cancels the token; the RUNTIME emits no run_paused (a
    runtime may never emit it). The events list carries neither pause
    kind — the orchestrator owns the emission (the next pin)."""
    events = []
    token = CancellationToken()
    result = asyncio.run(AgentLoop().run(_paused_inputs(registry, events, token)))
    assert result.outcome == OUTCOME_PAUSED
    assert result.pending_calls == (("book_slot", {"slot": "s2"}),)
    assert token.is_cancelled
    assert not {"pause_requested", "run_paused"} & {e["kind"] for e in events}
```

The orchestrator-side pin (the CORE emits, and the FULL path is honest):

```python
def test_the_full_pause_path_ends_with_run_paused_never_run_error():
    """r1 finding 1: governance must recognize paused — the orchestrator
    emits pause_requested then run_paused (terminal) and the run ends
    WITHOUT run_error after it (today every non-ANSWERED outcome falls
    through governed_run's _fail). run_paused is the LAST event."""
    # fixture: the orchestrator path (governed_run), a registry carrying
    # the approval set, a scripted model whose first turn calls the write
    kinds = [e["kind"] for e in events]
    assert kinds.count("pause_requested") == 1
    assert kinds.index("pause_requested") < kinds.index("run_paused")
    assert kinds[-1] == "run_paused"
    assert "run_error" not in kinds
    continuation_raw = _last_pause_payload(events)["continuation"]
    assert parse_continuation(continuation_raw) is not None
```

- [ ] **Step 2: run red.**
- [ ] **Step 3: implement** — loop: catch `ApprovalRequired` → record + cancel + paused outcome (no emission). governance: `paused` in the outcome set, returned untouched. driver/runner: the paused outcome propagates. orchestrator: at the paused outcome → `mint_continuation` + `emit_pause` in `agent/pause.py` (the payload: `pause_id` uuid4-hex, `kind`, items `[{tool, label, argument_summary, risk}]` with `argument_summary` a `MESSAGE_TRUNCATION`-cut bounded repr, `options` when present, `continuation` serialized).
- [ ] **Step 4: green** — loop, orchestrator, governance, driver suites + the run-lifecycle pins.
- [ ] **Step 5: commit** — `feat(pause): the trigger records, the core emits — governed, never run_error`.

---

### Task 5: The continuation — bound, expiring, carrying the idempotency key

**Files:**
- Create: `components/agent-service/agent/continuation.py` (+ `agent/pause.py` if Task 4 did not create it — the mint/emit home)
- Test: `components/agent-service/tests/test_continuation.py`

**Interfaces:**
- Produces:

```python
class PendingCall(BaseModel):
    """One call waiting for its decision (§5.4). The idempotency key is
    DERIVED (turn + call — §4.9) at pause and carried in the continuation
    (§8.4's retry safety: every resume is a NEW run — the key, not the
    run, makes the write exactly-once; a turn retry derives the same
    key)."""
    tool: str
    arguments: dict
    kind: Literal["approval", "input"]
    label: str
    argument_summary: str
    risk: Literal["read", "write"]
    idempotency_key: str          # DETERMINISTIC (§4.9): sha256(user_id + "\x00" + question + "\x00" + tool + "\x00" + canonical_json(arguments)).hexdigest()[:32] — minted at pause, carried. A user retrying the TURN (new run, new pause, same question) derives the SAME key → the mock's dedupe absorbs the second write; a different turn derives a different one. uuid4 would reintroduce the double-write hole §4.9 exists to close (r2 finding N2). The turn identity is (user_id, question) — the fields the §6.1 contract carries; NO new request field (no §6.1 divergence).
    options: tuple[str, ...] = ()
    template_slot: str | None = None

class Continuation(BaseModel):
    version: Literal[1]
    pipeline: str                 # "simple" for a simple run's pause
    step_index: int
    pending_calls: tuple[PendingCall, ...]
    step_outputs: tuple[str, ...]
    user_id: str
    run_id: str                   # audit data — the resume does NOT check it (r1 finding 8)
    minted_at: float
    lifetime_s: int               # AGENT_PAUSE_TTL, carried at mint

    def expired(self, now: float) -> bool: ...
    def refuses_user(self, user_id: str) -> str | None:
        """The user-mismatch reason, or None. The RUN binding has no
        core-checkable counterpart (the request re-names no run id —
        §6.1 fixes resume = {continuation, decisions[]}); the plan
        binding is the replay guard (Task 6 checks request.plan ==
        self.pipeline)."""
```

`serialize_continuation`/`parse_continuation` as r1 reviewed (compact JSON; parse of a truncated/corrupt payload → None, never a crash).

- [ ] **Step 1: failing tests** — user-binding refusal; expiry (minted_at - lifetime → expired); corrupt parse → None; round-trip equality including the key.
- [ ] **Step 2: run red.** **Step 3: implement.** **Step 4: green.**
- [ ] **Step 5: commit** — `feat(pause): the continuation — user-bound, expiring, carrying the write's idempotency key`.

---

### Task 6: The resume — one decision per call, the carried key dispatched once, no re-pause

**Files:**
- Modify: `components/agent-service/app.py` (`RunRequestBody.resume: ResumeBody | None`; the run surface's resume branch)
- Modify: `components/agent-service/agent/orchestrator.py` (the resume path)
- Modify: `components/agent-service/pipelines/runner.py` (start-at-index for pipelines) + the `"simple"` resume path (re-dispatch the pending call, then finish — `resolve_pipeline` knows no `"simple"`, r1 finding 9)
- Test: `tests/test_app_runs.py` (+2), `tests/test_agent_orchestrator.py` (+resume path with a registry that CARRIES the approval set — r1 finding 6: loop fixtures would mask the re-pause)

**Interfaces:**

```python
class PauseDecision(BaseModel):
    call_index: int
    approve: bool | None = None
    chosen_option: str | None = None

class ResumeBody(BaseModel):
    continuation: str
    decisions: tuple[PauseDecision, ...]
```

The resume branch, ORDERED: parse (None → `run_error`, ONE terminal like a bad plan) → `expired()` (→ `run_error` naming the lifetime) → `refuses_user(caller)` (→ `run_error`) → **plan binding: `request.plan or "simple"` must equal `continuation.pipeline`** (→ `run_error` naming both — the replay guard; r1 finding 8's option (a)) → decisions cover every pending call exactly once (count/index mismatch → `run_error` naming the indices) → an input decision outside `options` (→ `run_error` naming the option set; never reaches the tool). **Then the resumed registry assembles with the decided names REMOVED from its approval set** (the decision IS the approval — a resumed registry that still carries book_slot would intercept again forever; r1 finding 6). The pending call dispatches THROUGH the registry; the key's transport to the adapter is the EXECUTOR BINDING, not a Protocol change (r2 finding N1): at resume assembly the pending call's executor pair is rebuilt through `_make_mcp_executor` with the carried key bound in (one new keyword on that factory in `agent/sources.py` — the closure calls `binding.adapter.call(..., meta={"idempotency_key": key})`; Task 2's adapter hop receives it). No `ToolExecutor` Protocol change, no second dispatch path — the document executor and `measurement/probe.py` are untouched. `agent/sources.py` joins this task's file list for the factory keyword. A resumed segment that pauses again emits a NEW continuation (chaining allowed); its usage outcome is `paused` (the non-streaming `paused: true` mapping is the BFF's — plan-3; the CORE owes the usage record's outcome only, r1 finding 10).

- [ ] **Step 1: failing wire pins**:

```python
def test_a_resume_dispatches_the_carried_key_exactly_once():
    """ADR agentic-006 §5: the resumed execute step IS the pending call —
    through the dispatcher, with the recorded arguments and the CARRIED
    idempotency key (the mock's dedupe contract makes a retried resume
    safe; §8.4). The adapter call captures meta; a second dispatch never
    happens."""

def test_a_resumed_registry_does_not_re_pause_the_decided_call():
    """r1 finding 6: the resumed approval set EXCLUDES the decided names
    — a set that still carried book_slot would intercept the very call
    the decision approved (approve-forever chain). The fixture's registry
    genuinely carries the approval set (loop-level fixtures mask it)."""

def test_a_resume_into_a_different_pipeline_is_refused():
    """The plan binding: continuation.pipeline=errand, request.plan=simple
    (or absent) → run_error naming both — the replay guard the core CAN
    check (r1 finding 8)."""
```

- [ ] **Step 2: run red.** **Step 3: implement** (the ordered checks; the approval-set exclusion at assembly; the carried-key meta; the simple path). **Step 4: green** — app + orchestrator + runner suites. **Step 5: commit** — `feat(pause): the resume — one decision per call, the carried key dispatched once, no re-pause`.

---

### Task 7: The pause step — input pauses through the SAME mint/emit home

**Files:**
- Modify: `components/agent-service/pipelines/base.py` (`StepSpec.pause: PauseSpec | None = None`; `PauseSpec`)
- Modify: `components/agent-service/pipelines/steps.py` (`run_pause_step`: build the `PendingCall` (kind="input", template, `template_slot`, options evaluated from prior outputs, `idempotency_key` minted HERE), record pending, cancel the token, end the segment paused — NO emission in the executor; the orchestrator's Task-4 home emits, consuming the SAME `agent/pause.py` functions)
- Test: `tests/test_pipeline_steps.py`

**Interfaces:**

```python
@dataclass(frozen=True)
class PauseSpec:
    """The pipeline-declared pause (§5.4 input kind): the tool whose call
    is pending, the ONE argument slot the decision fills, the options
    callable (evaluated at pause time from the step outputs), the label."""
    tool: str
    template: dict                 # the call's arguments; ONE value is the slot marker "{slot}"
    slot: str
    options: Callable[..., tuple[str, ...]]
    label: str
```

- [ ] **Step 1: failing test** — a two-step pipeline (agent → pause): the PendingCall carries the fixed template args + the minted key; options evaluated from the agent step's output; the runner records the pause as the segment outcome (pending_calls + continuation), NOT an error; the events show the pair emitted by the orchestrator-level home, not the executor.
- [ ] **Step 2: run red.** **Step 3: implement.** **Step 4: green.**
- [ ] **Step 5: commit** — `feat(pause): the pause step — input pauses through the one emit home`.

---

### Task 8: The errand pipeline — find, pause, execute, confirm

**Files:**
- Create: `components/agent-service/pipelines/errand.py`
- Test: `components/agent-service/tests/test_errand_pipeline.py`

Per §5.6: `find` (agent, tools `scheduler.list_slots` + `search_knowledge`, required) → pause (input: `scheduler.book_slot`, template `{slot_id: "{slot}", patient_name: ...}` — `book_slot`'s real arguments are `slot_id`/`patient_name` (the `date` belongs to `list_slots`); read `components/mock-scheduler/server.py` FIRST and copy the shape verbatim), options = slot ids parsed from find's output) → `execute` (resume step — the recorded call, the CARRIED key, required) → `confirm` (direct step: `scheduler.get_appointment` with the booked id, then the verdict; required — the read-after-write settles an unknown write outcome, §8.4).

- [ ] **Step 1: failing test** — the FULL round-trip on scripted doubles: find answers slot ids → pause emits the pair + a continuation whose options are exactly the found ids and whose pending call carries the minted key → resume with a valid option dispatches `book_slot` ONCE with that key in meta (executor captures both) → confirm dispatches `get_appointment` → run_finished. Mutation gates: eager execution at pause time (write before the decision) → the exactly-once pin red; widened option validation → the outside-option pin red; a resumed approval set that still carries book_slot → the no-re-pause pin red.
- [ ] **Step 2: run red.** **Step 3: implement.** **Step 4: green.**
- [ ] **Step 5: commit** — `feat(pause): the errand pipeline — find, pause, execute, confirm`.

---

### Task 9: The deployment knob — `AGENT_PAUSE_TTL` across the four channels

**Files:**
- Modify: `components/agent-service/app.py` (knob read; default `86400` s), `docker-compose.yaml`, `deploy/ansible/templates/env.j2`, root `env`, `deploy/ansible/…/group_vars/all.yml` (the `agent_mcp_server_scheduler_url` precedent)
- Test: `tests/config-validator/__tests__/agent-service.test.js` (+1)

- [ ] **Step 1: failing JS pin** — the documentation-channel coverage (env, env.j2, group_vars; the compose leg in the sibling pin). **Step 2: run red.** **Step 3: wire the four channels** (`AGENT_PAUSE_TTL=${AGENT_PAUSE_TTL:-86400}`; the knob feeds `lifetime_s` AT MINT — the resume validates against the CONTINUATION's carried value, so a knob change never strands a live pause). **Step 4: green** (validator + continuation suites). **Step 5: commit** — `feat(pause): the AGENT_PAUSE_TTL knob across the four channels`.

---

### Task 10: The architecture ratchet + the honest accounting

- [ ] **Step 1:** `pytest tests/test_architecture.py -q` — fix the classification lists the new modules break.
- [ ] **Step 2:** the errand's declared caps join the fit-check surface (the S5 discipline: the caps sum ≤ the segment minus `SEGMENT_STEP_RESERVE`).
- [ ] **Step 3:** full component suite + ruff. **Step 4: commit** — `chore(pause): the architecture ratchet and the errand's declared caps`.

---

## What this plan does NOT build (the plan-3 boundary)

- **BFF frames**: the `agent_pause` client frame, `agent_activity.step` (the CORE's step events are complete from S5), the non-streaming `paused: true` mapping (the CORE owes the usage outcome only).
- **The decision endpoint** — ownership, single use, storage on the `queries` record.
- **Web + mobile surfaces** and the E2E round-trip.
- **The shipped catalog's approval entry**: Task 8's pipeline needs `book_slot` catalogued — add it to `configs/agent/tool-catalog.json` IN Task 8 (with `requires_approval: true`), so the slice leaves the deployment ready for plan-3's E2E. The validator's catalog-content pins (if any pin the shipped entries) extend in the same task.

## Execution order

The task numbers are the reading order; the DEPENDENCY order is **1 → 2 → 3 → 5 → 4 → 6 → 7 → 8 → 9 → 10** (Task 4's orchestrator imports Task 5's continuation; the pause step of Task 7 reuses Task 4's home).

## Self-review notes (r1 applied)

- r1's nine importants are folded in: the terminal-kinds helper (1), the CORE-only emission (2), the pre-started interception (3), the loader/binding ordering with the full-chain commit (4), the registration-fact approval (5), the resumed-set exclusion (6), the minted-and-carried idempotency key with the adapter meta hop (7), the plan-binding replay guard replacing the tautological run check (8), the named mint home + the "simple" resume path (9), the usage-outcome placement for the non-streaming flag (10).
- The §6.1 contract stays verbatim: `resume = {continuation, decisions[]}` — no echoed run id field; the replay guard is the plan binding (the r1 finding 8 option (a), chosen over diverging from §6.1).
