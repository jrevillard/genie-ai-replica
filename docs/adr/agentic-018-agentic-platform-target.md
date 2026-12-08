# ADR agentic-018: The agentic platform target — a general kernel, capability packs, and a retrieval service

- **Status**: Proposed (2026-12-08). Record of an operator-commissioned target-architecture
  study, then reviewed through four independent lenses; code-anchored on the prd tip
  `f1170eea2`. The operator's rulings given during the study are held as constraints. Nine
  decisions stay the operator's (*Operator rulings needed*); a tenth, R6, is ruled under that
  table. Nothing here is enforced until its slices land.
- **Date**: 2026-12-08
- **Decision owners**: GENIE.AI engineering (unchanged from ADR agentic-017)
- **Binds**: ADR agentic-004 (the runtime port), agentic-005 (tool sources and the catalog),
  agentic-006 (pipelines and pause as a run outcome), agentic-009 (the core knows nothing of the
  outside), agentic-012 (the skill layer), agentic-015 (pause data ownership), agentic-017 (data
  ownership and scaling).
- **Amends** — the first three pending the ruling named beside them, the last already ruled:
  - ADR agentic-005 — the catalog entry's two-value `egress` (T7, R10) and its field set, which
    gains `text_fields` (T4). T4 also records a value the code already carries and 005's text
    does not name: the third `kind`, `scratch` (#2316).
  - ADR agentic-017 **D2** and **D6**: the run-event trace leaves the store (T10, R2).
  - ADR agentic-017 **D4**: the audit row stores the arguments' hash and size, not the
    arguments (T9, R9).
  - ADR agentic-017 **D11** and **D12**: the service corpus reads move behind is the new in-house
    retrieval-service, which also settles D11's deferred embedding question (T5 — the operator's
    ruling of 2026-12-08).
  - **Not amended**: ADR agentic-017 **D7** and **D8**. T11 sits inside what D8 supports and is
    blocked on D7's slice (#2406).

*Paths: `agent/`, `capabilities/`, `tests/` and the bare host modules (`app.py`, `assembly.py`,
`lane.py`, `tool_catalog.py`) are relative to `components/agent-service/`; `values.yaml`,
`templates/` and `agent-service.yaml` (`templates/services/`) to `charts/genieai-umbrella/`;
`query-service.js` is the BFF's
`components/gov-chat-backend/services/query-service.js`.*

## Context

ADR agentic-017 repaired the ownership of the agentic tier. It did not answer what the tier IS.
Two findings after its merge opened the question:

1. **agent-service carries a second copy of the retrieval stack.** Its adapters run the dense
   and BM25 legs, the fusion, the TEI rerank call and the selection policy, and read the corpus
   credential themselves (`capabilities/adapters/{arango_retrieval,tei_reranking,
   tei_embedding,query_instruction,chunks}.py`). The same behaviour exists in
   `genie-ai-overlay/retriever`. Two owners for one behaviour is the violation ADR agentic-017
   was written against, and the parity manifest (#2403) is a ratchet over the duplication, not
   its cure.
2. **The kernel is corpus-shaped.** The extraction both the ledger and the taint scan share
   (`retrieved_texts`, `agent/verification.py:360-386`) is keyed to three tool names. The
   corpus-shaped error type (`capabilities/retrieval.py:23`), the default prompt's search-first
   mandate (`agent/prompt.py:38`) and the citation-keyed judge all assume RAG. The operator's
   direction: agentic RAG is ONE use case of a platform that will offer many more capabilities.

The operator's rulings during the study, held as constraints:

- **No legacy revival.** The target depends on none of the `genie-ai-overlay` OPEA wrappers
  (retriever, reranker, embedding, chatqna, the `legacy-query` tier #2359 turned off). TEI and
  vLLM are vendor model servers, not legacy.
- **Tools stay in agent-service.** `search_knowledge` is the model-facing tool surface plus
  authorization. A retrieval SERVICE is a dependency behind a tool and is never itself a tool.
- **Retrieval moves to a NEW in-house hexagonal service.**
- **`pii-service` is one shared pillar** (OKF ingestion and the agent's web search today).

Nothing is in production: the build order is a reorder, not a migration.

## Principles

P1–P5 of ADR agentic-017 carry over unchanged (one owner per datum; authorization at the point
of use on an unforgeable credential; one configuration surface per behaviour; scaling
first-class; the bimodal corpus authorization). Three are added:

- **P6 — A capability is a pack, never a kernel edit.** The kernel owns the run; a capability
  owns a tool family. A new capability plugs in through declared seams and changes no kernel
  module.
- **P7 — Egress is declared, never assumed.** A tool that sends data outside the cluster states
  which class of egress it performs and how it is redacted. The loader refuses an entry whose
  class its source did not declare.
- **P8 — A rule lands with the gate that proves it.** A stated rule with no test behind it is
  not a rule of the platform.

## Operator rulings needed

| # | Question | Settles | Recommendation |
|---|---|---|---|
| R1 | **Scale posture.** Replicas fixed at 2 with a PodDisruptionBudget, HPA deferred — or build the HPA prerequisites now? | T11 | Fixed at 2 now: a slot-bounded service behind a fixed GPU ceiling gains no capacity from pods. Build the prerequisites when the model pool scales out. |
| R2 | **Run-event trace (ADR agentic-017 D6).** Keep the store-backed collection D6 specifies, or carry the trace as `run_id`-tagged structured logs? | T10, D2, D6 | Logs. The agent emits no run event to the log sink today, so this is new emission with a gate, not a saving. The BFF's run record is a best-effort read model of five scalars (`query-service.js:1277-1345`), not an event log: it cannot carry D6's guarantee alone. Trade-off: retention becomes the log sink's (`observability.logs.retentionPeriod`, 30 days by default) and delivery is best-effort. |
| R3 | **Legacy retirement timing (T6).** When does the `legacy-query` family go? | T6 | After the Testing Lab answers through the agent run API (step 12) and the A/B/C benchmark verdict is recorded. Retiring removes the `AGENT_ENABLED=0` rollback path — that is the decision. |
| R4 | **Government scope default.** Does a government profile ship `OKF_SCOPE_MODE=closed`? | T18 | Yes. It reverses a recorded product decision (default open, 2026-10-16), so it must be a ruling, not a default flip. |
| R5 | **Runtime selection.** Make `AGENT_RUNTIME_ID` required, or rely on the code default? | T14 | Required: an unset value refuses at assembly, the same fail-closed shape as the budget knobs. |
| R7 | **Inbound PII.** Accepted risk, or a fail-soft scan on web results? | T9 | Accepted risk now, recorded; revisit with the first pack that stores third-party content. |
| R8 | **Tenant claim.** `azp`, a custom attribute, or the realm name — resolved at the gateway or at the BFF? | T12 | Undecided; must be settled before per-tenant slot partitioning. |
| R9 | **Audit content.** Does the tool-call audit store the arguments, or their hash and size? | T9, D4 | Hash and size for every call. An approval-gated write references its encrypted pause record. Trade-off: once that record has expired, a disputed write is provable but no longer readable. With R2 accepted, the audit's retention is its own figure — D4's "retention follows D6" no longer names one. |
| R10 | **Egress contract.** Does `egress` become required with a third class, `external`? | T7, ADR agentic-005 | Yes. An undeclared external egress must be unservable, not silently unredacted. |

**Ruled during the review — R6: the pydantic-ai image keeps being published** (operator,
2026-12-08). CI continues to promote all three variants; no lane changes.

## Decisions

### The kernel and the extension contract

**T1 — agent-service stays one microservice and becomes the general kernel.** It owns the
governed run end to end — the surface the *Keeps* column below lists. There is no "platform
service" beside it. The composition root is host, not kernel: `app`, `assembly`,
`tool_catalog`, `lane`, `tracing`, `repo_layout` and `skills_catalog` are declared `host` by the
architecture test (`tests/test_architecture.py:80`), and that is the only part a new capability
may edit.

**T2 — One door for every tool.** A static, deployment-owned catalog
(`configs/agent/tool-catalog.json`), a `ToolRegistry`, and a `ToolDispatcher` as the single
audited execution path (budget checks, started/finished events, the taint scan, the ledger, the
approval interception). A `ToolSource` binds definitions and executors per capability.
Composition is deployment-time and fail-closed: there is no runtime plugin loading. The catalog
ships twice, in the file above and in the chart's assets copy
(`charts/genieai-assets/files/agent-tool-catalog.json`), held byte-identical by a CI gate
(`.gitlab-ci.yml:5593`). A pack ships its entries in that file. The one exception is the
opt-in web-search sub-tier, whose entry the chart template adds when the sub-tier is on
(`agent-service.yaml:142-146`).

**T3 — The extension contract.** A new non-RAG capability ships as a pack: (a) a port for each
new external system, (b) the pack's adapters, (c) a `ToolSource`, (d) catalog entries declaring
egress and, optionally, a pipeline row in a host-declared registry and `SKILL.md` directories.
The pack imports the kernel only through `kernel_contracts` — the types a tool source exchanges
with the kernel (`ToolDefinition`, `ToolExecutor`, `ToolSource`, the refusal types), moved into
one module. The single edit outside the pack is a `DeclaredSource` row in `app.py`. Two of the
three host sets the loader receives are hardcoded today (`server_scoped_sources`,
`approval_capable_sources`; the third is already derived from a row flag — `app.py:308-324`).
All three become declarations each source carries. They are read from the source class, not
only from the row: the MCP row is built after the loader's verdict (`app.py:333-339`), so its
flags cannot reach the loader through the row. The rule is enforced by extending the existing
`pytestarch` ratchet (`tests/test_architecture.py`): a kernel module imports no pack; a pack
imports kernel ports only. The acceptance gate is a non-RAG pilot pack with zero kernel-module
diffs.

**T4 — The tool contract changes only where a reader exists.** `kind` keeps its three values
(`retrieval`, `fact`, `scratch`, `agent/registry.py:88`), its one reader (the settled-fact
classifier) and its single declaration site: a static tool's kind is its `ToolDefinition`'s, a
discovered tool's is the catalog entry's (`tool_catalog.py:367-371`, chart
`agent-service.yaml:157-165`). What changes: `text_fields` on a definition — on the catalog
entry for a discovered tool — names where a result's scannable text lives. It replaces the
name-keyed `retrieved_texts`, and both of its readers move together: the ledger's citation
candidates and the taint scan. A tool that declares text and yields none is a recorded finding,
never a silent pass. Traits replace `kind` only when a pack needs a combination the three
values cannot express. *(This reverses the study's traits axis: three of its four traits had no
reader.)*

### The retrieval service and the legacy lane

**T5 — Retrieval is a new in-house service.** `components/retrieval-service/` (FastAPI `:7010`),
a hexagon of its own: host (routes and adapter assembly), core (a pure `RetrievalPolicy`),
ports (`CorpusReader`, `IdentityResolver`, `EmbeddingSource`, `RerankingSource`), adapters
(Arango corpus reader, okf-server batched identity client, TEI embedding and reranker). It owns
the dense and BM25 legs, the fusion, the query embedding, the TEI rerank call, the selection
policy, the `RETRIEVER_*` / `RERANKING_*` knob family and the vector-index decision. It carries
**no `comps`, no `OpeaComponent`, no OPEA protocol**. The retrieval logic is PORTED out of
`genie-ai-overlay/retriever/genieai_retriever_arangodb.py`; it cannot move as a file because it
imports `comps` at module level (`:21-22`). Both existing copies are then deleted. The contract
is a versioned `POST /v1/retrieve` and `POST /v1/read`. The agent keeps a thin HTTP client
behind the unchanged `DocumentCapabilityPort`. Its identity adapter calls the batched endpoint
ADR agentic-017 D12 asked for, delivered on `main` by #2412
(`POST /api/okf/concepts/resolve-repos`).

Authorization keeps ADR agentic-017's two credential classes (D9, D12). The agent derives the
caller's scope once per run, applies the per-row fence, and passes the allowed repositories as a
filter. retrieval-service holds a deployment service credential, never a caller token, and
treats the filter as a ceiling: it may narrow, never widen. There is no per-retrieve
re-derivation. It computes the query embedding, which settles the question D11 left to the
slice. The parity manifest becomes retrieval-service's manifest once the agent stops reading
that knob family.

**T6 — No legacy revival (ruling R3).** The `legacy-query` family is retired as a whole: the
compose profile (ten services, behind two switches — the profile and `DEPLOY_LEGACY_QUERY=1`)
and, in the chart, the whole `opea.legacyQuery` gate with its split-posture scan and standalone
render. Its component list is a gate derivation (`values.yaml:1412-1424`): a node removed from
it follows `opea.enabled` and renders in the default posture, so entries are never deleted one
by one. The same step removes the okf-server and `NetworkPolicy` rows that name chatqna, the
ansible row, the config-parity allowlist row and the config-validator pin of the chatqna
default. Live consumers today: okf-server's RAGAS suite in serve mode (`OKF_RAGAS_SERVE_URL`,
an okf-server env row), the BFF's legacy relay when the agent tier is off, and the rag-benchmarks
harness with the CI legacy-posture renders. The legacy retriever's migration onto the identity
endpoint — the other half of #2412, on `main` — serves that lane until the retirement and is not
carried into retrieval-service.

### Egress and PII

**T7 — Egress is a required, three-class declaration (ruling R10).** `egress` on a catalog
entry takes `internal`, `open_web` or `external` (a third-party API) and has no default. A
source declares the classes it implements; for `external` it also names its redaction path — the
same pii-service scan of the outbound payload, fail-closed. The loader refuses every entry whose
class its source did not declare. No source declares `external` today and none is built for one:
the class is a refused name until the first pack needs it (T17). The catalog document version
moves from 1 to 2 with this change.

**T8 — `pii-service` is a transversal pillar.** It is owned by itself and enabled by the OR of
its consumers — OKF ingestion and the agent's open-web egress today; a source that declares
`external` egress joins them. `PII_SERVICE_ENABLED` is the deployment flag. The OR is derived in
two places, the ansible render (`deploy/ansible/templates/env.j2:644`) and the chart gate
(`templates/opea/pii-service.yaml:8`); both already carry the two live consumers, so no wiring
changes until a source declares `external`. A raw compose deployment sets the flag itself: the
compose line (`docker-compose.yaml:1417`) is a default chain whose fallback is `OKF_ENABLED`,
not an OR, and it stays as it is.

**T9 — Every PII sink is named, and each one has a rule.**

| Sink | Today | Rule |
|---|---|---|
| Tool-call audit (ADR agentic-017 D4; ruling R9) | Not built as a stored record. D4 as filed stores the arguments in canonical dispatch form. | Persists the canonical-arguments **hash plus byte size** for every call. An approval-gated write references its encrypted pause record instead of repeating the arguments. No scan runs on the audit path: `pii-service` is not on the tool-call path and nothing is refused. |
| Pause state | The pending call's arguments ride the signed continuation — plain JSON with an HMAC (`agent/continuation.py:31-32`) — which the BFF relays and persists (`query-service.js:1365`). Signed, not encrypted. | The agent store keeps them because it must execute them: the display summary redacted where feasible, the continuation encrypted at rest, a TTL of the pause lifetime plus a bounded grace, erasure with the run record. |
| `queries.metadata.source_documents` (BFF) | Retrieved passage text, verbatim. | BFF-owned; its retention and erasure follow the conversation's. Not an agent sink. |
| Memory | The item's `text` is stored verbatim (`capabilities/adapters/memory.py:117`) under the TTL and the per-scope cap. No erasure operation exists. | Stored verbatim, with no scan. The erasure operations land with the memory's own database (ADR agentic-017 D14). |
| Span attributes | Ids, names, counts and outcomes only (`agent/dispatcher.py:126-132`, `agent/loop.py:121-127`). No gate. | Stays so, as a kernel rule: never tool arguments, tool results, query text or answer text. |
| Inbound tool results | No inbound scan. Third-party PII in a scraped page may reach the model and the answer. | Recorded as an accepted risk (ruling R7). |

### Run store, capacity, identity and authority

**T10 — The run store follows ADR agentic-017.** Dedicated Arango database and least-privilege
user, provisioned by a migrate hook Job in the `templates/migrate/` tier; run record, usage
ledger, pause state with atomic single-use, insert-only tool audit, lane leases. The agent fails
fast on a missing store. The run-event log is **not** in the store if R2 is accepted as
recommended.

**T11 — Capacity is a slot count, and the slots are sized from the model pool (ruling R1).**
The lane is the global bound (ADR agentic-017 D7). `agent.laneSlots ≈ model capacity ÷ per-run
model-call rate`, measured on the venue. Replicas are fixed at 2 with a PodDisruptionBudget so
a pod loss or a rolling update costs no capacity. This is blocked on D7's slice (#2406): the
chart still refuses any other value (`agent-service.yaml:73-74`) while the lane is a flock pool
in the container. The PDB is new chart work — the existing generator covers only
`.Values.services.*` (`templates/services/pdb-bundler.yaml:23`) — with a render gate asserting
it. HPA is deferred behind four prerequisites, none of which exists: a `/metrics` endpoint (the
agent exposes `/health`, `/ready` and `/v1/runs` only), a `serviceScrapeSelector` on VMSingle
(`templates/observability/vmsingle.yaml:40-48`), a `VMServiceScrape` for the agent, and the
scrape-ingress `NetworkPolicy` row.

**T12 — Identity at ingress is the caller's own bearer (ruling R8).** JWKS validation of
signature, issuer, expiry and audience; `iss#sub` is the identity. The body's authorization
fields become `requested_*`, a ceiling the derived scope intersects (ADR agentic-017 D9). The
scope is derived once per run by D9's bimodal rule: OKF mode through okf-server's resolver with
the caller's bearer, fail-closed; legacy mode from the deployment-declared graph set. The tenant
claim's source of truth is unsettled.

**T13 — okf-server stays the single authorization authority.** It becomes highly available
before it joins the admission critical path (ingest worker split behind a lease, replicas ≥ 2,
a PodDisruptionBudget, a measured authorization-QPS SLO). The scope is derived once per run,
so it is not a per-tool-call dependency.

**T18 — A government profile ships closed (ruling R4).** `OKF_SCOPE_MODE` defaults to `open`
today — a recorded product decision (`components/okf-server/services/scope-authz-service.js:19`).
A government profile would ship `closed`, with `open` an explicit opt-in and a launch-gate test
that a scopeless caller sees nothing. This reverses that decision and is the operator's to make.

### Runtime, privilege, and what not to build

**T14 — The deployment serves `deep-agents` (ruling R5).** The deploy repository's overlay
sets `AGENT_RUNTIME_ID=deep-agents` (`overlays/jrevillard-forge/dev/values.yaml:338`) and the
deep-agents image suffix; the venue runs it. That evidence is outside this repository. Inside
it: neither compose nor the chart carries an `AGENT_RUNTIME_ID` row, `agent.imageTagSuffix`
defaults to the base image (`values.yaml:1297`), CI promotes three variants (base, pydantic-ai,
deep-agents) and keeps doing so (R6, ruled), and an unset value serves the base loop on any image
(`agent/runtimes/__init__.py:165-167`). Serving deep-agents therefore takes two knobs together:
the base image asked for it refuses at the factory (`:80-87`), and its image without the row
serves the base loop. The code default `custom-minimal-loop` (`:67`) is the stale artefact: the
loop's docstring calls it a probe candidate, not a production commitment (`agent/loop.py:6`).
*(This reverses the study's "the serving runtime is custom-minimal-loop; deep-agents leaves the
serving tier".)*

**T15 — Least privilege reaches every service, and no service creates schema at runtime.**
Per-service Arango users (dataprep read-write on the corpus database, retrieval-service
read-only, okf-server, the agent, the BFF and document-repository their own). Each family's DDL
moves to its owner's migration tier, okf-server's `ensureCollections`
(`components/okf-server/db/collections.js:141`) included. dataprep remains the vector index's
creator. The agent's corpus grant is revoked at the corpus split, after its lazy
`<GRAPH>_BM25_VIEW` creation (`capabilities/adapters/arango_retrieval.py:326`) is deleted — D13's ordering, carried.

**T16 — The approximate-search flip is gated on a measurement.** The dense leg's recall delta
against the exact scan is measured on the eval harness; dataprep creates the index;
`USE_APPROX_SEARCH` and `NUM_CENTROIDS` are un-waived in the manifest only when the delta is
accepted.

**T17 — Nothing is built for a consumer that does not exist.** No artifact channel, no pack
SDK, no tenant fields on ACL labels until the pilot pack needs them. Memory keeps its own
database at the first deployment that enables it (ADR agentic-017 D14). The `noagent` pipeline
has no serving caller and moves to `measurement/` — after what the kernel imports from it today
moves first: the configuration helpers and the lane port (`Lane`, `LaneBusyError`) at
`app.py:66-67`, `lane.py:40-41`, `assembly.py:35` and `agent/orchestrator.py:54-55`. `noagent`
is a declared core package (`tests/test_architecture.py:87`), so the layout changes with the move,
and the benchmark's config-A arm keeps running from `measurement/`.

## What agent-service keeps, loses, gains

| Keeps (kernel) | Loses | Gains |
|---|---|---|
| orchestrator, runtime port and driver, pipelines framework, budget, cancellation, SEAM vocabulary, registry, dispatcher, verification framework | every corpus read (behind the retrieval client) | the run store and its migrate Job |
| the `ToolSource` port, catalog consumption, `DeclaredSource` composition | the raw `okf_concepts_meta` join and the corpus credential (`ARANGO_USERNAME=root`) | the store-backed admission lane, 2 replicas and a PDB |
| skills, delegation, run filesystem, memory port, preparation | the `RETRIEVER_*` / `RERANKING_*` family and its TEI clients | bearer-validated ingress with audience; tenant validation once R8 is settled |
| model port and its adapters, the MCP adapter, `env_config` | the flock pool and the single-replica contract | the retrieval-service client, the batched OKF identity client |
| the measurement surfaces | the name-keyed text extraction, the corpus-shaped error type and default prompt | `kernel_contracts` (the stable pack seam), the pipeline registry, the egress contract |

## Build order

The filed issues keep their numbers (#2405–#2412); this record's step numbers are its own.
ADR agentic-017's slices 1, 1b, 3, 4 and 12 are merged (#2401, #2402, #2403, #2404,
#2378/#2380/#2389) and are not in this table. Each step lands alone except where a dependency
is named.

| Step | Content | Slice |
|---|---|---|
| 0 | This ADR, validated | — |
| 1a | Refactor, no behaviour change: the noagent configuration helpers and the lane port into the kernel; the noagent pipeline to `measurement/` | new |
| 1b | Contract change: `egress` required and three-class, `text_fields`, catalog version 2; the loader and chart refusals; the source-to-egress table with its sync gate. No shipped entry omits `egress`, so the new refusal bites only a future entry. | new |
| 2 | Run-store provisioning (017 slice 5) | #2405 |
| 3 | BM25 view creation in dataprep — merged (017 slice 4) | #2404, done |
| 4 | Store-backed admission lane, then the 2-replica posture, which lifts the chart refusal (017 slice 6) | #2406 |
| 5 | okf-server availability; the batched identity endpoint is merged on `main` (!1314) and needs a prd sync to reach this branch (017 slice 11's dependency) | #2412, done |
| 6 | Identity at ingress and bimodal scope (017 slice 7) | #2407 |
| 7 | Pause in the store (#2408); audit, single-writer usage and the run-event trace per R2 (#2409); `resumed_from` and the interim per-repo fence (#2410) — 017 slices 8, 9, 10 | #2408, #2409, #2410 |
| 8 | retrieval-service skeleton, then the corpus split (017 slice 11). Needs 5 and 6. Deletes the agent's corpus adapters, its lazy view creation and the interim fence. | #2411, **re-targeted** |
| 9 | Least privilege for every service | new |
| 10 | `kernel_contracts`, the pipeline registry, the non-RAG pilot pack. The kernel/pack ratchet lands here. | new |
| 11 | ANN recall measurement, then the flip | new |
| 12 | Testing Lab answers through the agent run API; then the legacy retirement per R3. Needs 10. | new |

## Ratchets

Each gate is proven red on the exact broken variant it guards before it is trusted green.

- **Architecture test.** The kernel/pack rule lands with the pilot pack: `tests/test_architecture.py`
  has no pack layer today (`leaf_adapters` and `capability` are scalars), so its layout type
  changes shape, with a planted violation.
- **Catalog.** The loader and the chart refuse an entry whose egress class its source did not
  declare (planted violation). The chart carries no source capability today, so the
  source-to-egress table reaches it through a named artifact with a sync gate against
  `agent/sources.py` — the shape of the gate that keeps the two catalog copies identical.
- **Text extraction.** A tool that declares scannable text and yields none is a recorded
  finding (planted violation).
- **Span attributes.** A kernel text rule over `agent/dispatcher.py`, `agent/loop.py` and
  `tracing.py`, the shape of the architecture test's existing text rules, with a planted
  violation.
- **Run events.** If R2 is accepted: a run event emitted without its `run_id` tag fails the
  test that drives it.
- **Parity gates.** Gates (a), (b) and (c) are re-pointed at retrieval-service — its env
  surface, its compose block, its rendered Deployment — and the manifest's consumer vocabulary
  gains the service. A gate that reads nothing is removed, never kept vacuous.
- **Render.** The agent and okf-server PodDisruptionBudgets are present in the rendered chart;
  `AGENT_RUNTIME_ID` is set if R5 is accepted.
- **Retrieval.** retrieval-service carries its own architecture test; the agent's
  `capabilities.adapters` loses its corpus modules (`assembly` and `app` stay listed as its
  importers, `tests/test_architecture.py:217`).

## Alternatives rejected

| Alternative | Why rejected |
|---|---|
| Extending the OPEA retriever (`comps`, `OpeaComponent`, the OPEA protocol) | Contradicts the no-legacy-revival ruling. The study's intermediate design took this path; its final audit reversed it. |
| A traits axis replacing `kind` now | Three of four traits had no reader (T4). |
| Scanning audit arguments through `pii-service` | Puts a sidecar with no service credential and unmeasured QPS on the write path, for a record that needs integrity, not content (T9). |
| A retrieval service as a model-facing tool | A service is a dependency behind a tool. |
| MCP for the internal data plane | Serialisation and a hop for no benefit on the hot path. MCP stays the door for external systems that own a process or a domain. |
| One microservice per capability | A service exists when it owns data or scales differently. |
| Runtime plugin loading | Composition is deployment-time and fail-closed. |
| An HPA on the agent today | Deferred behind T11's four prerequisites. |
| Stopping the pydantic-ai image's publication | Ruled against by the operator (2026-12-08, R6): the three variants keep being published. |

## NOT settled

- The ANN recall delta and its SLO owner.
- The okf-server authorization-QPS ceiling under fleet scale.
- The ArangoDB single-to-cluster cutover, and the contention threshold for a separate run-store
  instance.
- The audit retention figures (90 days pending) and whether the audit needs a regulation-grade
  export.
- Whether `pii-service` needs consumer priority classes once OKF imports and web egress contend
  for its worker pool.
- A capability-neutral scope grammar: `okf:{tenant}:{repo}:{read|admin}` is OKF vocabulary.
- Pause TTL and re-arm for multi-day workflow packs.
- Packs in one image versus one image per pack.
- A structured run input and file attachments for the agent lane.
- Translation for small or offline deployments.
- Caller authentication on the internal data plane — retrieval-service, `pii-service`, searxng
  — which `NetworkPolicy` protects only today.

## Consequences

- A new capability costs a pack and one host row; the kernel stops learning domains.
- One retrieval implementation, one knob surface, one credential holder.
- agent-service shrinks by its corpus adapters and grows by its run store.
- One more service to operate (retrieval-service) and one more migrate Job.
- ADR agentic-017's slice #2411 changes target; #2409's event-log half follows R2 and its audit
  half follows R9.
