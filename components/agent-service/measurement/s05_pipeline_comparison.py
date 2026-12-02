# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pipeline comparison harness: the same questions through two arms.

Verification tooling beside ``probe.py`` and ``v06_harness.py``, NOT
production loop code. One live pass drives the assessment subset's
public answerable questions through TWO arms on the same endpoint, the
same toolset and the same smoke budget:

* the **simple arm** — ``plan=None``: a governed run over the loop, the
  code path the shipped probe drives (``measurement/probe.py``) and the
  one the orchestrator serves when a request names no plan;
* the **pipeline arm** — ``plan='extended_research'``: the same envelope
  over the :class:`~pipelines.driver.PipelineDriver`, the orchestrator's
  own runtime swap, mirrored here.

The record is comparative USAGE, not a verdict: per-question outcomes
and per-arm totals (outcome counts, model calls, tool calls, wall
clock), with a short preview of each answer. Nothing judges answer
quality — the harness asserts nothing about either arm's results beyond
recording them, and every number is what the endpoint actually served.
The DEPLOYMENT POSTURE rides the record: which tools were reachable
(one real outbound probe of the web source), what was not wired. A
search sidecar that answers nothing is honest evidence of that posture,
never a skipped question.

Live entry::

    python -m measurement.s05_pipeline_comparison

which prints one JSON record, writes it under ``measurement/results/``,
and exits 0 when both arms produced their records. An endpoint that
cannot establish its identity leaves a JSON failure record and exits 1
— a traceback leaves nothing citable.

Environment: the probe's model knobs (``VLLM_LLM_ENDPOINT`` or
``VLLM_ENDPOINT``, ``VLLM_LLM_MODEL_ID``, ``VLLM_API_KEY``,
``OPEA_SSL_SKIP_VERIFY`` — the reads ``noagent.config`` already makes)
plus ``AGENT_VERIFICATION_VENUE`` (the venue label, the V06 harness's
knob) plus the web source's trio (``AGENT_WEB_SEARCH_ENABLED=1``,
``PII_SERVICE_URL``, ``AGENT_SEARXNG_URL``). The questions come from
``tests/rag-benchmarks``' assessment subset through ITS loader
(``protocol.evalset``) — reused, never copied.

Boundaries: no new runtime dependency, no production loop changes, no
HTTP surface. Runs are serial and modest: N questions × 2 arms, under
the probe's smoke budget per run.
"""

import asyncio
import json
import logging
import os
import sys
from collections import Counter
from dataclasses import asdict, dataclass, replace
from datetime import UTC, datetime
from pathlib import Path

from agent.budget import RunBudgetMonitor
from agent.cancellation import CancellationToken
from agent.events import MESSAGE_TRUNCATION, EventEmitter
from agent.governance import governed_run
from agent.loop import AgentLoop
from agent.orchestrator import default_runtime_factory
from agent.registry import ToolRegistry, build_registry
from agent.runtime import build_run_inputs
from agent.sources import SEARCH_KNOWLEDGE_DEFINITION, WebSearchToolSource
from assembly import build_web_search_port
from capabilities.adapters.httpx import HttpxTransport
from capabilities.adapters.vllm import VllmModelClient
from capabilities.contract import CallerContext, OperationBudget, OperationName, TransientError, WebSearchPort
from measurement.probe import PROBE_OPERATION_BUDGET, PROBE_RUN_BUDGET, RUNTIME_ID
from measurement.v06_harness import VerificationTransientError, _error_preview, read_endpoint_identity
from noagent.config import NoAgentConfig
from pipelines.base import SEGMENT_STEP_RESERVE
from pipelines.driver import PipelineDriver, build_executors, resolve_pipeline
from pipelines.extended_research import EXTENDED_RESEARCH

logger = logging.getLogger(__name__)

PRODUCER_ID = "measurement.s05_pipeline_comparison"

ARMS: tuple[tuple[str, str | None], ...] = (("simple", None), ("pipeline", EXTENDED_RESEARCH.name))
"""The two arms, in run order: the plain run first, the pipeline second —
the same pair the orchestrator resolves a request's ``plan`` into."""

COMPARISON_INSTRUCTION = (
    "You answer the user's research question using the provided tools. "
    "Search the web for evidence before you answer; say which sources you relied on. "
    "Answer in English. If the tools do not yield the answer, say so explicitly instead of inventing one."
)
"""ONE instruction for BOTH arms: an arm that answered under a different
system prompt would measure the prompts, not the runtimes."""

ANSWERABLE_CASE_CLASSES = frozenset({"answerable", "citation_check", "multi_hop"})
"""The assessment subset's answerable retrieval surfaces. The other
classes are excluded on purpose: ``unanswerable`` and ``ambiguous`` ask
for abstention behaviour this harness does not judge, the security
scenarios need an authorized corpus this posture does not wire, and the
representative-language cases need the preparation leg the probe-shaped
run does not carry."""

QUESTION_COUNT = 4
"""How many assessment questions one pass runs — the subset's four
public, single-turn, answerable-surface entries."""


def _discover_repo_root(component_root: Path) -> Path | None:
    """The repository root, found by walking UP from the component root to
    the layout marker — the ancestor whose ``components/agent-service`` IS
    the component (#2309: never a fixed parent count, which only fits one
    tree depth). A relocated, component-only checkout has no marker and
    finds no root; the rag-benchmarks peer resolves to ``None`` and the
    assessment subset refuses honestly instead of reading a wrong depth.
    THE WALK RULE LIVES IN TWO COPIES — this one and the test suite's
    conftest (the script cannot import the suite); the layout pins in
    tests/test_repo_layout.py hold the two in agreement."""
    for ancestor in component_root.parents:
        if ancestor / "components" / "agent-service" == component_root:
            return ancestor
    return None


# The answer preview's width — the seam's MESSAGE_TRUNCATION bound, so a
# record never carries more answer text than an event does.

REPO_ROOT = _discover_repo_root(Path(__file__).resolve().parents[1])
RAG_BENCHMARKS_DIR = REPO_ROOT / "tests" / "rag-benchmarks" if REPO_ROOT is not None else None
ASSESSMENT_SET_PATH = (
    RAG_BENCHMARKS_DIR / "protocol" / "sets" / "assessment.sample.json" if RAG_BENCHMARKS_DIR is not None else None
)
RESULTS_DIR = Path(__file__).resolve().parent / "results"

POSTURE_PROBE_QUERY = "genie agent service web search posture probe"
POSTURE_PROBE_BUDGET = OperationBudget(timeout_ms=15000, max_results=3, max_result_bytes=4096)
"""The posture probe's own per-call bound: small on purpose — the probe
asks IS the sidecar there, not FOR results."""

_CORPUS_POSTURE = "not_wired"
"""The corpus source's posture: this comparison is web-grounded, and no
retrieval stack is wired — the corpus search is DECLARED (the pipeline's
fan-out scopes it by name and the registry refuses an unregistered name
at assembly) but its executor refuses with the honest reason."""


def load_assessment_questions(path: Path | None = ASSESSMENT_SET_PATH, count: int = QUESTION_COUNT) -> tuple[dict, ...]:
    """The subset's public, single-turn, answerable-surface entries, in file order.

    Through the subset's OWN loader (``protocol.evalset.load_set``): the
    composition validator runs, so a set that is not a valid assessment
    set refuses here — a comparison over an invalid set is not evidence.
    Fewer matching entries than ``count`` is an error, never a silent
    short list.
    """
    if path is None or not path.is_file():
        raise FileNotFoundError(
            "the rag-benchmarks assessment set is absent from this checkout: "
            "the comparison needs the repository layout (tests/rag-benchmarks)"
        )
    # The loader lives in the rag-benchmarks tree, imported the way that
    # tree's own scripts import it (sys.path insertion — the tree ships no
    # package install). The insertion is lazy so importing THIS module
    # stays free of the dependency (the same import-lightness the port
    # assembly keeps for its heavy driver).
    if RAG_BENCHMARKS_DIR is not None and str(RAG_BENCHMARKS_DIR) not in sys.path:
        sys.path.insert(0, str(RAG_BENCHMARKS_DIR))
    from protocol.evalset import load_set  # the subset's loader — reused, never copied

    _data, entries = load_set(str(path), kind="assessment")
    selected = [
        entry
        for entry in entries
        if entry.get("access_scenario") == "public"
        and not entry.get("security_scenario")
        and not entry.get("turns")
        and entry.get("case_class") in ANSWERABLE_CASE_CLASSES
    ]
    if len(selected) < count:
        raise ValueError(
            f"the assessment subset yields {len(selected)} public single-turn answerable entries, need {count}: "
            f"the selection rule ({sorted(ANSWERABLE_CASE_CLASSES)}) does not fit {path}"
        )
    return tuple({"id": entry["id"], "query": entry["query"]} for entry in selected[:count])


def _corpus_refusal_executor():
    """The corpus search's executor on a posture that wires no corpus.

    The declared tool refuses with the contract's transient error — the
    SAME honesty the port assembly's ``_PillarNotDeployed`` reads raise
    for a pillar that is not deployed: a declared read names why nothing
    can resolve, and the dispatcher maps the refusal onto the structured
    envelope the model reacts to. A silently-absent declaration would
    instead fail the pipeline's fan-out at scoping time and end every
    pipeline run before it searched — a different experiment.
    """

    async def execute(_arguments: dict) -> dict:
        raise TransientError(
            "the document corpus is not part of this comparison's posture: no retrieval stack is wired",
            operation=OperationName.SEARCH_KNOWLEDGE,
        )

    return execute


def build_comparison_registry(web_port: WebSearchPort, operation_budget: OperationBudget) -> ToolRegistry:
    """Both arms' ONE toolset: the real web source + the declared corpus search.

    The web tool is the DEPLOYED declaration (``agent.sources``' product
    definitions, the real adapter under them); the corpus search is the
    not-wired refusal above. One registry serves both arms — the shape
    the orchestrator registers (the full request registry, which the
    pipeline's steps then scope by name), so an arm never sees a
    toolset the other does not.
    """
    source = WebSearchToolSource(lambda _context, _bearer: web_port, operation_budget)
    pairs = list(source.tools(_comparison_caller_context(), None))
    pairs.append((SEARCH_KNOWLEDGE_DEFINITION, _corpus_refusal_executor()))
    return build_registry(pairs)


def _comparison_caller_context() -> CallerContext:
    """The harness caller's context: the web tool is open-web (no graph
    scope decides it) and the corpus search refuses before authorization."""
    return CallerContext(user_id="measurement-s5-comparison", authorized_graph_names=(), authorized_repos=())


def _assert_runtime_identities(simple_runtime_id: str, pipeline_runtime_id: str) -> None:
    """The identity pin: the arms drive the runtimes they claim to.

    The simple arm's id must be BOTH the probe's recorded runtime (the
    smoke code path this harness mirrors) AND the orchestrator's shipped
    default (what a ``plan=None`` request serves); the pipeline arm's id
    must be the driver's ``pipeline:<plan>`` form. A comparison whose
    arms silently drove different runtimes would compare nothing.
    """
    if simple_runtime_id != RUNTIME_ID or simple_runtime_id != default_runtime_factory().runtime_id:
        raise ValueError(
            f"the simple arm's runtime {simple_runtime_id!r} is not the shipped simple-run runtime "
            f"(probe: {RUNTIME_ID!r}, orchestrator default: {default_runtime_factory().runtime_id!r})"
        )
    if pipeline_runtime_id != f"pipeline:{EXTENDED_RESEARCH.name}":
        raise ValueError(
            f"the pipeline arm's runtime {pipeline_runtime_id!r} is not the pipeline driver's id "
            f"(pipeline:{EXTENDED_RESEARCH.name!r})"
        )


async def probe_web_search(web_port: WebSearchPort) -> dict:
    """One REAL outbound attempt through the web source — the posture's evidence.

    ``reachable`` is what the sidecars answered, never what the knobs
    promise; the detail carries the failure (a scan that refused, a
    search that timed out) truncated like every other recorded error.
    """
    try:
        result = await web_port.search(POSTURE_PROBE_QUERY, POSTURE_PROBE_BUDGET)
    except Exception as failed:  # noqa: BLE001 — the posture IS the failure mode
        return {"reachable": False, "detail": _error_preview(failed)}
    hits = result.get("hits") if isinstance(result, dict) else None
    if isinstance(hits, list):
        return {"reachable": True, "detail": f"{len(hits)} hits"}
    return {"reachable": True, "detail": "answered"}


def answer_preview(text: str | None) -> str | None:
    """The record's answer preview: the seam's truncation bound."""
    if not isinstance(text, str) or not text.strip():
        return None
    return text[:MESSAGE_TRUNCATION]


@dataclass(frozen=True)
class QuestionOutcome:
    """One question × one arm's comparable record — the probe's fields,
    plus the arm's own identity (its name and the plan it stands for)
    and the answer preview. A failed run records its failure like any
    other outcome; nothing is skipped."""

    question_id: str
    arm: str
    plan: str | None
    outcome: str
    steps: int
    model_calls: int
    aux_model_calls: int
    tool_calls: int
    wall_clock_seconds: float
    prompt_tokens: int | None
    completion_tokens: int | None
    answer_preview: str | None
    error: str | None = None


def arm_totals(outcomes: list[QuestionOutcome]) -> dict:
    """One arm's totals over its per-question outcomes — the counts the
    comparison reads. Computed, never asserted: the harness judges no arm."""
    counts = Counter(outcome.outcome for outcome in outcomes)
    return {
        "questions": len(outcomes),
        "outcome_counts": dict(sorted(counts.items())),
        "answered": counts.get("answered", 0),
        "model_calls": sum(outcome.model_calls for outcome in outcomes),
        "tool_calls": sum(outcome.tool_calls for outcome in outcomes),
        "wall_clock_seconds": round(sum(outcome.wall_clock_seconds for outcome in outcomes), 3),
    }


async def run_arm(arm: str, plan: str | None, question: dict, registry, model_client) -> QuestionOutcome:
    """One question through one arm, to its comparable record.

    The per-run assembly is the probe's (fresh monitor, token, emitter,
    loop — one run each); the pipeline arm swaps the runtime AFTER the
    inputs, exactly the orchestrator's wiring (the executors bind the
    inputs at wiring time). ``verifier`` stays ``None`` on BOTH arms —
    the probe-shaped run, so the comparison measures the runtimes and
    never the citation verdict.
    """
    # The segment budget: the probe's for the simple arm; for the
    # pipeline arm, DERIVED from the pipeline's own declaration (ADR
    # agentic-006 §6 reads both ways — the declared caps must fit the
    # segment, so the sizer reads the SAME declared_model_calls property
    # the orchestrator's fit check consumes, plus SEGMENT_STEP_RESERVE).
    # The probe's 8-step/8-call budget measured on 2026-11-27: the
    # search fan-out alone exhausted it before synthesize ever ran.
    pipeline = resolve_pipeline(plan)
    if pipeline is None:
        budget = PROBE_RUN_BUDGET
    else:
        minimum_calls = pipeline.declared_model_calls + SEGMENT_STEP_RESERVE
        budget = replace(
            PROBE_RUN_BUDGET,
            max_model_calls=minimum_calls,
            max_steps=minimum_calls * 2,
            max_tool_calls=max(pipeline.declared_tool_calls, PROBE_RUN_BUDGET.max_tool_calls),
        )
    monitor = RunBudgetMonitor(budget)
    token = CancellationToken()
    emitter = EventEmitter(run_id=f"s5-{arm}-{question['id']}")
    # The inputs are the OWN builder's (agent.runtime.build_run_inputs):
    # the harness measures the seam, so its wiring is the seam's wiring.
    inputs = build_run_inputs(
        question=question["query"],
        instruction=COMPARISON_INSTRUCTION,
        registry=registry,
        monitor=monitor,
        token=token,
        emitter=emitter,
        model_client=model_client,
    )
    if pipeline is None:
        runtime = AgentLoop()
    else:
        runtime = PipelineDriver(pipeline, build_executors(pipeline, inputs, model_client, None, registry))
    result = await governed_run(runtime, inputs, verifier=None)
    return QuestionOutcome(
        question_id=question["id"],
        arm=arm,
        plan=plan,
        outcome=result.outcome,
        steps=result.steps,
        model_calls=result.model_calls,
        aux_model_calls=result.aux_model_calls,
        tool_calls=result.tool_calls,
        wall_clock_seconds=result.wall_clock_seconds,
        prompt_tokens=result.prompt_tokens,
        completion_tokens=result.completion_tokens,
        answer_preview=answer_preview(result.final_text),
        error=result.error,
    )


def failure_record(error: str) -> dict:
    """The citable record of a pass that produced no comparison — the
    V06 failure record's shape (one home per harness, the same fields)."""
    return {
        "producer": PRODUCER_ID,
        "status": "failed",
        "captured_at_utc": datetime.now(UTC).isoformat(timespec="seconds"),
        "error": error[:300],
    }


async def run_comparison(config, transport=None, venue: str = "") -> dict:
    """One comparison pass: identity → posture → questions × arms → record.

    The endpoint identity is read from the endpoint itself (the V06
    harness's reader) and the model override is PINNED to the resolved
    id, so the arms' calls never re-discover mid-comparison. No model id
    is the typed transient: without an endpoint there is no comparison.
    """
    transport = transport if transport is not None else HttpxTransport(config.tls_verify)
    identity = await read_endpoint_identity(config, transport, venue)
    if identity.model_id is None:
        raise VerificationTransientError("no model id: the endpoint identity could not be established")
    model_client = VllmModelClient(replace(config, model_id_override=identity.model_id), transport)

    questions = load_assessment_questions()
    web_port = build_web_search_port()
    if web_port is None:
        raise VerificationTransientError(
            "AGENT_WEB_SEARCH_ENABLED is not 1: the comparison is web-grounded and runs no arm without the web source"
        )
    posture = await probe_web_search(web_port)
    registry = build_comparison_registry(web_port, PROBE_OPERATION_BUDGET)
    simple_runtime = AgentLoop()
    # The pipeline id is read off a DRIVER (the arms build their own wired
    # drivers in run_arm; the property reads the spec, the executors never).
    pipeline_runtime_id = PipelineDriver(EXTENDED_RESEARCH, {}).runtime_id
    _assert_runtime_identities(simple_runtime.runtime_id, pipeline_runtime_id)

    outcomes: list[QuestionOutcome] = []
    for question in questions:
        for arm, plan in ARMS:
            outcomes.append(await run_arm(arm, plan, question, registry, model_client))

    return {
        "producer": PRODUCER_ID,
        "venue": venue,
        "captured_at_utc": datetime.now(UTC).isoformat(timespec="seconds"),
        "identity": asdict(identity),
        "posture": {
            "model_endpoint_reachable": True,
            "web_search": posture,
            "corpus_source": _CORPUS_POSTURE,
            "notes": (
                "the web source's search sidecars (pii + searxng) may be undeployed: a "
                "transient search failure flows back to the model as tool data and the "
                "run continues on the evidence it has — that posture is the record's "
                "subject here, not a defect of the arms",
            ),
        },
        "questions": [{"id": question["id"], "query": question["query"]} for question in questions],
        "arms": {arm: arm_totals([o for o in outcomes if o.arm == arm]) for arm, _plan in ARMS},
        "outcomes": [asdict(outcome) for outcome in outcomes],
    }


def _main() -> int:
    """The live entry: one JSON record on stdout, one results file on disk.

    Exit 0 means both arms produced their records (honest failures
    included — the posture is the evidence); exit 1 leaves the JSON
    failure record for a pass that could not compare.
    """
    logging.basicConfig(
        level=os.getenv("LOG_LEVEL", "WARNING"), format="%(asctime)s %(levelname)s %(name)s %(message)s"
    )
    config = NoAgentConfig.load().model_config()
    venue = str(os.environ.get("AGENT_VERIFICATION_VENUE", ""))
    try:
        record = asyncio.run(run_comparison(config, venue=venue))
    except VerificationTransientError as failed:
        print(json.dumps(failure_record(str(failed)), indent=2))
        return 1
    except Exception as failed:  # noqa: BLE001 — a failed pass still leaves its record
        print(json.dumps(failure_record(_error_preview(failed)), indent=2))
        return 1
    RESULTS_DIR.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
    results_path = RESULTS_DIR / f"s05_pipeline_comparison_{stamp}.json"
    results_path.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(record, indent=2))
    print(f"results: {results_path}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(_main())
