# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""GENIE.AI agent service - internal-only HTTP surface.

The run surface: ``POST /v1/runs`` serves the
SEAM stream (the envelope ``{run_id, call_id, seq, kind, payload}`` over
SSE, plus its own terminal usage record) — never a client frame name; the
BFF parses this stream and writes every client frame.

The defined admission behavior: the run is admitted through the flock slot
pool BEFORE any stream byte exists — a saturated lane answers ``429`` (JSON
naming the saturation, ``Retry-After`` set), unconfigured budget knobs
answer ``503`` naming every missing knob (fail-closed: no run starts
unbounded), and a malformed request answers ``422``. Cancellation is the
loop's existing contract: a client disconnect cancels the run's task, the
cancellation reaches the in-flight model call, no terminal event is
emitted, and the lane slot releases on every exit path.

The assembly is lazy and per-process: the stateless adapters, the model
client and the lane are built once on the first run request (the budget
knobs are REQUIRED and fail closed there); the authorization executor is
built per request from the request's trusted caller context.
"""

import asyncio
import json
import logging
import os
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from functools import partial
from pathlib import Path
from typing import Literal

import fastapi
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator

from agent.cancellation import cancel_and_join
from agent.config import NoAgentConfig, tolerant_flag
from agent.continuation import ResumeBody
from agent.events import AgentEvent, terminal_kinds
from agent.lane import LaneConfigError
from agent.orchestrator import (
    AdmissionRefused,
    AgentRunRequest,
    MissingKnobsError,
    OrchestratorConfig,
    RearmNote,
    RequestOrchestrator,
    ResumeRefused,
    build_preparer_factory,
)
from agent.pause_store import PauseUnavailable
from agent.registry import ToolDefinition
from agent.runtime import run_build_off_loop
from agent.runtimes import runtime_factory_from_env
from agent.scope import ScopeRefused, ScopeUnavailable, scope_key_from_claims
from agent.skills import SkillToolSource
from agent.sources import (
    DocumentToolSource,
    McpToolBinding,
    McpToolSource,
    RunFilesystemToolSource,
    WebSearchToolSource,
)
from agent.trace import wire_run_event_logging
from agent.version_record import IMPLEMENTATION_VERSION
from assembly import (
    build_admission_lane,
    build_mcp_server_adapter,
    build_pause_store,
    build_run_store,
    build_stateless_adapters,
    build_web_search_port,
    mcp_server_url_knob,
    refuse_external_egress,
)
from auth import (
    IdentityProviderUnavailable,
    UserUnauthorized,
    caller_identity_from_claims,
    caller_tenant_from_claims,
    require_run_caller,
)
from capabilities.adapters.http.httpx import HttpxTransport
from capabilities.adapters.vllm.vllm import VllmModelClient
from capabilities.contract import CallerContext, RequestedScope
from packs.pii.source import PiiToolSource
from pipeline_registry import DECLARED_PIPELINES
from skills_catalog import load_skills, skills_catalogue_text
from tool_catalog import DeclaredSource, build_tool_source_factory, declarations_of, load_catalog, read_catalog_json
from tracing import setup_tracing

SERVICE_NAME = "agent-service"

logging.basicConfig(
    level=os.getenv("LOG_LEVEL", "INFO"),
    format="%(asctime)s %(levelname)s %(name)s %(message)s",
)
logger = logging.getLogger(__name__)

# Traces and metrics go to the collector only when observability is enabled
# (the same single gate the OPEA tier uses).
setup_tracing(SERVICE_NAME)

# The saturation hint the 429 carries: a refused caller may retry after one
# second — the slots turn over with the runs they bound, and the honest
# signal is "busy now", not a queue.
RETRY_AFTER_SECONDS = "1"

_TERMINAL_EVENT_KINDS = terminal_kinds()


class TurnItem(BaseModel):
    """One prior conversation turn: ONLY the role and the plain text —
    no names, no tool messages, no metadata; the model sees a plain
    dialogue (design §7.3). Unknown fields are refused per turn, the same
    ``extra="forbid"`` discipline the request body itself keeps."""

    model_config = ConfigDict(extra="forbid")

    role: Literal["user", "assistant"]
    content: str

    @field_validator("content")
    @classmethod
    def _content_carries_text(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("a turn's content must carry text")
        return value


class RunRequestBody(BaseModel):
    """One run request's body: the question, the agent-phase deadline
    (a REMAINING duration in milliseconds — the orchestrator caps it with
    the deployment ceiling), the scope the REQUEST asks for (a narrowing
    ceiling — the agent derives the caller's own scope at its ingress and
    intersects it with this; the identity is derived at the ingress from
    the validated bearer, and ``extra="forbid"`` refuses a body that
    carries a ``user_id``), and the optional UI locale the answer is
    displayed in (the orchestrator records it on the usage record; the
    BFF's translation leg translates on the same terms as any answer).
    ``turns`` is the bounded prior
    dialogue (user/assistant, plain text): the service re-bounds it
    server-authoritatively (``apply_turn_bounds`` at the orchestrator), so
    a long-but-valid history is TRUNCATED, never refused — no item ceiling
    here, because the bound is TUNABLE (``AGENT_TURNS_MAX_MESSAGES``) and a
    static ceiling would 422 the very dialogues the operator asked to
    carry. No budget value rides the request: budgets are server
    configuration. ``plan`` names a pipeline (ADR agentic-006 §2); absent
    means a simple run — today's behavior; an unknown or empty plan ends
    with ``run_error`` through the build-failure path — ONE terminal for
    every bad plan, no 422 side door (the wire contract states no bounds;
    none is invented here). ``resume`` is the pause-resume body (the
    ``pause_id`` naming the stored pause plus one decision per pending
    call), present only on a resumed segment: the core validates it — the
    ordered refusals answer a PRE-STREAM JSON status (404/409/410/422,
    ADR-017 D3b: a refusal must never strand the caller's recorded
    decision behind an opened SSE 200) — and the models
    of its shape live in ``agent.continuation`` — the core owns them, the
    surface only carries them. ``turn_id`` is the run's turn identity
    (optional, the BFF's queryId): it reaches the pause mint's idempotency
    derivation, where it replaces the user as the turn's identity (§4.9).
    This is a FOURTH optional field beyond the three §6.1 proposed
    (``turns``, ``plan``, ``resume``) — a deliberate divergence, recorded
    in ``docs/agentic-wire-contract.md``'s amendment note; like the other
    three it is additive (absent = today's behavior) and ``extra="forbid"``
    holds."""

    model_config = ConfigDict(extra="forbid")

    question: str = Field(min_length=1)
    deadline_ms: int = Field(gt=0)
    context: RequestedScope
    bearer: str | None = None
    language: str | None = Field(default=None, max_length=32)
    turns: tuple[TurnItem, ...] = ()
    plan: str | None = Field(default=None)
    resume: ResumeBody | None = None
    turn_id: str | None = Field(default=None)

    @field_validator("question")
    @classmethod
    def _question_is_answerable_text(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("the question must carry text")
        return value

    @field_validator("language")
    @classmethod
    def _language_is_a_locale_code_or_none(cls, value: str | None) -> str | None:
        if value is None:
            return None
        stripped = value.strip()
        return stripped or None


def _build_orchestrator(env=None) -> RequestOrchestrator:
    """The per-process run assembly: the expensive, stateless parts built
    once (adapters, model client, lane, preparation wiring, orchestrator),
    the authorization executor built per request by the port factory.

    :class:`MissingKnobsError` names every required budget knob that is
    missing or unusable; an assembly ``ValueError`` names the knob the
    port-assembly read refused.

    The ``env`` contract, stated: every assembly read below honors THIS
    mapping EXCEPT the MCP discovery — the lifespan's discovery pass
    (``_discover_mcp_servers(os.environ)``) fills the ``_MCP_DISCOVERY``
    cache from ``os.environ`` only, so a caller assembling with a custom
    mapping gets no MCP discovery and the catalog's server-scoped entries
    cost themselves. Documented, deliberate: the discovery is the one
    async piece, run once per process where the event loop is guaranteed.
    """
    # The environment mapping, normalized once: every read below (the
    # budget knobs, the port assembly, the catalog's path) reads THIS.
    env = os.environ if env is None else env
    # The budget knobs first: they are the fail-closed surface, read
    # before anything else is wired.
    orchestrator_config = OrchestratorConfig.load(env)
    noagent = NoAgentConfig.load(env)
    model_config = noagent.model_config()
    adapters = build_stateless_adapters(env)
    # The tool catalog: the deployment file that decides what a run may
    # call. Read at assembly, fail-closed: a missing file, an unreadable
    # file or a duplicate exposed name is a ValueError, and the run
    # surface answers the honest 503 naming it. An ENTRY this deployment
    # cannot serve costs the ENTRY, not the service — the tool is absent,
    # and the catalog's other tools keep working. The knob is a PATH (the
    # deployment's file lives wherever the deployment mounts it).
    catalog_path = str(env.get("AGENT_TOOL_CATALOG_PATH", "")).strip()
    if not catalog_path:
        raise ValueError("AGENT_TOOL_CATALOG_PATH is not set: the run surface declares no tool without a catalog")
    transport = HttpxTransport(model_config.tls_verify)
    model_client = VllmModelClient(model_config, transport)
    # The admission lane (ADR-017 D7): the slot pool lives in the agent's
    # OWN store — one global bound, shared by every replica — and the
    # collection is DEMANDED at build (fail-closed 503 naming the
    # migrations tier, the same posture the memory store's demand has).
    lane = build_admission_lane(env)
    # The pause store (ADR-017 D3): built beside the lane — the RUN
    # surface's own wiring, like the lane's (the measurement surfaces
    # assemble the read ports without it, and no probe demands a pause).
    # The collection is DEMANDED at build; the SECRET keeps the path dark.
    pause_store = build_pause_store(env)
    # The run store (ADR-017 D4+D5, #2409): built beside the pause store —
    # the run record, the usage ledger and the tool audit, the agent's own
    # writes. The provisioning is DEMANDED at build (the lane's posture).
    run_store = build_run_store(env)
    # The run-event trace's wiring (ADR-018 R2): the HOST installs the
    # bare-formatter handler — the line is the envelope the collector
    # parses. Idempotent.
    wire_run_event_logging()
    # The preparation wiring (the preparation module): one per-run
    # preparer over the run's budget monitor; the discovery caches are
    # process-wide.
    preparer_factory = build_preparer_factory(transport, env=env)
    # The web-search port: the deployment's own INTENT
    # (AGENT_WEB_SEARCH_ENABLED) decides whether the source is declared at
    # all; the knob pair then supplies the ENDPOINTS, fail-closed as a PAIR
    # (an enabled deployment holding one endpoint is the 503 naming the
    # missing knob). ``None`` = the shipped posture, no web source declared.
    web_port = build_web_search_port(env, transport=transport)
    # The run filesystem's intent, read ONCE here — declared_sources and
    # the loader's approval-capable declaration below both consume THIS
    # local (two reads of one predicate is the drift pattern).
    run_fs_enabled = tolerant_flag(env, "AGENT_RUN_FS_ENABLED", False)
    # The skill layer's intent (AGENT_SKILLS_DIR, ADR agentic-012): the
    # deployment's skill directory, read ONCE here — the bytes are image
    # content, static for the process. An unset or empty knob, a missing
    # directory, or a directory whose every skill failed the host reader
    # declares NO source (the ADR's empty-catalogue rule: no catalogue and
    # no tool). The catalogue text rides the activation tool's description
    # (tier 1); the served skills join the core's source (tier 2/3).
    # The redaction service's URL: the pack's own knob read here, in the
    # host — the pack reads no environment. The URL alone is NOT the
    # pack's signal: the ansible path renders it for the OKF pillar on
    # EVERY deployment, so a URL without the sidecar would offer a tool
    # whose service is not there. The sidecar's own gate is what declares
    # the pack, mirrored from the deployment's derivation: Compose runs
    # the sidecar with ${PII_SERVICE_ENABLED:-${OKF_ENABLED:-${AGENT_WEB_SEARCH_ENABLED:-0}}} (an
    # EXPLICIT 0 parks it even beside an OKF pillar), the ansible path
    # derives the flag as the union of its two consumers (the OKF pillar
    # and the agent's web search), and the chart renders the sidecar and
    # hands the agent its URL on the same union (one shared helper). The
    # sidecar's flag wins when it is SET — that is the operator's word
    # about whether the service is THERE, against every other signal. The
    # flag arrives on the Compose and Ansible surfaces; the chart renders
    # no such row, so the fallback (the two consumer flags) is the chart's
    # own reading.
    pii_url = str(env.get("PII_SERVICE_URL", "")).strip()
    sidecar_enabled = str(env.get("PII_SERVICE_ENABLED", "")).strip()
    if sidecar_enabled:
        # The operator's word about whether the service is THERE: an
        # explicit gate decides, even against the web-search tier — a
        # deployment that parked the sidecar is not handed a tool whose
        # every call fails.
        pii_deployed = sidecar_enabled == "1"
    else:
        pii_deployed = (
            str(env.get("OKF_ENABLED", "")).strip() == "1"
            or str(env.get("AGENT_WEB_SEARCH_ENABLED", "")).strip() == "1"
        )
    skills_dir = str(env.get("AGENT_SKILLS_DIR", "")).strip()
    deployed_skills = load_skills(Path(skills_dir)) if skills_dir else ()
    skill_catalogue = skills_catalogue_text(deployed_skills)

    def port_factory(context: CallerContext, bearer: str | None):
        # Per request: one executor binds ONE trusted context to the
        # shared stateless adapters — the executor is the enforcement
        # point, and its context is the request's.
        return adapters.bind_executor(context, bearer)

    def declared_sources(factory):
        """What this deployment runs, and how each source is built.

        The core composes nothing — it asks this factory per request for
        the pairs to register. One home: the catalog's served_names are
        derived from THIS (the same facts, read once). The catalog's
        per-tool budgets arrive MECHANICALLY — ``build_tool_source_factory``
        hands them to every ``build`` — so this site names no budget map.
        The web record exists only when the port does: a catalog entry
        naming ``web`` on a host that declared no web source takes the
        loader's undeclared-source refusal, never a half-built tool.
        """
        sources = (
            DeclaredSource(
                source_id=DocumentToolSource.source_id,
                served_tool_names=DocumentToolSource.served_tool_names,
                build=partial(DocumentToolSource.from_bundle, factory),
                # The corpus reads stay inside the deployment.
                egress_classes=DocumentToolSource.egress_classes,
                server_scoped=DocumentToolSource.server_scoped,
                approval_capable=DocumentToolSource.approval_capable,
            ),
        )
        if web_port is not None:
            sources = sources + (
                DeclaredSource(
                    source_id=WebSearchToolSource.source_id,
                    served_tool_names=WebSearchToolSource.served_tool_names,
                    build=partial(WebSearchToolSource.from_bundle, lambda context, bearer: web_port),
                    # The open-web class carries the PII egress path with
                    # it (the query passes the pii-service, or the call
                    # fails closed); the catalog carries an open-web entry
                    # only for a source that declares it.
                    egress_classes=WebSearchToolSource.egress_classes,
                    server_scoped=WebSearchToolSource.server_scoped,
                    approval_capable=WebSearchToolSource.approval_capable,
                ),
            )
        # The run filesystem: the deployment's INTENT declares the source
        # — opt-in like the web source. The source reaches its own per-run
        # state (no port, no I/O), so no endpoint knobs ride it.
        if run_fs_enabled:
            sources = sources + (
                DeclaredSource(
                    source_id=RunFilesystemToolSource.source_id,
                    served_tool_names=RunFilesystemToolSource.served_tool_names,
                    build=RunFilesystemToolSource.from_bundle,
                    # The run's own scratch surface stays inside.
                    egress_classes=RunFilesystemToolSource.egress_classes,
                    server_scoped=RunFilesystemToolSource.server_scoped,
                    approval_capable=RunFilesystemToolSource.approval_capable,
                ),
            )
        # The pilot pack: the redaction service, reached as a pack. The
        # deployment declares it with this ONE row — the pack carries its
        # own port, adapter, source and catalog entries, so nothing else
        # outside the pack changes. The row exists only when the
        # deployment names the service: without the URL there is no
        # service to reach, and a declared pack with no service would
        # offer a tool nobody can call.
        if pii_url and pii_deployed:
            sources = sources + (
                DeclaredSource(
                    source_id=PiiToolSource.source_id,
                    served_tool_names=PiiToolSource.served_tool_names,
                    # The deployment's TLS knob rides the row: the pack
                    # brings its own client, and the setting that governs
                    # every outbound call of the deployment governs the
                    # pack's call too.
                    build=partial(PiiToolSource.from_bundle, pii_url, verify=model_config.tls_verify),
                    egress_classes=PiiToolSource.egress_classes,
                    server_scoped=PiiToolSource.server_scoped,
                    approval_capable=PiiToolSource.approval_capable,
                    # The pack's own catalog entries, in the document that
                    # travels with it.
                    catalog_path=PiiToolSource.catalog_path,
                ),
            )
        if deployed_skills:
            sources = sources + (
                DeclaredSource(
                    source_id=SkillToolSource.source_id,
                    served_tool_names=SkillToolSource.served_tool_names,
                    build=partial(SkillToolSource.from_bundle, skills=deployed_skills, catalogue_text=skill_catalogue),
                    # The deployed skill's own content stays inside.
                    egress_classes=SkillToolSource.egress_classes,
                    server_scoped=SkillToolSource.server_scoped,
                    approval_capable=SkillToolSource.approval_capable,
                ),
            )
        return sources

    sources = declared_sources(port_factory)
    # The MCP source's discovery fact, read BEFORE the loader's verdict:
    # the catalog's server-scoped entries are validated against the names
    # the startup discovery resolved (the lifespan's cache; an empty cache
    # — no discovery run — resolves nothing, and every server-scoped entry
    # costs itself).
    mcp_served = _mcp_discovered_names(env, _MCP_DISCOVERY)
    # The MCP source's ROW, built before the loader's verdict too: its
    # served names ARE the startup discovery the loader validates the
    # server-scoped entries against, and its BINDINGS follow the verdict
    # (the builder reads them when the source is built, so an entry the
    # loader refused never becomes a binding). Every row therefore exists
    # before the loader, and the loader reads ONE declaration per source —
    # the facts ride the class they are declared on, and no source needs
    # a special case to reach the loader.
    sources = sources + (
        DeclaredSource(
            source_id=McpToolSource.source_id,
            served_tool_names=mcp_served,
            build=partial(McpToolSource.from_bundle, lambda: bindings),
            egress_classes=McpToolSource.egress_classes,
            server_scoped=McpToolSource.server_scoped,
            approval_capable=McpToolSource.approval_capable,
        ),
    )
    catalog = load_catalog(
        catalog_path,
        served_names={source.source_id: source.served_tool_names for source in sources},
        ceiling=orchestrator_config.operation_budget,
        # One declaration per source, read off the rows: the egress
        # classes the source implements, whether it declares server-scoped
        # discovery, and whether it carries the approval fact.
        declarations=declarations_of(sources),
        # A pack's own catalog entries, read beside the deployment's file:
        # the documents merge into ONE list, with one refusal pass. The
        # duplicate rule and the entry bound are per document, and the
        # deployment's entry decides a name a pack also declares. Each
        # document is paired with the source id of its row: the pack
        # ships the entries of its OWN tool only.
        extra_documents=[
            (source.source_id, source.catalog_path) for source in sources if source.catalog_path is not None
        ],
    )
    # The MCP source's bindings, resolved AFTER the loader's verdict: they
    # resolve the USABLE server-scoped entries against the discovery, so
    # an entry the loader refused (a write without an approval, an
    # un-discovered tool) never becomes a binding — the loader is the one
    # filter.
    bindings = _mcp_bindings(env, _MCP_DISCOVERY, catalog)
    # The deployment's egress gate (the assembly's): a served source that
    # DECLARES the external class is refused here, on every deployment
    # path — the chart's render refusal holds only where the chart
    # deploys.
    refuse_external_egress(sources)
    tool_source_factory = build_tool_source_factory(catalog=catalog, declared_sources=sources)
    # The approval fact, threaded from the sources' bindings as ONE map:
    # the names whose REGISTRATION carries it → the binding's DECLARED
    # risk. build_registry marks the names (the set survives as the
    # registry's approval_required) and the risk rides the SAME
    # registration (its risk_of), so the dispatcher intercepts their calls
    # BEFORE the started event and the pause mint reads the risk off the
    # run's registry. An approved entry rides catalog → binding → this
    # map on the one assembly path; a write without an approval never
    # loads (the loader refuses it upstream).
    approval = {binding.definition.name: binding.risk for binding in bindings if binding.requires_approval}
    # The run filesystem's write family joins the SAME map from the
    # catalog's own declaration: an entry that requires approval carries
    # the fact onto its registration (build_registry marks it), so the
    # dispatcher intercepts a runfs write BEFORE its started event — the
    # pre-execution pause the reference loop already owns.
    for fs_name in RunFilesystemToolSource.served_tool_names:
        fs_entry = catalog.entry(fs_name)
        if fs_entry is not None and fs_entry.requires_approval:
            approval.setdefault(fs_name, fs_entry.risk)

    return RequestOrchestrator(
        config=orchestrator_config,
        lane=lane,
        model_client=model_client,
        tool_source_factory=tool_source_factory,
        approval=approval,
        preparer_factory=preparer_factory,
        metadata_source=adapters.docrepo,
        concept_source=adapters.okf,
        memory_store=adapters.memory_store,
        # The pause store (ADR-017 D3): the at-rest home the mint saves
        # into and the resume gate loads/consumes from — built beside the
        # lane above, the run surface's own wiring.
        pause_store=pause_store,
        # The run store (ADR-017 D4+D5, #2409): the run record, the usage
        # ledger and the insert-only tool audit — the agent's own writes.
        run_store=run_store,
        legacy_graph_name=adapters.legacy_graph_name,
        # The scope resolver (ADR agentic-017 D9): the mode's authority,
        # built by the assembly with the same posture read ONCE.
        scope_resolver=adapters.scope_resolver,
        # The deployment's chosen runtime (AGENT_RUNTIME_ID) — resolved
        # HERE, at the assembly, so an unknown name (or a runtime whose
        # dependency the image does not carry) refuses at the assembly,
        # BEFORE any run executes — never mid-run. The assembly itself is
        # lazy: _runtime_off_loop() builds it on the first run request (off
        # the loop, once), so the build lands on that request; the SELECTION
        # is not lazy — the lifespan resolves it at startup and /ready
        # refuses the deployment that names no runtime.
        runtime_factory=runtime_factory_from_env(env),
        # The HOST's declared plans: the deployment's own mapping.
        pipelines=DECLARED_PIPELINES,
    )


_RUNTIME: RequestOrchestrator | None = None

# The runtime refusal the lifespan's startup pass recorded: empty when the
# deployment named a runtime this image can serve, the refusal's text when
# it did not. /ready answers 503 with it — the refusal lands at startup, not
# on the first run.
_RUNTIME_REFUSAL = ""

# The MCP discovery cache: the lifespan's startup pass fills it (the run
# surface's assembly is SYNC and built lazily inside a running loop, where
# ``asyncio.run`` is a RuntimeError — the discovery is the one async piece,
# so it runs in the lifespan and the assembly reads the cache). One server
# name → the served tool map it answered ({name: {description, parameters}}).
_MCP_DISCOVERY: dict[str, dict[str, dict]] = {}


def _raw_catalog_tools(env) -> tuple[dict, ...]:
    """The catalog file's raw tools, or ``()`` when the knob is unset or
    the file is missing, unreadable or not JSON.

    The READER of the MCP entries' facts (which servers to discover, which
    exposed names the discovery resolved). The LOADER is the verdict on
    the same file; this read only feeds the discovery ordering, and a
    file that fails here fails the loader's honest 503 a moment later.
    """
    path = str(env.get("AGENT_TOOL_CATALOG_PATH", "")).strip()
    if not path:
        return ()
    try:
        raw = read_catalog_json(path)
    except (OSError, json.JSONDecodeError, UnicodeDecodeError, FileNotFoundError):
        # The read failures ride the same honest shape: missing, unreadable,
        # or non-JSON are all "no discovery input" — the LOADER phrases the
        # verdict (its run-surface 503 lands a moment later either way).
        return ()
    tools = raw.get("tools") if isinstance(raw, dict) else None
    if not isinstance(tools, list):
        return ()
    return tuple(tool for tool in tools if isinstance(tool, dict))


def _mcp_entries(tools: tuple[dict, ...]) -> tuple[dict, ...]:
    """The raw entries that name the MCP source."""
    return tuple(entry for entry in tools if entry.get("source") == McpToolSource.source_id)


MCP_DISCOVERY_DIAL_ATTEMPTS = 3
MCP_DISCOVERY_DIAL_GAP_S = 2.0


async def _dial_discovery(adapter):
    """One MCP server's discovery, RETRIED: a cold boot races the server's
    own start (compose starts both containers in the same second, and
    Swarm strips ``depends_on`` ordering entirely), and a one-shot refusal
    would cost the server's catalog entries for the whole process life —
    the recovery would be a manual agent restart. Bounded: ATTEMPTS dials
    GAP apart, then the failure propagates (the caller's loud ERROR and
    the entries' self-cost — a server that is genuinely down still fails
    honestly, a few seconds later). A refused connection fails fast, so
    the bound costs seconds, not the dial's full timeout, per attempt."""
    for attempt in range(1, MCP_DISCOVERY_DIAL_ATTEMPTS + 1):
        try:
            return await adapter.discover()
        except Exception as failure:  # noqa: BLE001 — every dial failure is retried, then raised
            if attempt == MCP_DISCOVERY_DIAL_ATTEMPTS:
                raise
            logger.info(
                "the MCP server discovery dial %d/%d failed (%s: %s); retrying in %ss",
                attempt,
                MCP_DISCOVERY_DIAL_ATTEMPTS,
                type(failure).__name__,
                failure,
                MCP_DISCOVERY_DIAL_GAP_S,
            )
            await asyncio.sleep(MCP_DISCOVERY_DIAL_GAP_S)


async def _discover_mcp_servers(env) -> dict[str, dict[str, dict]]:
    """The startup discovery pass: every MCP server the catalog names gets
    its ``discover()`` round-trip (retried — see :func:`_dial_discovery`).

    A server whose URL knob is unset, or whose discovery fails, is logged
    LOUDLY — the ERROR names the knob (the assembly's own derivation) or
    the server and the cause — and the map carries no tools for it. The
    catalog entries that named it cost THEMSELVES at the loader (absent
    from the registry), never a refusal: the catalog is mounted into every
    agent-enabled venue, and one missing mock must not 503 a deployment.
    """
    tools = _raw_catalog_tools(env)
    discovery: dict[str, dict[str, dict]] = {}
    for entry in _mcp_entries(tools):
        server = entry.get("server")
        if isinstance(server, str) and server not in discovery:
            discovery[server] = {}
    adapters: dict[str, object] = {}
    for server_name in discovery:
        adapter = build_mcp_server_adapter(env, server_name=server_name)
        if adapter is None:
            logger.error(
                "the tool catalog names the MCP server %r but %s is unset: the server's catalog entries "
                "cost themselves — the deployment serves without them",
                server_name,
                mcp_server_url_knob(server_name),
            )
            continue
        adapters[server_name] = adapter
    if adapters:
        dials = [_dial_discovery(adapter) for adapter in adapters.values()]
        results = await asyncio.gather(*dials, return_exceptions=True)
        for server_name, result in zip(adapters, results, strict=True):
            if isinstance(result, BaseException):
                logger.error(
                    "the MCP server %r could not be discovered: %s — its catalog entries cost themselves",
                    server_name,
                    result,
                )
                continue
            discovery[server_name] = result
    return discovery


def _mcp_entry_facts(entry: dict) -> tuple[str, str, str] | None:
    """The (server, tool, name) facts of a raw server-scoped entry, or None
    when the entry is not one (the three string fields must all carry). ONE
    shape check for every consumer — the triple was spelled out in three
    places that had to drift together (the simplify sweep)."""
    server, tool, name = entry.get("server"), entry.get("tool"), entry.get("name")
    if not all(isinstance(fact, str) for fact in (server, tool, name)):
        return None
    return server, tool, name


def _mcp_discovered_names(env, discovery: dict[str, dict[str, dict]]) -> frozenset[str]:
    """The exposed names the discovery RESOLVED: the catalog's server-scoped
    entries whose server was discovered and whose served tool the discovery
    carries. This is the map the loader validates the server-scoped entries
    against — a name missing here costs the entry."""
    names = set()
    for entry in _mcp_entries(_raw_catalog_tools(env)):
        facts = _mcp_entry_facts(entry)
        if facts is not None and facts[1] in discovery.get(facts[0], {}):
            names.add(facts[2])
    return frozenset(names)


def _mcp_bindings(env, discovery: dict[str, dict[str, dict]], catalog) -> tuple[McpToolBinding, ...]:
    """The resolved bindings: the LOADED catalog's server-scoped entries
    (the loader's verdict ran — only usable entries arrive here), each
    matched with its server's discovery.

    An entry the discovery cannot bind (no ``server``/``tool`` named) is
    skipped: the loader's warning already noted the absent tool, and the
    source registers nothing for it. An adapter the knob no longer yields
    is logged loudly — the entry costs itself, the same rule the lifespan
    applies."""
    bindings: list[McpToolBinding] = []
    for entry in catalog.entries:
        if entry.source != McpToolSource.source_id:
            continue
        if not isinstance(entry.server, str) or not isinstance(entry.tool, str):
            continue
        resolved = discovery.get(entry.server, {}).get(entry.tool)
        if resolved is None:
            continue
        adapter = build_mcp_server_adapter(env, server_name=entry.server)
        if adapter is None:
            logger.error(
                "the tool catalog declares %r for server %r but %s is unset: the entry costs itself",
                entry.name,
                entry.server,
                mcp_server_url_knob(entry.server),
            )
            continue
        bindings.append(
            McpToolBinding(
                definition=ToolDefinition(
                    name=entry.name,
                    description=resolved["description"],
                    parameters=resolved["parameters"],
                    # The DISCOVERED tool's kind is the deployment's
                    # declaration: only the deployment knows what a
                    # scheduler's read means (a fact) and what a knowledge
                    # server's search means (a retrieval). The loader
                    # refused an entry that declares none.
                    kind=entry.kind,
                    # The DISCOVERED tool's scannable text, the same way:
                    # only the deployment knows the shape of a server's
                    # answer. The loader refused an entry that declares
                    # none (an empty list says it yields none).
                    text_fields=tuple(entry.text_fields or ()),
                ),
                tool=entry.tool,
                adapter=adapter,
                requires_approval=entry.requires_approval,
                risk=entry.risk,
            )
        )
    return tuple(bindings)


# Module-level: asyncio primitives bind the loop only when first AWAITED
# (creation is loop-free since 3.10), so one process-wide lock is safe.
_RUNTIME_BUILD_LOCK = asyncio.Lock()


async def _runtime_off_loop() -> RequestOrchestrator:
    """The first-request build, off the event loop: the assembly is a
    synchronous stretch of imports, driver setup and the store's schema
    demand (one HTTP round-trip per check) - on the single loop it would
    hold EVERY concurrent request for its duration. The lock keeps the
    build ONCE under concurrency (a second waiter re-reads the singleton
    the first one filled); later requests read the built runtime with no
    lock at all."""
    global _RUNTIME
    if _RUNTIME is not None:
        return _RUNTIME
    async with _RUNTIME_BUILD_LOCK:
        if _RUNTIME is None:
            _RUNTIME = await run_build_off_loop(_build_orchestrator)
        return _RUNTIME


@asynccontextmanager
async def lifespan(app: fastapi.FastAPI):
    # The flag is logged, not enforced here: the deployment gate is the
    # Compose `deploy.replicas` value (one flag for the whole stack).
    # The run surface carries its own fail-closed reads.
    logger.info(
        "agent service started (AGENT_ENABLED=%s)",
        os.getenv("AGENT_ENABLED", "0"),
    )
    # The runtime the deployment serves, RESOLVED here and not at the first
    # run: the chart's readiness probe calls /ready, so a deployment that
    # names no runtime — or names one this image cannot carry — must be
    # refused BEFORE the pod reports itself ready. A refusal that waits for
    # the first run is a refusal the deployment never sees (the image would
    # serve the base loop in silence).
    global _RUNTIME_REFUSAL
    _RUNTIME_REFUSAL = ""
    try:
        runtime_factory_from_env(os.environ)
    except ValueError as refusal:
        _RUNTIME_REFUSAL = str(refusal)
        logger.error("agent runtime refused at startup: %s", _RUNTIME_REFUSAL)
    else:
        logger.info(
            "agent runtime resolved: %s",
            os.environ.get("AGENT_RUNTIME_ID", "").strip(),
        )
    # The MCP discovery: the ONE async piece of the run assembly, run here
    # where an event loop is guaranteed — the sync assembly (built lazily
    # on the first request, inside a running loop) cannot discover, so it
    # reads this cache. The lifespan runs before any request, so the
    # ordering holds by construction.
    global _MCP_DISCOVERY
    _MCP_DISCOVERY = await _discover_mcp_servers(os.environ)
    try:
        yield
    finally:
        # The episodic persists are SCHEDULED, not awaited (the
        # memory_timeout_ms contract): a write already in flight when the
        # process stops gets the shutdown grace's time here — a chance,
        # not a guarantee. The runtime is READ, not built: a process that
        # never served a run has nothing to drain.
        runtime = _RUNTIME
        if runtime is not None:
            await runtime.drain_background_persists()
            # The SIGTERM belt (ADR-018): the lane's leases release at run
            # end; a claim the process still holds at shutdown (a release
            # write that failed transiently) gets this second chance,
            # best-effort. A pod killed past its grace leaves its docs to
            # lazy reclaim.
            try:
                await runtime.lane.release_all()
            except Exception:  # noqa: BLE001 - the drain never masks the stop
                logger.warning("the shutdown lane release failed; lazy reclaim covers it")


# The app is built from the MODULE attribute, not from a name bound at import
# time: the OpenTelemetry instrumentation replaces `fastapi.FastAPI` when
# setup_tracing() runs, so an app built from the pre-instrumentation binding
# would carry no OTel middleware and would emit no request span at all.
app = fastapi.FastAPI(
    title="GENIE.AI agent service",
    # The single source is the version record's IMPLEMENTATION_VERSION — the
    # same number the run-start handshake stamps on every execution record.
    version=IMPLEMENTATION_VERSION,
    lifespan=lifespan,
)


@app.get("/health")
async def health() -> dict:
    """Liveness - the process is up and serving."""
    return {"status": "ok"}


@app.get("/ready")
async def ready():
    """Readiness - the service can serve. The runtime the deployment serves
    is resolved at startup: a deployment that names no runtime (or names one
    this image cannot carry) is answered 503 here, naming the refusal, so
    the pod never reports itself ready."""
    if _RUNTIME_REFUSAL:
        return JSONResponse(
            {"error": "runtime_unresolved", "message": _RUNTIME_REFUSAL},
            status_code=503,
        )
    return {"status": "ready", "agent_enabled": os.getenv("AGENT_ENABLED", "0") == "1"}


def _sse_frame(event: AgentEvent) -> str:
    """One seam event as an SSE data frame — the envelope verbatim."""
    return f"data: {event.model_dump_json()}\n\n"


def _usage_frame(record) -> str:
    """The terminal usage record as the stream's own last data frame."""
    return f"data: {json.dumps({'usage_record': record.as_dict()})}\n\n"


async def _run_stream(
    orchestrator: RequestOrchestrator, request: AgentRunRequest, admit_ctx, lease=None, resumed=None
) -> AsyncIterator[str]:
    """The SEAM stream: every envelope event as it is emitted, then the
    terminal usage record.

    The run executes in its own task so the events can stream while the
    loop works. On every exit path the admission claim releases (the
    ``finally``); a cancellation of THIS generator — the client disconnect —
    cancels the run task, the cancellation reaches the in-flight model
    call through the loop's cancellation hooks, no terminal event is
    emitted, and the ``CancelledError`` propagates untouched.
    ``resumed`` is the pre-stream gate's validated segment (ADR-017 D3) —
    the run executes it without re-validating.
    """
    events: asyncio.Queue[AgentEvent] = asyncio.Queue()
    rearm_note = RearmNote()
    run_task = asyncio.ensure_future(
        orchestrator.run(request, sink=events.put_nowait, lease=lease, resumed=resumed, rearm_note=rearm_note)
    )
    getter = asyncio.ensure_future(events.get())
    # The run id, read off the envelope: it is the key of the run's usage
    # record (the seam takes it when the run ends on a refusal).
    run_id: str | None = None
    saw_terminal = False
    try:
        while True:
            done, _ = await asyncio.wait({run_task, getter}, return_when=asyncio.FIRST_COMPLETED)
            if getter in done:
                event = getter.result()
                run_id = event.run_id or run_id
                # Mark BEFORE the yield: the handoff to the transport is
                # the delivery — a disconnect processed while the
                # generator is suspended AT this yield must not re-arm
                # (the decision produced its outcome).
                delivered_terminal = event.kind in _TERMINAL_EVENT_KINDS
                if delivered_terminal:
                    saw_terminal = True
                yield _sse_frame(event)
                if delivered_terminal:
                    break
                getter = asyncio.ensure_future(events.get())
            else:
                # The run ended without streaming its terminal event: drain
                # whatever it emitted, then let the run's own ending answer
                # (a cancelled run answers CancelledError — no terminal
                # event, no usage record; a defective run answers its
                # exception).
                getter.cancel()
                while not events.empty():
                    yield _sse_frame(events.get_nowait())
                break
        try:
            record = await run_task
        except Exception:
            # The run failed without a terminal event. A run that ended on a
            # refusal still owes the client its usage record (the cost the
            # run spent is real, and the counter-metrics must see it): the
            # record rides the stream BEFORE the failure travels. A failure
            # with no registered record (a cancelled run, a defective one)
            # has nothing to emit.
            usage = orchestrator.take_usage_record(run_id) if run_id else None
            if usage is not None:
                yield _usage_frame(usage)
            raise
        # The normal terminal: the record comes back through the return
        # value — nothing was registered for this run.
        yield _usage_frame(record)
    finally:
        # The admission claim covers the run's whole teardown: the slot is
        # released only once the cancelled run has finished unwinding —
        # freeing it earlier would admit the successor run while the dying
        # run's work is still in flight.
        await cancel_and_join(run_task)
        # A refusal record nobody took (a client that disconnected mid-
        # stream closes the generator — GeneratorExit, not an Exception,
        # so the failure path never ran) would sit in the registry
        # forever: the orchestrator is a process-lifetime singleton. The
        # run is over now (the teardown above joined it), so the entry
        # can go.
        if run_id:
            orchestrator.take_usage_record(run_id)
        # The getter future: cancelled here too, or a client disconnect
        # mid-stream (GeneratorExit at the yield while a re-armed getter
        # still awaits the queue) leaves the pending task on the loop
        # forever — one leaked waiter per disconnect, unbounded on the
        # one-replica service. On a done getter (the normal terminal path)
        # the cancel is a no-op.
        getter.cancel()
        # The net under the run's own re-arm (ADR-017 D3): a resumed stream
        # that exits BEFORE any terminal was delivered — the cancel landed
        # before the run task's first step, so the run's own CancelledError
        # handler never executed — re-arms the pause here, under the
        # segment's nonce. CONDITIONAL (#2855): when the handler DID
        # execute, its re-arm already settled the record — the note's flag
        # (set only on a definitive store answer, so a failed handler
        # re-arm still lets the net try) stands the net down. An
        # unconditional second unconsume here could flip a FRESH consume a
        # retry decision made in the gap between the two writes, re-opening
        # the pause while the retry's run executes. A run that DELIVERED a
        # terminal stands consumed (the decision produced its outcome).
        if resumed is not None and not saw_terminal and not rearm_note.handler_rearmed:
            try:
                await orchestrator.rearm_pause(resumed)
            except Exception as rearm_failure:  # noqa: BLE001 — best-effort, never masks the exit
                logger.warning(
                    "the stream's teardown could not re-arm its pause: %s: %s",
                    type(rearm_failure).__name__,
                    rearm_failure,
                )
        await admit_ctx.__aexit__(None, None, None)


@app.post("/v1/runs")
async def runs(body: RunRequestBody):
    """One governed agent run: the SEAM stream over SSE + the terminal
    usage record.

    Authentication precedes every stream byte: the ingress proves the
    CALLER'S OWN user bearer (#2369, ADR agentic-015 Decision 2). The
    body carries no identity beyond that bearer. An unauthenticated
    caller answers ``401`` and never reaches the admission lane, so it
    never consumes a slot.

    Admission precedes every stream byte: the claim is taken HERE, so a
    saturated lane answers ``429`` before any stage runs, and unconfigured
    budget knobs answer ``503`` naming the knobs — no run starts unbounded.
    """
    try:
        claims = await require_run_caller(body.bearer)
        # The ONE derivation of the caller's identity (ADR agentic-018 P9/T12):
        # iss#sub from the validated claims — the run carries it outside the
        # body's context, and every downstream consumer (the memory scope,
        # the pause binding, the resumed run's record) reads it HERE.
        caller_identity = caller_identity_from_claims(claims)
        # The tenant (ADR agentic-018 R8): the realm that signed, read on
        # the validated bearer and normalised so the issuer aliases of one
        # realm are one partition. It rides the derived-scope cache key —
        # never written anywhere.
        tenant = caller_tenant_from_claims(claims)
    except UserUnauthorized as refused:
        logger.info("run refused at the ingress: %s", refused)
        return JSONResponse(
            {"error": "unauthorized"},
            status_code=401,
            headers={"WWW-Authenticate": "Bearer"},
        )
    except IdentityProviderUnavailable as unavailable:
        logger.error("run refused at the ingress: the identity provider is unavailable: %s", unavailable)
        return JSONResponse({"error": "identity_provider_unavailable"}, status_code=503)
    try:
        runtime = await _runtime_off_loop()
    except MissingKnobsError as missing:
        logger.warning("run refused: %s", missing)
        return JSONResponse(
            {
                "error": "budget_configuration_missing",
                "message": str(missing),
                "missing_knobs": list(missing.knobs),
            },
            status_code=503,
        )
    except ValueError as unconfigured:
        # The port assembly's own fail-closed reads (the doc-repo /
        # okf-server base URLs, the TEI endpoints the search capability
        # requires) — every assembly defect in this component raises
        # ValueError with the knob named. Same honest 503, a distinct code.
        logger.warning("run refused: %s", unconfigured)
        return JSONResponse(
            {"error": "run_surface_unconfigured", "message": str(unconfigured)},
            status_code=503,
        )
    admit_ctx = runtime.admit()
    try:
        lease = await admit_ctx.__aenter__()
    except AdmissionRefused as refused:
        logger.info("run refused at the admission lane: %s", refused)
        return JSONResponse(
            {"error": "admission_refused", "message": str(refused)},
            status_code=429,
            headers={"Retry-After": RETRY_AFTER_SECONDS},
        )
    except LaneConfigError as broken:
        # A lock-path failure is a CONFIG defect, never load (#2278): the
        # honest answer names the errno class and the knob the defect lives
        # under when one exists (None for a host-side lock failure no knob
        # can fix). The absolute lock path stays in the server log — this
        # warning line — never in the body the caller sees.
        logger.warning("run refused: %s", broken)
        return JSONResponse(
            {
                "error": "lane_configuration_error",
                "message": broken.reason or str(broken),
                "knob": broken.knob,
            },
            status_code=503,
        )
    # The scope, derived at the point of use (ADR agentic-017 D9): the
    # caller's own scope comes from the mode's authority, and the request's
    # ceiling narrows it. Both refusals answer BEFORE the stream opens and
    # release the claim they hold — a refusal is never a queued run.
    #
    # The derivation happens UNDER the admission claim, on purpose: the
    # claim is the fleet's global concurrency bound, and the derivation is
    # one upstream call per run — so the bound is what keeps the
    # concurrent load on the scope authority bounded (the measurement
    # ADR agentic-018 T13 asks for). Deriving it before the claim would
    # let every arriving request open a derivation the lane never
    # counted.
    try:
        caller_context = await runtime.resolve_scope(
            key=scope_key_from_claims(claims, tenant=tenant),
            bearer=body.bearer,
            requested=body.context,
        )
    except ScopeUnavailable as unavailable:
        logger.warning("run refused: the caller's scope could not be derived: %s", unavailable)
        await admit_ctx.__aexit__(None, None, None)
        return JSONResponse({"error": "scope_unavailable", "message": str(unavailable)}, status_code=503)
    except ScopeRefused as refused:
        logger.info("run refused: the caller's scope is empty: %s", refused)
        await admit_ctx.__aexit__(None, None, None)
        return JSONResponse({"error": "scope_refused", "message": str(refused)}, status_code=403)
    try:
        request = AgentRunRequest(
            question=body.question,
            deadline_ms=body.deadline_ms,
            context=caller_context,
            caller_identity=caller_identity,
            bearer=body.bearer,
            language=body.language,
            turns=tuple(t.model_dump() for t in body.turns),
            plan=body.plan,
            resume=body.resume,
            turn_id=body.turn_id,
        )
        # The pre-stream resume gate (ADR-017 D3): a resumed run is loaded
        # from the agent's store, validated against the record and
        # ATOMICALLY CONSUMED before the stream opens — a refusal is a JSON
        # answer with the refusal's own status (404/409/410/422), never a
        # 200 whose SSE body refuses. The BFF relays those bodies verbatim
        # (there is no BFF-side decision record to revert anymore — the
        # gate consumed nothing on a refusal, and the winner of a racing
        # pair owns the pause). Every no-outcome exit re-arms the consumed
        # pause EXCEPT one: a caller vanishing in the instant between the
        # consume committing and the stream's first byte leaves no live
        # handler to re-arm — the same bounded-not-covered class as a
        # process crash, recorded on the wire contract's residual-window
        # note (the TTL erasure bounds it; a retry answers the honest 409
        # until it).
        resumed = await runtime.resume_segment(request)
    except ResumeRefused as refused:
        # The refusal branch sits OUTSIDE the try, with its own release: an
        # asynccontextmanager cannot be exited twice, so this branch must
        # not re-enter the except's release. The status/body mapping is the
        # one home of the wire answers the clients already pin.
        logger.info("run refused at the pre-stream resume gate: %s", refused)
        await admit_ctx.__aexit__(None, None, None)
        error_by_status = {
            404: "PAUSE_NOT_FOUND",
            409: "PAUSE_ALREADY_DECIDED",
            410: "PAUSE_EXPIRED",
        }
        return JSONResponse(
            {"error": error_by_status.get(refused.status, "resume_refused"), "message": str(refused)},
            status_code=refused.status,
        )
    except PauseUnavailable as unavailable:
        # The store did not answer: the honest 503, never a 4xx that would
        # read as a consumed or expired pause. A 502-class upstream failure
        # keeps the pause decidable (nothing was consumed).
        logger.warning("run refused: the pause store is unavailable: %s", unavailable)
        await admit_ctx.__aexit__(None, None, None)
        return JSONResponse({"error": "pause_store_unavailable", "message": str(unavailable)}, status_code=503)
    except BaseException:
        # Between the claim and the stream start no generator owns the
        # release yet — a failure here (request assembly, the gate) must
        # release the slot itself, never leak it.
        await admit_ctx.__aexit__(None, None, None)
        raise
    # Construction only builds the generator object — the release from here
    # on is _run_stream's own (its finally).
    return StreamingResponse(
        _run_stream(runtime, request, admit_ctx, lease, resumed),
        media_type="text/event-stream",
    )
