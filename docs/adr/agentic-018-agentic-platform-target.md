# ADR agentic-018: The agentic platform target — a general kernel, capability packs, and a retrieval service

- **Status**: Proposed (2026-12-08; accepted at merge). Record of an operator-commissioned
  target-architecture study, reviewed through four independent lenses, then deliberated by seven
  reviewers in five rounds; code-anchored on the prd tip `f1170eea2`. The operator's rulings
  given during the study are held as constraints; the operator ratified the nine rulings the
  study left open on 2026-12-08 (*Rulings*) and ruled R6 and R11 the same day. Not enforced
  until the implementation slices land. Revised the same day, before any slice built on it: R2
  states why the trace leaves the store, T10 gives every per-run collection a retention, the
  build order names its goal line, and T12 derives the identity from the authentication alone —
  with no audience check at the ingress.
- **Date**: 2026-12-08
- **Decision owners**: GENIE.AI engineering (unchanged from ADR agentic-017)
- **Binds**: ADR agentic-004 (the runtime port), agentic-005 (tool sources and the catalog),
  agentic-006 (pipelines and pause as a run outcome), agentic-009 (the core knows nothing of the
  outside), agentic-012 (the skill layer), agentic-015 (pause data ownership), agentic-017 (data
  ownership and scaling).
- **Amends** — each by an operator ruling of 2026-12-08, named beside it:
  - ADR agentic-005 — the catalog entry's two-value `egress` (T7, R10) and its field set, which
    gains `text_fields` (T4). T4 also records a value the code already carries and 005's text
    does not name: the third `kind`, `scratch` (#2316).
  - ADR agentic-017 **D2** and **D6**: the run-event trace leaves the store (T10, R2).
  - ADR agentic-017 **D4**: the audit row stores a keyed digest of the arguments, and an
    approval-gated write keeps its arguments encrypted for its row's retention (T9, R9).
  - ADR agentic-017 **D1**, and ADR agentic-015's revised Decision 2: the run body carries no
    identity, so the refusal that compared the asserted `context.user_id` with the token's is
    replaced by the absence of the field (T12 — the operator's ruling of 2026-12-08).
  - ADR agentic-017 **D1**, again: the ingress validates the bearer as the fleet does, without an
    audience check (T12 — the operator's ruling of 2026-12-08).
  - ADR agentic-017 **D11** and **D12**: the service corpus reads move behind is the new in-house
    retrieval-service, which also settles D11's deferred embedding question (T5 — the operator's
    ruling of 2026-12-08).
  - **Not amended**: ADR agentic-017 **D7** and **D8**. T11 sits inside what D8 supports and sat
    blocked on D7's slice (#2406, landed).

*Paths: `agent/`, `capabilities/`, `tests/` and the bare host modules (`app.py`, `assembly.py`,
`lane.py`, `tool_catalog.py`) are relative to `components/agent-service/`; `values.yaml`,
`templates/` and `agent-service.yaml` (`templates/services/`) to `charts/genieai-umbrella/`;
`query-service.js` is the BFF's
`components/gov-chat-backend/services/query-service.js`.*

## Context

ADR agentic-017 repaired the ownership of the agentic tier. It did not answer what the tier IS.
Two findings after its merge opened the question:

1. **agent-service carried a second copy of the retrieval stack.** Its adapters ran the dense
   and BM25 legs, the fusion, the TEI rerank call and the selection policy, and read the corpus
   credential themselves (`capabilities/adapters/{arango_retrieval,tei_reranking,
   tei_embedding,query_instruction,chunks}.py`). The same behaviour exists in
   `genie-ai-overlay/retriever`, still serving until the retirement (R3). Two owners for one
   behaviour is the violation ADR agentic-017 was written against, and the parity manifest
   (#2403) is a ratchet over the duplication, not its cure. **Landed (the corpus split,
   #2464) —** the agent's copy is deleted; the behaviour is retrieval-service's now (T5).
2. **The kernel is corpus-shaped.** The extraction both the ledger and the taint scan share
   (`retrieved_texts`, `agent/verification.py`) is keyed to three tool names. The
   corpus-shaped error type (`RerankerInputTooLongError`, `capabilities/retrieval.py`), the default prompt's search-first
   mandate (`PRODUCTION_SYSTEM_PROMPT`, `agent/prompt.py`) and the citation-keyed judge all assume RAG. The operator's
   direction: agentic RAG is ONE use case of a platform that will offer many more capabilities.

The operator's rulings during the study, held as constraints:

- **No legacy revival.** The target depends on none of the `genie-ai-overlay` OPEA wrappers
  (retriever, reranker, embedding, chatqna, the `legacy-query` tier #2359 turned off). TEI and
  vLLM are vendor model servers, not legacy.
- **Tools stay in agent-service.** `search_knowledge` is the model-facing tool surface plus
  authorization. A retrieval SERVICE is a dependency behind a tool and is never itself a tool.
- **Retrieval moves to a NEW in-house hexagonal service.**
- **`pii-service` is one shared pillar** (OKF ingestion and the agent's web search today).

The agent tier has no deployment of record. The legacy family has one: `release/el-salvador`
(tip `3277ae396`, 2026-11-26) carries no `components/agent-service`, no `AGENT_ENABLED` row and
no `legacy-query` profile, so `chatqna` is its only answering leg. For that line the build order
is a migration, and R3 says what has to be true first.

## Principles

P1–P5 of ADR agentic-017 carry over unchanged (one owner per datum; authorization at the point
of use on an unforgeable credential; one configuration surface per behaviour; scaling
first-class; the bimodal corpus authorization). Four are added:

- **P6 — A capability is a pack, never a kernel edit.** The kernel owns the run; a capability
  owns a tool family. A new capability plugs in through declared seams and changes no kernel
  module.
- **P7 — Egress is declared, never assumed.** A tool that sends data outside the cluster states
  which class of egress it performs and how it is redacted. The loader refuses an entry whose
  class its source did not declare.
- **P8 — A rule lands with the gate that proves it.** A stated rule with no test behind it is
  not a rule of the platform.
- **P9 — Identity is derived from the authentication, never carried in a body.** No request
  body asserts who the caller is. A body that tries is refused, not compared (T12 — the
  operator's ruling of 2026-12-08).

## Rulings

The study left nine rulings open. A room of seven reviewers deliberated them on 2026-12-08, in
five rounds and against the tree; each ruling came out with a position every reviewer of it
signed (the security reviewer deliberated R7–R10). Three of the study's own recommendations were
overturned from the code: R4, R8 and R9. The operator ratified the nine on 2026-12-08: the
consensus below is the record's decision. A condition that is an acceptance criterion of a slice
rather than a decision kernel is listed once under *Carried by the slices*.

**R1 — Scale posture** (T11). *Replicas fixed at 2 with a PodDisruptionBudget, HPA deferred — or
build the HPA prerequisites now?*
**Fixed at 2, HPA deferred.** A pod adds no slot behind a fixed GPU ceiling. Two conditions: a
rollout lets the current turn finish, and the PDB gate reads the arithmetic —
`minAvailable == replicas − 1`, not presence.

**R2 — Run-event trace** (T10; ADR agentic-017 D2, D6). *Keep the store-backed collection D6
specifies, or carry the trace as `run_id`-tagged structured logs?*
**Logs.** The trace leaves the store for one reason: it is the only run datum emitted once per
text chunk (`EventKind.TEXT_MESSAGE_CONTENT`, `agent/events.py`), and the store keeps only what is evidence or state — each
bounded per run: one record per run, per model call, per pause or per tool call. The log sink
is where volume is cheap and bounded by retention alone. The agent emits no run event to the
log sink today, so this is new emission, not a saving. Four conditions:

1. The logged event is a closed model — `run_id`, `seq`, `kind`, `call_id`, tool name — and
   never `payload`. The stream frames already carry the tool arguments
   (`ToolDispatcher.dispatch`'s frames, `agent/dispatcher.py`), the raw tool result (the same
   method's ledger record) and the question (`run_started_payload`, `agent/events.py`).
2. "Tagged" means an attribute at the sink: the collector keeps only `message` today
   (the `stamp_log_metadata_from_msg` transform, `configs/otel/otel-collector-config.yaml`).
3. A deployment that serves runs without a log sink is refused at render.
4. The trace is a diagnostic, not evidence: its retention is the log sink's figure, written
   (`observability.logs.retentionPeriod`, 30 days by default). The audit's figure is its own
   (R9).

**R3 — Legacy retirement timing** (T6). *When does the `legacy-query` family go?*
**When the line that answers through it has its own answering leg.** The study's answer missed
two facts: the A/B/C verdict has been recorded since 2026-12-02
(`docs/baselines/s4-exit-checklist.md:47`), and `release/el-salvador` answers through `chatqna`
alone (see *Context*). The family leaves `main` only after step 13 names what answers there,
judged through the UI in that line's languages — the run API's prompt says "Answer in English"
(`PRODUCTION_SYSTEM_PROMPT`, `agent/prompt.py`) and the BFF translates — and each "roll back per §4" trigger of
`docs/rollouts/v08-rollout.md:76-79` has a written answer. The retirement slice lands the render
refusal "agent off, legacy retired": today an agent off with no legacy renders green with no chat
path (the backend's `AGENT_ENABLED` env rows, `templates/services/backend.yaml`). The verdict is re-rendered on the code that stays.

**R4 — Government scope default** (T18). *Does a government profile ship `OKF_SCOPE_MODE=closed`?*
**No — the study's recommendation is overturned.** The default stays `open`. A deployment that
talks to citizens keeps `open` with `acl.restricted`: self-registration is on by default
(`registrationAllowed`, `values.yaml`), a self-registering user has no scope, and under `closed` such a user reads
no OKF repository — while the grant mechanism's secret is empty by default
(`KC_OKF_ACCESS_CLIENT_SECRET` defaults empty, `docker-compose.yaml`). `closed` is an explicit, named choice for an internal deployment
whose users are assigned; its chart key comes with the first such deployment (T17). Never
through the wildcard `okf:*:*:read`, which grants the caller every serving repository
unrestricted (`deriveScopeAuthz`, `components/okf-server/services/scope-authz-service.js`). The gate that proves the default:
under `open`, a scopeless caller sees the public base.

**R5 — Runtime selection** (T14). *Make `AGENT_RUNTIME_ID` required, or rely on the code
default?*
**Required**, on three conditions. One chart value, without a default when the agent is served,
carries the image suffix and the runtime id; the render refuses its absence and a dissonant
pair. **[Amended 2026-12-23, the retirement's Phase 1 (#3127): the chart SHIPS the base runtime
as its default** — `agent.runtime.id` is `custom-minimal-loop`, the loop the base image serves.
The retirement makes the agentic path the default answering path, and a chart whose default
install refuses over the runtime would refuse to install at all — so the default names the
runtime instead. The refusal itself is unchanged: the render still refuses an absent runtime
and a dissonant pair, and the base image's build serves exactly the base loop, so the default
pair AGREES by construction — the silence this decision removed (the image says one thing, the
service another) cannot occur on the default install. A deployment that pulls a VARIANT image
overrides both halves of the pair, as the venues do.] The refusal also lands at startup —
`/ready` fails until the runtime is resolved — because
the assembly is lazy today (`_build_orchestrator` builds off the loop on the first run, `app.py`) and the chart's readiness probe calls `/ready`,
while the liveness and startup probes judge the process (`/health`) — a configuration refusal
must leave the pod unready against the old, working revision, not restart-loop it (the runtime
slice corrected this mechanism sentence: the original draft had all three probes on `/ready`).
And R5 names no runtime: which runtime the platform serves is not
decided here.

**R6 — The pydantic-ai image.** *Ruled by the operator (2026-12-08): the image keeps being
published.* CI continues to promote all three variants; no lane changes.

**R7 — Inbound PII** (T9). *Accepted risk, or a fail-soft scan on web results?*
**Accepted risk, with its review trigger replaced.** The review is due at the first activation
of `AGENT_WEB_SEARCH_ENABLED` or `AGENT_MEMORY_ENABLED` — memory already stores the question
verbatim (`episodic_item_for_run`, `agent/memory.py`) — not at "the first pack that stores third-party content".
The risk is written on the switches that cause it: incoming results are not scanned, the
outbound scan is English-only (`SPACY_MODEL`, `components/pii-service/app.py`), and `url` and `title` stay
in the conversation. No inbound scan runs on the answer's hot path while the sidecar is
English-only.

**R8 — Tenant claim** (T12). *`azp`, a custom attribute, or the realm name — resolved at the
gateway or at the BFF?*
**Decided; the study's "undecided" is withdrawn.** `azp` is out: it names the calling
application. The tenant is read at the agent's ingress, on the bearer the agent validates itself
— never from the gateway or the body, which the caller controls. It is the realm that signed,
the JWKS that validated the token; several issuer aliases of one realm are one partition
(the issuer-alias registrations of `init`, `components/shared/lib/keycloak-auth-service.js`). An attribute comes only by its own
decision, for several tenants of one realm, minted for every user of the realm or for none.
Where a source is declared, a token without tenant is refused, never bucketed. No tenant field
is written before the first partition consumer.

**R9 — Audit content** (T9; ADR agentic-017 D4). *Does the tool-call audit store the arguments,
or their hash and size?*
**Neither — the study's recommendation is replaced.** A bare hash is an enumeration oracle on a
low-entropy argument. The digest is an HMAC under a dedicated key the run store does not hold,
distinct from `AGENT_PAUSE_SECRET`, which whoever holds can forge an approval
(`sign_continuation`, `agent/continuation.py`). An approval-gated write keeps its arguments encrypted under
an audit key, for its row's retention, with who approved and when. The audit's retention is 90
days, with a named reader. The gate: one row per dispatched call, insert-only, proven red on the
reader's side.

**R10 — Egress contract** (T7; ADR agentic-005). *Does `egress` become required with a third
class, `external`?*
**Yes**, on four conditions:

1. "Fail-closed" holds on availability, never on coverage: the scan the redaction path names is
   English-only.
2. An `external` entry names its destination and stays refused until its redaction path covers
   every active locale of the deployment. The locale check lands with the first `external` pack.
3. An MCP server outside the cluster is `external` — its URL is "validated no further" today
   (`build_mcp_server_adapter`, `assembly.py`).
4. The agent has no default `0.0.0.0/0` egress: a named peer or a render refusal.

**R11 — Repository birth posture** (born in the room). *Is a repository born `acl.restricted`?*
**Ruled against by the operator (2026-12-08): a repository is born open, as today.** The room
had proposed the reverse — born restricted, opened by a gesture — because under `open` nothing
proves that a repository born after launch exposes nothing sensitive. That would have reversed
a shipped behaviour (`aclSchema`'s optional `restricted`,
`components/okf-server/validators/repository-validator.js`); the
behaviour stands, and `acl.restricted` stays a decision taken per repository
(the `PUT /:repo_id/access` toggle, `components/okf-server/controllers/access-controller.js`).

## Decisions

### The kernel and the extension contract

**T1 — agent-service stays one microservice and becomes the general kernel.** It owns the
governed run end to end — the surface the *Keeps* column below lists. There is no "platform
service" beside it. The composition root is host, not kernel: `app`, `assembly`,
`tool_catalog`, `lane`, `tracing`, `repo_layout` and `skills_catalog` are declared `host` by the
architecture test (`SERVICE_LAYOUT`, `tests/test_architecture.py`), and that is the only part a new capability
may edit.

**T2 — One door for every tool.** A static, deployment-owned catalog
(`configs/agent/tool-catalog.json`), a `ToolRegistry`, and a `ToolDispatcher` as the single
audited execution path (budget checks, started/finished events, the taint scan, the ledger, the
approval interception). A `ToolSource` binds definitions and executors per capability.
Composition is deployment-time and fail-closed: there is no runtime plugin loading. The catalog
ships twice, in the file above and in the chart's assets copy
(`charts/genieai-assets/files/agent-tool-catalog.json`), held byte-identical by a CI gate
(the `chart:lint` job's catalog-sync check, `.gitlab-ci.yml`). A pack ships its entries in its OWN document beside that file
(`packs/<pack>/catalog.json`, declared with the pack's row), and the loader merges the two under one rule: the deployment's
document is read first and DECIDES a name, so a deployment still switches one pack tool off with `allow: false` in its own
catalog, and the pack's entry never takes the name back. The one exception is the
opt-in web-search sub-tier, whose entry the chart template adds when the sub-tier is on
(the web-search sub-tier section of `agent-service.yaml`).

**T3 — The extension contract.** A new non-RAG capability ships as a pack: (a) a port for each
new external system, (b) the pack's adapters, (c) a `ToolSource`, (d) catalog entries declaring
egress and, optionally, a pipeline row in a host-declared registry and `SKILL.md` directories.
The pack imports the kernel only through `kernel_contracts` — the types a tool source exchanges
with the kernel (`ToolDefinition`, `ToolExecutor`, `ToolSource`, the refusal types), moved into
one module, together with the pipeline vocabulary a pipeline row is declared in (`PipelineSpec`,
`StepSpec`, `StepBudget`, `PauseSpec`). The edits outside the pack are a `DeclaredSource` row in `app.py`, plus a row in
the host's pipeline registry (`pipeline_registry.py`) for a pack that ships a pipeline. Two of the
three host sets the loader receives are hardcoded today (`server_scoped_sources`,
`approval_capable_sources` in `_build_orchestrator`; the third is already read off the source
class — `McpToolSource.egress_classes`, `app.py`).
All three become declarations each source carries. They are read from the source class, not
only from the row: the MCP row is built after the loader's verdict (`_build_orchestrator`, `app.py`), so its
flags cannot reach the loader through the row. The rule is enforced by extending the existing
`pytestarch` ratchet (`tests/test_architecture.py`): a kernel module imports no pack; a pack
imports kernel ports only. The acceptance gate is a non-RAG pilot pack with zero kernel-module
diffs.

**T4 — The tool contract changes only where a reader exists.** `kind` keeps its three values
(`retrieval`, `fact`, `scratch`, `ToolKind`, `agent/registry.py`), its one reader (the settled-fact
classifier) and its single declaration site: a static tool's kind is its `ToolDefinition`'s, a
discovered tool's is the catalog entry's (the loader's kind rules in `_refusal`, `tool_catalog.py`; the
catalog ConfigMap of `agent-service.yaml`). What changes: `text_fields` on a definition — on the catalog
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
imports `comps` at module level. The agent's copy is deleted with the split; the
legacy retriever's copy stays until the retirement (R3), because it still serves the line that
answers through `chatqna`. The contract is a versioned `POST /v1/retrieve` and `POST /v1/read`. The agent keeps a thin HTTP client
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
compose profile (nine services, three of them parked at `replicas: 0`, behind two switches — the
profile and `DEPLOY_LEGACY_QUERY=1`) and, in the chart, the whole `opea.legacyQuery` gate with
its split-posture scan and standalone render. Its component list is a gate derivation
(`opea.legacyQuery.components`, `values.yaml`): a node removed from it follows `opea.enabled` and renders in the
default posture, so entries are never deleted one by one. The same step removes the okf-server
and `NetworkPolicy` rows that name chatqna, the ansible row, the config-parity allowlist row and
the config-validator pin of the chatqna default. Live consumers today: okf-server's RAGAS suite
in serve mode (`OKF_RAGAS_SERVE_URL`, an okf-server env row), the BFF's legacy relay when the
agent tier is off — the only answering leg of `release/el-salvador` — the rag-benchmarks harness
with the CI legacy-posture renders (its config A runs the legacy fixed RAG on chatqna,
`tests/rag-benchmarks/protocol/drivers.py`, the config-A driver), and the rollback triggers of
`docs/rollouts/v08-rollout.md:76-79`. The legacy retriever's migration onto the identity
endpoint — the other half of #2412, on `main` — serves that lane until the retirement and is not
carried into retrieval-service.

### Egress and PII

**T7 — Egress is a required, three-class declaration (ruling R10).** `egress` on a catalog
entry takes `internal`, `open_web` or `external` (a third-party API) and has no default. A
source declares the classes it implements; the loader refuses every entry whose class its source
did not declare. For `external` the entry also names its redaction path and its destination,
and the chart refuses the class outright until the first pack declares it — no source does
today and none is built for one (T17). R10's three limits, stated once:

- "Fail-closed" holds on availability, never on coverage: `pii-service` loads an English model
  only and refuses another language (`SPACY_MODEL`, `components/pii-service/app.py`), so a
  redaction path that names it holds a deployment to one language.
- An MCP server outside the cluster is `external`. Its URL is not validated
  (`build_mcp_server_adapter`, `assembly.py`) and its source declares no redaction path: today a third-party MCP
  server is an undeclared external exit labelled `internal`.
- The agent's NetworkPolicy carries no default `0.0.0.0/0`: a peer inside the cluster is a pod
  selector, a peer outside is a named CIDR (the agent NetworkPolicy's egress rows in
  `agent-service.yaml` are the row to replace;
  `genieai-umbrella.opeaEgressRuleFromNetwork` in `templates/_lib/_opea.tpl` is the named-destination helper), and a row without a
  named peer refuses the render.

The catalog document version moves from 1 to 2 with this change.

**T8 — `pii-service` is a transversal pillar.** It is owned by itself and enabled by the OR of
its consumers — OKF ingestion and the agent's open-web egress today; a source that declares
`external` egress joins them. `PII_SERVICE_ENABLED` is the deployment flag. The OR is derived in
two places, the ansible render (the `PII_SERVICE_ENABLED` line, `deploy/ansible/templates/env.j2`) and the chart gate
(the consumer-union gate, `templates/opea/pii-service.yaml`); both already carry the two live consumers, so no wiring
changes until a source declares `external`. A raw compose deployment sets the flag itself: the
compose line (the `PII_SERVICE_ENABLED` line, `docker-compose.yaml`) is a default chain whose fallback was `OKF_ENABLED`
— the extension contract's delivery (#2458) added the web-search consumer to that chain
(`${PII_SERVICE_ENABLED:-${OKF_ENABLED:-${AGENT_WEB_SEARCH_ENABLED:-0}}}`), so the compose derivation mirrors the chart
gate and the ansible OR. The chain is a priority chain, not a true OR: an operator who pins `OKF_ENABLED=0` while
enabling web search sets the flag explicitly.

**T9 — Every PII sink is named, and each one has a rule.**

| Sink | Today | Rule |
|---|---|---|
| Tool-call audit (ADR agentic-017 D4; ruling R9) | Not built as a stored record. D4 as filed stores the arguments in canonical dispatch form. | One row per dispatched call, insert-only. The arguments' digest is an HMAC under a dedicated key the run store does not hold. An approval-gated write keeps its arguments encrypted under an audit key, for its row's retention, with who approved and when. Retention is 90 days, with a named reader. No scan runs on this path. |
| Pause state | The pending call's arguments ride the signed continuation — plain JSON with an HMAC (`MAC_SEPARATOR`/`sign_continuation`, `agent/continuation.py`) — which the BFF relays and persists at the metadata root beside the block (`persistRelayOutcome`, `query-service.js` — renamed and relocated by #2409, ADR-017 D5). Signed, not encrypted. The display summary is the raw arguments cut at 200 characters (`_bounded_summary`, `agent/pause.py`). The pause TTL is a day (the `AGENT_PAUSE_TTL` row, `agent-service.yaml`). | The agent store keeps them because it must execute them: the display summary redacted where feasible, the continuation encrypted at rest, a TTL of the pause lifetime plus a bounded grace, erasure with the run record. The audit row is the copy that outlives it (above). |
| Run-event trace (ADR agentic-017 D2, D6; ruling R2) | Not emitted to the log sink. The stream frames carry the tool arguments (`ToolDispatcher.dispatch`'s frames, `agent/dispatcher.py`), the raw tool result (the same method's ledger record) and the question (`run_started_payload`, `agent/events.py`). | The logged event is a closed model — `run_id`, `seq`, `kind`, `call_id`, tool name — and never `payload`. |
| `queries.metadata.source_documents` (BFF) | On the agent lane, id, name, url, labels and score — no passage text (the entry builders `_okf_entry`/`_web_entry`/`_legacy_entry`, `capabilities/citations.py`). The passage `text` is the legacy lane's, behind chatqna's benchmark opt-in. | BFF-owned; its retention and erasure follow the conversation's. Not an agent sink. |
| `analytics` (BFF) | The question, verbatim, with the `userId` (`recordQuery`, `components/gov-chat-backend/services/analytics-service.js`). | BFF-owned, named so the inventory of caller text is complete. |
| Memory | The item's `text` is stored verbatim (`ArangoMemoryStore.write`, `capabilities/adapters/arangodb/memory.py`), the question included (`episodic_item_for_run`, `agent/memory.py`). No erasure operation exists. | Stored verbatim, with no scan. Its first activation is a review trigger (ruling R7). The erasure operations land with the memory's own database (ADR agentic-017 D14). |
| Span attributes | Ids, names, counts and outcomes only (`ToolDispatcher.dispatch`'s span attributes, `agent/dispatcher.py`; `AgentLoop._model_span_counters`, `agent/loop.py`). No gate. | Stays so, as a kernel rule: never tool arguments, tool results, query text or answer text. |
| Inbound tool results | No inbound scan. Third-party PII in a web result may reach the model and the answer. | Recorded as an accepted risk, written on the switches that cause it (ruling R7). |

### Run store, capacity, identity and authority

**T10 — The run store follows ADR agentic-017.** Dedicated Arango database and least-privilege
user, provisioned by a migrate hook Job in the `templates/migrate/` tier; run record, usage
ledger, pause state with atomic single-use, insert-only tool audit, lane leases. The agent fails
fast on a missing store. The run-event log is **not** in the store (ruling R2): it is emitted
once per text chunk, and the store holds only what is evidence or state. The agent emits no
run event to the log sink today, so the emission is new work with a gate, not a saving. **Every
per-run collection expires**: the audit at 90 days (R9), the run record with it, the pause state
with its pause (T9), and the usage ledger at the same figure by default — a deployment that
reports cost over a longer window raises it. The leases are a constant set.

**T11 — Capacity is a slot count, and the slots are sized from the model pool (ruling R1).**
The lane is the global bound (ADR agentic-017 D7). `agent.laneSlots ≈ model capacity ÷ per-run
model-call rate`, measured on the venue in the deployment's languages: the default is one slot
(`agent.laneSlots`, `values.yaml`), which refused two of a three-request burst in acceptance, and a French
turn holds its slot about three times as long as an English one. Replicas are fixed at 2 with a
PodDisruptionBudget, each replica able to carry the whole bound alone, so a pod loss or a
rolling update costs no capacity — and a rollout lets the current turn finish. That last clause
is the posture #2406 landed: the lifespan drains memory persists and releases the lane's claims
(the SIGTERM belt, `lifespan`, `app.py`), and the chart sets a 90 s stop grace
(`terminationGracePeriodSeconds`, `agent-service.yaml`) — room for the ~47 s a French turn can
hold its slot. The lane is the store-backed global bound, and the chart refuses a
single replica (the HA-posture guard of `agent-service.yaml`). The PDB has landed in the agent
tier's own template (`templates/agent/pod-disruption-budget.yaml`, which derives
`minAvailable = replicas − 1` and is asserted by the render guards,
`scripts/ci/render-guards-check.sh`; the bundler generator still covers only `.Values.services.*` —
`genieai-umbrella.pdbForService`, `templates/_lib/_pdb-generator.tpl`). HPA is
deferred behind four prerequisites, none of which exists: a `/metrics` endpoint (the agent
exposes `/health`, `/ready` and `/v1/runs` only), a `serviceScrapeSelector` on VMSingle
(the `spec.serviceScrapeSelector` the VMSingle CR omits, `templates/observability/vmsingle.yaml`), a `VMServiceScrape` for the agent, and the
scrape-ingress `NetworkPolicy` row.

**T12 — Identity at ingress is the caller's own bearer (ruling R8).** JWKS validation of
signature, issuer and expiry, as the fleet validates them — no audience check (the operator's
ruling of 2026-12-08, below); `iss#sub` is the identity.

**The run body carries no identity (the operator's ruling of 2026-12-08).** A `user_id` in a
body is never read. The identity is derived once, at ingress, from the validated bearer, and
everything downstream takes it there: the memory's scope, the pause's user binding, the run
record, the audit. This replaces D1's refusal and ADR agentic-015 Decision 2's comparison —
there is nothing left to compare — and a body that carries `context.user_id` is refused
as an unknown field (`extra="forbid"` on `CallerContext`, `capabilities/contract.py`). When this
record was written the body carried the field and four sites read it; #2502 removed the field —
the body carries none, and those sites take the identity derived at ingress
(`request.caller_identity`, `agent/orchestrator.py`).

The body's authorization fields become `requested_*`, a ceiling the derived scope intersects
(ADR agentic-017 D9). The
scope is derived once per run by D9's bimodal rule: OKF mode through okf-server's resolver with
the caller's bearer, fail-closed; legacy mode from the deployment-declared graph set. The tenant
follows R8: it is read here, on the validated bearer, never from the gateway or the body; it is
the realm that signed; an attribute only by its own decision, minted for all or none; no tenant
field before the first partition consumer.

**The audience is not validated (the operator's ruling of 2026-12-08).** The agent validates the
bearer as the fleet does: signature, issuer and expiry. No service of the stack checks the
audience. The Node services' shared verifier made its check opt-in
(the opt-in `audience` of `keycloakAuthService.verifyToken`,
`components/shared/lib/keycloak-auth-service.js`) and nothing in the repository sets it;
the Python validator skips it (`options={"verify_aud": False}` in `validate_token`,
`genie-ai-overlay/chatqna/keycloak_token_validator.py`). Requiring it at the agent alone would
close one door of four: a token of one of the realm's three service accounts is accepted today by
the verifier the BFF, the document repository and okf-server share, and is accepted here too. The
realm is the trust boundary, as for every service. Audience restriction across the fleet is not
done, and is not this platform's work (NOT settled).

**T13 — okf-server stays the single authorization authority.** It becomes highly available
before it joins the admission critical path (ingest worker split behind a lease, replicas ≥ 2,
a PodDisruptionBudget, a measured authorization-QPS SLO). The scope is derived once per run,
so it is not a per-tool-call dependency.

*State (2026-12-09, issue #2456).* The drain claim is a LEASE in the database — the replica id
plus a per-claim nonce on the claimed row (ADR agentic-017 D7's shape) — and every write that
releases or re-queues a claimed row is conditional on still holding it: a lane whose lease was
taken over can no longer clear the new owner's claim. The chart runs TWO replicas behind a
PodDisruptionBudget whose `minAvailable` is the ARITHMETIC `replicas - 1`, and STEERS the two
pods onto different nodes (`topologySpreadConstraints`, `ScheduleAnyway` — a preference the
scheduler honours when another node has room, not a guarantee; without it both pods can land on
one node and the second replica then buys nothing against a node loss). The floor of two is
enforced at render: a count below it, and a budget that is not `replicas - 1`, are refused
(`charts/genieai-umbrella/templates/opea/okf-server.yaml`, the knobs under `okf.server.*`).

The authorization-QPS SLO: the resolver answers every derivation at the fleet's peak concurrency
with no 5xx — a failure degrades the run to the fail-closed default, and the run refuses rather
than proceeding unguarded — and with a p99 of 100 ms or less (the serving set is memoized for
30 s, so a p99 in the hundreds of milliseconds means the derivation is inheriting store
contention it must not carry). The CEILING — the QPS the resolver sustains at that concurrency —
is measured on the venue with `scripts/acceptance/probe_okf_authz_qps.py` and recorded here when
that run lands; the measurement needs a deployment entitled to serve the fleet's concurrency.

*State (2026-12-12, issues #2482, #2486, #2498).* The surface rate limit no longer shapes the
derivation. okf-server still limits its whole surface — 1000 requests per 15 minutes PER CLIENT
IP — but the limit now protects the expensive WRITE surfaces (the 50 MB ingest batches, the
conversions, the crawls) and the authorization derivation is EXEMPT from it
(`components/okf-server/index.js`) — a bodyless GET on that path, which is
the derivation's own shape: the JSON body is parsed BEFORE the
authentication, so an exemption that accepted a body would hand an
unauthenticated caller an unbounded read-and-parse. Two consequences, both
stated rather than ruled:

  - The probe's ceiling is the RESOLVER's own capacity, at ONE pod. The limit is a per-process
    budget (the store is the pod's memory), so a deployment of N replicas allows N x 1000 per
    15 minutes on the write surfaces — a per-process guard, not a fleet-wide SLO.
  - A 429 in the probe's census now means something ELSE answered (a proxy, an edge): the
    derivation is not the limiter's business any more. The probe still treats a 429 (and every
    other 4xx) as a FAILED objective — a limiter-shaped or auth-shaped ceiling must never be
    recorded as the authorization authority's capacity.
  - The exemption leaves the derivation unbounded BY THIS SERVICE: nothing in this repository
    puts a rate limit in front of it (the chart's ingress carries none), so a caller holding a
    valid token can drive the per-call verification and resolver work without a ceiling.
    Bounding it belongs to the gateway that fronts okf-server, and that is filed as #2629. The
    exemption itself is this slice's ruling — the surface's budget was the wrong instrument, it
    was spent on the write surfaces' behalf and it turned into REFUSED RUNS — while the CEILING
    stays the venue run's to take (T13 above).

The CEILING itself is still NOT measured: the venue run
(`scripts/acceptance/probe_okf_authz_qps.py`) is what takes the number, and this slice only
removed the limiter that was standing in its place.

The same slice closed the two HA residuals that stood between the replicas and the admission
path. The boot-time sweeps and the PII poll path now consult a cross-replica LEASE before they
declare a run interrupted (#2482): a sweep on a second replica no longer reaps the work a live
peer still owns. The Studio's access caches carry the repository's ACCESS VERSION, so a grant
served by one replica is visible on the other instead of hiding behind that replica's cache
(#2498). The lease's knobs are per surface: `OKF_LEASE_HEARTBEAT_MS` and `OKF_LEASE_FRESH_MS`
govern the surfaces this slice adds (the PII rescans, the RAGAS runs and explains, the
conversions), while the head-suite keeps the `OKF_HEAD_TEST_*` pair it shipped with. What the
shared vocabulary owns is the FLOOR — a window is never shorter than two of its own refreshes,
whatever the numbers say. The knobs are read from the environment, but no deployment surface
exposes them yet (the same state as the head-suite's pair); the plumbing is filed as #2630.

*State (2026-12-14, issue #2629).* The unbounded surface the #2486 exemption left is bounded
again — by a budget of the derivation's OWN, not by the surface's, and NOT by a second
IP-keyed bucket (that is the shape that died in #2486). okf-server counts
`GET /api/okf/authz/graphs` against a dedicated limiter mounted on the route AFTER the
authentication (`middleware/derivation-rate-limit.js`; `OKF_AUTHZ_RATE_LIMIT_MAX`, default
20000 requests per CALLER per 15 minutes per POD — the store is one process's memory, so N
replicas allow N x the number; any value that reduces numerically to 0 disables
it — compose carries the passthrough, the Ansible `env.j2` emits it). It counts only
AUTHENTICATED spend — a tokenless (or unverifiable-bearer) request is a plain 401 with no
crypto and never spends anything — and keys on the VERIFIED SUBJECT, so each caller carries
its own ceiling and the fleet's aggregate allowance scales with its callers: one abusive
consumer is capped alone, its peers untouched, and no caller can spend another's budget.
Two residuals are NAMED, not solved, both the #2486 exemption's own pre-existing exposure:
the derivation-shaped requests the auth gate refuses WITH a bearer present still pay a JWT
verification each, and that work stays unbounded here (counting refused spend would hand a
tokenless flood the starvation lever back); and the write surfaces' own per-IP budget stays
per-pod, not fleet-wide. The default is orders of magnitude above once-per-run derivation
traffic and an order of magnitude below what one caller can drive sustained — a ceiling
against abuse, never a shaper of a legitimate run. The MEASURED ceiling stays the venue
run's to take: the probe must run with the budget disabled (`OKF_AUTHZ_RATE_LIMIT_MAX=0`),
or its census measures the budget instead of the resolver. On the chart path the knob is
not wired yet — the raw-capacity measurement on a chart venue needs the chart to carry the
variable (#2726).

**T18 — The scope default stays `open` (ruling R4).** `OKF_SCOPE_MODE` defaults to `open` — a
recorded product decision (`currentScopeMode`, `components/okf-server/services/scope-authz-service.js`) — and
stays there: self-registration is on by default (`registrationAllowed`, `values.yaml`), a self-registering user
has no scope, and under `closed` reads no OKF repository
(the `What each caller gets` and `The mode flag: OKF_SCOPE_MODE` sections of
`site/content/en/docs/knowledge-base/access-control.md`). A deployment that talks to
citizens keeps `open` with `acl.restricted`. `closed` is an explicit, named choice for an
internal deployment whose users are assigned; it is built when the first such deployment asks
(T17), never through the wildcard `okf:*:*:read`. The gate that proves the default costs
nothing: under `open`, a scopeless caller sees the public base — the chat E2E specs already run
as a scopeless `testuser` (the `testuser` of `E2E_FIXTURES`, `tests/e2e/helpers/e2e-fixtures.js`).

### Runtime, privilege, and what not to build

**T14 — The runtime the deployment serves is a fact, not a decision of this record (ruling
R5).** The deploy repository's overlay sets `AGENT_RUNTIME_ID=deep-agents` and the
`-deep-agents` image suffix (`overlays/jrevillard-forge/dev/values.yaml` in the deploy
repository), and the
venue runs it; that evidence is outside this repository. Inside it: compose and the chart both
carry the row now — compose's default is unset (an unset value refuses at startup,
`runtime_factory_from_env`, `agent/runtimes/__init__.py`), and the chart renders it from
`agent.runtime.id`, refusing its absence and a dissonant pair at render; `agent.imageTagSuffix`
defaults to the base image (`values.yaml`); CI promotes three variants
and keeps doing so (R6, ruled). A base image asked for `deep-agents` refuses before the factory
(`_require_dependency`, `agent/runtimes/__init__.py`). Which runtime the platform
should serve is not settled here: the only written verdict on `deep-agents` is the spike's — "4
réservations, not recommended in prod"
(`_bmad-output/implementation-artifacts/agentic-completion-plan.md:103`) — and the loop's own
docstring calls the base loop "a PROBE candidate, not a production commitment" (the module
docstring, `agent/loop.py`).

**T15 — Least privilege reaches every service, and no service creates schema at runtime.**
Per-service Arango users (dataprep read-write on the corpus database, retrieval-service
read-only, okf-server, the agent, the BFF and document-repository their own). Each family's DDL
moves to its owner's migration tier, okf-server's `ensureCollections`
included (since removed — `assertSchema` asserts only,
`components/okf-server/db/collections.js`). dataprep remains the vector index's
creator. The agent's corpus grant is revoked at the corpus split, after its lazy
`<GRAPH>_BM25_VIEW` creation (`capabilities/adapters/arango_retrieval.py`) is deleted with the
corpus adapters (#2464) — D13's ordering, carried. **Landed (the corpus split, #2464) —** the
adapters are gone from the tree, and the provisioning job's corrective sweep clears the corpus
grant on its next run (`000-provision-agent-store.js`).

**T16 — The approximate-search flip is gated on a measurement.** The dense leg's recall delta
against the exact scan is measured on the eval harness; dataprep creates the index;
`USE_APPROX_SEARCH` and `NUM_CENTROIDS` are un-waived in the manifest only when the delta is
accepted.

**T17 — Nothing is built for a consumer that does not exist.** No artifact channel, no pack
SDK, no tenant fields on ACL labels until the pilot pack needs them. Memory keeps its own
database at the first deployment that enables it (ADR agentic-017 D14). The `noagent` pipeline
has no serving caller and moves to `measurement/` — after what the kernel imports from it
(the pre-move import sites the Landed note below describes) moves first: the configuration
helpers and the lane port (`Lane`, `LaneBusyError`) at
`app.py`, `lane.py`, `assembly.py` and `agent/orchestrator.py`. `noagent`
is a declared core package (`SERVICE_LAYOUT.core_packages`, `tests/test_architecture.py`), so the layout changes with the move,
and the benchmark's config-B arm — the one that drives `noagent.pipeline`
(`tests/rag-benchmarks/protocol/config_b_driver.py`) — keeps running from `measurement/`.

**Landed (slice 1a, #2453).** The paragraph above describes the PRE-MOVE tree: the import
sites it names are where the kernel imported `noagent` then, and `noagent` was a declared
core package then. The knob surface and the lane's port are the kernel's now:
`agent/config.py` and `agent/lane.py`. The config-B pipeline is `measurement/noagent/`, and
the benchmark's config-B arm drives it from there. The config-B-only knobs (the prompt
overrides, the abstention and answer-translation gates, the confidence decay) ride in the
kernel's knob surface, and leave the service with config B when config B leaves it — a
departure no slice in this record schedules (step 8 is the corpus split; the legacy
retirement of step 13 is the `legacy-query` family, not config B).

## What agent-service keeps, loses, gains

| Keeps (kernel) | Loses | Gains |
|---|---|---|
| orchestrator, runtime port and driver, pipelines framework, budget, cancellation, SEAM vocabulary, registry, dispatcher, verification framework | every corpus read (behind the retrieval client) | the run store and its migrate Job |
| the `ToolSource` port, catalog consumption, `DeclaredSource` composition | the raw `okf_concepts_meta` join and the corpus credential (`ARANGO_USERNAME=root`) | the store-backed admission lane, 2 replicas and a PDB |
| skills, delegation, run filesystem, memory port, preparation | the `RETRIEVER_*` / `RERANKING_*` family and its TEI clients | bearer-validated ingress; the tenant read at ingress (R8) |
| model port and its adapters, the MCP adapter, `env_config` | the flock pool and the single-replica contract | the retrieval-service client, the batched OKF identity client |
| the measurement surfaces | the name-keyed text extraction, the corpus-shaped error type and default prompt | `kernel_contracts` (the stable pack seam), the pipeline registry, the egress contract |

## Carried by the slices

The room attached conditions that are acceptance criteria of the slice that builds them, not
decision kernels. They are listed once, by slice, so none is lost.

- **#2406 — the lane and the 2-replica posture.** Leases released on `SIGTERM`; a stop grace
  covering one turn on the chart, compose and the Ansible path; the sizing protocol (a stated
  demand, a hold time measured per language) and its measured row: a pod killed under load, no
  refusal beyond the bound. **Landed (#2406) —** T11 above carries the posture as it stands.
- **The frontend.** A full lane shows a waiting message in the user's language, read from
  `Retry-After`, not `chatbot.processingError`
  (`components/gov-chat-frontend/src/store/modules/conversation.js`). The defect exists
  today with one replica; the fix waits for neither R1 nor #2406.
- **#2409 — run events and the audit.** `run_id` and `seq` as attributes in both copies of the
  collector transform; the run record's last `seq`, so a lost trace does not read as an empty
  one; the trace carries every event kind but the per-chunk one (`text_message_content`), which
  says nothing once its payload is left out; the TTL that gives the audit, the run record and
  the usage ledger their retention; the audit's reader; the audit's integrity against whoever
  holds the store credential — a row MAC, a per-run rank and a MAC'd call count under the audit
  key.
- **Step 12 — the Testing Lab on the run API.** The RAGAS suite's default serve URL follows
  (`SERVE_URL`, `components/okf-server/services/ragas-suite-service.js`): the migration is accepted on the path the UI takes.
- **The E2E gate (#2461).** A coverage audit of `tests/e2e/` against every step — 62 specs today, four of them driving the agent lane — then the missing specs, then the whole suite re-run on the result to be merged.
- **Step 13 — the retirement, after the merge to `main`.** Render defaults that keep the chart
  installable without the legacy family; what answers on `release/el-salvador`, through the
  path the citizen reads; a written answer to each "roll back per §4" trigger; the legacy arm's
  own measurement — the eight security lines skipped on it
  (`_bmad-output/implementation-artifacts/e01-rerun-2026-12-01/config-a.captured.json`) sent to
  chatqna before the freeze, since nothing can measure them after the deletion.
- **The runtime slice (R5).** `tests/test_runtimes.py`'s unset-refusal test
  (`test_an_unset_env_refuses_naming_the_knob`) flipped; the row in compose, the
  chart and the `AGENT_RUNTIME_ID` row of `scripts/acceptance/rotate_pass.sh`; the remedy sites — the `env` template,
  `deploy/ansible/templates/env.j2`, the `Choosing a runtime` section of
  `site/content/en/docs/operate/agent-runtime.md` — and
  the CHANGELOG and UPGRADE entries. **Landed (#2455) —** T14 above carries the posture;
  every item in this bullet is in.
- **The web-search and memory switches (R7).** The risk's text test; the tested inventory of
  caller-text writes (T9's table) with its planted violation; searxng naming its engines in the
  shipped settings instead of inheriting the image's (`use_default_settings`,
  `configs/agent/searxng-settings.yml`).
- **#2369 — the identity half, first (the operator's split of 2026-12-08).** The bearer
  validated as the fleet does — signature, issuer, expiry, no audience check; the body's
  `context.user_id` removed — the BFF stops sending it, the agent's four reads take the identity
  derived at ingress, and the contract refuses the field; the benchmark's config-C leg presents a
  real user bearer. The merge left the field and its four reads in place: **#2502 carries that
  part**, before #2407.
- **#2407 — the scope and the posture, on that identity.** The partition gate, when a partition
  is first built: two realms, same `sub`, disjoint partitions.
- **The first `external` pack.** The locale check at the loader; the source-to-egress table and
  its sync gate, through the loader and the render; the NetworkPolicy row derived from a named
  CIDR, with the backend's twin row (the backend NetworkPolicy's egress rows,
  `templates/services/backend.yaml`).
- **The first `closed` deployment.** The chart key and its schema row; the render refusal on an
  empty grant secret; the exact-role grant model, the grant preceding publication; the three
  launch faces under `closed`, on a web and a mobile token.

## Build order

The filed issues keep their numbers (#2369, #2405–#2412, #2453–#2461); this record's step
numbers are its own.
ADR agentic-017's slices 1, 1b, 3, 4 and 12 are merged (#2401, #2402, #2403, #2404,
#2378/#2380/#2389) and are not in this table. Each step lands alone except where a dependency
is named.

**The goal line (operator, 2026-12-08):** the migration is complete when every step up to 12
is accepted on this branch — each behind its gate, the A/B/C verdict re-rendered on the code
that stays (R3), and the whole E2E suite re-run on the result to be merged, completed where a
slice left no spec. The branch then merges to `main` on the operator's GO. Nothing is asked of
a deployment line before that merge: what answers on `release/el-salvador`, and the legacy
retirement R3 conditions on it, are step 13 and come after.

| Step | Content | Slice |
|---|---|---|
| 0 | This ADR, validated | — |
| 1a | Refactor, no behaviour change: the noagent configuration helpers and the lane port into the kernel; the noagent pipeline to `measurement/` | #2453 |
| 1b | Contract change: `egress` required and three-class, `text_fields`, catalog version 2; the loader and chart refusals. No shipped entry omits `egress`, so the new refusal bites only a future entry. | #2454 |
| 1c | Runtime selection made explicit (R5): one chart value, the refusal at render and at startup | #2455 |
| 2 | Run-store provisioning — merged (017 slice 5) | #2405, done |
| 3 | BM25 view creation in dataprep — merged (017 slice 4) | #2404, done |
| 4 | Store-backed admission lane, then the 2-replica posture with its PodDisruptionBudget, which lifts the chart refusal (017 slice 6) | #2406 |
| 5 | okf-server availability (017 slice 11's dependency). The batched identity endpoint is on this branch: #2412 merged on `main`, and the prd branch has absorbed it | #2412 done; #2456 |
| 6 | Identity at ingress (#2369, completed by #2502), then the bimodal scope and the posture (017 slice 7) | #2369, #2502, #2407 |
| 7 | Pause in the store (#2408); audit, single-writer usage and the run-event trace per R2 and R9 (#2409); `resumed_from` and the interim per-repo fence (#2410) — 017 slices 8, 9, 10 | #2408, #2409; #2410 done |
| 8 | retrieval-service skeleton, then the corpus split (017 slice 11). The skeleton has no dependency. The split needs 5 and 6, and deletes the agent's corpus adapters, its lazy view creation and the interim fence. | #2411 (the skeleton), #2464 (the split) |
| 9 | Least privilege for every service | #2457 |
| 10 | `kernel_contracts`, the pipeline registry, the non-RAG pilot pack. The kernel/pack ratchet lands here. | #2458 |
| 11 | ANN recall measurement, then the flip | #2459 |
| 12 | The Testing Lab answers through the agent run API, and the RAGAS suite's default follows (`SERVE_URL`, `components/okf-server/services/ragas-suite-service.js`, names chatqna today). Needs 10. | #2460 |
| 12b | The whole E2E suite is re-run on the result to be merged, completed where a slice left no spec. After 12. The last gate before the merge to `main`. | #2461 |
| 13 | After the merge to `main`: `release/el-salvador` has its own answering leg; then the legacy retirement per R3. | new, not filed |
| after the merge | Audience restriction of the access tokens (RFC 9700 §4.10.2). No service checks it today; it is one slice for every resource server, never one for the agent alone (T12). Decided by the operator on 2026-12-10: the strict form, one token per resource, exchanged by the backend. Not on the path to the merge. | #2479 |

## Ratchets

Each gate is proven red on the exact broken variant it guards before it is trusted green. A
refusal that lives only in the chart holds only where the chart deploys: a rule that must also
hold on the compose and Ansible paths — the paths `release/el-salvador` deploys through — gets
a second site at the agent's assembly (`assembly.py`), which every path that serves the agent
passes.

- **Architecture test.** The kernel/pack rule lands with the pilot pack: `tests/test_architecture.py`
  has no pack layer today (`leaf_adapters` and `capability` are scalars), so its layout type
  changes shape, with a planted violation.
- **Catalog.** The loader refuses an entry whose egress class its source did not declare
  (planted violation); the chart refuses `external` until a pack declares it.
- **Text extraction.** A tool that declares scannable text and yields none is a recorded
  finding (planted violation).
- **Span attributes.** A kernel text rule over `agent/dispatcher.py`, `agent/loop.py` and
  `tracing.py`, the shape of the architecture test's existing text rules, with a planted
  violation.
- **Run events.** A run event emitted with a `payload` fails the test that drives it; a run
  event arriving at the sink without its `run_id` attribute fails the collector smoke
  (`tests/otel-collector/run-pii-smoke.sh` is the shape of the consumer-side check).
- **Audit.** A dispatched call without a row, a modified row, a row whose MAC does not verify:
  each red on the reader's side.
- **Switches.** The web-search and memory switches carry the risk text of R7 (planted
  violation: the risk removed).
- **Parity gates.** Gates (a), (b) and (c) are re-pointed at retrieval-service — its env
  surface, its compose block, its rendered Deployment — and the manifest's consumer vocabulary
  gains the service. A gate that reads nothing is removed, never kept vacuous.
- **Render.** The agent and okf-server PodDisruptionBudgets carry
  `minAvailable == replicas − 1`; "agent off, legacy retired" is refused; an agent served with
  its runtime unset or dissonant is refused, without a log sink, or with an egress row that names
  no peer.
- **Startup.** `/ready` fails until the runtime is resolved (planted violation: the
  `-deep-agents` image without the row).
- **Identity.** The run body's contract carries no identity field, and `extra="forbid"` refuses
  a body that carries one (planted violation). A text rule over the BFF's routes keeps no
  handler reading an identity from a request body.
- **Scope default.** Under `open`, a scopeless caller sees the public base — the chat specs in
  `testuser`.
- **Retrieval.** retrieval-service carries its own architecture test; the agent's
  `capabilities.adapters` loses its corpus modules (`assembly` and `app` stay listed as its
  importers, `KNOWN_ADAPTER_IMPORTERS`, `tests/test_architecture.py`).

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
| An HPA on the agent today | Deferred behind T11's four prerequisites (R1). |
| Stopping the pydantic-ai image's publication | Ruled against by the operator (2026-12-08, R6): the three variants keep being published. |
| `closed` as a government profile's default | Overturned from the code by the room (R4): a self-registering citizen would read no repository. |
| Hash and size for every audited call | Replaced (R9): a bare hash is an enumeration oracle on a low-entropy argument. |
| `azp` as the tenant claim | It names the calling application, not the tenant (R8). |
| An audience check at the run ingress (ADR agentic-017 D1 as filed) | Ruled out by the operator (2026-12-08): no service of the stack checks the audience, so the agent alone would close one door of four, for a realm mapper per client in every realm copy. The fleet's posture stands (T12). |
| The bounded run-event log in the store, as ADR agentic-017 D6 files it | Amended by R2: the trace is emitted once per text chunk, so the store would need a cap rule to stay small, and a reader. The log sink is bounded by retention alone, and the admin logs page already searches it in free text (`getLogsInRange`, `components/gov-chat-backend/services/logs-service.js`). What is lost is named in R2: best-effort delivery, and the sink's retention. |
| A `user_id` in the run body, compared with the token's subject (ADR agentic-017 D1 as filed, ADR agentic-015 Decision 2) | Ruled out by the operator (2026-12-08): an identity is derived from the authentication, never carried in a body. The field is removed, and a body that carries it is refused. |
| A repository born `acl.restricted` (R11) | Ruled against by the operator (2026-12-08): a repository is born open, as today. |
| An acknowledgement knob for the inbound-PII risk | The dated activation of the switch is the acknowledgement; a knob family guards only the `helm --set` path (R7). |
| A dedicated log instance for the trace, or a chained row MAC anchored in it | Both withdrawn in the lean pass: with the audit's integrity carried by its own rows, the trace is a diagnostic whose retention is the sink's one value (R2). |

## NOT settled

- Which runtime the platform serves (T14), with its measured cost.
- Tamper-evidence of a run against whoever holds the store credential: a whole run can be
  erased, since the audit's rows and the run record share the store. Named, accepted until a
  regulation asks otherwise.
- The grant model of a `closed` deployment, decided with its first slice.
- The ANN recall delta and its SLO owner.
- The okf-server authorization-QPS CEILING under fleet scale — the SLO and the measurement
  procedure are settled (T13), and the derivation is exempt from the surface rate limit so the
  probe measures the resolver rather than the limiter (#2486); the measured number still awaits
  the venue run (`scripts/acceptance/probe_okf_authz_qps.py`).
- The ArangoDB single-to-cluster cutover, and the contention threshold for a separate run-store
  instance.
- Whether the audit needs a regulation-grade export.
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
- The store holds only evidence and state, each bounded per run and by retention; the trace's
  volume stays in the log sink.
- Three of the study's recommendations were overturned from the code (R4, R8, R9); the record
  carries the room's position, not its author's.
- Retiring the legacy family is a migration for `release/el-salvador`, not a reorder.
- The scope default does not move; a government's case is answered by `acl.restricted`,
  repository by repository.
- R5 makes `AGENT_RUNTIME_ID` a required, documented setting — a breaking change for every
  deployment that serves the agent.
- ADR agentic-017's slice #2411 changes target; #2409's event-log half follows R2 and its audit
  half follows R9.
