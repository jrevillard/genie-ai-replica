# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The port assembly: the read adapters and the inner search port.

Host infrastructure: the assembly is composition — it builds the adapters
the requests read through and binds a caller's context to them — and the
composition root owns it. The measurement surface calls it too: a
governed run and the probe read the same corpus.
"""

import os
from dataclasses import dataclass

from agent.config import NoAgentConfig, tolerant_flag, tolerant_positive_int
from agent.scope import (
    OKF_GRAPH_PREFIX,
    DeclaredScope,
    DeclaredScopeResolver,
    DerivedScope,
    ScopeKey,
    ScopeMode,
    ScopeResolver,
    union_deployment_corpus,
)
from agent.sources import EGRESS_EXTERNAL
from capabilities.adapters.arangodb.lane import ArangoAdmissionLane
from capabilities.adapters.arangodb.memory import ArangoMemoryStore
from capabilities.adapters.arangodb.pause import ArangoPauseStore
from capabilities.adapters.arangodb.run_store import ArangoRunStore
from capabilities.adapters.docrepo.docrepo import DocRepoAdapter
from capabilities.adapters.env.env_config import (
    ArangoConfig,
    ModelEndpointConfig,
    RetrievalServiceConfig,
)
from capabilities.adapters.http.httpx import HttpxTransport
from capabilities.adapters.mcp.mcp import McpServerAdapter
from capabilities.adapters.okf.okf import OkfAdapter
from capabilities.adapters.okf.okf_scope import OkfScopeResolver
from capabilities.adapters.retrieval_service.retrieval_service import RetrievalServiceAdapter
from capabilities.adapters.web_search.web_search import WebSearchAdapter
from capabilities.contract import CallerContext, DocumentCapabilityPort, OperationName, TransientError, WebSearchPort
from capabilities.executor import AuthorizedExecutor
from capabilities.retrieval import RetrievalServiceSource
from capabilities.score_calibration import ScoreCalibrator
from capabilities.search_knowledge import SearchKnowledgeCapability
from capabilities.sources import ConceptSource

# The driver's per-call HTTP bound, applied to the STORE's client only (the
# rationale lives in _arango_db_factory's docstring).
ARANGO_REQUEST_TIMEOUT_S = 10


@dataclass(frozen=True)
class StatelessAdapters:
    """The stateless half of the port assembly: the read adapters and the
    inner search port, built ONCE per process and shared by every request
    (the executor that binds a caller context to them is per request).

    The scope resolver rides here too, and it is the one member that keeps
    a memo: the derived-scope cache is a latency optimization, not an
    authority — the scope authority is the only authority, and every
    replica derives the same scope for the same caller.
    """

    docrepo: DocRepoAdapter
    okf: ConceptSource
    chunks: RetrievalServiceSource
    search_port: DocumentCapabilityPort
    legacy_graph_name: str
    memory_store: ArangoMemoryStore | None = None
    scope_resolver: ScopeResolver | None = None

    def bind_executor(self, context: CallerContext, bearer: str | None) -> AuthorizedExecutor:
        """The per-request executor: one trusted context bound to the five
        shared fields — the ONE place the binding lives (the probe's live
        entry and the run surface's port factory both call it)."""
        return AuthorizedExecutor(
            context,
            bearer=bearer,
            legacy_graph_name=self.legacy_graph_name,
            docrepo=self.docrepo,
            okf=self.okf,
            chunks=self.chunks,
            search_port=self.search_port,
        )


class _PillarNotDeployed:
    """The OKF concept read on a deployment that does not run the pillar.

    The pillar's control plane is absent, so no concept can resolve: the
    read refuses with the honest reason instead of dialling a base URL that
    was never configured.
    """

    async def fetch_concept(self, repo_id: str, concept_id: str, bearer: str | None) -> dict | None:
        raise TransientError(
            "the OKF pillar is not deployed (OKF_ENABLED=0): no concept can resolve",
            operation=OperationName.READ_SOURCE,
        )


def _arango_db_factory(arango_config: ArangoConfig, *, request_timeout=None):
    """The one Arango client and the one factory the assembly hands out.

    The client is built HERE (the import stays a call-time import, so the
    seam stays import-light) and the factory closes over it: two copies of
    this closure were two clients, two factories and two signatures.

    The store is the agent's ONLY database handle (ADR-017 D2): the corpus
    reads go through retrieval-service since the corpus split, so there is
    no second database to name.

    ``request_timeout`` is the driver's per-call HTTP bound, an EXPLICIT
    choice by the caller: the store's client takes ``ARANGO_REQUEST_TIMEOUT_S``
    because the store's DEMAND (memory.require_provisioned) can run against
    an unreachable store, and the driver default is 60 s per call.
    """
    import arango

    client_kwargs = {"request_timeout": request_timeout} if request_timeout is not None else {}
    client = arango.ArangoClient(hosts=arango_config.url, **client_kwargs)

    def db_factory(_graph_name: str = ""):
        # The signature stays per-leg for the callers that pass a graph
        # name; the store ignores it - one database, the agent's own.
        return client.db(
            arango_config.database,
            username=arango_config.username,
            password=arango_config.password,
        )

    return db_factory


def refuse_external_egress(sources) -> None:
    """The deployment's egress gate: no served source may perform an
    EXTERNAL egress.

    The catalog's rules are enforced at two levels already — the CHART
    refuses an external entry at render, and the LOADER refuses the entry
    at load — but a refusal that lives only in the chart holds only where
    the chart deploys: the compose and Ansible paths (the paths
    ``release/el-salvador`` deploys through) never render it. The gate
    therefore lives HERE, in the assembly every path that serves the
    agent passes: a deployment whose source DECLARES the external class
    is refused, and the refusal names the source.

    The class is refused because no pack declares it yet (ADR
    agentic-018 T7): an external exit has no redaction path and no
    declared destination, so a deployment that served one would open a
    door nobody named. The first pack that declares the class lifts the
    gate here, in the loader and in the chart — three levels, three
    owners.
    """
    for source in sources:
        if EGRESS_EXTERNAL in source.egress_classes:
            raise ValueError(
                f"the source {source.source_id!r} declares the external egress class: no pack declares "
                "that class yet, so the deployment refuses it"
            )


def build_metadata_source(env=None) -> DocRepoAdapter:
    """The document repository's port: the adapter that resolves a legacy
    file id to the document's own record (its name, its labels).

    The callers that need the documents' names and nothing else — the
    config-B assembly, which cites documents but serves no legacy read of
    its own — build it HERE, so the base URL and the guard that refuses a
    missing one live in ONE place.
    """
    source = os.environ if env is None else env
    docrepo_url = str(source.get("AGENT_DOCREPO_URL", ""))
    if not docrepo_url:
        raise ValueError("AGENT_DOCREPO_URL must be set for the port assembly (doc-repo base URL)")
    return DocRepoAdapter(docrepo_url)


def build_concept_source(env=None, *, okf_enabled: bool) -> ConceptSource:
    """The OKF server's port: the adapter that resolves a concept's card
    (its name, its labels).

    The posture is the deployment's own ``OKF_ENABLED`` — the same variable
    the retrieval's identity join reads — so the citation read and the
    retrieval cannot disagree about whether the pillar is deployed. When the
    pillar is NOT deployed, no concept can resolve: the read refuses with the
    honest reason instead of dialling a base URL that was never configured.

    ``okf_enabled`` is REQUIRED and passed by the caller that already read
    the posture (the assembly reads it ONCE, from the config that also
    carries the retrieval knobs — the assembly and the retrieval must not
    read the flag twice and disagree about it). There is no fallback that
    reads it here: a second reader is a second answer.
    """
    source = os.environ if env is None else env
    if not okf_enabled:
        return _PillarNotDeployed()
    okf_url = str(source.get("AGENT_OKF_URL", ""))
    if not okf_url:
        raise ValueError("AGENT_OKF_URL must be set for the port assembly (okf-server base URL)")
    return OkfAdapter(okf_url)


def build_web_search_port(env=None, transport=None) -> WebSearchPort | None:
    """The web-search port, or ``None`` when the deployment runs none.

    The PRESENCE signal is the deployment's own INTENT
    (``AGENT_WEB_SEARCH_ENABLED``), never the shape of the knobs:
    ``PII_SERVICE_URL`` belongs to the OKF pillar (the ansible render sets it
    unconditionally; on the chart it follows the pii-service's deployment,
    OKF pillar or web search — see app.py's pack gate for the other reader),
    so inferring presence from it would make every agent deployment look
    half-wired — and a half-wired deployment is a 503 on every run. The knob
    PAIR supplies the ENDPOINTS: an ENABLED deployment with an incomplete
    pair is refused with the honest ``ValueError`` naming the missing knob —
    a web search that redacts without searching, or searches without
    redacting, is a lie the deployment believes.
    """
    source = os.environ if env is None else env
    if str(source.get("AGENT_WEB_SEARCH_ENABLED", "")).strip() != "1":
        return None
    pii_url = str(source.get("PII_SERVICE_URL", "")).strip()
    searxng_url = str(source.get("AGENT_SEARXNG_URL", "")).strip()
    missing = [knob for knob, value in (("PII_SERVICE_URL", pii_url), ("AGENT_SEARXNG_URL", searxng_url)) if not value]
    if missing:
        raise ValueError(
            f"{missing[0]} must be set when web search is enabled: "
            "the web source needs both knobs (the egress rule redacts the query before it leaves)"
        )
    return WebSearchAdapter(
        pii_url,
        searxng_url,
        transport=transport if transport is not None else HttpxTransport(ModelEndpointConfig.load(env).tls_verify),
    )


MCP_DISCOVERY_TIMEOUT_SECONDS = 10.0
"""The discovery bound: one list_tools round-trip at startup. A discovery
call runs once per server per process; the cataloged tools' OWN bound is
the operation budget, applied per call by the executor."""


def mcp_server_url_knob(server_name: str) -> str:
    """The environment knob that names an MCP server's URL: one knob per
    server, derived from the name the catalog's ``server`` field carries."""
    return f"AGENT_MCP_SERVER_{server_name.upper()}_URL"


def build_mcp_server_adapter(env=None, *, server_name: str) -> McpServerAdapter | None:
    """The MCP server's adapter, or ``None`` when the deployment names no
    URL for it.

    The knob (``AGENT_MCP_SERVER_<SERVER>_URL`` —
    :func:`mcp_server_url_knob`) is the deployment's own declaration that
    THIS server participates: unset or blank = the server is not deployed
    HERE, and the caller costs the catalog entries that name it (the loud
    ERROR naming the knob — never a refusal: the catalog file is mounted
    into every agent-enabled venue, and one missing mock must not take a
    whole deployment's run surface down). The URL is validated no further:
    a wrong one is a discovery failure, and the discovery costs the
    entries loudly too.
    """
    source = os.environ if env is None else env
    url = str(source.get(mcp_server_url_knob(server_name), "")).strip()
    if not url:
        return None
    return McpServerAdapter(server_name, url, MCP_DISCOVERY_TIMEOUT_SECONDS)


def build_memory_store(env=None, *, db_factory) -> ArangoMemoryStore | None:
    """The agent's memory store (ADR agentic-011), or ``None`` when the
    deployment runs none.

    The PRESENCE signal is the deployment's own intent
    (``AGENT_MEMORY_ENABLED`` — the web-search lesson: a knob another
    pillar owns is not a presence signal, and the database URL is such a
    knob). The TTL and the per-user cap are the store's own settings, read
    tolerantly with SHIPPED DEFAULTS (``AGENT_MEMORY_TTL_SECONDS`` 7 days,
    ``AGENT_MEMORY_MAX_PER_SCOPE`` 100); the handle comes from the store's
    OWN db factory (ADR-017 D2: the agent's database, never the corpus's).

    The store's schema is DEMANDED here, at build: the deployment's
    migrate tier provisions it, and a misprovisioned store refuses the
    assembly with the missing piece named (ADR-017 D2: fail fast, never
    create schema at runtime). A store outage DURING a run stays fail-soft
    (the memory leg degrades to no memory); a store that was never
    provisioned is a deployment defect caught by the LAZY assembly — the
    pod boots and stays up, every agentic run is refused with a 503
    ``run_surface_unconfigured`` naming the store, and the failed build is
    not cached, so the next request retries it.
    """
    source = os.environ if env is None else env
    # The same tolerant reader family every core config reads with — one
    # implementation per reading rule, never a second (the flag vocabulary
    # is ``0``/``1``/``true``/``false``, malformed values warn).
    if not tolerant_flag(source, "AGENT_MEMORY_ENABLED", "0"):
        return None
    ttl_s = tolerant_positive_int(source, "AGENT_MEMORY_TTL_SECONDS", 604800)
    max_per_scope = tolerant_positive_int(source, "AGENT_MEMORY_MAX_PER_SCOPE", 100)
    store = ArangoMemoryStore(db_factory(), ttl_s=ttl_s, max_per_scope=max_per_scope)
    store.require_provisioned()
    return store


def build_pause_store(env=None) -> ArangoPauseStore:
    """The pause store over the agent's own database (ADR-017 D3): the
    paused segments' at-rest home — the collection is the ``agentPauses``
    the migrate tier provisions, and the at-rest key is the deployment's
    ``AGENT_PAUSE_SECRET`` (T9; the same knob that keeps the pause path
    dark — an unset value is read HERE too and keeps the adapter
    refusing, so a mis-wired caller can never store plaintext).

    Built once per process at the RUN surface's assembly, beside the lane
    (the measurement surfaces assemble the read ports without it — no
    probe demands a pause): the pause is a core run outcome (ADR-017 D3),
    not an opt-in feature — there is no presence knob, the secret IS the
    opt-in, and the collection demand is fail-closed at build (the lane's
    posture). The store handle comes from the same factory the lane uses
    (the agent's OWN database, the ``ARANGO_REQUEST_TIMEOUT_S`` client)."""
    source = os.environ if env is None else env
    secret = str(source.get("AGENT_PAUSE_SECRET", "")).strip()
    arango_config = ArangoConfig.load(source)
    store_factory = _arango_db_factory(arango_config, request_timeout=ARANGO_REQUEST_TIMEOUT_S)
    store = ArangoPauseStore(store_factory(), secret=secret)
    store.require_provisioned()
    return store


def build_run_store(env=None) -> ArangoRunStore:
    """The run store over the agent's own database (ADR-017 D4+D5, #2409):
    the run record, the usage ledger and the insert-only tool audit — the
    agent is the single writer of all three, and the integrity key is the
    deployment's ``AGENT_AUDIT_KEY`` (a REQUIRED knob, distinct in
    derivation domain from ``AGENT_PAUSE_SECRET``; R9). The three
    collections and their TTL indexes are DEMANDED here, fail-closed at
    build — the same posture as the lane and the pause store: a
    misprovisioned store is the lazy assembly's 503 naming the migrations
    tier. The store handle comes from the same factory the pause store
    uses (the agent's OWN database, the ``ARANGO_REQUEST_TIMEOUT_S``
    client)."""
    source = os.environ if env is None else env
    audit_key = str(source.get("AGENT_AUDIT_KEY", "")).strip()
    if not audit_key:
        raise ValueError(
            "AGENT_AUDIT_KEY is unset: the run store's digest, MAC and "
            "encrypted-argument material have no key (ADR-018 R9) - the knob is required"
        )
    arango_config = ArangoConfig.load(source)
    store_factory = _arango_db_factory(arango_config, request_timeout=ARANGO_REQUEST_TIMEOUT_S)
    store = ArangoRunStore(store_factory(), audit_key=audit_key)
    store.require_provisioned()
    return store


def build_admission_lane(env=None) -> ArangoAdmissionLane:
    """The admission lane over the agent's own store (ADR-017 D7): the
    slot pool is the ``agentLaneSlots`` collection the migrate tier
    provisions — ONE bound, shared by every replica, so the deployment's
    concurrency cap no longer multiplies with the replica count.

    Built once per process at assembly; the collection is DEMANDED here
    (fail-closed, naming the migrations tier — the agent never creates
    schema). The store handle is the same factory the memory store uses
    (the agent's OWN database, the ``ARANGO_REQUEST_TIMEOUT_S`` client),
    so a store outage is the failure mode the agent already has: the
    assembly refuses, and the deployment's migrations answer it. The
    slot count and the lease heartbeat pair are the deployment's knobs
    (``NoAgentConfig``); the freshness-exceeds-heartbeat pair is refused
    at construction, naming both."""
    source = os.environ if env is None else env
    config = NoAgentConfig.load(source)
    arango_config = ArangoConfig.load(source)
    store_factory = _arango_db_factory(arango_config, request_timeout=ARANGO_REQUEST_TIMEOUT_S)
    lane = ArangoAdmissionLane(
        store_factory(),
        slots=config.lane_slots,
        heartbeat_ms=config.lane_heartbeat_ms,
        lease_fresh_ms=config.lane_lease_fresh_ms,
    )
    lane.require_provisioned()
    return lane


class _ScopePlusDeclaredCorpus:
    """The host's OKF-mode resolver: the authority's per-user answer plus
    the deployment's declared corpus.

    The COMPOSITION is the host's, not the adapter's: the leaf adapter
    answers the authority's per-user scope and decides nothing about it,
    and this wrapper applies the core's union rule
    (:func:`agent.scope.union_deployment_corpus`). A third mode would add
    its own wrapper — the rule lives in one place either way.
    """

    mode = ScopeMode.OKF

    def __init__(self, inner: ScopeResolver, declared: DeclaredScope) -> None:
        self._inner = inner
        self._declared = declared

    async def resolve(self, key: ScopeKey, bearer: str | None) -> DerivedScope:
        return union_deployment_corpus(await self._inner.resolve(key, bearer), self._declared)


def build_scope_resolver(env=None, *, okf_enabled: bool) -> ScopeResolver:
    """The resolver the run ingress derives its corpus scope through.

    The mode is BIMODAL (ADR agentic-017 D9, P5): with the OKF pillar
    deployed, the caller's scope comes from the scope authority — one call,
    with the caller's own bearer, fail-closed on an outage — plus the
    deployment's declared corpus (the deployment-scoped half, which no
    per-user right governs); without the pillar, there are no per-user data
    rights to derive and the declared corpus IS the authorization, which
    costs no call at all.

    ``okf_enabled`` is REQUIRED and passed by the caller that already read
    the posture (the assembly reads the flag ONCE, from the config that
    also carries the retrieval knobs — the assembly and the retrieval must
    not read it twice and disagree about it).
    """
    source = os.environ if env is None else env
    declared = DeclaredScope.from_env(source)
    if okf_enabled:
        okf_url = str(source.get("AGENT_OKF_URL", ""))
        if not okf_url:
            raise ValueError("AGENT_OKF_URL must be set for the scope derivation (the scope authority base URL)")
        governed = [name for name in declared.graph_names if name.startswith(OKF_GRAPH_PREFIX)]
        if governed:
            # The declared corpus is the half that carries no per-user
            # rights; an OKF repository's working graph is per-user
            # governed, and declaring it here would let any request that
            # names it read the repository past the authority's answer.
            raise ValueError(
                "AGENT_AUTHORIZED_GRAPHS must not name OKF repository graph(s) "
                f"({', '.join(governed)}): the scope authority governs those per caller, and the "
                "declared corpus is the deployment-scoped half that carries no per-user rights"
            )
        return _ScopePlusDeclaredCorpus(OkfScopeResolver(okf_url), declared)
    return DeclaredScopeResolver(declared)


def build_stateless_adapters(env=None) -> StatelessAdapters:
    """Assemble the stateless adapters from the environment.

    The search capability is wired here (a missing retrieval-service URL is
    its own boot error); doc-repo and okf-server need their base URLs.
    Shared by the probe and the run surface - one port assembly, so a
    governed run reads the same corpus the probe measures.

    The OKF pillar's posture is the deployment's own ``OKF_ENABLED`` - the
    same variable the backend, the frontend and the OKF tier read. When the
    pillar is NOT deployed, the okf-server base URL is not required - the
    assembly runs in the legacy posture, and the concept read refuses with
    the honest reason.

    One database handle, one credential (ADR-017 D2): the agent's own store
    (memory, the lane) is ``database`` - the corpus is retrieval-service's,
    reached over HTTP, and the agent opens no corpus handle at all.
    """
    source = os.environ if env is None else env
    docrepo = build_metadata_source(source)

    # The posture is read ONCE, from the config that also carries the
    # retrieval knobs — the assembly and the retrieval must not read the
    # flag twice and disagree about it.
    arango_config = ArangoConfig.load(env)
    concept = build_concept_source(source, okf_enabled=arango_config.okf_identity_enabled)

    # The ArangoDB driver stays a call-time import: it is the one heavy
    # dependency only a live assembly needs, and keeping it off the module
    # import path keeps importing the seam (loop/budget/events consumers)
    # free of it.
    store_factory = _arango_db_factory(arango_config, request_timeout=ARANGO_REQUEST_TIMEOUT_S)
    # The RESOLVED environment, not the raw argument: inside one assembly
    # the ``env`` argument means one thing - the mapping the adapters read.
    # One client, one door: the search capability and the legacy chunk read
    # share the retrieval-service adapter, built here once.
    retrieval = build_retrieval_source(source)
    search = build_search_capability(source, retrieval=retrieval)
    # The agent's memory store (ADR agentic-011): built ONLY when the
    # deployment declares it (``AGENT_MEMORY_ENABLED=1`` — the presence
    # signal is the declared intent, never a knob another pillar owns);
    # ``None`` keeps the memory path dark. It writes the agent's OWN store
    # (ADR-017 D2), never the corpus database.
    memory_store = build_memory_store(source, db_factory=store_factory)
    # The scope resolver: the mode's authority, built from the SAME posture
    # read above — the pillar deployed means the caller's scope is derived
    # from the scope authority; without it, the deployment's declared graph
    # set is the authorization.
    scope_resolver = build_scope_resolver(source, okf_enabled=arango_config.okf_identity_enabled)

    return StatelessAdapters(
        docrepo=docrepo,
        okf=concept,
        chunks=retrieval,
        search_port=search,
        legacy_graph_name=arango_config.graph_name,
        memory_store=memory_store,
        scope_resolver=scope_resolver,
    )


def build_retrieval_source(env=None, transport=None) -> RetrievalServiceAdapter:
    """The one corpus door: the retrieval-service client.

    Composition, not capability: the capability names WHAT it searches, the
    host names WHAT it searches with. The corpus credential, the TEI
    endpoints and the ``RETRIEVER_*`` family are the SERVICE's deployment
    configuration now (ADR agentic-018 T5).

    ``transport`` is the assembly's when it has one (the tests inject a fake).
    """
    source = os.environ if env is None else env
    service = RetrievalServiceConfig.load(source)
    if not service.base_url:
        raise ValueError("AGENT_RETRIEVAL_SERVICE_URL must be set: the corpus reads go through retrieval-service")
    if transport is None:
        transport = HttpxTransport(ModelEndpointConfig.load(source).tls_verify)
    return RetrievalServiceAdapter(service.base_url, transport, service.timeout_seconds)


def build_search_capability(env=None, transport=None, retrieval=None):
    """The search capability's wiring: the retrieval-service client and the
    confidence calibrator.

    ``retrieval`` is the assembly's already-built corpus door when it has
    one (the legacy chunk read shares it); otherwise the client is built
    here from ``transport``.
    """
    source = os.environ if env is None else env
    if retrieval is None:
        retrieval = build_retrieval_source(source, transport)
    return SearchKnowledgeCapability(retrieval, ScoreCalibrator.from_env(source))
