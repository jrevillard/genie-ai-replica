# S5 — Pipeline core and extended research — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Pipelines as core code above the runtime port (`pipelines/` package), the `plan` field in the run request, the extended-research pipeline, and the BFF's `agent_activity.step` projection — per ADR agentic-006, spec §5.1–§5.3, §5.6, §6.1–§6.3, gate §10.4 + §10.7.

**Architecture:** A pipeline driver implements the `RuntimeDriver` port, so `governed_run` wraps the whole pipeline ONCE — the handshake, the delivery, the verification and the terminal are the core's existing envelope, unchanged. Each agent step is one run ON the runtime port (`AgentLoop` with per-step scoped registry + instruction). Fan-out = parallel branches under the ONE segment monitor (AD-6: everything counts once). No pause: `pause_requested`/`run_paused`, the continuation, the decision endpoint and the `agent_pause` frame are S6 and are NOT built here.

**Tech Stack:** Python 3.11 (pydantic, dataclasses, asyncio), Node.js BFF (CommonJS + Jest).

**Spec:** `docs/superpowers/specs/2026-11-25-agentic-iteration-2-architecture-design.md` (§5, §6, §10.4, §10.7, §11 S5) + `docs/adr/agentic-006-pipelines-and-pause-as-run-outcome.md` (points 1, 2, 6 — point 3/4/5/7 are S6).

## Global Constraints

- AD-5: the seam event vocabulary stays CLOSED and seam-owned; the additions are `step_started` / `step_finished` ONLY (never a BFF frame name — the vocabulary test pins this).
- AD-6: the BFF owns the end-to-end deadline; the agent-phase monitor stays the ONE source of every counter. A fan-out does NOT fork monitors — branches share the segment's monitor.
- AD-8: the five client event types are preserved verbatim; `agent_activity` gains an OPTIONAL `step` field; no other client change.
- AD-9/§6.1: `RunRequestBody` keeps `extra="forbid"`; `plan` is OPTIONAL; absent means a simple run = today's behavior, byte-identical at the envelope level.
- A required step's failure ends the run with `run_error`; an optional step is skipped and recorded. NO silent fallback (ADR-006 §1).
- An unknown `plan` ends with `run_error` (ADR-006 §2) — through the orchestrator's existing build-failure path (run_started with the degraded record, `RUN_ERROR`, error outcome).
- NO new deployment knobs (fixed pipelines first; caps are code-declared constants in the pipeline module). No compose change → no `check-runtime.sh` re-run. No env-template or config-validator change.
- NO pause code: no `pause_requested`, no `run_paused`, no `resume` field, no continuation model. S6 owns them.
- The existing suites stay green: agent-service pytest, BFF jest, config-validator jest (its pin counts e2e specs — untouched here).
- Every new test must be able to RED (mutation gate): each pin names the production change that flips it.

---

### Task 1: The step model, the runner and the step events

**Files:**
- Modify: `components/agent-service/agent/events.py` (EventKind + vocabulary)
- Create: `components/agent-service/pipelines/__init__.py`, `components/agent-service/pipelines/base.py`, `components/agent-service/pipelines/runner.py`
- Test: `components/agent-service/tests/test_pipelines_runner.py`, `components/agent-service/tests/test_event_vocabulary.py` (extend — the closed-vocabulary test already exists; find it with `grep -rn "_vocabulary_never_carries" tests/`)

**Interfaces:**
- Consumes: `EventEmitter.emit(kind, payload, call_id=None)` (`agent/events.py`).
- Produces (later tasks rely on these exact names):
  - `EventKind.STEP_STARTED`, `EventKind.STEP_FINISHED` (`agent/events.py`)
  - `pipelines.base.StepBudget(max_model_calls: int, wall_clock_share_seconds: float)` — frozen dataclass
  - `pipelines.base.StepSpec(name: str, kind: str, tools: tuple[str, ...], required: bool, budget: StepBudget)` — frozen dataclass; `kind` is `"agent" | "direct" | "fanout"`
  - `pipelines.base.PipelineSpec(name: str, steps: tuple[StepSpec, ...])` — frozen dataclass
  - `pipelines.base.PipelineStepError(RuntimeError)` — a required step's failure
  - `pipelines.base.StepRecord` — frozen dataclass: `name: str`, `status: str` (`"finished" | "skipped"`), `output: str | None`, `reason: str | None`
  - `pipelines.runner.PipelineRunner(spec, executors: dict[str, Callable], monitor, emitter)` with `async def run_step(self, record_in: StepRecord | None, step_input: dict) -> StepRecord` — see below; `executors` maps kind → `async def executor(spec: StepSpec, step_input: dict) -> str` (the runner never knows how a kind runs).

- [ ] **Step 1: Write the failing vocabulary test** (the additions must be seam-owned; the test that fails first is the EventKind pin)

```python
# tests/test_event_vocabulary.py — extend the existing file's class/module
def test_step_events_are_seam_owned_additions():
    # The S5 additions exist and stay seam-owned: they are pipeline
    # progress, not client frames.
    assert EventKind.STEP_STARTED.value == "step_started"
    assert EventKind.STEP_FINISHED.value == "step_finished"
    # A BFF frame name never enters the vocabulary (the existing
    # convention, now pinned against the additions too).
    for kind in EventKind:
        assert not kind.value.startswith("agent_")
```

Run: `cd components/agent-service && pytest tests/test_event_vocabulary.py -x -q`
Expected: FAIL — `AttributeError: STEP_STARTED`.

- [ ] **Step 2: Add the two kinds** in `agent/events.py` inside `EventKind`, after `VERDICT = "verdict"`, with the docstring line the closed set deserves:

```python
    VERDICT = "verdict"
    # S5 (ADR agentic-006): pipeline progress, emitted by the pipeline
    # runner (core code). Not a BFF frame name — the BFF projects both
    # onto agent_activity's optional `step` field (agent-frame-writer.js).
    STEP_STARTED = "step_started"
    STEP_FINISHED = "step_finished"
```

Run the same command. Expected: PASS.

- [ ] **Step 3: Write the failing runner tests** (`tests/test_pipelines_runner.py`)

```python
import asyncio

import pytest

from pipelines.base import (
    PipelineSpec,
    PipelineStepError,
    StepBudget,
    StepSpec,
)
from pipelines.runner import PipelineRunner


class RecorderEmitter:
    """The test's event sink: records (kind, payload) pairs in order."""

    def __init__(self):
        self.events = []

    def __call__(self, event):
        self.events.append((event.kind.value, dict(event.payload or {})))


class CountingMonitor:
    """A stand-in for RunBudgetMonitor exposing ONLY what the runner
    reads: the model-call count (the real monitor's property surface is
    wider; the runner reads `model_calls` and `elapsed_seconds`)."""

    def __init__(self):
        self.calls = 0

    @property
    def model_calls(self):
        return self.calls

    @property
    def elapsed_seconds(self):
        return 0.0


def _spec(*steps, name="p1"):
    return PipelineSpec(name=name, steps=steps)


AGENT = "agent"
DIRECT = "direct"


def _agent_step(name, *, required=True, calls=1, max_calls=2):
    return StepSpec(
        name=name,
        kind=AGENT,
        tools=(),
        required=required,
        budget=StepBudget(max_model_calls=max_calls, wall_clock_share_seconds=30.0),
    ), calls


@pytest.mark.asyncio
async def test_steps_run_in_order_with_one_event_pair_each():
    spec = _spec(_agent_step("a")[0], _agent_step("b")[0])
    emitter = RecorderEmitter()
    monitor = CountingMonitor()

    async def executor(step_spec, step_input):
        return f"out:{step_spec.name}"

    runner = PipelineRunner(spec, {AGENT: executor, DIRECT: None}, monitor, emitter)
    records, state = await runner.run({"question": "q"})
    assert [r.name for r in records] == ["a", "b"]
    assert all(r.status == "finished" for r in records)
    assert state == {"a": "out:a", "b": "out:b"}
    kinds = [k for k, _ in emitter.events]
    assert kinds == ["step_started", "step_finished", "step_started", "step_finished"]
    assert emitter.events[0][1] == {"step": "a", "plan": "p1"}
    assert emitter.events[1][1] == {"step": "a", "status": "finished", "plan": "p1"}


@pytest.mark.asyncio
async def test_required_failure_raises_and_stops_the_pipeline():
    spec = _spec(_agent_step("a")[0], _agent_step("b")[0])

    async def executor(step_spec, step_input):
        if step_spec.name == "a":
            raise RuntimeError("the model refused")
        return "out:b"

    runner = PipelineRunner(spec, {AGENT: executor, DIRECT: None}, CountingMonitor(), RecorderEmitter())
    with pytest.raises(PipelineStepError, match="the model refused"):
        await runner.run({"question": "q"})


@pytest.mark.asyncio
async def test_optional_failure_is_skipped_and_recorded_and_the_run_continues():
    failing = StepSpec(
        name="plan_queries", kind=AGENT, tools=(), required=False,
        budget=StepBudget(max_model_calls=2, wall_clock_share_seconds=30.0),
    )
    after = StepSpec(
        name="synthesize", kind=AGENT, tools=(), required=True,
        budget=StepBudget(max_model_calls=2, wall_clock_share_seconds=30.0),
    )
    spec = _spec(failing, after)

    async def executor(step_spec, step_input):
        if step_spec.name == "plan_queries":
            raise RuntimeError("transient")
        return "out:syn"

    runner = PipelineRunner(spec, {AGENT: executor, DIRECT: None}, CountingMonitor(), RecorderEmitter())
    records, state = await runner.run({"question": "q"})
    assert records[0].status == "skipped"
    assert "transient" in records[0].reason
    assert records[1].status == "finished"
    assert state["synthesize"] == "out:syn"
    assert state.get("plan_queries") is None


@pytest.mark.asyncio
async def test_a_step_over_its_model_call_cap_is_a_step_failure():
    step, _ = _agent_step("a", required=True, max_calls=1)
    spec = _spec(step)

    async def executor(step_spec, step_input):
        return "out:a"

    class ThreeCallMonitor(CountingMonitor):
        @property
        def model_calls(self):
            return 3  # the delta 3 > the cap 1

    runner = PipelineRunner(spec, {AGENT: executor, DIRECT: None}, ThreeCallMonitor(), RecorderEmitter())
    with pytest.raises(PipelineStepError, match="model-call cap"):
        await runner.run({"question": "q"})


@pytest.mark.asyncio
async def test_a_direct_step_receives_the_state_and_returns_its_output():
    step = StepSpec(
        name="count", kind=DIRECT, tools=(), required=True,
        budget=StepBudget(max_model_calls=0, wall_clock_share_seconds=0.0),
    )
    spec = _spec(step)

    async def executor(step_spec, step_input):
        return f"direct:{step_input['question']}"

    runner = PipelineRunner(spec, {AGENT: None, DIRECT: executor}, CountingMonitor(), RecorderEmitter())
    records, state = await runner.run({"question": "q"})
    assert state["count"] == "direct:q"
```

Run: `cd components/agent-service && pytest tests/test_pipelines_runner.py -x -q`
Expected: FAIL — `ModuleNotFoundError: No module named 'pipelines'`.

- [ ] **Step 4: Write the minimal implementation**

`components/agent-service/pipelines/__init__.py`:

```python
"""Pipelines — core code above the runtime port (ADR agentic-006).

A pipeline is ordered, typed steps that pass serializable state. The
runner emits the seam's step events; the kinds themselves live in
:mod:`agent.events`. No pause here: ``pause_requested``, ``run_paused``
and the continuation are slice S6.
"""
```

`components/agent-service/pipelines/base.py`:

```python
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pipeline's typed vocabulary: specs, budgets, records.

A step is declared, never discovered. ``required`` and ``optional`` are
ADR agentic-006's failure contract: a required step's failure ends the
run with ``run_error`` (the runner raises :class:`PipelineStepError`,
which the core's envelope turns into the honest terminal); an optional
step is skipped and recorded. No silent fallback.
"""

from dataclasses import dataclass


@dataclass(frozen=True)
class StepBudget:
    """One step's share of the segment (ADR agentic-006 §6): a model-call
    cap and a wall-clock share, whose sum across the pipeline fits the
    segment's deadline minus the verification reserve. Code-declared
    constants of the pipeline module — not deployment knobs."""

    max_model_calls: int
    wall_clock_share_seconds: float


@dataclass(frozen=True)
class StepSpec:
    """One step's declaration. ``tools`` is the scoped subset of the run
    registry the step may dispatch (empty = no tools); ``kind`` selects
    the executor the runner calls."""

    name: str
    kind: str
    tools: tuple[str, ...]
    required: bool
    budget: StepBudget


@dataclass(frozen=True)
class PipelineSpec:
    name: str
    steps: tuple[StepSpec, ...]


class PipelineStepError(RuntimeError):
    """A required step failed: the run ends with ``run_error``."""


@dataclass(frozen=True)
class StepRecord:
    """One step's outcome, kept in run order: ``finished`` or ``skipped``
    (an optional step's failure). ``output`` is the step's serializable
    text output; a skipped step carries ``reason`` and no output."""

    name: str
    status: str
    output: str | None = None
    reason: str | None = None
```

`components/agent-service/pipelines/runner.py`:

```python
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pipeline runner: ordered steps, one event pair each, the failure
contract of ADR agentic-006 §1.

The runner is core code and the ONLY emitter of the step events; the
executors it calls (one per step kind) never emit them. The runner never
knows HOW a kind runs — the executor map is the pipeline's wiring — and
never touches the model, the dispatcher or the registry: a step's run ON
the runtime port is its executor's business (``pipelines.steps``).
"""

from collections.abc import Callable

import tracing

from agent.events import EventKind

from .base import PipelineSpec, PipelineStepError, StepRecord, StepSpec

# The runner's own message clamp: a step failure's reason rides the
# record and the events — never raw tool or model text.
_REASON_LIMIT = 200


class PipelineRunner:
    """Executes a :class:`PipelineSpec` step by step under the segment's
    ONE monitor (AD-6: everything counts once — the runner forks no
    counters). The caps are checked BETWEEN phases: a step's model-call
    delta over its declared cap is that step's failure (the required/
    optional contract applies); the wall-clock share is checked the same
    way, and the monitor's own ``check_wall_clock`` still governs every
    dispatch inside a step."""

    def __init__(self, spec: PipelineSpec, executors: dict[str, Callable], monitor, emitter) -> None:
        self._spec = spec
        self._executors = executors
        self._monitor = monitor
        self._emitter = emitter

    async def run(self, step_input: dict) -> tuple[list[StepRecord], dict]:
        """The whole pipeline to its records and its state (step name →
        output). A required failure raises :class:`PipelineStepError`."""
        state: dict = {}
        records: list[StepRecord] = []
        for spec in self._spec.steps:
            records.append(await self._run_one(spec, step_input, state))
        return records, state

    async def _run_one(self, spec: StepSpec, step_input: dict, state: dict) -> StepRecord:
        executor = self._executors.get(spec.kind)
        if executor is None:
            raise PipelineStepError(
                f"pipeline {self._spec.name!r} step {spec.name!r} declares kind "
                f"{spec.kind!r} with no executor wired"
            )
        self._emitter.emit(EventKind.STEP_STARTED, {"step": spec.name, "plan": self._spec.name})
        calls_before = self._monitor.model_calls
        with tracing.with_span(
            "agent.pipeline_step", attributes={"step": spec.name, "plan": self._spec.name}
        ) as step_span:
            try:
                output = await executor(spec, {"**state": None} if False else dict(step_input, prior_state=dict(state)))
            except Exception as failed:  # noqa: BLE001 — the failure IS the recorded outcome
                step_span.set_attribute("errored", "true")
                reason = f"{type(failed).__name__}: {str(failed)[:_REASON_LIMIT]}"
                if spec.required:
                    self._emitter.emit(
                        EventKind.STEP_FINISHED,
                        {"step": spec.name, "status": "failed", "reason": reason, "plan": self._spec.name},
                    )
                    raise PipelineStepError(
                        f"pipeline {self._spec.name!r} required step {spec.name!r} failed: {reason}"
                    ) from failed
                record = StepRecord(name=spec.name, status="skipped", output=None, reason=reason)
                self._emitter.emit(
                    EventKind.STEP_FINISHED,
                    {"step": spec.name, "status": "skipped", "reason": reason, "plan": self._spec.name},
                )
                return record
        over = (self._monitor.model_calls - calls_before) - spec.budget.max_model_calls
        if over > 0:
            reason = f"step {spec.name!r} spent {self._monitor.model_calls - calls_before} model calls over its cap {spec.budget.max_model_calls}"
            step_span.set_attribute("errored", "true")
            if spec.required:
                self._emitter.emit(
                    EventKind.STEP_FINISHED,
                    {"step": spec.name, "status": "failed", "reason": reason, "plan": self._spec.name},
                )
                raise PipelineStepError(reason)
            record = StepRecord(name=spec.name, status="skipped", output=None, reason=reason)
            self._emitter.emit(
                EventKind.STEP_FINISHED,
                {"step": spec.name, "status": "skipped", "reason": reason, "plan": self._spec.name},
            )
            return record
        state[spec.name] = output
        step_span.set_attribute("errored", "false")
        self._emitter.emit(
            EventKind.STEP_FINISHED,
            {"step": spec.name, "status": "finished", "plan": self._spec.name},
        )
        return StepRecord(name=spec.name, status="finished", output=output)
```

**Correction to Step 3's tests** (the interface the impl settles): the executor's `step_input` carries `prior_state` (the state so far, serializable). Fix the two tests that read `step_input['question']` / return simple outputs — they already work with this shape (`step_input` is the dict the runner passes; `question` stays a key of it). Keep `state` assertions as written.

Run: `cd components/agent-service && pytest tests/test_pipelines_runner.py tests/test_event_vocabulary.py -x -q`
Expected: PASS.

- [ ] **Step 5: Mutation check** — flip `required=False` to `True` in the impl's optional branch (or invert the raise) and confirm the required/optional pins go red; revert.

- [ ] **Step 6: Commit**

```bash
git add components/agent-service/pipelines components/agent-service/agent/events.py components/agent-service/tests/test_pipelines_runner.py components/agent-service/tests/test_event_vocabulary.py
git commit -m "feat(pipelines): the step model, the runner and the step events (S5 task 1)"
```

---

### Task 2: The agent step and the direct step — one run ON the runtime port

**Files:**
- Modify: `components/agent-service/agent/registry.py` (the scoped view)
- Create: `components/agent-service/pipelines/steps.py`
- Test: `components/agent-service/tests/test_registry_scoped.py`, `components/agent-service/tests/test_pipeline_steps.py`

**Interfaces:**
- Consumes: `ToolRegistry` (`_tools: dict[str, _RegisteredTool]`, `definitions()`, `dispatch()`), `build_run_inputs(...)` (`agent/runtime.py:160` — the ONE wiring: `tools=registry.definitions()`, `model=BoundedModelClient(model_client, monitor)`, `dispatcher=ToolDispatcher(registry, monitor, token, emitter, verifier)`), `AgentLoop.run(inputs) -> RunResult` (`agent/loop.py:74`).
- Produces:
  - `ToolRegistry.scoped(names: tuple[str, ...]) -> "ToolRegistry"` — a filtered VIEW over the same executors; an unknown name raises `UnregisteredToolError` AT ASSEMBLY (a pipeline naming a tool the registry lacks is a build failure, not a runtime surprise).
  - `pipelines.steps.run_agent_step(base_inputs, spec, registry, instruction, question) -> str` — drives ONE `AgentLoop` run with the step's scoped registry and instruction; returns the drafted text; raises on a non-answered outcome (the runner's failure contract applies).
  - `pipelines.steps.make_direct_executor(fn)` — wraps a plain async callable as an executor.

- [ ] **Step 1: Failing scoped-registry tests** (`tests/test_registry_scoped.py`)

```python
import pytest

from agent.registry import ToolRegistry, UnregisteredToolError


def _registry_with(*names):
    registry = ToolRegistry()

    def _make(name):
        async def executor(arguments):
            return {"name": name}
        return executor

    for name in names:
        registry.register(name, f"the {name} tool", {"type": "object", "properties": {}}, _make(name))
    return registry


def test_scoped_view_carries_only_the_named_tools():
    registry = _registry_with("search_knowledge", "web_search")
    scoped = registry.scoped(("web_search",))
    names = [d.name for d in scoped.definitions()]
    assert names == ["web_search"]


def test_scoped_refuses_an_unknown_name_at_assembly():
    registry = _registry_with("search_knowledge")
    with pytest.raises(UnregisteredToolError):
        registry.scoped(("web_search",))


def test_scoped_dispatch_goes_to_the_shared_executor():
    registry = _registry_with("a", "b")
    scoped = registry.scoped(("b",))
    assert registry._tools["b"] is scoped._tools["b"]
```

Check `registry.register`'s exact signature first (`grep -n "def register" agent/registry.py`) and adapt the helper — the test above pins the CONTRACT, the helper adapts to the real signature.

Run: `pytest tests/test_registry_scoped.py -x -q` → FAIL (`AttributeError: scoped`).

- [ ] **Step 2: Implement `scoped`** on `ToolRegistry`:

```python
    def scoped(self, names: tuple[str, ...]) -> "ToolRegistry":
        """A filtered view over this registry: only the named tools.
        The executors are SHARED (a scoped dispatch runs the same code
        path); an unknown name raises HERE, at assembly — a pipeline
        naming a tool the registry does not carry is a build failure,
        never a mid-run refusal."""
        unknown = [name for name in names if name not in self._tools]
        if unknown:
            raise UnregisteredToolError(unknown[0])
        return ToolRegistry(_tools={name: self._tools[name] for name in names})
```

Run: PASS.

- [ ] **Step 3: Failing agent-step tests** (`tests/test_pipeline_steps.py`) — the agent step drives the REAL `AgentLoop` against a stub model client (the file `tests/` already has the stub pattern; reuse the existing loop-test fixtures — `grep -n "class.*ModelClient\|def.*model" tests/test_agent_loop.py | head`).

```python
import json

import pytest

from agent.loop import AgentLoop
from agent.registry import ToolRegistry
from agent.runtime import OUTCOME_ANSWERED, RunResult
from pipelines.base import StepBudget, StepSpec
from pipelines.steps import make_direct_executor, run_agent_step


class ScriptedModel:
    """Returns one scripted assistant turn, then a final text turn."""

    def __init__(self, turns):
        self._turns = list(turns)

    async def complete(self, messages, tools):
        return self._turns.pop(0)


@pytest.mark.asyncio
async def test_agent_step_drives_the_loop_with_the_scoped_registry_and_instruction():
    # The step's loop must see ONLY the scoped definitions and the step's
    # instruction — pinned on what the stub model RECEIVED.
    seen = {}

    class RecordingModel(ScriptedModel):
        async def complete(self, messages, tools):
            seen["tools"] = [t["name"] for t in tools]
            seen["system"] = messages[0]["content"]
            seen["user"] = messages[-1]["content"]
            return await super().complete(messages, tools)

    from capabilities.model import ModelTurn
    final = ModelTurn(content="the synthesized answer", tool_calls=[], prompt_tokens=10, completion_tokens=5)
    base = _base_inputs(RecordingModel([final]))
    registry = _registry_with_two_tools()
    spec = StepSpec(name="synth", kind="agent", tools=(), required=True,
                    budget=StepBudget(max_model_calls=1, wall_clock_share_seconds=5.0))
    text = await run_agent_step(base, spec, registry, instruction="SYNTH INSTRUCTION", question="the question")
    assert text == "the synthesized answer"
    assert seen["tools"] == []
    assert seen["system"] == "SYNTH INSTRUCTION"
    assert seen["user"] == "the question"


@pytest.mark.asyncio
async def test_agent_step_scopes_the_registry_to_the_spec_tools():
    seen = {}

    class RecordingModel(ScriptedModel):
        async def complete(self, messages, tools):
            seen["tools"] = [t["name"] for t in tools]
            from capabilities.model import ModelTurn
            return ModelTurn(content="done", tool_calls=[], prompt_tokens=1, completion_tokens=1)

    base = _base_inputs(RecordingModel([]))
    registry = _registry_with_two_tools()
    spec = StepSpec(name="search", kind="agent", tools=("web_search",), required=True,
                    budget=StepBudget(max_model_calls=1, wall_clock_share_seconds=5.0))
    await run_agent_step(base, spec, registry, instruction="I", question="q")
    assert seen["tools"] == ["web_search"]


@pytest.mark.asyncio
async def test_agent_step_raises_on_a_non_answered_outcome():
    from agent.runtime import OUTCOME_ERROR
    from capabilities.model import ModelTurn
    base = _base_inputs(ScriptedModel([ModelTurn(content="x", tool_calls=[], prompt_tokens=1, completion_tokens=1)]))
    spec = StepSpec(name="a", kind="agent", tools=(), required=True,
                    budget=StepBudget(max_model_calls=1, wall_clock_share_seconds=5.0))
    # Force the loop's error surface: a stub whose _answered is not the
    # question — the honest way is a loop that returns an error RunResult.
    # The executor translates a non-answered outcome into an exception so
    # the runner's required/optional contract applies to loop failures.
    class ErrorLoop(AgentLoop):
        async def run(self, inputs):
            return RunResult(outcome=OUTCOME_ERROR, final_text=None, steps=1, model_calls=1,
                             aux_model_calls=0, tool_calls=0, evidence_bytes=0, wall_clock_seconds=0.0,
                             prompt_tokens=1, completion_tokens=1, error="boom")
    base_dict = base  # RunInputs (the dataclass), passed straight through
    import pipelines.steps as steps
    original = steps.AgentLoop
    steps.AgentLoop = ErrorLoop
    try:
        with pytest.raises(RuntimeError, match="boom"):
            await run_agent_step(base_dict, spec, _registry_with_two_tools(), "I", "q")
    finally:
        steps.AgentLoop = original


def _registry_with_two_tools():
    registry = ToolRegistry()

    def _make(name):
        async def executor(arguments):
            return {"name": name}
        return executor

    registry.register("web_search", "w", {"type": "object", "properties": {}}, _make("web_search"))
    registry.register("search_knowledge", "k", {"type": "object", "properties": {}}, _make("search_knowledge"))
    return registry


def _base_inputs(model):
    """The run-level inputs a pipeline inherits — assembled by the ONE
    wiring (build_run_inputs), exactly as the orchestrator does."""
    from agent.cancellation import CancellationToken
    from agent.events import EventEmitter
    from agent.budget import RunBudget, RunBudgetMonitor
    from agent.runtime import build_run_inputs
    return build_run_inputs(
        question="q",
        instruction="base",
        registry=ToolRegistry(),
        monitor=RunBudgetMonitor(RunBudget(deadline_ms=30000, max_steps=8, max_model_calls=8,
                                           max_tool_calls=8, max_evidence_bytes=100000)),
        token=CancellationToken(),
        emitter=EventEmitter(run_id="run-test", sink=None),
        model_client=model,
    )
```

Adapt `_base_inputs` to the REAL `RunBudget` fields (read `agent/budget.py:28` first) and the real `ModelTurn` signature (`grep -n "class ModelTurn" -A8 capabilities/model.py`). The pins above are the contract; the fixtures adapt.

Run: `pytest tests/test_pipeline_steps.py -x -q` → FAIL (`No module named 'pipelines.steps'`).

- [ ] **Step 4: Implement** `pipelines/steps.py`:

```python
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The step executors: how each declared kind actually runs.

An agent step is ONE run on the runtime port (``AgentLoop.run``) with the
step's scoped registry and instruction — the same loop the simple run
drives, re-entered per step. The runner owns the step events and the
failure contract; this module owns the HOW. A direct step is plain code
(no model), the ``noagent`` precedent.
"""

from agent.loop import AgentLoop
from agent.runtime import OUTCOME_ANSWERED, RunInputs, build_run_inputs


async def run_agent_step(base_inputs: RunInputs, spec, registry, *, instruction: str, question: str) -> str:
    """One governed loop run for this step: the step's instruction is the
    system message, the caller's question is the user message, the
    registry is scoped to the spec's tools (refused at assembly for an
    unknown name). The step's output is the loop's DRAFT — a non-answered
    outcome raises, and the runner's required/optional contract applies."""
    step_inputs = build_run_inputs(
        question=question,
        instruction=instruction,
        registry=registry.scoped(spec.tools),
        monitor=base_inputs.monitor,
        token=base_inputs.token,
        emitter=base_inputs.emitter,
        model_client=base_inputs.model.client,
        verifier=base_inputs.verifier,
        turns=(),
    )
    result = await AgentLoop().run(step_inputs)
    if result.outcome != OUTCOME_ANSWERED:
        raise RuntimeError(
            f"step {spec.name!r} ended {result.outcome}: {str(result.error)[:200]}"
        )
    return result.final_text


def make_direct_executor(fn):
    """Wrap a plain ``async fn(spec, step_input) -> str`` as an executor —
    the direct step's whole machinery."""

    async def executor(spec, step_input):
        return await fn(spec, step_input)

    return executor
```

Adapt `base_inputs.model.client` to the real `RunInputs` field names (read the dataclass — the bounded client wraps `model_client`; if `RunInputs` does not expose the raw client, add the raw client to `run_agent_step`'s parameters instead — the CALLER (Task 5's driver) holds it. Prefer the parameter: `run_agent_step(base_inputs, spec, registry, model_client, *, instruction, question)` and pass `model_client` from the driver; the driver receives it from the orchestrator (Task 4). Do NOT reach into the BoundedModelClient's internals — the wrapper is the core's, its client is private.)

Run: `pytest tests/test_pipeline_steps.py tests/test_registry_scoped.py -x -q` → PASS (after the fixture adaptations AND the chosen parameter shape — update the tests' call sites to match).

- [ ] **Step 5: Mutation check** — in `run_agent_step`, change `registry.scoped(spec.tools)` to `registry` (unscoped): the scoped-registry pin (`seen["tools"] == ["web_search"]`) must go red. Revert.

- [ ] **Step 6: Commit**

```bash
git add components/agent-service/agent/registry.py components/agent-service/pipelines/steps.py components/agent-service/tests/test_registry_scoped.py components/agent-service/tests/test_pipeline_steps.py
git commit -m "feat(pipelines): the agent and direct steps drive the runtime port per step (S5 task 2)"
```

---

### Task 3: The fan-out step — parallel branches under the ONE monitor

**Files:**
- Modify: `components/agent-service/pipelines/steps.py`
- Test: extend `components/agent-service/tests/test_pipeline_steps.py`

**Interfaces:**
- Produces: `pipelines.steps.run_fanout_step(base_inputs, spec, registry, model_client, branches: tuple[tuple[str, str], ...]) -> tuple[str, ...]` — `branches` is a tuple of `(branch_name, branch_prompt)`; ONE loop run per branch (asyncio.gather), all sharing `base_inputs.monitor/token/emitter` (AD-6: everything counts once — no monitor forks). A branch that fails is skipped FROM THE RESULTS (the fan-out's branches are optional per branch, §5.6); the step SUCCEEDS with the surviving outputs — unless every branch failed AND the spec is required, in which case it raises (the required step produced nothing). The cap check stays the runner's (the fan-out's `max_model_calls` covers the SUM of its branches).

- [ ] **Step 1: Failing tests** (append to `tests/test_pipeline_steps.py`)

```python
@pytest.mark.asyncio
async def test_fanout_runs_one_loop_per_branch_and_returns_surviving_outputs():
    queries = [("b1", "query one"), ("b2", "query two"), ("b3", "query three")]
    seen_prompts = []

    class RecordingModel(ScriptedModel):
        async def complete(self, messages, tools):
            seen_prompts.append(messages[-1]["content"])
            from capabilities.model import ModelTurn
            return ModelTurn(content=f"hits:{messages[-1]['content']}", tool_calls=[],
                             prompt_tokens=1, completion_tokens=1)

    base = _base_inputs(RecordingModel([]))
    spec = StepSpec(name="search", kind="agent", tools=("search_knowledge",), required=True,
                    budget=StepBudget(max_model_calls=4, wall_clock_share_seconds=20.0))
    outputs = await run_fanout_step(base, spec, _registry_with_two_tools(), base.model_client_ref, queries)
    assert outputs == ("hits:query one", "hits:query two", "hits:query three")
    assert sorted(seen_prompts) == ["query one", "query three", "query two"]


@pytest.mark.asyncio
async def test_fanout_branch_failure_is_skipped_and_survivors_return():
    queries = [("ok", "fine"), ("bad", "explode")]

    class HalfFailingModel(ScriptedModel):
        async def complete(self, messages, tools):
            from capabilities.model import ModelTurn
            if messages[-1]["content"] == "explode":
                raise RuntimeError("branch died")
            return ModelTurn(content="good", tool_calls=[], prompt_tokens=1, completion_tokens=1)

    base = _base_inputs(HalfFailingModel([]))
    spec = StepSpec(name="search", kind="agent", tools=(), required=True,
                    budget=StepBudget(max_model_calls=4, wall_clock_share_seconds=20.0))
    outputs = await run_fanout_step(base, spec, _registry_with_two_tools(), base.model_client_ref, queries)
    assert outputs == ("good",)


@pytest.mark.asyncio
async def test_fanout_required_with_every_branch_failed_raises():
    class AlwaysFailingModel(ScriptedModel):
        async def complete(self, messages, tools):
            raise RuntimeError("all dead")

    base = _base_inputs(AlwaysFailingModel([]))
    spec = StepSpec(name="search", kind="agent", tools=(), required=True,
                    budget=StepBudget(max_model_calls=4, wall_clock_share_seconds=20.0))
    with pytest.raises(RuntimeError, match="all dead"):
        await run_fanout_step(base, spec, _registry_with_two_tools(), base.model_client_ref, [("b", "x")])


@pytest.mark.asyncio
async def test_fanout_shares_the_monitor_no_forks():
    counter = {"calls": 0}

    class CountingModel(ScriptedModel):
        async def complete(self, messages, tools):
            counter["calls"] += 1
            from capabilities.model import ModelTurn
            return ModelTurn(content="t", tool_calls=[], prompt_tokens=1, completion_tokens=1)

    base = _base_inputs(CountingModel([]))
    spec = StepSpec(name="search", kind="agent", tools=(), required=True,
                    budget=StepBudget(max_model_calls=4, wall_clock_share_seconds=20.0))
    await run_fanout_step(base, spec, _registry_with_two_tools(), base.model_client_ref,
                          [("b1", "p1"), ("b2", "p2")])
    # ONE monitor, counted by the loop through the bounded client: the
    # base monitor saw BOTH branches' calls (2), not 2 copies of 1.
    assert base.monitor.model_calls == 2
```

Run: `pytest tests/test_pipeline_steps.py -x -q` → FAIL (`ImportError: run_fanout_step`).

- [ ] **Step 2: Implement** in `pipelines/steps.py` (with the Task-2-chosen `model_client` parameter shape — the tests above use `base.model_client_ref`; align BOTH to the real decision from Task 2 Step 4: the explicit `model_client` parameter. Fix the tests' call sites accordingly):

```python
async def run_fanout_step(base_inputs, spec, registry, model_client, branches) -> tuple[str, ...]:
    """One loop run per branch, gathered; the ONE monitor serves every
    branch (AD-6). A failed branch is skipped from the results — the
    fan-out's branches are optional per branch (§5.6) — and a required
    step whose EVERY branch failed raises, so the runner's contract
    applies to the step as a whole."""
    async def one(branch_prompt: str) -> str:
        step_inputs = build_run_inputs(
            question=branch_prompt,
            instruction=spec.name,
            registry=registry.scoped(spec.tools),
            monitor=base_inputs.monitor,
            token=base_inputs.token,
            emitter=base_inputs.emitter,
            model_client=model_client,
            verifier=base_inputs.verifier,
            turns=(),
        )
        result = await AgentLoop().run(step_inputs)
        if result.outcome != OUTCOME_ANSWERED:
            raise RuntimeError(f"branch ended {result.outcome}: {str(result.error)[:200]}")
        return result.final_text

    results = await asyncio.gather(*(one(prompt) for _, prompt in branches), return_exceptions=True)
    survivors = tuple(r for r in results if not isinstance(r, BaseException))
    if not survivors:
        first = next((r for r in results if isinstance(r, BaseException)), None)
        raise RuntimeError(f"every branch of {spec.name!r} failed: {first}")
    return survivors
```

(`import asyncio` at the module top. The branch's `instruction` here is the step name — Task 5 passes real instructions through a small wrapper if needed; keep the fan-out's per-branch instruction = a constant the CALLER supplies via a `branch_instruction` parameter defaulting to the step name. Simplify: add `branch_instruction: str` to the signature; Task 5 supplies the search instruction.)

Run: `pytest tests/test_pipeline_steps.py -x -q` → PASS.

- [ ] **Step 3: Mutation check** — replace `asyncio.gather(..., return_exceptions=True)` with bare gather (no return_exceptions): the survivors pin goes red. Revert.

- [ ] **Step 4: Commit**

```bash
git add components/agent-service/pipelines/steps.py components/agent-service/tests/test_pipeline_steps.py
git commit -m "feat(pipelines): the fan-out step — parallel branches under one monitor (S5 task 3)"
```

---

### Task 4: `plan` in the wire — resolution, the pipeline driver, the usage record

**Files:**
- Modify: `components/agent-service/app.py` (RunRequestBody), `components/agent-service/agent/orchestrator.py` (AgentRunRequest, resolution, run()), `components/agent-service/agent/runtime.py` (nothing — read only), create `components/agent-service/pipelines/driver.py`
- Test: `components/agent-service/tests/test_app_runs.py` (extend), `components/agent-service/tests/test_agent_orchestrator.py` (extend), `components/agent-service/tests/test_pipeline_driver.py`

**Interfaces:**
- Consumes: `RuntimeDriver` protocol (`agent/runtime.py` — `runtime_id` + `run(inputs)`), `governed_run` (`agent/governance.py:52`), `PipelineRunner`, `run_agent_step`, `run_fanout_step`.
- Produces:
  - `RunRequestBody.plan: str | None` (optional, after `turns`).
  - `AgentRunRequest.plan: str | None = None` (LAST field — frozen dataclass, defaulted fields after required).
  - `pipelines.driver.PipelineDriver(pipeline: PipelineSpec, executors, base_parts) -> RuntimeDriver` — `runtime_id = f"pipeline:{pipeline.name}"`; `run(inputs)` builds a `PipelineRunner` and executes; the FINAL step's output is the driver's `final_text` (the draft the core delivers/verifies — `RunResult(outcome=OUTCOME_ANSWERED, final_text=draft, ...)` with the counters `from_monitor(inputs.monitor)`).
  - `pipelines.driver.resolve_pipeline(plan: str | None) -> PipelineSpec | None` — the registry `{"extended_research": EXTENDED_RESEARCH}`; unknown → `UnknownPlanError`.
  - `UnknownPlanError(ValueError)` in `pipelines/driver.py`.
  - The orchestrator's `run()`: `resolve_pipeline(request.plan)` BEFORE the runtime factory; `UnknownPlanError` propagates into the EXISTING build-failure path (run_started degraded + `RUN_ERROR` + error record — no new terminal machinery). When a pipeline resolves, the driver REPLACES the loop runtime; the record carries `pipeline_id`.
  - Usage record: `as_dict()` gains `pipeline_id: str | None` (additive key; `None` for simple runs).

- [ ] **Step 1: Failing wire tests** (append to `tests/test_app_runs.py`, the file already posts full run bodies — reuse its client fixture and body builder)

```python
def test_plan_is_an_optional_field_and_unknown_plan_ends_run_error(client, run_body):
    body = run_body()
    resp = client.post("/v1/runs", json=body)
    assert resp.status_code == 200  # plan absent = simple run, unchanged

    body_unknown = run_body(plan="no_such_plan")
    resp = client.post("/v1/runs", json=body_unknown)
    assert resp.status_code == 200  # the stream still starts (handshake first)
    events = _sse_events(resp)
    kinds = [e["kind"] for e in events]
    assert kinds[0] == "run_started"
    assert "run_error" in kinds
    assert kinds[-1] == "run_error"


def test_extra_forbid_still_holds(client, run_body):
    body = run_body(plan=None)
    body["nonsense"] = 1
    resp = client.post("/v1/runs", json=body)
    assert resp.status_code == 422
```

Adapt to the file's REAL fixtures (read its first 80 lines). `_sse_events` = the file's existing SSE parsing helper if present; else parse `data:` lines.

- [ ] **Step 2: Failing orchestrator tests** (append to `tests/test_agent_orchestrator.py`, reuse its `AgentRunRequest` construction helpers)

```python
@pytest.mark.asyncio
async def test_unknown_plan_takes_the_build_failure_path(orch, sink):
    request = _request(orch, plan="no_such_plan")
    record = await orch.run(request, sink=sink)
    assert record.outcome == "error"
    assert "no_such_plan" in record.error
    kinds = [e.kind.value for e in sink.events]
    assert kinds[0] == "run_started"
    assert kinds[-1] == "run_error"


@pytest.mark.asyncio
async def test_the_record_carries_pipeline_id_and_simple_runs_carry_none(orch, sink):
    simple = await orch.run(_request(orch, plan=None), sink=sink)
    assert simple.as_dict()["pipeline_id"] is None
```

Adapt to the file's real fixtures (its `_request`/`orch`/`sink` helpers — read them; the assertions above pin outcomes, the construction adapts).

- [ ] **Step 3: Failing driver test** (`tests/test_pipeline_driver.py`)

```python
@pytest.mark.asyncio
async def test_driver_implements_the_port_and_runs_the_pipeline_once():
    from agent.events import EventEmitter
    from pipelines.base import PipelineSpec, StepBudget, StepSpec
    from pipelines.driver import PipelineDriver

    ran = []

    async def executor(spec, step_input):
        ran.append(spec.name)
        return f"out:{spec.name}"

    spec = PipelineSpec(name="p", steps=(
        StepSpec(name="a", kind="agent", tools=(), required=True,
                 budget=StepBudget(max_model_calls=1, wall_clock_share_seconds=1.0)),
    ))
    driver = PipelineDriver(spec, {"agent": executor, "direct": None}, base_parts=None)
    assert driver.runtime_id == "pipeline:p"
    # The port's run(inputs) — the driver needs the inputs' monitor/token/
    # emitter; pass a minimal inputs-like object with those three attrs.
    class InputsLike:
        monitor = _CountingMonitor()
        token = None
        emitter = EventEmitter(run_id="run-d", sink=None)
        question = "q"
    result = await driver.run(InputsLike())
    assert result.outcome == "answered"
    assert result.final_text == "out:a"
    assert ran == ["a"]
```

(The driver's constructor takes what it needs explicitly — adapt `base_parts` to the real shape decided in implementation: the driver needs only `spec`, `executors`, and it reads `monitor/token/emitter` FROM the inputs, exactly as the port dictates. The `base_parts` slot may vanish — KISS: the constructor is `PipelineDriver(spec, executors)`; the test constructs accordingly.)

Run the three test files: FAIL on the missing fields/module.

- [ ] **Step 4: Implement**

`app.py` — after `turns`:

```python
    plan: str | None = Field(default=None, min_length=1, max_length=64)
```

(docstring line: "``plan`` names a pipeline (ADR agentic-006 §2); absent means a simple run — today's behavior; an unknown plan ends with ``run_error`` through the build-failure path.")

`agent/orchestrator.py`:
- `AgentRunRequest` gains `plan: str | None = None` LAST (after `turns`).
- `run()`, FIRST lines inside the try (before `self._runtime_factory()`):

```python
            pipeline = resolve_pipeline(request.plan)
```

- the runtime selection:

```python
            runtime = self._runtime_factory()
            if not isinstance(runtime, RuntimeDriver):
                raise TypeError(...)
            if pipeline is not None:
                from pipelines.driver import pipeline_driver_for
                runtime = pipeline_driver_for(pipeline, self._model_client)
```

(the import at the module top, not inline — follow the file's import discipline; `pipeline_driver_for(pipeline, model_client)` wires the executors: agent/direct/fanout executors bound to the model client and a full-registry builder the DRIVER receives from the orchestrator. Exact signature decided in Task 5's assembly — keep Task 4 minimal: the driver takes `(pipeline, executors)` and the orchestrator builds the executors through ONE factory `pipelines.driver.build_executors(model_client, registry_provider)` — decided concretely in Task 5; for Task 4, a `plan`-present request with the extended_research registry only needs to resolve and swap the runtime; the DRIVER's internals are Task 3/5-tested. Interim: the orchestrator passes `executors=pipelines.driver.build_executors(self._model_client, registry)` where `registry` is the request's registry already built.)

- `UnknownPlanError` propagates naturally: `resolve_pipeline` raises → the existing `except Exception` build-failure path → `RUN_ERROR` + error record. NO new except clause.
- `_record`: add `pipeline_id=request.plan` to the usage-record dict (find where the record dict is assembled — the fields ride `as_dict()`; add the key at the same place `language` rides).

`pipelines/driver.py`:

```python
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pipeline driver: a pipeline that satisfies the runtime port.

The core's envelope (``governed_run``) drives EXACTLY ONE runtime per
run. A pipeline is that runtime: the driver implements the port (a
``runtime_id`` and ``run(inputs)``), runs the steps through the runner,
and returns the FINAL step's output as the draft — the delivery, the
verification and the terminal stay the envelope's, unchanged, which is
what makes pipelines runtime-agnostic by construction (ADR agentic-006).
"""

from agent.runtime import OUTCOME_ANSWERED, RunResult

from .base import PipelineSpec, PipelineStepError
from .runner import PipelineRunner


class UnknownPlanError(ValueError):
    """The request named a plan no pipeline module declares."""


def resolve_pipeline(plan: str | None) -> PipelineSpec | None:
    """The plan registry. ``None`` (absent) = a simple run. An unknown
    plan raises :class:`UnknownPlanError` — the orchestrator's build-
    failure path turns it into the honest terminal."""
    if plan is None:
        return None
    from .extended_research import EXTENDED_RESEARCH
    if plan == EXTENDED_RESEARCH.name:
        return EXTENDED_RESEARCH
    raise UnknownPlanError(
        f"plan {plan!r} is not a declared pipeline "
        f"(declared: {EXTENDED_RESEARCH.name})"
    )


class PipelineDriver:
    """The runtime-port face of one pipeline."""

    def __init__(self, pipeline: PipelineSpec, executors: dict) -> None:
        self._pipeline = pipeline
        self._executors = executors

    @property
    def runtime_id(self) -> str:
        return f"pipeline:{self._pipeline.name}"

    async def run(self, inputs) -> RunResult:
        runner = PipelineRunner(self._pipeline, self._executors, inputs.monitor, inputs.emitter)
        try:
            records, state = await runner.run({"question": inputs.question})
        except PipelineStepError as failed:
            return RunResult(outcome="error", final_text=None, steps=0, model_calls=0,
                             aux_model_calls=0, tool_calls=0, evidence_bytes=0,
                             wall_clock_seconds=inputs.monitor.elapsed_seconds,
                             prompt_tokens=None, completion_tokens=None,
                             error=str(failed)[:500])
        final = records[-1].output if records else None
        return RunResult.from_monitor(
            inputs.monitor,
            outcome=OUTCOME_ANSWERED,
            final_text=final,
        )
```

(Adapt `RunResult.from_monitor`'s exact signature — read `agent/runtime.py` around line 60. The driver's error path returns the error RunResult; the ENVELOPE then runs its `run_error` terminal — the existing `_emit_terminal` — no new machinery. Check `RunResult.from_monitor`'s parameter names and match; if it takes `(monitor, outcome, final_text)` positionally, keep that shape.)

Run: the three files → PASS. Then the FULL agent-service suite: `pytest tests/ -q` → PASS (the vocabulary/runtime gates still green).

- [ ] **Step 5: Mutation check** — make `resolve_pipeline` return the pipeline for ANY plan (`return EXTENDED_RESEARCH` unconditionally): the unknown-plan pins go red. Revert.

- [ ] **Step 6: Commit**

```bash
git add components/agent-service/app.py components/agent-service/agent/orchestrator.py components/agent-service/pipelines/driver.py components/agent-service/tests/
git commit -m "feat(pipelines): plan in the wire — resolution, the port driver, pipeline_id on the record (S5 task 4)"
```

---

### Task 5: The extended-research pipeline — assembly and bounded prompts

**Files:**
- Create: `components/agent-service/pipelines/extended_research.py`
- Modify: `components/agent-service/pipelines/driver.py` (the executors wiring for THIS pipeline: agent executor bound to the model client + registry, the fan-out's branch builder)
- Test: `components/agent-service/tests/test_extended_research.py`

**Interfaces:**
- Produces: `pipelines.extended_research.EXTENDED_RESEARCH: PipelineSpec` — steps in §5.6's order with §5.6's kinds/policies:
  - `plan_queries` — agent, `tools=()`, OPTIONAL, budget `(1, 20.0)`
  - `search` — fanout, `tools=("web_search", "search_knowledge")`, REQUIRED (branches optional per branch — the fan-out's own semantics), budget `(4, 60.0)`
  - `synthesize` — agent, `tools=()`, REQUIRED, budget `(1, 60.0)`
- The executor wiring: `pipelines.driver.build_executors(model_client, registry)` returns the kind→executor map; the agent executor for `plan_queries`/`synthesize` uses the instructions below; the fan-out executor derives its branches from `prior_state` (the plan_queries output), falls back to ONE branch on the question when the plan step was skipped — NO silent fallback: the zero-query case is the HONEST skip documented below.
- The prompt bounds (arithmetic pinned by a test):
  - `PLAN_MAX_QUERIES = 4`, `PLAN_OUTPUT_MAX_CHARS = 400`
  - per-branch evidence kept: `BRANCH_EVIDENCE_MAX_CHARS = 2000`
  - `SYNTH_EVIDENCE_MAX_CHARS = 12000` — the synthesize instruction's evidence block. Bound arithmetic: 4 queries × 2000 = 8000 + question 2000 + instruction prose < 12000. A drain trims branches' evidence proportionally (later branches first cut), floor ONE branch's evidence, the same rule the turns bound uses (§7.3: the most recent survives).

- [ ] **Step 1: Failing tests** (`tests/test_extended_research.py`)

```python
def test_the_spec_declares_the_five_six_shape():
    spec = EXTENDED_RESEARCH
    assert spec.name == "extended_research"
    by_name = {s.name: s for s in spec.steps}
    assert list(by_name) == ["plan_queries", "search", "synthesize"]
    assert by_name["plan_queries"].required is False
    assert by_name["plan_queries"].tools == ()
    assert by_name["search"].tools == ("web_search", "search_knowledge")
    assert by_name["synthesize"].required is True
    assert by_name["synthesize"].tools == ()


def test_the_budget_sum_fits_the_deadline_minus_the_reserve():
    # ADR agentic-006 §6: the per-step shares' sum fits the segment
    # deadline minus the verification reserve. The default segment here
    # is the deployment's DEFAULT agent budget (Read the real default in
    # agent/budget.py — the test reads the SAME constant, never a copy).
    from agent.budget import DEFAULT_DEADLINE_SECONDS  # adapt to the real name
    from pipelines.extended_research import VERIFICATION_RESERVE_SECONDS
    shares = sum(s.budget.wall_clock_share_seconds for s in EXTENDED_RESEARCH.steps)
    assert shares <= DEFAULT_DEADLINE_SECONDS - VERIFICATION_RESERVE_SECONDS


@pytest.mark.asyncio
async def test_plan_queries_output_is_parsed_and_bounded():
    # The plan step's raw output is a JSON array of query strings; more
    # than PLAN_MAX_QUERIES entries is TRUNCATED (the tunable bound
    # truncates, it never refuses — the S4 rule).
    raw = json.dumps([f"q{i}" for i in range(9)])
    queries = parse_plan_queries(raw)
    assert len(queries) == PLAN_MAX_QUERIES


def test_unparseable_plan_output_is_a_step_failure_not_a_fallback():
    with pytest.raises(RuntimeError, match="plan"):
        parse_plan_queries("not json at all")


def test_synthesize_evidence_block_is_bounded_and_keeps_the_first_branch():
    branches = [f"branch {i} " + "x" * 3000 for i in range(4)]
    block = build_evidence_block(branches, question="q" * 2000)
    assert len(block) <= SYNTH_EVIDENCE_MAX_CHARS
    assert "branch 0" in block          # the FIRST branch survives
    assert len(build_evidence_block(branches, question="")) <= SYNTH_EVIDENCE_MAX_CHARS
```

Run: FAIL (module missing).

- [ ] **Step 2: Implement** `pipelines/extended_research.py`:

```python
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The extended-research pipeline (spec §5.6, ADR agentic-006 §8).

plan_queries (agent, no tools, optional) → search (fan-out, one run per
query, web_search + search_knowledge, branches optional) → synthesize
(agent, no tools, required). The verify row of §5.6 is NOT a step here:
it is the core's existing verification envelope (``governed_run``), which
runs after the final draft — the pipeline never re-implements it.

The prompts are code-declared constants (fixed pipelines first, spec
§5.1); the caps below are ADR agentic-006 §6's per-step shares, and the
sum assertion is a TEST, not a runtime knob.
"""

import json

from .base import PipelineSpec, StepBudget, StepSpec

PLAN_MAX_QUERIES = 4
PLAN_OUTPUT_MAX_CHARS = 400
BRANCH_EVIDENCE_MAX_CHARS = 2000
SYNTH_EVIDENCE_MAX_CHARS = 12000
# The envelope's verification (the judge) needs its share of the segment:
# the pipeline's shares fit the default deadline minus THIS reserve. The
# number is the judge's measured share (deadline 60s, judge ~8s + margin):
VERIFICATION_RESERVE_SECONDS = 15.0

PLAN_INSTRUCTION = (
    "You plan web-search queries for a research question. Reply with ONLY "
    "a JSON array of 1 to 4 short query strings, no prose, no code fence."
)

SEARCH_INSTRUCTION = (
    "You search the web for one query. Call the search tools you are given, "
    "then reply with a compact summary of what you found (facts + their "
    "sources). No preamble."
)

SYNTHESIZE_INSTRUCTION_PREFIX = (
    "You synthesize a research answer from collected evidence. Use ONLY the "
    "evidence below and the question. Cite the sources inline as [n].\n\n"
    "Collected evidence:\n"
)


def parse_plan_queries(raw: str) -> list[str]:
    """The plan step's output → bounded queries. Unparseable output is a
    step FAILURE (the runner's contract) — never a silent fallback to
    the raw question."""
    text = raw.strip()[:PLAN_OUTPUT_MAX_CHARS]
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError as failed:
        raise RuntimeError(f"the plan step's output is not JSON: {failed}") from failed
    if not isinstance(parsed, list) or not parsed:
        raise RuntimeError("the plan step's output is not a non-empty JSON array")
    queries = [q.strip() for q in parsed if isinstance(q, str) and q.strip()]
    if not queries:
        raise RuntimeError("the plan step's output carried no usable query")
    return queries[:PLAN_MAX_QUERIES]


def build_evidence_block(branch_outputs: tuple[str, ...], *, question: str) -> str:
    """The synthesize prompt's evidence block, bounded: branches are
    trimmed to ``BRANCH_EVIDENCE_MAX_CHARS``; the TOTAL (block + question)
    fits ``SYNTH_EVIDENCE_MAX_CHARS`` — later branches are cut FIRST, the
    FIRST branch's evidence survives a drain (the S4 floor rule, applied
    to evidence)."""
    trimmed = [out[:BRANCH_EVIDENCE_MAX_CHARS] for out in branch_outputs]
    entries = [f"[{i + 1}] {text}" for i, text in enumerate(trimmed)]
    while entries and sum(len(e) for e in entries) + len(question) > SYNTH_EVIDENCE_MAX_CHARS:
        entries.pop()  # the LAST branch is cut first
    return "\n\n".join(entries)


EXTENDED_RESEARCH = PipelineSpec(
    name="extended_research",
    steps=(
        StepSpec(name="plan_queries", kind="agent", tools=(), required=False,
                 budget=StepBudget(max_model_calls=1, wall_clock_share_seconds=20.0)),
        StepSpec(name="search", kind="fanout", tools=("web_search", "search_knowledge"), required=True,
                 budget=StepBudget(max_model_calls=4, wall_clock_share_seconds=60.0)),
        StepSpec(name="synthesize", kind="agent", tools=(), required=True,
                 budget=StepBudget(max_model_calls=1, wall_clock_share_seconds=60.0)),
    ),
)
```

Then the executor wiring in `pipelines/driver.py` (or a new `pipelines/assembly.py` — decide by size; keep `driver.py` the port face, put the wiring beside `resolve_pipeline`):

```python
def build_executors(model_client, registry, question) -> dict:
    """The kind→executor map for the extended-research pipeline. The
    step prompts are code-declared; the fan-out's branches come from the
    plan step's parsed output, and the synthesize step carries the
    bounded evidence block in its instruction."""
    from .extended_research import (
        PLAN_INSTRUCTION, SEARCH_INSTRUCTION, SYNTHESIZE_INSTRUCTION_PREFIX,
        build_evidence_block, parse_plan_queries,
    )
    from .steps import make_direct_executor, run_agent_step, run_fanout_step

    async def plan_executor(spec, step_input):
        raw = await run_agent_step(step_input["base"], spec, step_input["registry"],
                                   model_client, instruction=PLAN_INSTRUCTION,
                                   question=step_input["question"])
        return json.dumps(parse_plan_queries(raw))

    async def search_executor(spec, step_input):
        queries = [(f"q{i}", q) for i, q in json.loads(step_input["prior_state"].get("plan_queries") or "[]")]
        if not queries:
            raise RuntimeError("the search fan-out has no queries (the plan step was skipped and produced none)")
        outputs = await run_fanout_step(step_input["base"], spec, step_input["registry"],
                                        model_client, branches=tuple(queries),
                                        branch_instruction=SEARCH_INSTRUCTION)
        return json.dumps(outputs)

    async def synth_executor(spec, step_input):
        branch_outputs = tuple(json.loads(step_input["prior_state"].get("search") or "[]"))
        block = build_evidence_block(branch_outputs, question=step_input["question"])
        return await run_agent_step(step_input["base"], spec, step_input["registry"],
                                    model_client,
                                    instruction=SYNTHESIZE_INSTRUCTION_PREFIX + block,
                                    question=step_input["question"])

    return {"agent": None, "direct": None, "fanout": None}  # ← WIRED BELOW
```

**Design note for the implementer (the wiring's real shape):** the runner calls ONE executor per KIND, but this pipeline needs per-STEP behavior within the `agent` kind (plan vs synthesize differ). Two options; pick (a) for KISS:
(a) the executor map is keyed by KIND but each executor DISPATCHES on `spec.name` internally (the three closures above share the map slots: `"agent"` → a router closure that calls plan/synth by name, `"fanout"` → search_executor, `"direct"` → unused-but-required slot raising `PipelineStepError` if reached);
(b) per-step executor overrides. Option (a) keeps the runner untouched — choose it.

The `step_input` the runner passes carries `prior_state`; the executors need the run's BASE inputs (monitor/token/emitter), registry and model client — they are bound AT WIRING TIME (closures over them), so `step_input` carries only `question` and `prior_state`. `build_executors(base_inputs, model_client, registry)` — the orchestrator calls it after its own registry assembly, and hands the map to `PipelineDriver`. The `question` field: the runner passes the run's question in `step_input` (Task 1's `run({"question": ...})` — already there).

**Zero-branch honesty:** the plan step skipped (optional, failed) → `prior_state` lacks `plan_queries` → the search executor raises → the search step is REQUIRED → `run_error`. The alternative (search the raw question) is the silent fallback the record forbids. The optional `plan_queries` + required `search` pair means: plan failure kills the run — SO `plan_queries` must be REQUIRED too. **Re-read §5.6: plan_queries is optional.** The honest chain for a plan failure under option (a): search's executor raises "no queries" → required search → `run_error`. That makes plan's optionality meaningless-but-recorded (its failure is still skipped+recorded, then search fails honestly). Keep the spec's policies VERBATIM (optional plan) and the zero-branch raise: the pipeline dies with a REASON (the plan's failure is in the state; search's reason names it). That is the honest reading — no invented query, no silent anything.

Run: `pytest tests/test_extended_research.py -x -q` → PASS; full suite `pytest tests/ -q` → PASS.

- [ ] **Step 3: Mutation check** — drop `entries.pop()`'s guard (make the while loop `if`): the bound pin (`<= SYNTH_EVIDENCE_MAX_CHARS`) goes red. Revert.

- [ ] **Step 4: Arithmetic self-check** — verify the sum assertion's constants by hand: 20 + 60 + 60 = 140 ≤ `DEFAULT_DEADLINE_SECONDS − 15`. Read the real default deadline (`agent/budget.py` — the S3 config default was 60s agent-phase → **if the default deadline is 60s, the shares CANNOT fit and the sum test must scale the shares** — divide by 3.5: plan 8s, search 20s, synthesize 20s = 48 ≤ 45? NO. Then re-derive: shares are FRACTIONS of the request's remaining deadline, not absolute seconds — the runner's cap check uses model calls (absolute) and the wall-clock share is checked against `elapsed_seconds` RELATIVE to the step's start: share_seconds are the step's own budget windows measured from ITS start. The sum assertion then compares `sum(shares) ≤ deadline − reserve` against the DEFAULT deadline. Whichever shape the real budget takes, THE TEST reads the real constant and the pipeline's constants FIT it — the implementer re-derives the three share numbers from the real default and pins the arithmetic in the test. NO constant may be copied from this plan without that check.)

- [ ] **Step 5: Commit**

```bash
git add components/agent-service/pipelines/ components/agent-service/tests/test_extended_research.py
git commit -m "feat(pipelines): the extended-research pipeline — plan, fan-out search, synthesize (S5 task 5)"
```

---

### Task 6: The BFF step projection — `agent_activity.step`

**Files:**
- Modify: `components/gov-chat-backend/services/agent-frame-writer.js`
- Test: `components/gov-chat-backend/__tests__/routes/agent-frame-writer.test.js` (extend)

**Interfaces:**
- Consumes: the seam kinds `step_started` / `step_finished` (Task 1); the frame writer's existing kind table.
- Produces: both kinds project onto the EXISTING `agent_activity` frame with an OPTIONAL `step` field: `step_started` → `{type: 'agent_activity', activity: 'step', step: <name>, plan}` — NO. **Read the existing `agent_activity` frame shape first** (`grep -n "agent_activity" services/agent-frame-writer.js`) and extend it minimally: the `step` field rides the frame the writer already emits for activity, with `{step, status}`. The EXACT field names are pinned by the NEW tests, additive to the current payload; the five existing event types keep their frames byte-identical.

- [ ] **Step 1: Failing tests** (append to `agent-frame-writer.test.js`)

```js
  describe('S5 — the step projection', () => {
    it('projects step_started and step_finished onto agent_activity with the step field', () => {
      const frames = writeFrames([
        { kind: 'step_started', payload: { step: 'plan_queries', plan: 'extended_research' } },
        { kind: 'step_finished', payload: { step: 'plan_queries', status: 'finished', plan: 'extended_research' } },
      ]);
      const activities = frames.filter((f) => f.type === 'agent_activity');
      assert.equal(activities.length, 2);
      assert.equal(activities[0].step, 'plan_queries');
      assert.equal(activities[0].status, undefined); // started carries no status
      assert.equal(activities[1].step, 'plan_queries');
      assert.equal(activities[1].status, 'finished');
    });

    it('keeps the other event types byte-identical (no step field leaks)', () => {
      const frames = writeFrames([{ kind: 'run_started', payload: { question: 'q' } }]);
      assert.equal(Object.hasOwn(frames[0], 'step'), false);
    });
  });
```

(Adapt to the file's real `writeFrames` harness — read its head; the pins above are the contract.)

Run: `cd components/gov-chat-backend && npx jest __tests__/routes/agent-frame-writer.test.js -x -q` → FAIL.

- [ ] **Step 2: Implement** the mapping in the writer's kind table (the file maps seam kinds → frames; add the pair; unknown kinds STILL ignored at debug — the existing contract test must stay green untouched).

- [ ] **Step 3: The positioning pin** — AD-8: frames are additive AND positioned. If the file has an ordering test, extend it with the new kinds; if the ordering is data-driven (a kind list), the list IS the pin.

Run the FULL BFF suite: `npm test` → PASS.

- [ ] **Step 4: Mutation check** — drop `step` from the projected frame: both pins go red. Revert.

- [ ] **Step 5: Commit**

```bash
git add components/gov-chat-backend/services/agent-frame-writer.js components/gov-chat-backend/__tests__/routes/agent-frame-writer.test.js
git commit -m "feat(bff): agent_activity carries the pipeline step (S5 task 6)"
```

---

### Task 7: The evaluation comparison and the docs

**Files:**
- Create: `components/agent-service/measurement/s05_pipeline_comparison.py` (the harness entry)
- Modify: `docs/agentic-wire-contract.md` (§1: the `plan` row), `docs/superpowers/plans/` (nothing — this plan is the record)
- Test: the harness runs; its OUTPUT is the gate's evidence (a results file under `components/agent-service/measurement/results/` — gitignored if the dir convention says so; check `git check-ignore` first)

**Interfaces:**
- Consumes: `tests/rag-benchmarks` (the assessment subset fixtures — READ its README/structure first; reuse its loaders, never copy them).
- Produces: a comparison run: N assessment questions × {simple run (`plan=None`), pipeline run (`plan='extended_research'`)}; the output records per-question outcomes and the two arms' totals. The simple run's EXISTING results must not move (§10.7) — pinned by an identity assertion IN THE HARNESS: the simple arm calls the same code path as the shipped probe (`measurement/` has the V06 harness — mirror its invocation, plan=None).

- [ ] **Step 1: Read `tests/rag-benchmarks`' structure and `components/agent-service/measurement/`'s existing harness** (the V06 tool-calling matrix is the pattern to mirror).
- [ ] **Step 2: Implement the comparison entry** — same discipline as the V06 harness (a script, a results JSON, no framework). The venue endpoint comes from the environment like the V06 harness's does.
- [ ] **Step 3: Run it against the shared cluster's model endpoint** (the venue from the S3 validation — `VLLM_LLM_ENDPOINT=https://ai.assembly.govstack.global:444/llm`) with a 5-question assessment subset. Record the results file. If the venue is unreachable, the gate is BLOCKED, not failed — report it, do not fake numbers.
- [ ] **Step 4: Docs** — `docs/agentic-wire-contract.md` §1 gains the `plan` row (optional, absent = simple run, unknown = run_error; values: `extended_research`).
- [ ] **Step 5: Commit**

```bash
git add components/agent-service/measurement/ docs/agentic-wire-contract.md
git commit -m "feat(measurement): the S5 evaluation comparison — simple vs extended research (S5 task 7)"
```

---

## The gate (§10.4 + §10.7, run at the END)

1. `cd components/agent-service && pytest tests/ -q` — the FULL suite green (1096+ tests before this slice; the count grows).
2. `cd components/gov-chat-backend && npm test` — green.
3. `cd components/gov-chat-backend && npm run lint` (via `rtk proxy npx eslint services/ __tests__/routes/` for the touched paths — the rtk lint phantom rule) — clean.
4. `ruff check components/agent-service/ && ruff format --check components/agent-service/pipelines/` — clean.
5. The mutation checks of Tasks 1/2/3/5/6 were all run and red-confirmed.
6. The evaluation comparison results file exists with both arms' numbers.
7. NO pause code exists: `grep -rn "pause_requested\|run_paused\|continuation" components/agent-service/pipelines/ components/agent-service/agent/ | grep -v test` returns NOTHING (the S6 boundary pin).

## Handoff notes for the workers

- Read EVERY file you touch before editing — the line numbers in this plan are from the S4 tip (f5270c603) and drift as earlier tasks land.
- The plan's code is the CONTRACT + a minimal sketch: where the real signatures differ (RunBudget fields, ModelTurn, registry.register, RunResult.from_monitor, the test fixtures), THE REAL CODE WINS and the test fixtures adapt — the pinned assertions never adapt.
- Do NOT import `pipelines` from `agent/` modules beyond `driver.py`'s use in the orchestrator — the dependency direction is orchestrator → pipelines → agent (pipelines may import agent; agent NEVER imports pipelines). The architecture suite's import rules may already pin directions — run `pytest tests/test_architecture.py -q` (or its real name — find it) after every task.
- One commit per task, conventional subjects, no story references in comments.
