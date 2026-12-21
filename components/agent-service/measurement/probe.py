# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The bounded smoke probe — the pre-decision evidence producer.

SMOKE, not production: the provisional custom minimal loop runs on the seam
with a small toolset (``search_knowledge`` + ``read_source`` over the
document capability port) and ONE multi-hop question, and the run leaves one
comparable evidence record — runtime id, toolset, question id, outcome,
step/model/tool call counts, wall clock, token usage as served. The other
runtime candidates run the same probe shape, and the runtime decision
compares the records.

Every number here is a smoke bound, never a threshold decision: the probe
budget values exist so a runaway model call cannot burn a GPU node during a
smoke run. The real budgets are a deployment decision, owned by the
request orchestrator.

The model client mirrors the component's recorded conventions
(``measurement.noagent.generation``: non-streaming, the fixed sampling params,
``/v1/models`` discovery with the ``VLLM_LLM_MODEL_ID`` override) and is
SHARED with the run surface: the request orchestrator reuses the same
client class and the same port assembly (one model client, one port
assembly), so a governed run and the probe measure the same endpoint and
payload rules. The production client still belongs to whichever runtime
the decision selects.

The probe itself runs IN-PROCESS; the HTTP surface for governed runs is
the run surface (``app.py``). Live entry::

    python -m measurement.probe

which assembles the real port from the environment (the knobs the adapters
already read, plus ``AGENT_DOCREPO_URL``, ``AGENT_OKF_URL``,
``AGENT_AUTHORIZED_GRAPHS``, optional ``AGENT_AUTHORIZED_REPOS`` as
``repo_id:graph_name`` pairs and ``AGENT_PROBE_BEARER``) and runs the
question against ``VLLM_ENDPOINT``.
"""

import asyncio
import base64
import json
import logging
import os
import uuid
from dataclasses import asdict, dataclass, replace

from agent.budget import RunBudget, RunBudgetMonitor
from agent.cancellation import CancellationToken
from agent.config import NoAgentConfig
from agent.events import EventEmitter
from agent.governance import governed_run
from agent.loop import AgentLoop

# The document source is a production surface, not a probe artifact — it
# lives in :mod:`agent.sources`; the probe imports the source and the
# registry builder, and the suites reach the shared helper in
# `tests/conftest.py`.
from agent.registry import build_registry
from agent.runtime import (
    OUTCOME_ANSWERED,
    OUTCOME_CANCELLED,
    RunResult,
    build_run_inputs,
)
from agent.scope import DeclaredScope, ScopeMode, ScopeRefused, ScopeUnavailable, scope_key_from_claims
from agent.sources import DocumentToolSource
from assembly import build_stateless_adapters
from auth import caller_tenant_from_claims
from capabilities.adapters.http.httpx import HttpxTransport
from capabilities.adapters.vllm.vllm import VllmModelClient
from capabilities.contract import CallerContext, DocumentCapabilityPort, OperationBudget
from capabilities.model import (
    LoopModelClient,
)

logger = logging.getLogger(__name__)

RUNTIME_ID = AgentLoop.runtime_id
"""The runtime the probe drives — read from the runtime itself, so the
probe's evidence and the run's execution-version record cannot drift
apart."""

QUESTION_ID = "probe-multihop-001"
TOOLSET = ("search_knowledge", "read_source")

PROBE_SYSTEM_PROMPT = (
    "You answer questions about the user's authorized document corpus using the provided tools. "
    "Search the corpus first; read a source before you rely on it. Answer in English. "
    "If the corpus does not contain the answer, say so explicitly instead of inventing one."
)

PROBE_QUESTION = (
    "What do the knowledge-base documents say about the documented process for handling user "
    "complaints, and which source document defines that process?"
)

# The smoke bounds: enough steps for search → read → answer, enough wall
# clock for several 180 s model calls — and nothing more. The token and
# evidence bounds derive from the same arithmetic (8 model calls inside the
# 65536-token window cannot legitimately spend more than 8 × 65536 tokens;
# 8 tool results at the 64 KiB truncation bound cannot exceed 8 × 65536
# bytes). No retry exists: a transient model failure ends the run, which
# stops honestly with its evidence like any other bound.
PROBE_RUN_BUDGET = RunBudget(
    max_steps=8,
    max_model_calls=8,
    max_tool_calls=8,
    max_total_tokens=524288,
    max_evidence_bytes=524288,
    wall_clock_seconds=600.0,
)

# The per-tool-call smoke bound (the port's OperationBudget: the executor
# truncates results to these limits — result size is a declared limit with
# truncate-and-flag semantics, not a hint).
PROBE_OPERATION_BUDGET = OperationBudget(timeout_ms=120000, max_results=8, max_result_bytes=65536)


@dataclass(frozen=True)
class ProbeEvidence:
    """One probe run's comparable record — the fields the runtime decision compares.

    A cancelled run still produces its record: the partial counts and the
    wall clock come from the run's budget monitor, and the outcome says
    ``cancelled`` honestly (the loop itself emits no terminal event for a
    cancellation).
    """

    runtime_id: str
    toolset: tuple[str, ...]
    question_id: str
    outcome: str
    steps: int
    model_calls: int
    tool_calls: int
    wall_clock_seconds: float
    prompt_tokens: int | None
    completion_tokens: int | None
    error: str | None = None

    @classmethod
    def from_run(
        cls, result: RunResult, *, runtime_id: str, toolset: tuple[str, ...], question_id: str
    ) -> "ProbeEvidence":
        """One evidence record, built from the run's terminal record.

        ONE field list, in ONE place: a copy of the counters at each call
        site is a list that drifts — a counter added to the run's record
        would be missing from the probe's evidence until someone remembers
        both lists.
        """

        return cls(
            runtime_id=runtime_id,
            toolset=toolset,
            question_id=question_id,
            outcome=result.outcome,
            steps=result.steps,
            model_calls=result.model_calls,
            tool_calls=result.tool_calls,
            wall_clock_seconds=result.wall_clock_seconds,
            prompt_tokens=result.prompt_tokens,
            completion_tokens=result.completion_tokens,
            error=result.error,
        )

    def as_dict(self) -> dict:
        return asdict(self)


async def run_probe(
    *,
    port: DocumentCapabilityPort,
    context: CallerContext,
    model_client: LoopModelClient,
    question: str = PROBE_QUESTION,
    question_id: str = QUESTION_ID,
    run_budget: RunBudget = PROBE_RUN_BUDGET,
    operation_budget: OperationBudget = PROBE_OPERATION_BUDGET,
    token: CancellationToken | None = None,
) -> ProbeEvidence:
    """Run the one multi-hop question on the seam; return the evidence record.

    ``CancelledError`` is caught HERE, at the harness boundary, to record
    the cancellation — inside the loop it propagated untouched, and no
    terminal event was emitted for it. Every other terminal outcome arrives
    as the loop's :class:`RunResult`. The probe carries NO verification
    pipeline (the loop's ``verifier`` stays ``None``): the smoke harness
    measures the loop, not the citation verdict — the governed run surface
    is the one that always verifies.
    """
    monitor = RunBudgetMonitor(run_budget)
    token = token if token is not None else CancellationToken()
    registry = build_registry(DocumentToolSource(lambda _context, _bearer: port, operation_budget).tools(context, None))
    emitter = EventEmitter(run_id=f"probe-{uuid.uuid4().hex}")
    loop = AgentLoop()
    # The run's inputs are assembled by the OWN builder
    # (agent.runtime.build_run_inputs): a hand-assembly here is a second
    # copy of the wiring, and a copy that drifts — a change to the
    # builder (the bound, the dispatcher) would leave the probe measuring
    # a different seam than the one it measures on purpose.
    inputs = build_run_inputs(
        question=question,
        instruction=PROBE_SYSTEM_PROMPT,
        registry=registry,
        monitor=monitor,
        token=token,
        emitter=emitter,
        model_client=model_client,
    )

    try:
        result = await governed_run(loop, inputs, verifier=None)
    except asyncio.CancelledError:
        # The loop's RunResult never exists on this path; the monitor's
        # partial counts are the honest record.
        # The run's terminal record never exists on this path; the
        # monitor's partial counts are the honest record — and its token
        # counts are NOT comparable (a cancelled run served part of its
        # context), so they stay None.
        cancelled = replace(
            RunResult.from_monitor(monitor, OUTCOME_CANCELLED),
            prompt_tokens=None,
            completion_tokens=None,
        )
        return ProbeEvidence.from_run(cancelled, runtime_id=RUNTIME_ID, toolset=TOOLSET, question_id=question_id)
    return ProbeEvidence.from_run(result, runtime_id=RUNTIME_ID, toolset=TOOLSET, question_id=question_id)


@dataclass(frozen=True)
class ProbeConfig:
    """The probe's env knobs — the port assembly's side.

    The model leg travels with the client that reads it
    (``capabilities.adapters.vllm.vllm.VllmModelConfig``); what stays here is
    what the probe's own assembly reads: the declared graphs and repos,
    and the caller's bearer. The corpus endpoints are the assembly's
    business — the host reads them from the environment.
    """

    authorized_graphs: str
    authorized_repos: str
    user_bearer: str | None

    @classmethod
    def load(cls, env=None) -> "ProbeConfig":
        source = os.environ if env is None else env
        return cls(
            authorized_graphs=str(source.get("AGENT_AUTHORIZED_GRAPHS", "")),
            authorized_repos=str(source.get("AGENT_AUTHORIZED_REPOS", "")),
            user_bearer=source.get("AGENT_PROBE_BEARER"),
        )


def _claims_of(bearer: str | None) -> dict:
    """The bearer's claims, decoded WITHOUT verification.

    For the scope cache KEY only — the scope authority's answer is the
    authority, and the key never decides what the caller may read. A
    bearer that does not decode yields no claims: the key then carries an
    empty scope set, which is its own key (never another caller's).
    """
    token = str(bearer or "").strip()
    if token.lower().startswith("bearer "):
        token = token[len("bearer ") :].strip()
    parts = token.split(".")
    if len(parts) < 2:
        return {}
    try:
        payload = parts[1]
        payload += "=" * (-len(payload) % 4)
        claims = json.loads(base64.urlsafe_b64decode(payload).decode("utf-8"))
    except Exception:  # noqa: BLE001 — an undecodable bearer is no claims
        return {}
    # A payload that decodes to JSON that is NOT an object is no claims
    # either: the key reads claims by name, and a list or a string has
    # none.
    return claims if isinstance(claims, dict) else {}


def _probe_context(adapters, config: ProbeConfig) -> CallerContext:
    """The caller context the probe measures with.

    LEGACY mode: the deployment's declared corpus — the probe's knob IS
    the mode's authority (ADR agentic-017 P5), unchanged.

    OKF mode: the scope authority answers, with the probe's own scoped
    bearer — the same derivation a governed run takes, the deployment's
    declared corpus included. An empty bearer refuses the probe BY NAME:
    it is not a silent kill.
    """
    resolver = adapters.scope_resolver
    if resolver is None:
        raise ValueError("the port assembly wires no scope resolver: the probe measures no scope")
    if resolver.mode is ScopeMode.LEGACY:
        declared = DeclaredScope.from_env(
            {"AGENT_AUTHORIZED_GRAPHS": config.authorized_graphs, "AGENT_AUTHORIZED_REPOS": config.authorized_repos}
        )
        if not declared.graph_names:
            raise ValueError(
                "AGENT_AUTHORIZED_GRAPHS must be set for a live probe "
                "(comma-separated graph names the probe caller may read)"
            )
        return CallerContext(authorized_graph_names=declared.graph_names, authorized_repos=declared.repos)
    bearer = str(config.user_bearer or "").strip()
    if not bearer:
        raise ValueError(
            "AGENT_PROBE_BEARER must carry a scoped user token in OKF mode: the probe's scope is "
            "derived with the caller's own bearer, and an empty bearer refuses the probe"
        )
    claims = _claims_of(bearer)
    # The tenant through the SAME normalization the ingress uses (the
    # accepted-issuer set's canonical member): two issuer aliases of one
    # realm are one partition, exactly as a governed run's key is.
    try:
        tenant = caller_tenant_from_claims(claims)
    except Exception:  # noqa: BLE001 - the probe's key never decides rights: an unusable bearer is its own key
        tenant = "probe"
    key = scope_key_from_claims(claims, tenant=tenant)
    try:
        derived = asyncio.run(resolver.resolve(key, bearer))
    except ScopeRefused as refused:
        # The probe's own standard: every refusal is named — and the
        # diagnosis names the knob the refusal is ABOUT. A rights fact
        # points at the token, not the URL: the URL answered.
        raise ValueError(
            f"the scope authority grants the probe's bearer no read scope ({refused}); "
            "AGENT_PROBE_BEARER names the token whose scope the probe presents"
        ) from refused
    except ScopeUnavailable as unavailable:
        # An outage (or a garbled answer) is the other direction: the base
        # URL and the token are both worth checking.
        raise ValueError(
            f"the scope authority could not answer for the probe's derivation ({unavailable}); "
            "AGENT_OKF_URL names the base URL the probe dials, AGENT_PROBE_BEARER the token it presents"
        ) from unavailable
    return CallerContext(authorized_graph_names=derived.graph_names, authorized_repos=derived.repos)


def build_port(config: ProbeConfig, env=None) -> tuple[DocumentCapabilityPort, CallerContext]:
    """Assemble the real port and its caller context from the environment.

    The caller's scope is the probe's own scope: the deployment's
    declared corpus (legacy mode) or the scope authority's answer for the
    probe's bearer (OKF mode). The executor enforces that set — this is
    the same authorization path a request takes, with the probe as the
    caller.
    """
    adapters = build_stateless_adapters(env)
    context = _probe_context(adapters, config)
    return adapters.bind_executor(context, config.user_bearer), context


def _main() -> int:
    """The live smoke entry: one question, one evidence record, printed as JSON."""
    logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(name)s %(message)s")
    config = ProbeConfig.load()
    model_config = NoAgentConfig.load().model_config()
    port, context = build_port(config)
    transport = HttpxTransport(model_config.tls_verify)
    model_client = VllmModelClient(model_config, transport)
    evidence = asyncio.run(run_probe(port=port, context=context, model_client=model_client))
    print(json.dumps(evidence.as_dict(), indent=2))
    return 0 if evidence.outcome == OUTCOME_ANSWERED else 1


if __name__ == "__main__":
    raise SystemExit(_main())
