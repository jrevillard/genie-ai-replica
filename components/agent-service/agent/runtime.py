# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The runtime port — the seam's driver contract.

One runtime drives a run. The port says what a runtime may do, and what it
must not:

* A runtime CALLS THE MODEL (through the core's bounded client), DISPATCHES
  TOOLS (through the core's dispatcher), and returns the drafted text with
  its result.
* A runtime NEVER emits a lifecycle event, NEVER decides the delivered text,
  NEVER verifies, and NEVER knows a BFF frame name. Those belong to the
  core — which is why a second runtime inherits them instead of
  re-implementing them.

The inputs are what one run needs: the question, the system prompt
(``instruction``), the model-facing definitions of the registered tools
(``tools``), the model client, the tool dispatcher, the budget monitor, the
cancellation token and the event emitter. Everything the run needs travels
in the inputs, so a runtime instance holds no per-run state: one instance
serves many runs, and nothing of a run leaks into the next.

``model`` is a client whose output bound is ALREADY capped. The bound used
to ride as an optional ``max_output_tokens`` argument that each call site
passed by hand, and a runtime that forgets it runs unbounded — so the core
wraps the client once (:class:`BoundedModelClient`) and hands the wrapper
to the runtime. The bound is structural instead of a convention every call
site must honour.
"""

import asyncio
import logging
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from typing import Protocol, runtime_checkable

from capabilities.model import LoopModelClient, ModelTurn

from .budget import RunBudgetMonitor
from .cancellation import CancellationToken
from .dispatcher import ToolDispatcher
from .events import EventEmitter
from .registry import ToolRegistry
from .run_store import RunAudit
from .verification import VerificationPipeline

# The outcome vocabulary of a run's evidence. ``cancelled`` is never
# RETURNED by a runtime — the CancelledError propagates untouched and the
# caller (the orchestrator) records it — it is defined here so the
# vocabulary has one home.
OUTCOME_ANSWERED = "answered"
OUTCOME_ERROR = "error"
OUTCOME_BUDGET_EXHAUSTED = "budget_exhausted"
OUTCOME_CANCELLED = "cancelled"
OUTCOME_PAUSED = "paused"


@dataclass(frozen=True)
class PauseTrigger:
    """The ONE record of what paused a segment (ADR agentic-006 §3/§5.4).

    The intercepted call — ``name`` with its ``arguments`` AS WRITTEN —
    and the trigger's metadata: an input pause's ``kind``/``options``/
    ``template_slot``/``label``, the resume position (``step_index`` — 0
    for a simple run's pause) and the finished steps' outputs (the mint
    channel the orchestrator's ONE mint consumes verbatim). Every paused
    producer composes this record: the loop's approval interception (the
    defaults — an approval pauses at step 0 with no input metadata), and
    the pipeline's conversions raise, carry and land it WHOLE, field for
    field, instead of re-stating the fields per carrier.
    """

    name: str
    arguments: dict
    kind: str = "approval"
    options: tuple[str, ...] = ()
    template_slot: str | None = None
    label: str | None = None
    step_index: int = 0
    step_outputs: tuple[str | None, ...] = ()


@dataclass(frozen=True)
class RunResult:
    """The terminal record of a completed run (never produced for a cancellation).

    Every counter comes from the run's budget monitor — a runtime owns no
    usage state of its own, so the record and the cancellation's partial
    evidence read the same source. ``final_text`` is the DELIVERED text:
    the model's final turn, or the standard insufficiency message when
    the ledger's state requires it. A runtime's own result carries its
    DRAFT — the delivery is the core's decision — and the core rewrites
    the field before the run's record leaves. An exhausted or failed run
    carries ``None``, never a fabricated answer.
    """

    outcome: str
    final_text: str | None
    steps: int
    model_calls: int
    aux_model_calls: int
    tool_calls: int
    evidence_bytes: int
    wall_clock_seconds: float
    prompt_tokens: int | None
    completion_tokens: int | None
    error: str | None = None
    # The paused segment's record (ADR agentic-006 §3): the (tool,
    # arguments) pairs the dispatcher intercepted, arguments as written,
    # and the ONE trigger record beside them (the resume position, the
    # input pause's metadata, the finished steps' outputs — the mint
    # channel). Defaults keep every untouched path byte-identical.
    pending_calls: tuple[tuple[str, dict], ...] = ()
    paused: PauseTrigger | None = None

    @classmethod
    def from_monitor(
        cls,
        monitor: RunBudgetMonitor,
        outcome: str,
        *,
        final_text: str | None = None,
        error: str | None = None,
        pending_calls: tuple[tuple[str, dict], ...] = (),
        paused: PauseTrigger | None = None,
    ) -> "RunResult":
        """The record built from the run's budget monitor.

        One builder for every terminal: the loop's own ending and the
        core's failure path read the SAME counters from the SAME source,
        so the two can never drift into reporting different usage for one
        run.
        """

        return cls(
            outcome=outcome,
            final_text=final_text,
            steps=monitor.steps,
            model_calls=monitor.model_calls,
            aux_model_calls=monitor.aux_model_calls,
            tool_calls=monitor.tool_calls,
            evidence_bytes=monitor.evidence_bytes,
            wall_clock_seconds=monitor.elapsed_seconds,
            prompt_tokens=monitor.prompt_tokens,
            completion_tokens=monitor.completion_tokens,
            error=error,
            pending_calls=pending_calls,
            paused=paused,
        )


class BoundedModelClient:
    """The model client with its output bound capped by the core.

    The cap rides the request as ``max_output_tokens``: the allowance the
    run's monitor has left, which shrinks as the run spends it. The
    runtime never passes it — it cannot forget it — and the client it wraps
    still receives the same bound it received before the wrapper existed.

    ``stream_sink`` is the run's :class:`agent.stream_sink.AnswerStreamSink`
    (the adapter's side-channel's delivery filter), carried at per-run
    construction and forwarded on every model call of the loop — which is
    why the PIPELINE executors and the judge never stream: they hold the
    RAW client, not this wrapper, and a pipeline's JSON shapes must not
    reach the chat as deltas. ``None`` (the default) keeps every call on
    the whole-body path. Each call opens with ``sink.begin_turn()``:
    the deltas of one model call are one turn's stream, and governance's
    suppression comparison is per-turn, never run-lifetime.
    """

    def __init__(self, client: LoopModelClient, monitor: RunBudgetMonitor, stream_sink=None) -> None:
        self._client = client
        self._monitor = monitor
        self._stream_sink = stream_sink

    async def complete(
        self, messages: list[dict], tool_definitions: tuple[dict, ...], *, response_format: dict | None = None
    ) -> ModelTurn:
        """One completion, bounded by the run's remaining allowance; the
        run's response format and the stream sink ride through (an
        unarmed sink rides ``None`` — the adapter's own contract makes
        that the whole-body path verbatim)."""

        sink_callable = None
        if self._stream_sink is not None:
            self._stream_sink.begin_turn()
            sink_callable = self._stream_sink.on_delta
        return await self._client.complete(
            messages,
            tool_definitions,
            max_output_tokens=self._monitor.remaining_output_tokens(),
            response_format=response_format,
            on_delta=sink_callable,
        )


@dataclass(frozen=True)
class RunInputs:
    """What one run hands to its runtime.

    ``tools`` is the model-facing definitions in the OpenAI function-tool
    shape — the registry's own definitions, not a second shape. ``model``
    is the core's bounded client, ``dispatcher`` the core's tool dispatch:
    the runtime reaches the corpus through the dispatcher and through
    nothing else. ``turns`` is the bounded prior dialogue (plain dicts of
    role/content — the loop's message shape, no pydantic inside the core);
    the loop inserts them between the system instruction and the question.
    The field goes LAST: every other field is default-less, and a
    defaulted field mid-class is a ``TypeError`` at import.
    """

    question: str
    instruction: str
    tools: tuple[dict, ...]
    model: BoundedModelClient
    dispatcher: ToolDispatcher
    monitor: RunBudgetMonitor
    token: CancellationToken
    emitter: EventEmitter
    turns: tuple[dict, ...] = ()
    memory_block: str = ""
    """The recalled memory (ADR agentic-011 §6), already scope-filtered,
    scanned and byte-bounded by the core's read discipline — the loop
    injects it as ONE system message beside the turns, and only when
    non-empty."""
    response_format: dict | None = None
    """The run's request-level output constraint (the OpenAI-compatible
    guided-JSON shape), handed to every model call of the run verbatim
    and omitted when None. A pipeline step whose contract is a bare JSON
    shape (the errand's slot array, the research plan) states it HERE —
    the strict parsers downstream refuse prose, and a prose-first model
    is constrained at the endpoint instead of hoped into shape by the
    prompt."""


def build_run_inputs(
    *,
    question: str,
    instruction: str,
    registry: ToolRegistry,
    monitor: RunBudgetMonitor,
    token: CancellationToken,
    emitter: EventEmitter,
    model_client: LoopModelClient,
    verifier: VerificationPipeline | None = None,
    audit: "RunAudit | None" = None,
    turns: tuple[dict, ...] = (),
    memory_block: str = "",
    response_format: dict | None = None,
    stream_sink=None,
) -> RunInputs:
    """The run's inputs, assembled from the parts every caller holds.

    One wiring for the whole seam: the tool dispatcher, the bounded model
    client and the tool definitions are the core's, and a caller that
    assembled them by hand had four ways to get the run's machinery wrong
    (a dispatcher without the verifier, a client without the bound, the
    definitions of another registry). The callers that differ — the
    question, the instruction, the run's own emitter and monitor — stay
    theirs. ``turns`` (optional, default empty) is the bounded prior
    dialogue; the production surface re-bounds it before calling.
    ``memory_block`` (optional, default empty) is the recalled memory, in
    its final bounded shape — recall, filtering and scanning happened
    upstream; the builder only carries it. ``stream_sink`` (optional,
    default None) is the run's stream sink — the bounded client forwards
    it on every model call, arming the loop's delta stream.
    """

    return RunInputs(
        question=question,
        instruction=instruction,
        tools=registry.definitions(),
        model=BoundedModelClient(model_client, monitor, stream_sink=stream_sink),
        dispatcher=ToolDispatcher(
            registry=registry, monitor=monitor, token=token, emitter=emitter, verifier=verifier, audit=audit
        ),
        monitor=monitor,
        token=token,
        emitter=emitter,
        turns=turns,
        memory_block=memory_block,
        response_format=response_format,
    )


def apply_turn_bounds(turns: tuple[dict, ...], *, max_messages: int, max_chars: int) -> tuple[dict, ...]:
    """Truncate a prior dialogue to the deployment's bounds, keeping the
    MOST RECENT turns.

    The bound is a budget, not a contract violation: a long-but-valid
    history is truncated server-authoritatively (never refused), whole
    messages only, deterministic. First the message bound — keep the most
    recent ``max_messages`` turns; then the character bound — drop from
    the OLDEST end while the total content characters exceed
    ``max_chars``. The BFF pre-trims with the same rule to keep payloads
    small; this function is the authority. One FLOOR: the most recent turn
    always survives — a single oversized turn drains the OLDER turns only,
    never the whole history (the run's whole point is the dialogue).
    """

    bounded = tuple(turns[-max_messages:]) if max_messages > 0 else ()
    while len(bounded) > 1 and sum(len(t["content"]) for t in bounded) > max_chars:
        bounded = bounded[1:]
    return bounded


@runtime_checkable
class RuntimeDriver(Protocol):
    """The seam's driver contract.

    ``runtime_id`` names the implementation — it rides the execution
    version record, so a run is attributable to the runtime that served it.

    ``delivers_declared_output`` states the runtime's answer's RELATION to
    the evidence ledger: ``True`` for a runtime whose answer is its own
    declared product (a pipeline's final step's output — a TOOL fact, not a
    drafted RAG answer), ``False`` for one whose answer is a model draft the
    evidence must support. Its one consumer is the insufficiency gate in
    :func:`agent.governance.governed_run` — the gate never rewrites a
    declared-output runtime's text (the verdict still marks it honestly).
    Every implementer states its answer explicitly; none inherits it by
    omission.

    Runtime-checkable, so the core can ASK whether a runtime satisfies the
    port before it drives it (a runtime that does not is refused with the
    honest terminal, not an ``AttributeError`` from the middle of a run).
    """

    runtime_id: str
    delivers_declared_output: bool

    async def run(self, inputs: RunInputs) -> RunResult: ...


# --- the build pool -----------------------------------------------------
#
# The runtime drivers' synchronous build stretches (the deep-agents graph,
# the pydantic-ai agent, the factory's first import chain) run in a DEDICATED
# bounded pool, never the loop's default executor: the default pool is the
# capability adapters' shared resource, and an abandoned build (a client
# disconnect that cancelled the run mid-build — the thread is un-cancellable
# and finishes alone) would pin a shared worker for the whole stretch and
# queue every live run's retrieval legs behind it. A small dedicated pool
# contains the abandonment: the adapters keep their workers, and a burst of
# disconnects queues at most the builds.


_BUILD_POOL: ThreadPoolExecutor | None = None
_BUILD_POOL_MAX_WORKERS = 4


def build_executor() -> ThreadPoolExecutor:
    """The drivers' dedicated build pool, built once per process."""
    global _BUILD_POOL
    if _BUILD_POOL is None:
        _BUILD_POOL = ThreadPoolExecutor(max_workers=_BUILD_POOL_MAX_WORKERS, thread_name_prefix="agent-build")
    return _BUILD_POOL


async def run_build_off_loop(fn, /, *args, **kwargs):
    """Run one synchronous build stretch off the event loop, in the
    dedicated build pool, logging an exception that lands in an
    ABANDONED build (a cancelled run never reads its result, and
    concurrent.futures does not warn on unretrieved exceptions — without
    this wrap a build defect on a disconnected client leaves no trace).
    A live run still gets the exception at its await: the wrap logs once
    and re-raises."""
    loop = asyncio.get_running_loop()
    build_logger = logging.getLogger("agent.build")

    def _logged():
        try:
            return fn(*args, **kwargs)
        except Exception:
            build_logger.warning("the %s build failed", getattr(fn, "__name__", "off-loop"), exc_info=True)
            raise

    return await loop.run_in_executor(build_executor(), _logged)
