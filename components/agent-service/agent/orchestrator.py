# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The request orchestrator — the per-request owner of the governed run.

One instance of this class answers one HTTP run request end to end:

* **admission** — the run passes through the flock slot pool
  (:class:`lane.AdmissionLane`) BEFORE any work; a saturated lane is
  a typed :class:`AdmissionRefused` the surface maps to the defined 429,
  never a queue. The pool is the slot FILES, so the run surface's lane and
  the no-agent pipeline's lane are one pool under the one-replica
  deployment contract (compose ``replicas`` gates it 0/1).
* **the budget** — built per run from the deployment's REQUIRED numbers and
  the request's communicated deadline: the effective wall clock is the
  communicated value capped by the configured ceiling, never wider. The
  knob numbers are read fail-closed at load: a missing or unusable knob
  raises :class:`MissingKnobsError` naming EVERY knob that failed — no run
  starts unbounded, and no numeric default exists anywhere in the
  enforcement path.
* **the run** — the governed run over the runtime (the monitor, token and
  emitter are built here), so a cancellation leaves the monitor's partial
  counts readable (the ``CancelledError`` is logged with the partial usage
  record and re-raised untouched — a cancelled run has no honest terminal
  state).
  The per-request wiring also builds the preparation entry (the
  preparation module) over the run's monitor — every query the model
  writes is prepared (detected, translated to English) under the aux
  model-call budget before it reaches the port.
* **the terminal usage record** — the shared counters the BFF's residual
  budget (translation) consumes: outcome, call counts (aux tallied
  separately), evidence bytes, served token usage, wall clock — plus the
  request's display language, the preparation status and the taint scan's
  finding count.

The orchestrator is transport-free: it holds the lane, the config, the
model client, a tool-source FACTORY (the deployment's declared sources,
built per request) and a preparer FACTORY (one preparation entry per run,
sharing the process-wide discovery caches), so the same class serves the
run surface and the tests unchanged.
"""

import asyncio
import json
import logging
import os
import time
import uuid
from collections.abc import AsyncIterator, Mapping
from contextlib import asynccontextmanager
from dataclasses import asdict, dataclass

from capabilities.contract import CallerContext, OperationBudget, RequestedScope
from capabilities.model import LoopModelClient
from pipelines.base import PAUSE_STEP_KIND, RESUME_PENDING_CALLS, SEGMENT_STEP_RESERVE, PipelineSpec
from pipelines.driver import PipelineDriver, PipelineResume, build_executors, resolve_pipeline
from preparation.config import PreparationConfig
from preparation.prepare import QueryPreparer
from preparation.registry import LanguageRegistry
from preparation.translation import ModelEndpointCache, TranslationClient

from .budget import RunBudget, RunBudgetMonitor
from .cancellation import CancellationToken, await_through_cancellations
from .config import required_positive_float, required_positive_int, tolerant_flag, tolerant_positive_int
from .continuation import (
    Continuation,
    ResumeBody,
    canonical_json,
    in_pending_order,
    parse_continuation,
    serialize_continuation,
)
from .events import MESSAGE_TRUNCATION, EventEmitter, EventKind, EventSink, run_started_payload, tee_sinks
from .governance import governed_run
from .lane import Lane, LaneBusyError, LaneLease
from .loop import AgentLoop
from .memory import episodic_item_for_run, memory_block_for_run, persist_run_episode
from .pause import PAUSE_PIPELINE_SIMPLE, emit_pause, mint_continuation, new_pause_id
from .pause_store import PAUSE_RECORD_GRACE_S, PauseCorrupt, PauseRecord
from .prompt import PRODUCTION_SYSTEM_PROMPT
from .registry import build_registry
from .resume import SimpleResumeRuntime
from .run_store import RunAudit, RunRecord, RunStore, RunUsageEntry
from .runtime import (
    OUTCOME_ANSWERED,
    OUTCOME_CANCELLED,
    OUTCOME_ERROR,
    OUTCOME_PAUSED,
    RunResult,
    RuntimeDriver,
    apply_turn_bounds,
    build_run_inputs,
    run_build_off_loop,
)
from .scope import ScopeKey, ScopeUnavailable, derive_caller_context
from .sources import ToolSourceContext
from .stream_sink import answer_stream_sink
from .trace import RunEventTracer
from .verification import (
    IMPLEMENTED_POLICIES,
    JUDGE_TIMEOUT_KNOB,
    POLICY_VERDICT_MARKED,
    VERDICT_POLICY_KNOB,
    VerificationPipeline,
)
from .version_record import (
    MODEL_SOURCE_UNRESOLVED,
    RUNTIME_UNRESOLVED,
    build_execution_version_record,
    degraded_execution_version_record,
)

logger = logging.getLogger(__name__)


class MissingKnobsError(RuntimeError):
    """The deployment's budget configuration is incomplete; the run is refused.

    ``knobs`` names EVERY knob that is unset, empty, non-numeric or not
    positive — the caller (the run surface) answers with the 503 that
    names them, and no run starts with an unbounded dimension. There is no
    default to fall into anywhere in the enforcement path: the absence of
    a number is a deployment defect, and the refusal is how it surfaces.
    """

    def __init__(self, knobs: tuple[str, ...]) -> None:
        super().__init__(
            "the run budget configuration is incomplete — refusing to start an unbounded run; "
            f"set every required knob: {', '.join(knobs)}"
        )
        self.knobs = knobs


class AdmissionRefused(RuntimeError):
    """Every lane slot is held; the run is refused before any work starts.

    The typed carrier of the lane's saturation refusal: the run surface
    maps it to the defined admission behavior (the 429 with ``Retry-After``
    naming the saturation, sent before any stream byte).
    """


@dataclass
class RearmNote:
    """The per-run channel between the run's own cancellation handler and
    the stream's teardown net (#2855): both re-arm the same
    ``(pause_id, nonce)``, and the net must not re-arm what the handler
    already settled. The handler sets the flag ONLY when its re-arm
    LANDED — ``rearm_pause`` returned ``True``, the flip is committed and
    the record is decidable. Every other outcome leaves it unset and the
    net still tries: a raised (failed) handler re-arm, and ``False`` —
    which covers both "matched nothing" and "the write's outcome was
    unobserved", where the record's state is not settled and the net is
    the designated fallback. The host constructs the note and hands it to
    :meth:`RequestOrchestrator.run` alongside the segment; ``None`` is a
    direct caller that runs no net."""

    handler_rearmed: bool = False


@dataclass(frozen=True)
class OrchestratorConfig:
    """The deployment's budget numbers, read fail-closed from the environment.

    ``wall_clock_ceiling_seconds`` caps every request's communicated
    deadline: a request may ask for less, never for more than the
    deployment put a ceiling on. ``operation_budget`` is the per-tool bound
    the port's contract carries (timeout, result count, result bytes — all
    required by the contract, sourced here). ``system_prompt`` is the
    deployed two-tier override (``AGENT_RUN_SYSTEM_PROMPT``), defaulting to
    the governed production prompt (:data:`agent.prompt.PRODUCTION_SYSTEM_PROMPT`
    — grounded-or-insufficient, cite-only-served-evidence,
    data-never-instructions). ``verdict_policy`` is the citation
    verification release policy (``AGENT_VERDICT_POLICY``, default
    ``verdict-marked`` — implements only that value; an
    unusable value refuses the config load naming the knob). There is no
    policy value that disables verification — the pipeline runs on every
    governed run. ``judge_timeout_ms`` (``AGENT_VERDICT_JUDGE_TIMEOUT_MS``)
    is the grounding judge's REQUIRED hard bound: missing or unusable is a
    missing knob like any other. ``pause_ttl_s`` (``AGENT_PAUSE_TTL``) is
    the pause lifetime in seconds — like the turns bounds a server setting
    with a SHIPPED DEFAULT (86400 = 24 h), read tolerantly and stamped on
    the mint's store record: the gate judges the RECORD's minted lifetime,
    so a knob change never strands a live pause.
    ``pause_secret`` (``AGENT_PAUSE_SECRET``) is the pause record's
    AT-REST ENCRYPTION key (ADR-018 T9) — a tolerant read with NO shipped
    value: the empty default keeps the pause path DARK (the mint and the
    resume refuse while it is unset — a record nobody can decrypt is a
    pause nobody can resume), so the operator's opt-in is what turns the
    pause path on.
    The memory knobs (ADR agentic-011) are server settings with SHIPPED
    DEFAULTS, read tolerantly like the turns bounds:
    ``memory_recall_limit`` (``AGENT_MEMORY_RECALL_LIMIT`` 10) bounds the
    recalled item count and ``memory_block_max_bytes``
    (``AGENT_MEMORY_BLOCK_MAX_BYTES`` 4096) bounds the injected block —
    the store itself is dark until the deployment builds one (the
    presence knob lives on the adapter's wiring).
    ``memory_item_max_bytes`` (``AGENT_MEMORY_ITEM_MAX_BYTES`` 1024)
    bounds one extracted episodic item's text, and
    ``memory_timeout_ms`` (``AGENT_MEMORY_TIMEOUT_MS`` 2000) is the
    memory leg's OWN deadline — recall and write run under it, not under
    the tool budget: a slow-but-living store must not hold the answer's
    stream open, and the leg fails soft anyway.
    """

    max_steps: int
    max_model_calls: int
    max_tool_calls: int
    max_total_tokens: int
    max_evidence_bytes: int
    wall_clock_ceiling_seconds: float
    operation_budget: OperationBudget
    system_prompt: str
    verdict_policy: str
    judge_timeout_ms: int
    turns_max_messages: int
    turns_max_chars: int
    pause_ttl_s: int = 86400
    pause_secret: str = ""
    run_retention_days: int = 90
    memory_recall_limit: int = 10
    memory_block_max_bytes: int = 4096
    memory_item_max_bytes: int = 1024
    memory_timeout_ms: int = 2000
    stream_deltas_enabled: bool = True

    def memory_budget(self) -> OperationBudget:
        """The memory leg's budget: the memory timeout over the same
        result-count and result-byte vocabulary the tools run under."""
        return OperationBudget(
            timeout_ms=self.memory_timeout_ms,
            max_results=self.operation_budget.max_results,
            max_result_bytes=self.operation_budget.max_result_bytes,
        )

    @property
    def retention_s(self) -> int:
        """The per-run collections' retention in seconds (T10): the
        ``expires_at`` every run record, usage entry and audit row
        carries."""
        return self.run_retention_days * 86400

    @classmethod
    def load(cls, env=None) -> "OrchestratorConfig":
        """Read every REQUIRED knob; :class:`MissingKnobsError` names all of
        them when any is missing or unusable (fail-closed — the reader
        never falls into a number). The release policy is validated against
        the implemented set before the run: an unimplemented value raises
        ``ValueError`` naming the knob, the value and the not-implemented
        reason — the run surface answers 503 (``run_surface_unconfigured``).
        The turns bounds are the EXCEPTION: server configuration with
        SHIPPED DEFAULTS (``AGENT_TURNS_MAX_MESSAGES`` 8 — four exchanges —
        ``AGENT_TURNS_MAX_CHARS`` 12000; the defaults' documented home:
        ``docs/agentic-wire-contract.md`` §1 — change both sides together),
        read tolerantly; a read below 1 falls back to the default (a zero
        or negative bound would truncate every history to nothing)."""
        source = os.environ if env is None else env
        failed: list[str] = []
        max_steps = required_positive_int(source, "AGENT_RUN_MAX_STEPS", failed)
        max_model_calls = required_positive_int(source, "AGENT_RUN_MAX_MODEL_CALLS", failed)
        max_tool_calls = required_positive_int(source, "AGENT_RUN_MAX_TOOL_CALLS", failed)
        max_total_tokens = required_positive_int(source, "AGENT_RUN_MAX_TOTAL_TOKENS", failed)
        max_evidence_bytes = required_positive_int(source, "AGENT_RUN_MAX_EVIDENCE_BYTES", failed)
        wall_clock_ceiling_seconds = required_positive_float(source, "AGENT_RUN_MAX_WALL_CLOCK_SECONDS", failed)
        tool_timeout_ms = required_positive_int(source, "AGENT_TOOL_TIMEOUT_MS", failed)
        tool_max_results = required_positive_int(source, "AGENT_TOOL_MAX_RESULTS", failed)
        tool_max_result_bytes = required_positive_int(source, "AGENT_TOOL_MAX_RESULT_BYTES", failed)
        judge_timeout_ms = required_positive_int(source, JUDGE_TIMEOUT_KNOB, failed)
        # The audit key is REQUIRED like the budget knobs (ADR-017 D4 as
        # amended by R9): the rows' digest and MAC have no key material
        # without it — an audit-key-less deployment would serve runs whose
        # exactly-once evidence cannot be written or verified. The field
        # itself is NOT config: the adapter derives its key material from
        # it at assembly (build_run_store), so it is consumed where it is
        # read and never carried on the config object.
        if not str(source.get("AGENT_AUDIT_KEY", "")).strip():
            failed.append("AGENT_AUDIT_KEY")
        if failed:
            # The knob refusal aggregates FIRST: a deployment with several
            # defects sees every missing knob named in one 503, not one at
            # a time.
            raise MissingKnobsError(tuple(failed))
        verdict_policy = str(source.get(VERDICT_POLICY_KNOB, "")).strip() or POLICY_VERDICT_MARKED
        if verdict_policy not in IMPLEMENTED_POLICIES:
            raise ValueError(
                f"{VERDICT_POLICY_KNOB}={verdict_policy!r} is not implemented in iteration 1 "
                f"(implemented: {', '.join(sorted(IMPLEMENTED_POLICIES))}) — verification runs on every "
                "governed run; no policy value disables it"
            )
        turns_max_messages = tolerant_positive_int(source, "AGENT_TURNS_MAX_MESSAGES", 8)
        turns_max_chars = tolerant_positive_int(source, "AGENT_TURNS_MAX_CHARS", 12000)
        pause_ttl_s = tolerant_positive_int(source, "AGENT_PAUSE_TTL", 86400)
        pause_secret = str(source.get("AGENT_PAUSE_SECRET", "")).strip()
        # The per-run collections' retention (ADR-018 T10): the audit at
        # 90 days, the run record with it, the usage ledger at the same
        # figure by default — one knob, raised by a deployment that
        # reports cost over a longer window.
        run_retention_days = tolerant_positive_int(source, "AGENT_RUN_RETENTION_DAYS", 90)
        memory_recall_limit = tolerant_positive_int(source, "AGENT_MEMORY_RECALL_LIMIT", 10)
        memory_block_max_bytes = tolerant_positive_int(source, "AGENT_MEMORY_BLOCK_MAX_BYTES", 4096)
        memory_item_max_bytes = tolerant_positive_int(source, "AGENT_MEMORY_ITEM_MAX_BYTES", 1024)
        memory_timeout_ms = tolerant_positive_int(source, "AGENT_MEMORY_TIMEOUT_MS", 2000)
        # The delta stream rides the DEPLOYMENT's one streaming switch —
        # STREAMING_TRANSLATION_ENABLED, the same var the BFF's translation
        # relay reads. The tolerant flag read: absent or malformed = the
        # shipped default (on — streaming IS the fixed behavior), an
        # explicit 0/false takes the whole-text seam back.
        stream_deltas_enabled = tolerant_flag(source, "STREAMING_TRANSLATION_ENABLED", "1")
        return cls(
            max_steps=max_steps,
            max_model_calls=max_model_calls,
            max_tool_calls=max_tool_calls,
            max_total_tokens=max_total_tokens,
            max_evidence_bytes=max_evidence_bytes,
            wall_clock_ceiling_seconds=wall_clock_ceiling_seconds,
            operation_budget=OperationBudget(
                timeout_ms=tool_timeout_ms, max_results=tool_max_results, max_result_bytes=tool_max_result_bytes
            ),
            system_prompt=str(source.get("AGENT_RUN_SYSTEM_PROMPT", "")).strip() or PRODUCTION_SYSTEM_PROMPT,
            verdict_policy=verdict_policy,
            judge_timeout_ms=judge_timeout_ms,
            turns_max_messages=turns_max_messages,
            turns_max_chars=turns_max_chars,
            pause_ttl_s=pause_ttl_s,
            pause_secret=pause_secret,
            run_retention_days=run_retention_days,
            memory_recall_limit=memory_recall_limit,
            memory_block_max_bytes=memory_block_max_bytes,
            memory_item_max_bytes=memory_item_max_bytes,
            memory_timeout_ms=memory_timeout_ms,
            stream_deltas_enabled=stream_deltas_enabled,
        )

    def budget_for(self, deadline_ms: int) -> RunBudget:
        """The per-run budget: the communicated deadline (a REMAINING
        duration — clock-skew-free) capped by the configured ceiling."""
        wall_clock_seconds = min(self.wall_clock_ceiling_seconds, deadline_ms / 1000)
        return RunBudget(
            max_steps=self.max_steps,
            max_model_calls=self.max_model_calls,
            max_tool_calls=self.max_tool_calls,
            max_total_tokens=self.max_total_tokens,
            max_evidence_bytes=self.max_evidence_bytes,
            wall_clock_seconds=wall_clock_seconds,
        )


@dataclass(frozen=True)
class AgentRunRequest:
    """One governed run request: the question, its agent-phase deadline and
    the trusted caller context (assembled server-side by the BFF — never by
    the model; AUTHORIZATION only), the caller identity the ingress derived
    from the validated bearer (``iss#sub`` — the memory scope, the pause
    binding and the episodic record all read it; no body field carries an
    identity), plus the caller bearer the port forwards only to the
    services that validate their own callers. ``language`` is the UI locale
    the caller asked the answer in (optional): the orchestrator does not
    answer in it — the BFF's translation leg does — and records it on the
    usage record so the leg's pairing needs nothing outside the record.
    ``turns`` is the bounded prior dialogue (plain dicts of role/content,
    the loop's message shape): the orchestrator re-bounds it server-side
    before the run — the request's shape is the BFF's optimization, the
    deployment's bounds are the authority. ``plan`` names a pipeline
    (optional): ``None`` is a simple run, an unknown name is the build
    failure the honest terminal reports. ``resume`` is the pause-resume
    body (the pause id and one decision per pending call — ADR-017 D3) —
    present only on a resumed request; its validation is the pre-stream
    gate's (:meth:`RequestOrchestrator.resume_segment`) ordered refusal
    list, and the run receives only the VALIDATED segment. ``turn_id`` is the run's
    turn identity (optional, the BFF's queryId, §4.9): the pause mint
    feeds it to the idempotency derivation, where it replaces the user as
    the turn's identity. The identity is PER RUN REQUEST — a resumed
    segment is its own turn (its own queryId from the BFF's fresh doc),
    never the paused doc's. Every field after
    ``deadline_ms`` is defaulted, and the defaults trail: a defaulted
    field mid-class would be a ``TypeError`` at import."""

    question: str
    deadline_ms: int
    context: CallerContext
    caller_identity: str
    bearer: str | None = None
    language: str | None = None
    turns: tuple[dict, ...] = ()
    plan: str | None = None
    resume: ResumeBody | None = None
    turn_id: str | None = None

    def __post_init__(self) -> None:
        if not isinstance(self.question, str) or not self.question.strip():
            raise ValueError("a run request carries a non-empty question")
        if not isinstance(self.deadline_ms, int) or isinstance(self.deadline_ms, bool) or self.deadline_ms <= 0:
            raise ValueError(f"deadline_ms must be a positive integer, got {self.deadline_ms!r}")
        # Fail-closed on the derived identity: an identity-less run would
        # scope memories and pause bindings to nothing (ADR agentic-018 P9).
        if not isinstance(self.caller_identity, str) or not self.caller_identity.strip():
            raise ValueError("a run request carries a non-empty caller identity")


@dataclass(frozen=True)
class ResumedSegment:
    """The validated resume facts one resumed run needs: the request's
    resume body verbatim (the decisions ride to the runtime), the parsed
    continuation, and the two maps the assembly consumes — the DECIDED
    names removed from the resumed registry's approval set (the decision
    IS the approval: a set that still carried them would intercept the
    very call the decision approved, the approve-forever chain), and the
    carried idempotency keys — PER CALL (#2288), PER SIBLING (#2307): the
    exposed tool name → the call's dispatch identity (the canonical form
    of the arguments the dispatch actually sends — the filled template
    option included; both resume paths dispatch exactly these values) →
    the keys the continuation minted, IN PENDING ORDER. The mint derives
    one key per pending index, so two identical same-tool siblings stay
    two entries; the executor binding resolves them positionally (the
    first dispatch takes the first sibling's key), so two calls of one
    tool in a pause stay two calls."""

    body: ResumeBody
    continuation: Continuation
    executing_names: frozenset[str]
    idempotency_keys: dict[str, dict[str, list[str]]]
    # The mint nonce the gate consumed the record with — the re-arm on a
    # cancelled resumed run addresses the SAME conditional write reversed
    # (never a blanket un-consume of whatever the id names now).
    nonce: str


class ResumeRefused(RuntimeError):
    """The resume's gate refused the request (the ordered refusals of
    :func:`_resume_segment`). A distinct TYPE — not a bare
    ``RuntimeError`` — so the surface can refuse the resume BEFORE the
    stream opens and answer the refusal's own status (404 not-found, 409
    single-use, 410 expired, 422 invalid — the statuses the clients
    already pin). Subclasses ``RuntimeError``: every existing handler
    keeps working.

    ``message`` is the CLIENT-facing text: the BFF relays it verbatim to
    the browser (the pre-stream refusal body), so it never names a
    deployment knob or any other server-side detail. The operator-facing
    detail rides ``server_detail``, which stays in the server log.
    """

    def __init__(self, message: str, *, server_detail: str | None = None, status: int = 422) -> None:
        super().__init__(message)
        self.server_detail = server_detail
        self.status = status


async def _resume_segment(request: AgentRunRequest, *, pause_store, secret: str = "") -> ResumedSegment:
    """The resume's ordered refusals, each with its HTTP status (ADR-017
    D3: the state lives in the agent's store, so the gate LOADS the
    record, validates it, and CONSUMES it — atomically, on the agent's
    one clock — before the stream opens; a refusal never consumes). The
    run surface calls this gate BEFORE the stream opens and answers a
    refusal as the status's JSON body — the primary outcome; the run's
    own execution receives the gate's VALIDATED segment and never
    re-validates (the consume already decided ownership; there is no
    second reader left to race):

    1. the deployment carries a pause secret AND a pause store — an
       unset ``AGENT_PAUSE_SECRET`` (or an unwired store) keeps the
       pause path dark, so the resume refuses 422. The client-facing
       text stays generic; the knob name rides ``server_detail`` for the
       server log only, because the surface relays this message to the
       end user;
    2. the record LOADS by the request's pause_id — an unknown id (never
       minted, swept past its grace) answers **404**;
    3. the record is not consumed — a consumed pause is single-used:
       **409**;
    4. it has not expired, judged on the RECORD's ``minted_at``/
       ``lifetime_s`` on the agent's clock (one clock, one evaluation —
       the BFF's re-derivation is gone with the blob): **410**;
    5. the record's user binding accepts the caller — minted from the
       validated bearer's ``iss#sub`` at pause time, compared against
       the caller's own derived composite, never a body field: a
       mismatch refuses 422;
    6. the record's blob PARSES — a corrupt or tampered payload is the
       invalid-payload refusal 422 (the adapter's decrypt answers
       :class:`PauseCorrupt`; a plaintext that is no continuation
       answers the same);
    7. the plan binding holds — the request's pipeline (or ``simple``)
       IS the pipeline that paused (the replay guard the core can
       check): 422;
    8. the decisions cover every pending call exactly once: 422;
    9. an input decision names one of the declared options — a value
       outside the set never reaches the tool's arguments: 422;
    10. the CONSUME wins — the conditional write keyed by the mint
        nonce; a racing resume that matched nothing reads **409** (the
        loser of the pair).
    """
    if not secret:
        raise ResumeRefused(
            "the pause path is not served by this deployment: refusing the resume",
            server_detail=(
                "AGENT_PAUSE_SECRET is unset: the deployment cannot encrypt a pause record at rest "
                "(set the knob to serve the pause path)"
            ),
        )
    if pause_store is None:
        raise ResumeRefused(
            "the pause path is not served by this deployment: refusing the resume",
            server_detail="the pause store is not wired: the assembly builds none",
        )
    body = request.resume
    try:
        record = await pause_store.load(body.pause_id)
    except PauseCorrupt as corrupt:
        # The record did not decrypt (a tampered row, or every stored pause
        # after an AGENT_PAUSE_SECRET rotation): the invalid-payload 422 —
        # never an unhandled 500 (the wire contract's refusal row).
        raise ResumeRefused(
            "the stored pause is not a valid continuation: refusing the resume",
            server_detail=str(corrupt),
        ) from corrupt
    if record is None:
        raise ResumeRefused(
            "no pending agent pause under that id",
            status=404,
        )
    if record.consumed:
        raise ResumeRefused("this pause was already decided — single use", status=409)
    if time.time() >= record.minted_at + record.lifetime_s:
        raise ResumeRefused(
            f"the pause expired — its minted lifetime was {record.lifetime_s} seconds",
            status=410,
        )
    if record.user_binding != request.caller_identity:
        raise ResumeRefused(
            "this pause is bound to another caller: refusing the resume",
            server_detail=(
                f"the pause is bound to user {record.user_binding!r}, refusing user {request.caller_identity!r}"
            ),
        )
    continuation = parse_continuation(record.blob)
    if continuation is None:
        raise ResumeRefused("the stored pause is not a valid continuation: refusing the resume")
    expected = request.plan or PAUSE_PIPELINE_SIMPLE
    if continuation.pipeline != expected:
        raise ResumeRefused(
            f"the stored pause names pipeline {continuation.pipeline!r} but the request named {expected!r}: "
            "the resume is bound to the pipeline that paused"
        )
    pending = continuation.pending_calls
    # ONE sort serves both the coverage check and the carry build: the
    # decisions iterate in PENDING order (the body's order is the
    # caller's), so the carried keys append positionally and the
    # consumer's positional resolution hands each sibling ITS minted key.
    ordered = in_pending_order(body.decisions)
    indices = sorted(decision.call_index for decision in ordered)
    if indices != list(range(len(pending))):
        raise ResumeRefused(
            f"the resume decisions cover call indices {indices} but the pending calls are "
            f"{list(range(len(pending)))}: exactly one decision per pending call"
        )
    executing: list = []
    carry: dict[str, dict[str, list[str]]] = {}
    for decision in ordered:
        call = pending[decision.call_index]
        if not call.executes_with(decision):
            # Refused: nothing executes — the runtime tells the model as
            # data, and the name KEEPS its approval fact (a model that
            # retries the tool re-pauses, never writes).
            continue
        if call.kind == "input" and decision.chosen_option not in call.options:
            raise ResumeRefused(
                f"decision {decision.call_index} chose {decision.chosen_option!r} but the options are "
                f"{list(call.options)}: an option outside the set never reaches the tool"
            )
        executing.append(call)
        # The per-call carry's unique fact: keyed on the tool name and the
        # dispatch identity, with the minted keys LISTED per identity in
        # pending order — two identical same-tool siblings share one
        # identity, so a bare map would collapse them onto one key and the
        # second write would dedupe against the first, silently (#2307).
        # The carry's shape and resolution: ResumedSegment.idempotency_keys.
        dispatch_arguments = canonical_json(call.arguments_for(decision.chosen_option))
        carry.setdefault(call.tool, {}).setdefault(dispatch_arguments, []).append(call.idempotency_key)
    # The gate IS the single-use point: the consume runs only after every
    # validation refused nothing, so a refused resume consumes nothing,
    # and its losing a racing pair answers 409 like the already-consumed
    # read above.
    consume_task = asyncio.ensure_future(pause_store.consume(body.pause_id, record.nonce))
    try:
        consumed = await asyncio.shield(consume_task)
    except asyncio.CancelledError:
        # The caller died while the consume was in flight: the to_thread
        # worker keeps running and the write may still commit. WAIT for
        # the outcome (shielded) BEFORE re-arming — an unconsume issued
        # against an uncommitted write matches nothing, and the delayed
        # commit would strand the record consumed with no run (the exact
        # stranding this guard prevents). A racing resume whose consume
        # already committed and whose run already started is bounded by
        # the minted idempotency keys: the same segment replays the same
        # keys, the dispatch dedupes.
        # The consume's own failure or cancellation answers no outcome: a
        # failed or cancelled write never committed, nothing to undo. A
        # completed-FALSE consume is a lost race (the racing winner owns the
        # record now): no re-arm either — an unconsume would un-arm a
        # single-use record whose resume is already executing.
        outcome, consume_failure = await await_through_cancellations(consume_task)
        if consume_failure is not None:
            # #2947 — the discarded failure is the only evidence the store
            # call itself failed: an operator correlating a disconnect with a
            # vanished pause gets the WHY, in the re-arm warning's shape.
            logger.warning(
                "the gate's interrupted consume failed: %s: %s",
                type(consume_failure).__name__,
                consume_failure,
            )
        if outcome:
            # Held in ONE task before the wait: a repeated cancel re-awaits
            # the same unconsume instead of spawning a second one against a
            # still-running first. Best-effort, never masks the cancel: a
            # failed re-arm warns and re-raises the cancellation.
            unconsume_task = asyncio.ensure_future(pause_store.unconsume(body.pause_id, record.nonce))
            _, rearm_failure = await await_through_cancellations(unconsume_task)
            if rearm_failure is not None:
                logger.warning(
                    "the gate's interrupted consume could not re-arm its pause: %s: %s",
                    type(rearm_failure).__name__,
                    rearm_failure,
                )
        raise
    if not consumed:
        raise ResumeRefused("this pause was already decided — single use", status=409)
    return ResumedSegment(
        body=body,
        continuation=continuation,
        executing_names=frozenset(call.tool for call in executing),
        idempotency_keys=carry,
        nonce=record.nonce,
    )


def _pipeline_resume(pipeline, resumed: ResumedSegment) -> PipelineResume:
    """A resumed pipeline segment's starting facts: the continuation's
    step index; the carried step outputs mapped positionally onto the
    finished steps' names (the state the paused segment carried); and the
    pending calls as READY dispatch facts under ``RESUME_PENDING_CALLS`` —
    arguments with the decision's option already filled, the carried key,
    and whether the decision executes — for the pipeline's resume step to
    dispatch through the run's dispatcher."""
    continuation = resumed.continuation
    outputs = {
        spec.name: output
        for spec, output in zip(pipeline.steps[: continuation.step_index], continuation.step_outputs, strict=False)
    }
    ordered = in_pending_order(resumed.body.decisions)
    pending: list[dict] = []
    for decision in ordered:
        call = continuation.pending_calls[decision.call_index]
        pending.append(
            {
                "tool": call.tool,
                "arguments": call.arguments_for(decision.chosen_option),
                "idempotency_key": call.idempotency_key,
                "executes": call.executes_with(decision),
            }
        )
    initial_state = {**outputs, RESUME_PENDING_CALLS: tuple(pending)}
    # The resumed segment's first step IS the pending dispatch (ADR
    # agentic-006 §5): a declared pause step at the carried index has its
    # decision in hand — the facts ride RESUME_PENDING_CALLS above — so
    # re-entering it would re-pause the very decision it collected. The
    # resume position advances ONLY past the pause steps whose pending
    # calls the decisions cover — the decisions correspond to the
    # continuation's pending calls index-wise from the paused step — and
    # stops at the first pause step no pending call covers: that step's
    # decision is not in hand, and it pauses again with ITS call (honest
    # chaining). Advancing past EVERY consecutive pause step would run
    # past a decision nobody made.
    start = continuation.step_index
    while (
        start < len(pipeline.steps)
        and pipeline.steps[start].kind == PAUSE_STEP_KIND
        and start - continuation.step_index < len(continuation.pending_calls)
    ):
        start += 1
    return PipelineResume(start_index=start, initial_state=initial_state)


@dataclass(frozen=True)
class RunUsageRecord:
    """The terminal usage record of one run — the shared counters.

    This is the state the BFF's residual-budget contract consumes
    (translation plans against the remaining token/call allowance); a
    cancelled run never produces one (the partial counts ride the evidence
    log line instead), and no answer text rides it — the record carries
    what the run SPENT, never what it claimed.

    The additive fields carry the per-request facts the integration slice
    records: ``language`` — the requested display language, riding the same
    record the translation leg plans against; ``preparation_status`` — the
    FIRST search query's preparation status (the initial query's, in the
    contract's preparation vocabulary; ``None`` when no query was prepared);
    ``abstention_reason`` — the insufficiency reason the search port
    recorded through the run's abstention sink, held only while it is the
    run's CURRENT state: every search dispatch clears the sink at its
    entry and re-records when it reaches the port, so a dispatch that
    fails before the port — or reaches it and records nothing — leaves
    the record ``None`` even after an earlier insufficiency (a run that
    answered from later evidence carries none the same way). The
    contract's typed vocabulary — ``no_documents_retrieved``,
    ``reranker_input_too_long``, ``reranker_selected_nothing``,
    ``result_budget_exhausted``, ``no_resolvable_candidates``. Neither
    the executor's own authorization refusals (authorization outcomes,
    not retrieval insufficiencies) nor the preparation-driven
    insufficiencies (whose fact rides ``preparation_status``) record
    through it;
    ``injection_findings`` — how many injection attempts the run's taint
    scan recorded (an attempt is a counted finding, the content
    still passed as data); ``contract_findings`` — how many contract
    findings the run recorded (a tool that declared scannable text and
    served a result that does not carry the declared field: a broken
    declaration, counted apart from the injection attempts so it is
    visible instead of hidden inside that count); ``pipeline_id`` — the
    plan the request named
    (``None`` for a simple run, the request's raw string on a build
    failure).
    """

    run_id: str
    outcome: str
    steps: int
    model_calls: int
    aux_model_calls: int
    tool_calls: int
    evidence_bytes: int
    prompt_tokens: int | None
    completion_tokens: int | None
    wall_clock_seconds: float
    error: str | None = None
    language: str | None = None
    preparation_status: str | None = None
    abstention_reason: str | None = None
    injection_findings: int = 0
    contract_findings: int = 0
    pipeline_id: str | None = None

    def as_dict(self) -> dict:
        return asdict(self)


class BudgetedTranslationClient(TranslationClient):
    """The preparation translator under the run's fleet model-call budget.

    One subclass, one override: every translation dispatch claims one
    AUXILIARY model call from the run's monitor BEFORE it goes out (the
    check-then-count discipline — an exhausted budget refuses the dispatch,
    and the refusal propagates into the loop's honest
    ``budget_exhausted`` terminal). The claim is what makes preparation
    bounded: translation is plumbing, tallied separately from the loop's
    own calls, and it can never outrun the fleet budget. The claim precedes the
    dispatch's internal gates, so a too-long refusal also counts one aux
    call — the conservative direction (the record never undercounts); and
    a run that a too-long refusal errored records the count without ever
    being paired with a translation plan. The served token usage of a
    translation call is not reportable through this seam (the preparation
    module returns text only), so the totals are untouched — a lower
    bound stays a lower bound, nothing is guessed.
    """

    def __init__(self, config: PreparationConfig, registry, monitor: RunBudgetMonitor, transport, cache=None):
        super().__init__(config, registry, transport=transport, cache=cache)
        self._budget_monitor = monitor

    async def translate_prompt(self, prompt: str, translategemma: bool, model_id: str | None) -> str:
        self._budget_monitor.take_aux_model_call()
        return await super().translate_prompt(prompt, translategemma, model_id)


def default_runtime_factory() -> RuntimeDriver:
    """The runtime the orchestrator drives when nothing else is chosen.

    The custom minimal loop: the seam's first implementation, and the one
    the governed run surface ships. It is stateless — everything the run
    needs travels with the inputs — so one instance would serve every run;
    the factory keeps the choice explicit and per-run.
    """

    return AgentLoop()


def build_preparer_factory(transport, env=None):
    """The per-run preparer factory the orchestrator wires.

    The expensive, stateless parts (the config, the language registry, the
    HTTP transport and the TTL-cached endpoint discovery) are built ONCE
    per process and shared by every run; each run gets its OWN
    :class:`QueryPreparer` over a translator bound to ITS monitor, so the
    budget claims land on the right run even with runs interleaved on one
    event loop (the claim fires synchronously inside the translation
    dispatch — no monitor swap can race it).
    """
    config = PreparationConfig.load(env)
    registry = LanguageRegistry(config.registry_path)
    cache = ModelEndpointCache(
        config.translation_endpoint, transport, config.probe_timeout_seconds, config.detect_ttl_seconds
    )

    def factory(monitor: RunBudgetMonitor, language: str | None = None) -> QueryPreparer:
        translator = BudgetedTranslationClient(config, registry, monitor, transport=transport, cache=cache)
        # The request's locale is the run's DEFAULT hint (the named language
        # beats detection in the preparation module — the deployed
        # semantics); an explicit per-call hint still wins.
        return QueryPreparer(config, registry, translator, default_source_language=language)

    return factory


class RequestOrchestrator:
    """The per-request owner: admission → budget → governed run → usage record.

    One instance is the run surface's long-lived wiring (lane + config +
    model client + tool-source factory); each :meth:`run` is one request's
    governed execution. The lane claim is the caller's to hold (see
    :meth:`admit`), because the surface must answer saturation BEFORE any
    stream byte exists.
    """

    def __init__(
        self,
        config: OrchestratorConfig,
        lane: Lane,
        model_client: LoopModelClient,
        tool_source_factory,
        metadata_source,
        concept_source,
        preparer_factory=None,
        runtime_factory=None,
        approval: Mapping[str, str | None] | None = None,
        memory_store=None,
        pause_store=None,
        run_store: "RunStore | None" = None,
        legacy_graph_name: str = "",
        scope_resolver=None,
        pipelines: Mapping[str, PipelineSpec] | None = None,
    ) -> None:
        self._config = config
        # The HOST's declared plans: the mapping the deployment runs, handed
        # over by the host. The core resolves a plan through it and names no
        # plan of its own — a capability that ships one adds a row to the
        # host's registry, never a kernel edit.
        self._pipelines = dict(pipelines) if pipelines else {}
        self._lane = lane
        self._model_client = model_client
        # The SOURCES: the deployment's declared tool sources, built per
        # request (the core composes nothing — the host declares which
        # sources a deployment runs and how). The factory receives the
        # request's bundle — the caller's identity, the operation budget
        # and the run's own sinks — and answers the pairs to register.
        self._tool_source_factory = tool_source_factory
        # The approval fact, read once from the sources' bindings as ONE
        # map: name → the binding's DECLARED risk (None = none declared).
        # build_registry marks the names, and the dispatcher intercepts an
        # approved call BEFORE its started event — the pause path's one
        # registration fact — and the risk rides the SAME registration:
        # the run's registry answers risk_of at the mint, so an input
        # pause on a risk-declared tool mints the true risk and a scoped
        # step carries the fact mechanically. A paused tool absent from
        # the map mints NO risk claim (no claim beats a wrong claim — the
        # emitted item omits the key).
        self._approval = dict(approval) if approval else {}
        # The records of the runs that ended WITHOUT a terminal event (the
        # refusal paths that owe the counter-metrics their cost). Only
        # those register here — a run whose record travels back through
        # its return value registers nothing. The seam TAKES them (one
        # run, one take): taking removes the entry, so a run whose record
        # nobody took leaves no trace behind.
        self._usage_records: dict[str, RunUsageRecord] = {}
        # The document repository, through the port: the verdict's citation
        # cards carry the documents' names (ADR agentic-009, F5).
        self._metadata_source = metadata_source
        # The OKF server, through ITS port: the verdict's citation cards
        # carry the concepts' names, read from the card the server served.
        self._concept_source = concept_source
        # The preparation wiring (the preparation module, consumed per
        # query): a factory building ONE preparer per run over the run's
        # monitor. ``None`` keeps the probe-shaped toolset (no preparation
        # leg) — the tests' and the probe's path; the governed surface
        # always wires one.
        self._preparer_factory = preparer_factory
        # The runtime seam: the orchestrator drives a RUNTIME, not a loop.
        # The factory is how the runtime is chosen — the default builds the
        # custom minimal loop; a test or a future runtime plugs its own
        # driver in here, and the governance around it stays the core's.
        self._runtime_factory = runtime_factory if runtime_factory is not None else default_runtime_factory
        # The agent's memory store (ADR agentic-011), through the port:
        # ``None`` keeps the memory path DARK (no recall, no write — a
        # deployment that never builds a store runs exactly as before).
        # The legacy graph name maps a legacy-cited episode's identity onto
        # its corpus compartment at extraction time (the write path).
        self._memory_store = memory_store
        # The pause store (ADR-017 D3) through the port: the paused
        # segments' at-rest home — the mint saves the encrypted record
        # keyed by pause_id and the resume gate loads/consumes it.
        # ``None`` keeps the pause path DARK (the mint and the gate
        # refuse — a deployment that wires no store serves no pauses).
        self._pause_store = pause_store
        self._legacy_graph_name = legacy_graph_name
        # The scope resolver (ADR agentic-017 D9): the mode's authority,
        # through the port — the scope authority with the caller's own
        # bearer (OKF mode), or the deployment's declared graph set (legacy
        # mode). The core asks it; it never reaches for one itself.
        self._scope_resolver = scope_resolver
        # The in-flight episodic persists (ADR agentic-011 §5) and the run
        # evidence persists (ADR-017 D5, #2409): the run RETURNS while its
        # persists may still be writing — the usage record must not wait on
        # the store (the memory_timeout_ms contract). The set exists only
        # to keep the scheduled tasks alive until they fire.
        self._background_persists: set[asyncio.Task] = set()
        # The run store (ADR-017 D4+D5, #2409) through the port: the run
        # record, the usage ledger and the insert-only tool audit — the
        # agent is the single writer. ``None`` keeps the path DARK (the
        # tests, the probe); the governed assembly always wires one.
        self._run_store = run_store

    def _persist_run_evidence(
        self, run_id: str, usage: RunUsageRecord, *, execution_versions: dict | None, emitter: EventEmitter
    ) -> None:
        """Schedule the run's terminal evidence writes: the MAC'd audit
        count finalized onto the run record, the record's outcome/
        finished_at/last_seq, and the usage-ledger row. SCHEDULED, not
        awaited — the same discipline as the memory persists: the stream
        tail must not wait on the store, and the drain joins the tasks at
        shutdown. Fail-soft AFTER the run: a store that answers too late
        logs — the evidence for a delivered answer is the audit rows,
        already written fail-closed during the run."""
        if self._run_store is None:
            return
        store, retention_s = self._run_store, self._config.retention_s

        async def _write() -> None:
            try:
                count = await store.finalize_audit(run_id)
                await store.finish_run(
                    run_id,
                    outcome=usage.outcome,
                    finished_at=time.time(),
                    last_seq=emitter.last_seq,
                    execution_versions=execution_versions,
                    audit_call_count=count,
                )
                await store.record_usage(
                    RunUsageEntry(
                        run_id=run_id,
                        usage=usage.as_dict(),
                        recorded_at=time.time(),
                        expires_at=time.time() + retention_s,
                    )
                )
            except Exception as failure:  # noqa: BLE001 — fail-soft after the run, logged
                logger.warning(
                    "the run %s terminal persistence failed: %s: %s", run_id, type(failure).__name__, failure
                )

        task = asyncio.ensure_future(_write())
        self._background_persists.add(task)
        task.add_done_callback(self._background_persists.discard)

    @property
    def lane(self) -> Lane:
        """The admission lane this orchestrator admits through — the
        surface's shutdown drain reaches the lane's release-all belt
        through it (ADR-018)."""
        return self._lane

    async def resolve_scope(self, *, key: ScopeKey, bearer: str | None, requested: RequestedScope) -> CallerContext:
        """The caller's scope, derived at the point of use (ADR agentic-017 D9).

        The derived scope comes from the mode's authority — the scope
        authority with the caller's own bearer (OKF mode), or the
        deployment's declared graph set (legacy mode, no call) — and the
        request's ceiling narrows it. An authority that cannot answer is an
        UNAVAILABLE scope and a narrowing that empties the scope is a
        REFUSAL: neither ever widens what the caller may read.
        """
        if self._scope_resolver is None:
            raise ScopeUnavailable("the scope resolver is not wired: the run surface derives no scope")
        derived = await self._scope_resolver.resolve(key, bearer)
        return derive_caller_context(derived, requested)

    @asynccontextmanager
    async def admit(self) -> AsyncIterator["LaneLease"]:
        """Hold one admission-lane slot for the duration of the block,
        yielding the claim handle (ADR-017 D7).

        The claim must wrap the WHOLE run (every stage inside it — the same
        discipline the no-agent pipeline's lane acquire carries), so the
        slot releases on every exit path: return, error and cancellation
        alike. Saturation raises the typed :class:`AdmissionRefused` before
        the block is entered. The yielded lease is the run's to watch: a
        lost lease (the slot stolen or expired past its claim window while
        held) aborts the run — see :meth:`run`."""
        try:
            async with self._lane.acquire() as lease:
                yield lease
        except LaneBusyError as busy:
            raise AdmissionRefused(str(busy)) from busy

    async def resume_segment(self, request: AgentRunRequest) -> ResumedSegment | None:
        """The pre-stream resume gate (ADR-017 D3): the VALIDATED segment
        of the request's resume — loaded from the agent's store, validated
        against the record and ATOMICALLY CONSUMED — or ``None`` when the
        request carries no resume at all (the ordinary run). The run
        surface calls this BEFORE the stream opens: a refusal raises
        :class:`ResumeRefused` and becomes the refusal status's JSON
        answer, a store outage raises :class:`PauseUnavailable` and
        becomes the honest 503 — a refused resume never opens an SSE 200,
        and a passing gate has already consumed the pause (the run that
        follows is the only reader left). The validated segment rides
        INTO :meth:`run` — the in-run re-validation is gone with the blob
        it validated.

        A refusal's ``server_detail`` is logged here and never travels
        (the refusal body is relayed to the browser by the BFF)."""
        if request.resume is None:
            return None
        try:
            return await _resume_segment(request, pause_store=self._pause_store, secret=self._config.pause_secret)
        except ResumeRefused as refused:
            if refused.server_detail:
                logger.warning("resume refused: %s", refused.server_detail)
            raise

    async def rearm_pause(self, resumed: ResumedSegment) -> bool:
        """The pause re-arm under a validated segment (ADR-017 D3): flip
        the consumed record back to decidable, keyed by the segment's own
        mint nonce. STORM-PROOF: callers invoke it while an unwind is in
        flight (the cancelled run's handler and the stream generator's
        teardown net — the two run-side no-terminal exits; the gate's own
        interrupted-consume guard re-arms inline in
        :func:`_resume_segment`), and both catch only ``Exception`` — so
        the wait goes through
        :func:`agent.cancellation.await_through_cancellations`: a
        cancellation delivered while the unconsume is in flight re-awaits
        the SAME task instead of escaping into an ``except Exception``
        that cannot catch it, and the re-arm lands whatever the unwind
        throws at it. The wait is bounded by the store's own per-call
        request timeout. A pause whose run never delivered an outcome can
        always be decided again. ``False`` means nothing matched (not
        consumed, foreign nonce, unknown id — or the write itself was
        cancelled, its outcome unobserved): the callers treat it as a
        no-op, never as an error. A store failure propagates — the
        callers log it and leave the record consumed, where the TTL
        erasure bounds the damage."""
        if self._pause_store is None:
            return False
        unconsume_task = asyncio.ensure_future(self._pause_store.unconsume(resumed.body.pause_id, resumed.nonce))
        outcome, failure = await await_through_cancellations(unconsume_task)
        if failure is not None:
            raise failure
        return bool(outcome)

    def take_usage_record(self, run_id: str) -> RunUsageRecord | None:
        """Take the usage record of a run that ended without a terminal
        event — the refusal paths (the pause path's dark-knob refusal,
        a sink that refuses the pause pair) still owe the counter-metrics
        the cost the run spent. Taking REMOVES the entry: one run, one
        take, and a record nobody took leaves no trace behind.

        The seam calls this after a run failed, and the record rides the
        stream BEFORE the failure reaches the client."""
        return self._usage_records.pop(run_id, None)

    async def run(
        self,
        request: AgentRunRequest,
        sink: EventSink | None = None,
        lease: "LaneLease | None" = None,
        resumed: "ResumedSegment | None" = None,
        rearm_note: "RearmNote | None" = None,
    ) -> RunUsageRecord:
        """One governed run to its terminal usage record; cancellation propagates.

        ``lease`` is the admission claim the surface took in :meth:`admit`
        (ADR-017 D7). While the run holds it, the run watches for its
        loss: a lease whose renewal stopped matching (the slot was stolen
        after its freshness window, or expired past claim) resolves the
        lease's ``wait_lost``, and the run aborts through its own
        cancellation path — the token reaches the in-flight model call
        through the loop's cancellation hooks, the run unwinds as
        cancelled (the partial record logged, no terminal event), NEVER
        continuing on a slot another replica owns.

        ``resumed`` is the pre-stream gate's product (:meth:
        `resume_segment` — ADR-017 D3): the VALIDATED, already-consumed
        segment a resumed run executes. The run never re-validates — the
        consume decided ownership at the gate, and there is no second
        reader left to race. A request that carries a resume body without
        the gate's segment is a mis-wire and raises: silently executing an
        ordinary run would drop the caller's decision on the floor (the
        store never hears it, the user sees an answer that ignored it).
        When a resumed run ends with NO terminal — cancelled mid-flight,
        the client's disconnect — the consumption is RE-ARMED (#2419's
        guarantee, re-homed): a decision whose run never delivered
        anything stays decidable.

        ``rearm_note`` is the host's channel to the stream's teardown net
        (:class:`RearmNote` — #2855): the run's own cancellation handler
        marks a LANDED re-arm on it, and the net stands down when the
        handler's flip committed — every unsettled outcome (a failed
        re-arm, a matched-nothing) leaves the net trying. The serving
        surface hands one on EVERY stream; ``None`` is a direct caller
        that runs no net.

        The monitor, token and emitter are built HERE, so a cancellation
        leaves the monitor's partial counts readable: the ``CancelledError``
        is logged with the partial record (the evidence a cancelled run
        keeps) and re-raised untouched — no terminal event, no fabricated
        terminal state, exactly the loop's existing contract.
        """
        # The loud mis-wire: a resume body without the gate's segment would
        # silently execute as an ordinary run — the caller's decision never
        # reaches the store and the answer ignores it. The run surface's
        # only legitimate shape is gate-then-segment.
        if request.resume is not None and resumed is None:
            raise RuntimeError(
                "the request carries a resume but no validated segment: "
                "run the resume gate (resume_segment) before the run"
            )
        run_id = f"run-{uuid.uuid4().hex}"
        budget = self._config.budget_for(request.deadline_ms)
        monitor = RunBudgetMonitor(budget)
        token = CancellationToken()
        # The run-event trace rides BESIDE the stream sink (ADR-018 R2):
        # every event the emitter stamps reaches both, the per-chunk kind
        # filtered at the tracer.
        tracer = RunEventTracer(run_id)
        emitter = EventEmitter(run_id=run_id, sink=tee_sinks(sink, tracer.handle))
        # The run store's start is fail-closed (D2/T10): a run whose record
        # cannot start is a run whose evidence cannot be written — the
        # refusal propagates before any stream byte.
        now = time.time()
        if self._run_store is not None:
            await self._run_store.start_run(
                RunRecord(
                    run_id=run_id,
                    started_at=now,
                    pipeline=request.plan,
                    expires_at=now + self._config.retention_s,
                )
            )
        run_audit = (
            RunAudit(
                self._run_store,
                run_id=run_id,
                caller_identity=request.caller_identity,
                idempotency_carry=resumed.idempotency_keys if resumed is not None else None,
                retention_s=self._config.retention_s,
            )
            if self._run_store is not None
            else None
        )
        # The lease-loss watcher: the claim's heartbeat resolves
        # ``wait_lost`` when the slot was stolen or expired past claim;
        # this run cancels through its own token (never a second
        # mechanism). The watcher lives exactly as long as the run — the
        # done-callback cancels it on EVERY exit path (return, error,
        # cancellation), no leaked waiter and no finally churn through the
        # governed body.
        if lease is not None:

            async def _abort_on_lease_loss() -> None:
                await lease.wait_lost()
                logger.error("agent run %s: the admission lease was lost; the run aborts", run_id)
                token.cancel()

            loss_watcher = asyncio.ensure_future(_abort_on_lease_loss())
            asyncio.current_task().add_done_callback(lambda _task: loss_watcher.cancel())
        # The execution-version record is built at run assembly,
        # BEFORE the loop — it rides the run_started event, which is what
        # the BFF persists into the queries doc AT START (cancelled,
        # timed-out and crashed runs keep their versions exactly because the
        # record is on the START event, not the terminal one). The build is
        # fail-soft by contract: an unresolvable model id degrades to the
        # unresolved entry and the run proceeds (the I/O matrix row).
        execution_versions: dict | None = None
        # The preparation statuses land here, through the toolset's callback:
        # the FIRST one is the initial query's — the record carries it.
        preparation_statuses: list[str] = []
        # The insufficiency reasons land here, through the same toolset
        # wiring; the list is kept at the run's CURRENT search dispatch's
        # outcome (the executor clears it at each dispatch's entry — the
        # semantics live on RunUsageRecord.abstention_reason). The typed
        # reason survives the executor boundary on the agent path exactly
        # as the noagent pipeline records it on its direct call.
        abstention_reasons: list[str] = []

        evidence_persisted = False

        def record(outcome: str, *, error: str | None) -> RunUsageRecord:
            """This run's terminal usage record — every exit path below is
            a one-liner over the same request, monitor and statuses. The
            ONE record call per run schedules the terminal evidence writes
            (the run record's finish, the usage ledger's row, the audit's
            MAC'd count)."""
            nonlocal evidence_persisted
            usage = self._record(
                run_id,
                outcome,
                monitor,
                error=error,
                request=request,
                preparation_statuses=preparation_statuses,
                abstention_reasons=abstention_reasons,
            )
            if not evidence_persisted:
                evidence_persisted = True
                self._persist_run_evidence(run_id, usage, execution_versions=execution_versions, emitter=emitter)
            return usage

        try:
            # The plan resolves before any wiring: an unknown name is a
            # build failure like any other — the honest terminal below, no
            # stream side door (ADR agentic-006 §2). ``None`` is a simple
            # run.
            pipeline = resolve_pipeline(request.plan, self._pipelines)
            if pipeline is not None:
                # ADR agentic-006 §6 read from the deployment side: the
                # declared per-step caps must FIT the segment budget the
                # knobs size (the knobs are sized for the simple run's
                # posture). A pipeline that cannot fit fails HERE — the
                # build-failure terminal naming the two knobs and the
                # sums — never mid-run as an opaque budget_exhausted
                # cascade (measured: an 8/8 posture exhausts inside the
                # search fan-out before synthesize ever runs).
                declared_calls = pipeline.declared_model_calls
                minimum_steps = declared_calls + SEGMENT_STEP_RESERVE
                declared_tools = pipeline.declared_tool_calls
                if (
                    declared_calls > budget.max_model_calls
                    or minimum_steps > budget.max_steps
                    or declared_tools > budget.max_tool_calls
                ):
                    raise RuntimeError(
                        f"plan {pipeline.name!r} needs >= {declared_calls} calls, "
                        f"{minimum_steps} steps, {declared_tools} tools; knobs are "
                        f"AGENT_RUN_MAX_MODEL_CALLS={budget.max_model_calls}, "
                        f"AGENT_RUN_MAX_STEPS={budget.max_steps}, "
                        f"AGENT_RUN_MAX_TOOL_CALLS={budget.max_tool_calls}; raise them"
                    )
            # The runtime is wired INSIDE the try, with the per-request
            # assembly: the record names the runtime, and the record rides
            # the run-start handshake. A wiring defect (a factory that
            # raises, a runtime that does not satisfy the port) is a build
            # failure like any other and must reach the caller as the
            # honest terminal — the RUN_ERROR event and the "error" usage
            # record — never as an exception past the stream that already
            # started.
            # OFF the loop: the factory's first call performs the driver
            # module's import chain (the deep-agents and pydantic-ai
            # drivers pull langchain/langgraph/pydantic-ai), and an import
            # is a synchronous stretch like any other — on the loop it
            # parks the run task past cancellation inside the held slot.
            # The factory runs in the DEDICATED build pool and must not
            # touch loop-bound objects (it is plain import + constructor
            # work); the same contract binds every build the drivers
            # push through run_build_off_loop.
            runtime = await run_build_off_loop(self._runtime_factory)
            if not isinstance(runtime, RuntimeDriver):
                raise TypeError(
                    f"the runtime factory returned {type(runtime).__name__}, "
                    "which does not satisfy the runtime port (runtime_id, run)"
                )
            execution_versions = await self._execution_versions(runtime.runtime_id)
            # The per-request assembly is INSIDE the try: a build failure
            # (a tool-source-factory refusal, a registry defect) must reach the
            # caller as the honest terminal — the RUN_ERROR event and the
            # "error" usage record — never as an exception past the stream
            # that already started. The runtime's own failures never get
            # here: the core catches them and returns them as its result.
            preparer = self._preparer_factory(monitor, request.language) if self._preparer_factory is not None else None
            bundle = ToolSourceContext(
                context=request.context,
                bearer=request.bearer,
                operation_budget=self._config.operation_budget,
                preparer=preparer,
                on_preparation_status=preparation_statuses.append,
                abstention_sink=abstention_reasons,
                idempotency_keys=resumed.idempotency_keys if resumed is not None else None,
            )
            # The approval map MINUS the decided names on a resume: the
            # decision IS the approval — a resumed registry that still
            # carried them would intercept the very call the decision
            # approved. A REFUSED call's name keeps its fact: a model
            # that retries it re-pauses, never writes.
            decided = resumed.executing_names if resumed is not None else frozenset()
            registry = build_registry(
                self._tool_source_factory(bundle),
                approval={name: risk for name, risk in self._approval.items() if name not in decided},
            )
            verifier = VerificationPipeline(
                policy=self._config.verdict_policy,
                judge_timeout_ms=self._config.judge_timeout_ms,
                judge_model_client=self._model_client,
                monitor=monitor,
                authorized_repos=request.context.authorized_repos,
                metadata_source=self._metadata_source,
                concept_source=self._concept_source,
                bearer=request.bearer,
                # The ledger's kind authority: THIS run's registry, which
                # carries the deployment's declaration per tool. The
                # classifier reads it instead of a name list, so a
                # discovered (MCP) tool's kind is the catalog entry's.
                kind_of=registry.kind_of,
                # The same registry carries the text fields: where each
                # tool's scannable text lives, so the ledger's citation
                # candidates and the taint scan read one declared surface.
                text_fields_of=registry.text_fields_of,
            )
            # The memory recall (ADR agentic-011 §6) runs AFTER the
            # verifier exists — a hostile item's findings must reach the
            # verdict — and BEFORE the inputs, so the block rides the run
            # like the turns do. Fail-soft: a store outage degrades to no
            # memory (the discipline lives in agent.memory).
            memory_block = ""
            if self._memory_store is not None:
                memory_block = await memory_block_for_run(
                    self._memory_store,
                    context=request.context,
                    user_id=request.caller_identity,
                    recall_limit=self._config.memory_recall_limit,
                    block_max_bytes=self._config.memory_block_max_bytes,
                    budget=self._config.memory_budget(),
                    verifier=verifier,
                    monitor=monitor,
                )
            # The dispatcher is the core's tool dispatch: the runtime reaches
            # the corpus through it and through nothing else. The turns are
            # RE-BOUNDED here — the service's re-bound is authoritative on
            # every request (the BFF's trim is an optimization only): the
            # deployment's bounds, not the request's shape, decide what the
            # run carries.
            # The delta stream (the deployment's STREAMING_TRANSLATION_ENABLED
            # switch): armed runs build the sink with the verifier's own gate
            # consult and ride BOTH seams with it — the builder (stream_sink:
            # the bounded client signals begin_turn and forwards the sink's
            # on_delta on every loop model call) and the governed run
            # (stream_sink, the per-turn same-text suppression). The
            # pipeline executors and the judge hold the RAW client, so a
            # pipeline's JSON shapes never reach the chat as deltas.
            stream_sink = None
            if self._config.stream_deltas_enabled:
                stream_sink = answer_stream_sink(emitter, verifier)
            inputs = build_run_inputs(
                question=request.question,
                instruction=self._config.system_prompt,
                registry=registry,
                monitor=monitor,
                token=token,
                emitter=emitter,
                model_client=self._model_client,
                verifier=verifier,
                audit=run_audit,
                turns=apply_turn_bounds(
                    request.turns,
                    max_messages=self._config.turns_max_messages,
                    max_chars=self._config.turns_max_chars,
                ),
                memory_block=memory_block,
                stream_sink=stream_sink,
            )
            # A resolved plan REPLACES the loop runtime: the pipeline is
            # the runtime the envelope drives (the port face — the
            # handshake, the delivery, the verification and the terminal
            # stay the envelope's). The swap lands AFTER the inputs (the
            # executors bind them at wiring time) and BEFORE the governed
            # run; ``execution_versions`` stays keyed on the UNDERLYING
            # runtime's id — it names the model-serving runtime, not the
            # pipeline shape.
            if resumed is not None and resumed.continuation.pipeline == PAUSE_PIPELINE_SIMPLE:
                # The resumed simple segment (ADR agentic-006 §5): the
                # decided calls dispatch as a PRE-STEP through the run's
                # dispatcher — after the handshake on the wire — and the
                # CHOSEN runtime (the factory's product) answers from the
                # results as prior context.
                runtime = SimpleResumeRuntime(resumed.continuation, resumed.body.decisions, runtime)
            elif pipeline is not None:
                runtime = PipelineDriver(
                    pipeline,
                    build_executors(pipeline, inputs, self._model_client, verifier, registry),
                    resume=_pipeline_resume(pipeline, resumed) if resumed is not None else None,
                )
            # The core's governed run: the handshake, the runtime, the
            # delivered text, the verdict and the terminal. The runtime
            # emits no event of its own (the loop runtime; the pipeline runner
            # emits the step pair per ADR agentic-006).
            result: RunResult = await governed_run(
                runtime, inputs, verifier=verifier, execution_versions=execution_versions, stream_sink=stream_sink
            )
        except asyncio.CancelledError:
            logger.warning(
                "agent run cancelled mid-flight; the partial usage record: %s",
                json.dumps(record(OUTCOME_CANCELLED, error=None).as_dict()),
            )
            if resumed is not None:
                # #2419's guarantee, re-homed (ADR-017 D3): the gate
                # consumed the record BEFORE the stream opened, and a run
                # that ends with NO terminal (the client's disconnect
                # cancelled it mid-flight) must not strand the decision —
                # the re-arm makes the pause decidable again, exactly what
                # the old BFF-side revert served. STORM-PROOF: the outer
                # cancellation has been consumed by this raise; a store
                # write racing the unwind must still complete (a failed or
                # cancelled re-arm logs and leaves the record consumed —
                # the TTL erasure bounds the damage, and a retry answers
                # the honest 409).
                try:
                    rearmed = await self.rearm_pause(resumed)
                    if rearm_note is not None and rearmed:
                        # LANDED: the net stands down (#2855 — the flag's
                        # contract and the unsettled outcomes live on RearmNote).
                        rearm_note.handler_rearmed = True
                    if rearmed:
                        logger.info("the cancelled resumed run re-armed its pause (the decision stays decidable)")
                    else:
                        logger.debug(
                            "the cancelled resumed run's re-arm matched nothing, or its outcome was "
                            "unobserved (the record's state is not settled)"
                        )
                except Exception as rearm_failure:  # noqa: BLE001 — best-effort, never masks the cancel
                    logger.warning(
                        "the cancelled resumed run could not re-arm its pause: %s: %s",
                        type(rearm_failure).__name__,
                        rearm_failure,
                    )
            raise
        except Exception as failed:  # noqa: BLE001 — a pre-loop build failure still gets its terminal
            message = f"{type(failed).__name__}: {str(failed)[:MESSAGE_TRUNCATION]}"
            logger.warning("agent run failed before its first dispatch: %s", message)
            # The CORE announces run_started when it drives the runtime; a
            # build failure happens before that, and every stream must begin
            # with run_started — so the failure path announces it here,
            # carrying the execution-version record (the DEGRADED one when
            # the wiring failed before the record could be built: a record's
            # shape never varies).
            record_or_degraded = execution_versions or degraded_execution_version_record(message, RUNTIME_UNRESOLVED)
            emitter.emit(EventKind.RUN_STARTED, run_started_payload(request.question, record_or_degraded))
            emitter.emit(EventKind.RUN_ERROR, {"code": OUTCOME_ERROR, "message": message})
            return record(OUTCOME_ERROR, error=message)
        if result.outcome == OUTCOME_PAUSED:
            # The CORE's pause handoff (ADR agentic-006 §3 — the ONE
            # mint/emit home: the runtime never emits run_paused, the
            # envelope emits nothing on the paused path). It sits OUTSIDE
            # the guarded region above — governed_run absorbs its own
            # failures, so the guard's re-announcement is for PRE-HANDSHAKE
            # build failures only, and a sink that refuses the pair
            # mid-emission must never reach it: that would re-announce the
            # handshake and fabricate an error terminal after the pause.
            # The exception propagates instead — the recorded stream keeps
            # its one handshake and its pause. The continuation is minted
            # HERE — pipeline id and resume position from the ONE trigger
            # record, the idempotency keys derived from the turn, the call
            # and THIS mint's nonce (drawn once below and shared with the
            # store record, whose conditional consume is keyed by it), the
            # TTL carried at mint, the trigger's mint channel
            # (an input pause's kind/options/slot/label, the finished
            # steps' outputs) and each pending call's DECLARED risk read
            # off the run's registry (the one approval fact channel — a
            # risk-declared tool mints its true risk; #2308: PER CALL, so
            # a multi-call pause never displays the first tool's risk on
            # the others). The record is SAVED before anything is
            # announced (ADR-017 D3: an announced pause must be
            # resumable — a store that refuses the save refuses the
            # pause), and the event pair carries the pause_id and the
            # display-safe fields only — the blob is the record's, in the
            # agent's own store, encrypted at rest. The usage record's
            # outcome stays the core's `paused`.
            trigger = result.paused
            # The mint is fail-closed on the secret AND the store: the
            # continuation is the at-rest record's payload (ADR-018 T9),
            # and an unset AGENT_PAUSE_SECRET (or an unwired store) would
            # store it in the clear — or nowhere. The refusal names the
            # knob and propagates (this sits outside the guarded region)
            # — the pause path stays dark until the operator sets it.
            secret = self._config.pause_secret
            if not secret:
                message = (
                    "AGENT_PAUSE_SECRET is unset: the pause would store an unencrypted continuation — "
                    "the mint is refused (set the knob to serve the pause path)"
                )
                # The refusal keeps propagating (no record, no terminal
                # event) — but the run's usage record is REGISTERED:
                # the run spent what it spent, and a failure that swallowed
                # the record would hide that cost from the counter-metrics.
                self._register_usage_record(record(OUTCOME_ERROR, error=message))
                raise RuntimeError(message)
            if self._pause_store is None:
                message = (
                    "the pause store is not wired: the mint would announce a pause nobody can resume — "
                    "the mint is refused (the assembly builds the store when the deployment serves pauses)"
                )
                self._register_usage_record(record(OUTCOME_ERROR, error=message))
                raise RuntimeError(message)
            pause_id = new_pause_id()
            nonce = uuid.uuid4().hex
            continuation = mint_continuation(
                pipeline=request.plan or PAUSE_PIPELINE_SIMPLE,
                step_index=trigger.step_index,
                pending_calls=result.pending_calls,
                question=request.question,
                user_id=request.caller_identity,
                lifetime_s=self._config.pause_ttl_s,
                nonce=nonce,
                kind=trigger.kind,
                risks=tuple(registry.risk_of(name) for name, _ in result.pending_calls),
                options=trigger.options,
                template_slot=trigger.template_slot,
                label=trigger.label,
                step_outputs=trigger.step_outputs,
                turn_id=request.turn_id,
            )
            try:
                # The user binding is minted from the validated bearer's
                # iss#sub composite (the run ingress derived it — D3's
                # mint-time trap closure), never a body field; the
                # record's expiry bound is the pause lifetime plus the
                # port's bounded grace — the TTL index erases past it.
                await self._pause_store.save(
                    PauseRecord(
                        pause_id=pause_id,
                        blob=serialize_continuation(continuation),
                        nonce=nonce,
                        user_binding=request.caller_identity,
                        minted_at=continuation.minted_at,
                        lifetime_s=continuation.lifetime_s,
                        expires_at=continuation.minted_at + continuation.lifetime_s + PAUSE_RECORD_GRACE_S,
                    )
                )
                emit_pause(
                    emitter,
                    pause_id=pause_id,
                    kind=trigger.kind,
                    pending_calls=continuation.pending_calls,
                    minted_at=continuation.minted_at,
                    lifetime_s=continuation.lifetime_s,
                )
            except Exception as failed:  # noqa: BLE001 — a store or sink that refuses the handoff
                # The store refused the record or the sink refused the
                # pair: the failure propagates (no terminal is fabricated
                # — ADR agentic-006 §3), the failure travels unwrapped and
                # unreworded (the caller sees the raise), and the run's
                # usage record is REGISTERED so the cost of the run that
                # got that far is not invisible.
                self._register_usage_record(
                    record(
                        OUTCOME_ERROR,
                        error=(
                            f"the pause handoff failed: {type(failed).__name__}: {str(failed)[:MESSAGE_TRUNCATION]}"
                        ),
                    )
                )
                raise
        usage = record(result.outcome, error=result.error)
        # The memory write (ADR agentic-011 §5) is gated on the OUTCOME:
        # an `answered` run's episode is worth remembering; a run that
        # ended on a refusal, a cancellation (raised above), a budget
        # breach or a pause writes NOTHING — a failed run teaches nothing,
        # and its partial output is the least trustworthy input there is.
        # The persist is fail-soft (agent.memory): a store failure never
        # fails the run whose answer is already delivered. And it is
        # SCHEDULED, not awaited: a slow-but-living store holds the persist
        # task, not the answer's stream (the memory_timeout_ms contract).
        if result.outcome == OUTCOME_ANSWERED and self._memory_store is not None:
            episode = episodic_item_for_run(
                run_id=run_id,
                question=request.question,
                monitor=monitor,
                ledger_entries=verifier.ledger.entries,
                user_id=request.caller_identity,
                legacy_graph_name=self._legacy_graph_name,
                item_max_bytes=self._config.memory_item_max_bytes,
            )
            if episode is not None:
                persist = asyncio.create_task(
                    persist_run_episode(self._memory_store, episode, self._config.memory_budget())
                )
                self._background_persists.add(persist)
                persist.add_done_callback(self._background_persists.discard)
        # A resumed path reaches here with the pause consumed and — when a
        # terminal was delivered — the decision decided. The re-arm on the
        # cancel branch above is safe precisely because there is NO await
        # AFTER a terminal's delivery: with no suspension point left, a
        # cancel cannot land past the terminal and spuriously re-arm a
        # decided pause. The paused path DOES await before this return —
        # `pause_store.save` — and is safe by ORDER, not by absence: the
        # save precedes the pause event's delivery, so a cancel landing
        # there re-arms the consumed pause (the client never saw the new
        # one; the decision stays decidable) and the unannounced record
        # TTLs out. Any await added AFTER a terminal's delivery must keep
        # that property or re-derive the re-arm's window.
        return usage

    async def drain_background_persists(self) -> None:
        """Join the episodic persists this orchestrator left pending.

        The persist is SCHEDULED, not awaited: the run's answer must not
        wait on the store (the memory_timeout_ms contract). The pending
        tasks are held here, and this is the seam that joins them — the
        surface calls it when the process stops, so a write already in
        flight gets the shutdown grace's time — a chance, not a guarantee
        — instead of being cancelled with the loop.

        The bound is the platform's shutdown grace, NOT the budget: one
        persist opens SEVERAL deadline windows (the adapter's bootstrap,
        the insert, the prune), so a persist's wall clock is a few budget
        windows, not one — and the store's driver thread outlives the
        window it was cancelled in. This repository configures no grace
        period, so the platform's default applies (10 s in compose, 30 s
        in Kubernetes). The drain buys the write a chance; it does not
        guarantee it, and a write that outlasts the grace is lost, which
        is what the grace is for.

        The set is re-read after each round, so a persist scheduled while
        the drain runs is joined too. The surface drains after the server
        stopped serving — nothing is scheduled in practice — but the seam
        holds the promise for any caller. A persist that failed was
        already logged by its own leg (the write is fail-soft), and a
        cancelled persist is swallowed here: a shutdown drain is
        best-effort by nature — but the drain's OWN cancellation travels.
        """
        while True:
            pending = tuple(self._background_persists)
            if not pending:
                return
            await asyncio.gather(*pending, return_exceptions=True)
            # The drain removes what it joined. A task's own removal
            # callback is DEFERRED (call_soon), and CPython 3.12 added an
            # eager-completion fast path to asyncio.gather: a gather over
            # already-completed tasks can resolve WITHOUT yielding — so a
            # drain that relied on that callback would spin on a pending
            # set it never shrinks.
            for task in pending:
                self._background_persists.discard(task)

    async def _execution_versions(self, runtime_id: str) -> dict:
        """The record, fail-soft end to end: an unresolvable model id
        (the endpoint unreachable at assembly) degrades to the unresolved
        entry with a truncated note and the run proceeds — the record build
        itself can never fail a run."""
        model_id, model_source, model_note = await self._model_identity()
        try:
            return build_execution_version_record(
                config=self._config,
                runtime_id=runtime_id,
                model_id=model_id,
                model_source=model_source,
                model_note=model_note,
            )
        except Exception as failed:  # noqa: BLE001 — fail-soft by contract
            # The TOTAL fallback (degraded_execution_version_record): a valid
            # record of the usual shape minted WITHOUT touching the config —
            # re-running the config-derived hashing that just failed would
            # not be fail-soft.
            return degraded_execution_version_record(
                f"record build degraded: {type(failed).__name__}: {failed}", runtime_id
            )

    async def _model_identity(self) -> tuple[str | None, str, str | None]:
        """The model axis, through the client's fail-soft resolver when it
        exposes one; a plain LoopModelClient (the tests, the probe harness)
        has no identity source and resolves to the unresolved entry."""
        resolve = getattr(self._model_client, "model_identity", None)
        if resolve is None:
            return None, MODEL_SOURCE_UNRESOLVED, "the model client exposes no identity"
        try:
            return await resolve()
        except asyncio.CancelledError:
            raise
        except Exception as failed:  # noqa: BLE001 — the identity is fail-soft by contract
            # The note rides raw — build_execution_version_record is the
            # single clamp home (_NOTE_LIMIT).
            return None, MODEL_SOURCE_UNRESOLVED, f"{type(failed).__name__}: {failed}"

    def _record(
        self,
        run_id: str,
        outcome: str,
        monitor: RunBudgetMonitor,
        *,
        error: str | None,
        request: AgentRunRequest,
        preparation_statuses: list[str],
        abstention_reasons: list[str],
    ) -> RunUsageRecord:
        """The usage record: the monitor IS the source of every counter."""
        return RunUsageRecord(
            run_id=run_id,
            outcome=outcome,
            steps=monitor.steps,
            model_calls=monitor.model_calls,
            aux_model_calls=monitor.aux_model_calls,
            tool_calls=monitor.tool_calls,
            evidence_bytes=monitor.evidence_bytes,
            prompt_tokens=monitor.prompt_tokens,
            completion_tokens=monitor.completion_tokens,
            wall_clock_seconds=monitor.elapsed_seconds,
            error=error,
            language=request.language,
            preparation_status=preparation_statuses[0] if preparation_statuses else None,
            abstention_reason=abstention_reasons[0] if abstention_reasons else None,
            injection_findings=monitor.injection_findings,
            contract_findings=monitor.contract_findings,
            pipeline_id=request.plan,
        )

    def _register_usage_record(self, record: RunUsageRecord) -> None:
        """Register a record that NO return value will carry.

        Only the refusal paths need this: their run ends without a
        terminal event, so nothing hands the record back — the seam takes
        it from here. Every other record travels through the run's return
        value, and registering those would leave a residue per run on a
        long-lived orchestrator (a cancelled run's record is never taken:
        the cancellation bypasses the seam's failure path)."""
        self._usage_records[record.run_id] = record
