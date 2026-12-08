# ADR agentic-018: The agentic platform target — a general kernel, capability packs, and a retrieval service

- **Status**: Proposed (2026-12-08 — drafted from an operator-commissioned target-architecture
  study: five independent architect lenses, a synthesis, eight adversarial stressors, a revision,
  a completeness and a KISS/LEAN verifier, and a PII / egress / audit-sink audit followed by a
  final revision; 19 agents, code-anchored on the prd tip `f1170eea2`. The operator's rulings
  given during the study are held as constraints. §*Operator rulings needed* lists the decisions
  that stay his. Nothing here is enforced until its slices land.)
- **Date**: 2026-12-08
- **Decision owners**: GENIE.AI engineering (the operator's delegation; the acceptance bar is
  unchanged from ADR agentic-017 — hexagonal autonomy per microservice, KISS and LEAN,
  government-grade scalability, no compromise on soundness)
- **Binds**: ADR agentic-004 (the runtime port), agentic-006 (pipelines and pause as a run
  outcome), agentic-009 (the core knows nothing of the outside), agentic-012 (the skill layer),
  agentic-015 (pause data ownership), agentic-017 (data ownership and scaling).
- **Amends** (each proposed, each listed under *Operator rulings needed*): ADR agentic-017
  **D6** (the medium of the run-event trace), the store contents of **D2** (no event-log
  collection), and the multi-replica posture of **D7/D8** (replicas fixed, HPA deferred).

## Context

ADR agentic-017 repaired the ownership of the agentic tier. It did not answer what the tier IS.
Two findings after its merge opened the question:

1. **agent-service carries a second copy of the retrieval stack.** Its adapters run the dense
   and BM25 legs, the fusion, the TEI rerank call and the selection policy, and read the
   corpus credential themselves (`capabilities/adapters/{arango_retrieval,tei_reranking,
   tei_embedding,query_instruction,chunks}.py`). The same behaviour exists in
   `genie-ai-overlay/retriever`. Two owners for one behaviour is the violation ADR agentic-017
   was written against, and the parity manifest (#2403) is a ratchet over the duplication, not
   its cure.
2. **The kernel is corpus-shaped.** The tool `kind` vocabulary (`retrieval` / `fact`), the
   corpus-shaped error type, the default prompt's search-first mandate, the citation-keyed
   judge and the taint map keyed to two tool names (`agent/taint.py`) all assume RAG. The operator's direction:
   agentic RAG is ONE use case of a platform that will offer many more capabilities.

The operator's rulings during the study, held as constraints:

- **No legacy revival.** The target depends on none of the `genie-ai-overlay` OPEA wrappers
  (retriever, reranker, embedding, chatqna, the `legacy-query` tier #2359 turned off). TEI and
  vLLM are vendor model servers, not legacy.
- **Tools stay in agent-service.** `search_knowledge` is the model-facing tool surface plus
  authorization. A retrieval SERVICE is a dependency behind a tool and is never itself a tool.
- **Retrieval moves to a NEW in-house hexagonal service.** The adapters MOVE; they are not
  copied.
- **`pii-service` is one shared pillar** (OKF ingestion and the agent's web search today).

Nothing is in production: the build order is a reorder, not a migration.

## Principles

P1–P5 of ADR agentic-017 carry over unchanged (one owner per datum; authorization at the point
of use on an unforgeable credential; one configuration surface per behaviour; scaling
first-class; the bimodal corpus authorization). Two are added:

- **P6 — A capability is a pack, never a kernel edit.** The kernel owns the run; a capability
  owns a tool family. A new capability plugs in through declared seams and changes no kernel
  module.
- **P7 — Egress is declared, never assumed.** A tool that sends data outside the cluster states
  which class of egress it performs and how it is redacted. The loader refuses an entry whose
  class its source did not declare.

## Decisions

**T1 — agent-service stays one microservice and becomes the general kernel.** It owns the
governed run end to end: orchestrator, the runtime port and its serving driver, pipelines as
typed steps, budget, cancellation, the SEAM event vocabulary, the tool registry and dispatcher,
the verification framework, skills, delegation, the run filesystem, the memory port, and
preparation. There is no "platform service" beside it.

**T2 — One door for every tool.** A static, deployment-owned catalog
(`configs/agent/tool-catalog.json`), a `ToolRegistry`, and a `ToolDispatcher` as the single
audited execution path (budget checks, started/finished events, the taint scan, the ledger, the
approval interception). A `ToolSource` binds definitions and executors per capability.
Composition is deployment-time and fail-closed: there is no runtime plugin loading.

**T3 — The extension contract.** A new non-RAG capability ships as a pack: (a) a port for each
new external system, (b) the pack's adapters, (c) a `ToolSource`, (d) catalog entries declaring
egress and traits, (e) exactly one host edit — a `DeclaredSource` row in `app.py` — and,
optionally, a pipeline row in a host-declared registry and `SKILL.md` directories. The rule is
enforced by extending the existing `pytestarch` ratchet (`tests/test_architecture.py`): the
kernel imports no pack; a pack imports kernel ports only. Today's hardcoded host sets
(`approval_capable_sources`, `server_scoped_sources`, `app.py:308-325`) become flags each
`DeclaredSource` row carries. The acceptance gate is a non-RAG pilot pack with zero kernel
diffs.

**T4 — One classification axis, declared once.** The corpus-shaped `kind` (`retrieval` /
`fact`) is replaced by traits a pack assigns (`settles_fact`, `citable`, `taints`,
`produces_artifact`). The declaration site does not change: a static tool's traits are its
  `ToolDefinition`'s, a discovered (MCP) tool's traits are the catalog entry's — the existing
  "a second declaration is a copy that can drift" rule (`tool_catalog.py:367-369`, chart
  `agent-service.yaml:157-165`) generalizes from `kind` to traits and the two refusals stay.
  *(This reverses the study's step "static entries MAY declare traits": declaring traits in two
  places would recreate the drift the rule exists to prevent.)* A tool result's scannable text
  is located through `text_fields` on the definition, so the taint scan is shape-agnostic; a
  tool that declares `taints` and yields no extractable text is a recorded finding, never a
  silent pass.

**T5 — Retrieval is a new in-house service.** `components/retrieval-service/` (FastAPI `:7010`),
a hexagon of its own: host (routes and adapter assembly), core (a pure `RetrievalPolicy`),
ports (`CorpusReader`, `IdentityResolver`, `EmbeddingSource`, `RerankingSource`), adapters
(Arango corpus reader, okf-server batched identity client, TEI embedding and reranker). It owns
the dense and BM25 legs, the fusion, the query embedding, the TEI rerank call, the selection
policy, the `RETRIEVER_*` / `RERANKING_*` knob family and the vector-index decision. It carries
**no `comps`, no `OpeaComponent`, no OPEA protocol**: the code MOVES out of
`genie-ai-overlay/retriever/genieai_retriever_arangodb.py`; nothing is copied. The contract is
a versioned `POST /v1/retrieve` and `POST /v1/read`, bearer-authenticated. The agent keeps a
thin HTTP client behind the unchanged `DocumentCapabilityPort` and deletes its corpus adapters
at the split. Authorization stays with the caller: the agent resolves the caller's scope into
allowed repositories and passes them as a filter; retrieval-service re-derives with the same
bearer and INTERSECTS, never widens. The parity manifest becomes retrieval-service's manifest
once the agent stops reading that knob family.

**T6 — No legacy revival.** The `legacy-query` family is retired by a named build step and
removed from the compose profile and the chart's `opea.legacyQuery.components`. Its timing is
an operator ruling (it has one live consumer: the RAGAS sidecar answers through chatqna,
`OKF_RAGAS_SERVE_URL`).

**T7 — Egress is a required, three-class declaration.** `egress` on a catalog entry takes
`internal`, `open_web` or `external` (a third-party API) and has no default. A source declares
the classes it implements (`honours_open_web_egress`, `honours_external_egress`); the loader
refuses every entry whose class its source did not declare. An undeclared external egress is
unservable, never silently unredacted.

**T8 — `pii-service` is a transversal pillar.** It is owned by itself and enabled by the OR of
its consumers — OKF ingestion, the agent's open-web egress, the agent's audit redaction — never
by `OKF_ENABLED` alone. `PII_SERVICE_ENABLED` stays the deployment flag, with the `OKF_ENABLED`
fallback for a raw compose deployment. The redaction term is added to the compose replicas
derivation, the chart render gate and the agent's egress `NetworkPolicy` row.

**T9 — Every PII sink is named, and each one has a rule.**

| Sink | Rule |
|---|---|
| Tool-call audit (ADR agentic-017 D4) | Persists the canonical-arguments **hash plus byte size** by default. Full arguments are persisted only for approval-gated writes, scanned through `pii-service` first, fail-closed (no scan, no row, the dispatch is refused). |
| Non-English arguments | The sidecar's model is English-only. A non-English argument is persisted as hash and size only. **The call is never refused on language.** *(This reverses the study's "a non-en argument is refused": the platform serves 14 locales, and the safe default already carries no content.)* |
| Pause state | Stores the pending call's arguments because it must execute them: the display summary is redacted where feasible, the signed continuation is encrypted at rest, the TTL is the pause lifetime plus a bounded grace, erasure runs with the run record. |
| `queries.metadata.source_documents` (BFF) | Retrieved passage text, verbatim. BFF-owned; its retention and erasure follow the conversation's. Not an agent sink. |
| Memory | The episode's question text is stored verbatim under the memory TTL and per-scope cap, with erasure; no second scan. |
| Span attributes | Ids, names, counts and outcomes only — never tool arguments, tool results, query text or answer text. A pack rule with a planted violation. |
| Inbound tool results | No inbound scan: third-party PII in a scraped page may reach the model and the answer. Recorded as an accepted risk (ruling R7). |

**T10 — The run store follows ADR agentic-017.** Dedicated Arango database and least-privilege
user provisioned by a dedicated migrate hook Job; run record, usage ledger, pause state with
atomic single-use, insert-only tool audit, lane leases. The agent fails fast on a missing store
and never creates schema.

**T11 — Capacity is a slot count, and the slots are sized from the model pool.** The lane is
the global bound (ADR agentic-017 D7). `agent.laneSlots ≈ model capacity ÷ per-run model-call
rate`, measured on the venue. Replicas are fixed at 2 with a PodDisruptionBudget so a pod loss
or a rolling update costs no capacity. HPA is deferred and named: it needs a
`serviceScrapeSelector` on VMSingle, a `VMServiceScrape` for the agent, and the scrape-ingress
`NetworkPolicy` row. `/metrics` serves SLOs.

**T12 — Identity at ingress is the caller's own bearer.** JWKS validation of signature,
issuer, expiry and **audience**; `iss#sub` is the identity; body-asserted authorization becomes
a narrowing ceiling only; scope derivation is bimodal through okf-server, fail-closed. The
tenant claim's source of truth is unsettled (R8).

**T13 — okf-server stays the single authorization authority.** It becomes highly available
before it joins the admission critical path (ingest worker split behind a lease, replicas ≥ 2,
a PodDisruptionBudget, a measured authorization-QPS SLO).

**T14 — The serving runtime is `deep-agents`.** The venue and the deploy overlay serve
`AGENT_RUNTIME_ID=deep-agents` (deploy `values.yaml:338`), and the deep-agents variant is the
only published serving image. The code default `DEFAULT_RUNTIME_ID = "custom-minimal-loop"`
(`agent/runtimes/__init__.py:67`) is the stale artefact: the loop's own docstring calls it a
probe candidate, not a production commitment. *(This reverses the study's "the serving runtime
is custom-minimal-loop; deep-agents leaves the serving tier", which would have retired the only
runtime the deployment serves.)* The registry must not serve a runtime the operator did not
choose (R5).

**T15 — Least privilege reaches every service, and no service creates schema at runtime.**
Per-service Arango users (dataprep read-write on the corpus database, retrieval-service
read-only, okf-server, the agent, the BFF and document-repository their own). Each family's DDL
moves to its owner's migration tier, okf-server's `ensureCollections` included.

**T16 — The approximate-search flip is gated on a measurement.** The dense leg's recall delta
against the exact scan is measured on the eval harness; `USE_APPROX_SEARCH` and
`NUM_CENTROIDS` are un-waived in the manifest only when the delta is accepted.

**T17 — Nothing is built for a consumer that does not exist.** No artifact channel, no pack
SDK, no tenant fields on ACL labels until the pilot pack needs them. Memory keeps its own
database at the first deployment that enables it (ADR agentic-017 D14), no sooner. The
`noagent` pipeline has no serving caller and moves to `measurement/` — after its configuration
helpers, which the serving host imports today (`app.py:66-67`, `NoAgentConfig` feeding the model
config and `AdmissionLane.from_config`), move into the kernel.

## What agent-service keeps, loses, gains

| Keeps (kernel) | Loses | Gains |
|---|---|---|
| orchestrator, runtime port and driver, pipelines framework, budget, cancellation, SEAM vocabulary, registry, dispatcher, verification framework | every corpus read (behind the retrieval client) | the run store and its migrate Job |
| the `ToolSource` port, catalog consumption, `DeclaredSource` composition | the raw `okf_concepts_meta` join and the corpus credential (`ARANGO_USERNAME=root`) | the store-backed admission lane, 2 replicas and a PDB |
| skills, delegation, run filesystem, memory port, preparation | the `RETRIEVER_*` / `RERANKING_*` family and its TEI clients | bearer-validated ingress with audience, tenant validation |
| model port and its adapters, the MCP adapter, `env_config` | the flock pool and the single-replica contract | the retrieval-service client, the batched OKF identity client |
| the measurement surfaces | body-asserted authorization, the corpus-shaped `kind`, error type and default prompt | `kernel_contracts` (the stable pack seam), the pipeline registry, the egress contract |

## Build order

ADR agentic-017's slices keep their numbers. Step 0 is this record; the rest follow the study's
order, and each lands alone.

| Step | Content | Slice |
|---|---|---|
| 0 | This ADR, validated | — |
| 1 | Contract hygiene, no behaviour change: the egress field, traits, `kernel_contracts` extraction, `noagent` to `measurement/` | new |
| 2 | Run-store provisioning | #2405 |
| 3 | BM25 view creation to dataprep (already merged, #2404) | done |
| 4 | Store-backed admission lane and the 2-replica posture | #2406 |
| 5 | okf-server availability, then the batched identity endpoint (#2412, on `main`) | — |
| 6 | Identity at ingress and bimodal scope | #2407 |
| 7 | Pause, audit and usage in the store; `resumed_from` | #2408, #2409, #2410 |
| 8 | `pii-service` pillar wiring | new |
| 9 | retrieval-service skeleton, then the corpus split (the agent's adapters and the interim fence are deleted) | #2411, **re-targeted to the new service** |
| 10 | Pipeline registry, the non-RAG pilot pack | new |
| 11 | ANN recall measurement, then the flip | new |
| 12 | Testing Lab answers through the agent run API; then the legacy retirement | new, R4 |

## Operator rulings needed

| # | Question | Recommendation |
|---|---|---|
| R1 | **Scale posture (T11).** Replicas fixed at 2, HPA deferred — or build the HPA prerequisites now? | Fixed at 2 now: a slot-bounded service behind a fixed GPU ceiling gains no capacity from pods. Build the three prerequisites when the model pool scales out. |
| R2 | **Run-event trace (ADR agentic-017 D6).** The study drops the agent-side event-log collection: the BFF already persists the run record (`query-service.js:1277-1341`). | Keep D6's guarantee (a trace survives a lost relay), change its medium: structured run events tagged `run_id` into VictoriaLogs, which is always on. No new collection. |
| R3 | **Legacy retirement timing (T6).** Now, or after the A/B/C benchmark verdict? | After the RAGAS sidecar is repointed to the agent run API (step 12): it is the last live consumer. |
| R4 | **Government scope default (T13).** `OKF_SCOPE_MODE` ships `closed` for a government profile? | Yes: closed by default, `open` an explicit opt-in, a launch-gate test that a scopeless caller sees nothing. |
| R5 | **Serving runtime (T14).** Make `AGENT_RUNTIME_ID` required, or flip the code default to `deep-agents`? | Required: an unset value refuses at assembly, the same fail-closed shape as the budget knobs. |
| R6 | **pydantic-ai driver.** Keep it in-tree as a measurement candidate? | Keep the driver, publish no image: it is what keeps the harness swappable (ADR agentic-004). |
| R7 | **Inbound PII (T9).** Accepted risk, or a fail-soft scan on web results? | Accepted risk now, recorded; revisit with the first pack that stores third-party content. |
| R8 | **Tenant claim.** `azp`, a custom attribute, or the realm name — resolved at the gateway or at the BFF? | Undecided; must be settled before per-tenant slot partitioning. |

## Ratchets

- `tests/test_architecture.py`: the kernel imports no pack; a pack imports kernel ports only.
- The catalog loader and the chart render refuse an entry whose egress class its source did not
  declare, and a second traits declaration (a planted violation for each).
- retrieval-service carries its own architecture test; the agent's stops listing a corpus
  adapter.
- The parity manifest moves to retrieval-service and keeps its three gates.
- Every gate is proven red on the exact broken variant it guards before it is trusted green.

## Alternatives rejected

- **Extending the OPEA retriever** (`comps` vendored, `OpeaComponent`, the OPEA protocol on
  `:7000`): contradicts the no-legacy-revival ruling. The study's intermediate design took this
  path and rejected the operator's ruling in its own rejected list; the PII/egress audit caught
  it and the final revision reversed it.
- **A retrieval service as a model-facing tool**: a service is a dependency behind a tool.
- **MCP for the internal data plane**: serialisation and a hop for no benefit on the hot path.
  MCP stays the door for external systems that own a process or a domain.
- **One microservice per capability**: a service exists when it owns data or scales differently.
- **Runtime plugin loading**: composition is deployment-time and fail-closed.
- **An HPA on the agent today**: three chart prerequisites are missing, and pods add no slot.

## NOT settled

The ANN recall delta and its SLO owner; the okf-server authorization-QPS ceiling under fleet
scale; the ArangoDB single-to-cluster cutover; the audit retention numbers (90 days pending a
regulation-grade export decision) and whether `pii-service` needs consumer priority classes; a
capability-neutral scope grammar (`okf:{tenant}:{repo}:{read|admin}` is OKF vocabulary); pause
TTL and re-arm for multi-day workflow packs; packs in one image versus one image per pack; a
structured run input and file attachments; who computes the query embedding after the split;
translation for small or offline deployments; a service credential for `pii-service` and
searxng, which are protected by `NetworkPolicy` only today.

## Consequences

- A new capability costs a pack and one host row; the kernel stops learning domains.
- One retrieval implementation, one knob surface, one credential holder. The parity manifest's
  agent half is retired at the corpus split.
- agent-service shrinks by its corpus adapters and grows by its run store.
- One more service to operate (retrieval-service) and one more migrate Job.
- ADR agentic-017's slice #2411 changes target; #2405–#2410 are unaffected except #2409's
  event-log half, which follows R2.
