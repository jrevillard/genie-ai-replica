# retrieval-service skeleton (issue #2411) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (native — this seat executes its own plan). Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `components/retrieval-service/` — the new in-house retrieval service (ADR agentic-018 T5), ported out of `genie-ai-overlay/retriever/genieai_retriever_arangodb.py`, deployed on compose + chart in the agent tier, proven parity-equivalent to the legacy retriever on a fixed corpus. Nothing is switched: no caller is wired (#2464 does that).

**Architecture:** Hexagon of its own: host (`app.py`, `assembly.py`, `tracing.py`), core (`retrieval_service/core/policy.py` — pure), ports (`retrieval_service/ports.py` — `CorpusReader`, `IdentityResolver`, `EmbeddingSource`, `RerankingSource`), adapters (`retrieval_service/adapters/` — Arango corpus reader, okf-server batched identity client, TEI embedding, TEI reranking+selection). FastAPI on :7010. No `comps`, no `OpeaComponent`, no OPEA protocol, no import from `genie-ai-overlay` — enforced by the component's own architecture test (planted violation refuses).

**Tech Stack:** Python 3.11, FastAPI, pydantic, httpx, python-arango, numpy (adaptive selection), kneed (knee strategy), OTel SDK (no-op unless ENABLE_OBSERVABILITY=1).

**Spec:** GitLab issue #2411 (the rewritten brief + the 2026-12-08 re-target comment); ADR `docs/adr/agentic-018-agentic-platform-target.md` T5 + Ratchets; ADR `docs/adr/agentic-017-data-ownership-and-autonomy.md` D9/D11/D12/D13. Port sources: `genie-ai-overlay/retriever/genieai_retriever_arangodb.py` (+ `config.py`), `components/agent-service/capabilities/adapters/{tei_reranking,tei_embedding,query_instruction,arango_retrieval,chunks}.py` (the recorded TEI/selection contracts, self-contained), `components/okf-server/controllers/repository-controller.js:1447` (resolve-repos contract).

## Global Constraints

- Branch: `feat/issue-2411-retrieval-service` (pre-provisioned; base = prd umbrella tip). MR targets `feat/agentic-foundations/prd`, body carries `Closes #2411`. NEVER push main/release/*, never merge, never auto-merge.
- The service imports neither `comps` nor anything from `genie-ai-overlay` — any module-level import of either in a SHIPPED module must fail the architecture test (prove red once with a planted violation, revert).
- Port, not move: legacy retriever stays serving; agent copy untouched. Parity manifest (#2403) stays where it is (with agent + legacy retriever) — becomes the service's with #2464. No parity-manifest.json edits this issue.
- Nothing is switched: no consumer, no default flip, agent's env wiring untouched.
- Knob names/defaults: SAME names and code defaults the legacy retriever reads (`RETRIEVER_*`, `RERANKING_*`, `TEI_*`, `ARANGO_*`, `OKF_IDENTITY_*`) — but ONLY the stages the service carries (traversal/fan-out/routing/summarizer knobs are NOT read).
- Contract is versioned: `POST /v1/retrieve`, `POST /v1/read`. Identity never in a body (P9/T12). No caller auth on this surface (NetworkPolicy-only; ADR NOT-settled item — documented in README).
- Deployment credential: `ARANGO_URL/ARANGO_USERNAME/ARANGO_PASSWORD` env surface (a deployment gives the service its own values; the least-privilege user lands with #2457). Identity join credential: client-credentials service account (`OKF_IDENTITY_*`), never a caller token.
- Filter ceiling: `allowed_repos` may narrow, never widen (drop rows whose resolved repo is outside the ceiling).
- Every `.py` file header: `# Copyright (C) 2026 International Telecommunication Union (ITU)` + `# SPDX-License-Identifier: Apache-2.0`. Module docstrings state the layer role first. Shared artifacts English.
- Ruff: py311, line-length 120, rules E,W,F,I,UP,B,SIM, ignore E402,E741 (agent-service's `[tool.ruff]` block).
- Chart edits ⇒ bump `charts/genieai-umbrella/Chart.yaml` version + appVersion (0.2.N → 0.2.N+1). Deploy-repo overlay bump is NOT this MR (noted for merge prep).
- Test framework: pytest; per-test timeout 60s signal method; `pythonpath = ["."]`.
- Config errors crash at construction (adapter convention): the pod crash-loops, never a request-time 400 for a mis-deployment.

## Review Focus

1. **Parity drift in the dense leg's threshold order** — legacy applies `score_threshold` AFTER the top-k cut (relevance = cosine identity); reordering to a pre-LIMIT threshold changes the result set on every filtered query. Test: parity harness + a unit test pinning cut-then-threshold on a synthetic candidate list (Task 3).
2. **BM25 view drift degrading silently** — a view whose link spec drifted answers zero rows indistinguishable from "no lexical hits". Port the legacy `_check_bm25_view` link-spec verification (analyzer membership, fields, includeAllFields) with the TTL + episode discipline. Test: unit tests on the fake db for missing/drifted/good spec (Task 7).
3. **Ceiling widened instead of narrowed** — a chunk whose resolved repo sits outside `allowed_repos` must be dropped, never served unattributed. Test: unit test on the ceiling narrowing with a resolved row outside the set (Task 7/8).
4. **Identity join turning a config gap into a leg failure** — unset `OKF_IDENTITY_*` = enrichment SKIPPED with one warn (config state, not failure); endpoint failure = metadata left as-is, leg never breaks. Test: unit tests for both failure modes (Task 6).
5. **Unkeyable documents mis-merged in fusion** — `__unkeyed_N` identities must stay distinct; per-channel dedup keeps best rank; dense-first insertion order on ties. Test: ported rrf_fuse unit tests (Task 3).

---

## File Structure (all new unless noted)

```
components/retrieval-service/
  app.py                      host — FastAPI :7010; /healthz /ready /v1/retrieve /v1/read
  assembly.py                 host — fail-closed adapter assembly from env
  tracing.py                  host — OTel gate (port of agent-service/tracing.py, trimmed to this surface)
  retrieval_service/
    __init__.py
    config.py                 env knob family (validated; crash at import on invalid values — legacy convention)
    contract.py               pydantic v1 request/response models
    ports.py                  Protocols + dataclasses (RetrievedChunk, ScoredCandidate, EmbeddedQuery, ResolvedIdentity, ReadResult)
    core/__init__.py
    core/policy.py            PURE RetrievalPolicy: rrf_fuse, label pass, ceiling narrowing, fusion assembly
    adapters/__init__.py
    adapters/query_instruction.py   port of agent's query_instruction.py (TEI_EMBED_MODEL + instruction table)
    adapters/tei_embedding.py       TEI /embed, prefixed query
    adapters/tei_reranking.py       TEI /rerank + 5 strategies + adaptive + calibrate
    adapters/okf_identity.py        resolve-repos client (client-credentials cache, 500-batch slicing)
    adapters/arango_corpus.py       dense AQL, BM25 AQL, view check, enrichment, chunk read, ceiling
  tests/
    conftest.py
    test_config.py
    test_contract.py
    test_core_policy.py
    test_adapters_query_instruction.py (ruff-safe name: test_adapter_query_instruction.py)
    test_adapter_tei_embedding.py
    test_adapter_tei_reranking.py
    test_adapter_okf_identity.py
    test_adapter_arango_corpus.py
    test_app_endpoints.py
    test_architecture.py       hexagon rules + no-comps/no-overlay refusal
    test_parity_legacy_retriever.py   live parity harness (double skip-guard; NOT run in CI)
  Dockerfile
  pyproject.toml
  requirements.txt             pinned runtime tree (derived from agent-service's minus agent-only deps)
  requirements-test.txt        pinned test tree (runtime + pytest, pytest-timeout; uv-compiled format like agent's)
  README.md                    deployment contract + knob table + what is NOT carried
docker-compose.yaml            MODIFY — retrieval-service block, profiles [agent]
charts/genieai-umbrella/
  Chart.yaml                   MODIFY — version bump
  values.yaml                  MODIFY — retrieval: block
  values.schema.json           MODIFY — retrieval rows
  templates/services/retrieval-service.yaml   NEW — Deployment+Service+NetworkPolicy, gated agent.enabled
scripts/ci/config-parity-allowlist.json       MODIFY — retrieval-service pair
.gitlab-ci.yml                 MODIFY — lint/test/build/scan/promote lanes
CHANGELOG.md                   MODIFY — [Unreleased] Added entry
genie-ai-overlay/retriever/requirements-slim.in  READ-ONLY reference (langchain-arangodb pin 1.2.0 for parity env)
```

---

### Task 1: Component scaffold + config surface

**Files:** Create `components/retrieval-service/{pyproject.toml,requirements.txt,requirements-test.txt,retrieval_service/__init__.py,retrieval_service/config.py}`, `tests/{conftest.py,test_config.py}`.

**Interfaces (produces):**
- `config.py` exposes module constants, same names/defaults as `genie-ai-overlay/retriever/config.py` for: `ARANGO_URL("http://localhost:8529")`, `ARANGO_USERNAME("root")`, `ARANGO_PASSWORD(None)`, `ARANGO_DB("genie-ai")`, `ARANGO_GRAPH_NAME("GRAPH")`, `ARANGO_DISTANCE_STRATEGY("COSINE")`, `ARANGO_FILTER_STRATEGY("OR" — ValueError outside AND/OR)`, `HYBRID_RETRIEVAL_ENABLED(True)`, `HYBRID_RRF_K(60)`, `HYBRID_BM25_CANDIDATES(50)`, `HYBRID_DENSE_WEIGHT(1.0)`, `HYBRID_LEXICAL_WEIGHT(1.0)`, `HYBRID_BM25_ANALYZER("text_en")`, `TEI_EMBEDDING_ENDPOINT("")`, `TEI_RERANKING_ENDPOINT("")`, `HF_TOKEN("")`, `OKF_IDENTITY_JOIN_URL/CLIENT_ID/CLIENT_SECRET/KEYCLOAK_TOKEN_URL("" each)`, `RERANKING_STRATEGY (env RERANKING_STRATEGY, default "slice")`, `RERANKER_TOP_N(3)`, `RERANKING_THRESHOLD (env RERANKING_THRESHOLD, default 0.5 — CHECK agent env_config name during impl and match it)`, `TEI_EMBED_MODEL`, `EMBEDDING_QUERY_INSTRUCTIONS` (via query_instruction module), `RETRIEVER_ARANGO_SEARCH_START` validated == "chunk" (ValueError otherwise, naming the knob), `RETRIEVER_ARANGO_SEARCH_MODE` validated == "vector", `RETRIEVER_ARANGO_USE_APPROX_SEARCH` (bool; True is REFUSED at request time with the T16 rationale — knob read, mode not carried), `RETRIEVER_ARANGO_NUM_CENTROIDS(1)`, `DEFAULT_RETRIEVER_FETCH_K=20`, `SCORE_ARRAY_CEILING` not carried (span-attr surface is not ported). Timeout knobs: `RERANK_TIMEOUT_SECONDS(300)`, `RERANK_CONNECT_TIMEOUT_SECONDS(30)`, `EMBED_TOTAL_TIMEOUT_SECONDS(300)`, `EMBED_CONNECT_TIMEOUT_SECONDS(30)` — same values as agent's adapters.
- `get_boolean_env_var` helper (copied semantics).

- [ ] Write `tests/test_config.py`: defaults (no env) match the table; `RETRIEVER_ARANGO_FILTER_STRATEGY=XOR` raises ValueError naming the knob; `RETRIEVER_ARANGO_SEARCH_START=node` raises ValueError naming the knob; `RERANKING_STRATEGY=bogus` raises ValueError naming valid set. Use `importlib.reload` + `monkeypatch.setenv/delenv` around a fresh import (config reads env at import — the legacy convention).
- [ ] Run: `cd components/retrieval-service && python3 -m venv .venv && source .venv/bin/activate && pip install -r requirements-test.txt && python -m pytest tests/test_config.py -v` — expect FAIL (module missing).
- [ ] Implement `config.py` + package init + pyproject (copy agent's `[tool.pytest.ini_options]` + `[tool.ruff]` blocks; `[tool.setuptools] packages = []`).
- [ ] Run again — PASS. `ruff check . && ruff format --check .` green. Commit `feat(retrieval-service): component scaffold and env knob surface`.

### Task 2: Contract models (v1)

**Files:** Create `retrieval_service/contract.py`, `tests/test_contract.py`.

**Interfaces (produces):**
```python
class RetrieveRequest(BaseModel):
    query: str  # min_length 1 (422 on empty — validated, not defaulted)
    graph_names: list[
        str
    ]  # 1..N; each must fullmatch ^[A-Za-z0-9_\-]+$ (422 otherwise)
    allowed_repos: list[str] | None = None
    k: int = 10  # ge=1, le=100
    score_threshold: float | None = None
    labels: list[str] = []
    filter_strategy: str | None = None  # None → env default; validated AND/OR
    embedding: list[float] | None = None  # caller-supplied query embedding (D11 option)
    rerank: bool = False
    model_config = ConfigDict(
        extra="forbid"
    )  # P9: a body carrying identity-shaped fields is refused as unknown


class ReadRequest(BaseModel):
    graph_name: str  # ^[A-Za-z0-9_\-]+$
    file_id: str  # min_length 1
    max_chunks: int = 40  # ge=1, le=500
    allowed_repos: list[str] | None = None
    model_config = ConfigDict(extra="forbid")


class RetrievedRow(BaseModel):  # the D11 result shape
    chunk_key: str
    text: str
    score: float
    chunk_labels: list[str]
    file_ids: list[str]
    graph_name: str
    concept_id: str | None = None
    repo_id: str | None = None
    bundle_version: int | str | None = None
    chunk_embedding: list[float] | None = None  # present only when adaptive rerank ran
    query_embedding: list[float] | None = (
        None  # first row only, when retrieval re-embedded
    )


class RetrieveResponse(BaseModel):
    results: list[RetrievedRow]
    degraded: dict = {}  # {"bm25": [graph...], "identity": true} — partial-channel report


class ReadResponse(BaseModel):
    graph_name: str
    file_id: str
    content: str
    truncated: bool
    chunk_count: int
```
Error envelope: FastAPI default {detail} for 422; app-level 400/404/503 as `{"error": "<CODE>", "message": ...}`.

- [ ] Failing tests: extra field refused (`user_id` in body → 422-style ValidationError from model_validate); bad graph_name char → ValidationError; k=0 → ValidationError; RetrieveResponse serializes rows.
- [ ] Implement; run PASS; ruff green; commit `feat(retrieval-service): v1 request/response contract`.

### Task 3: Ports + pure core (RRF, label pass, ceiling, assembly of fused order)

**Files:** Create `retrieval_service/ports.py`, `retrieval_service/core/{__init__,policy}.py`, `tests/test_core_policy.py`.

**Interfaces (produces):**
```python
# ports.py — Protocols + dataclasses
@dataclass class RetrievedChunk: key; text; score; chunk_labels: list[str]; file_ids: list[str]|None=None; graph_name=""; repo_id=None; bundle_version=None; embedding: list|None=None
@dataclass class EmbeddedQuery: raw_text; prefixed_text; embedding: list[float]
@dataclass class ResolvedIdentity: concept_id; repo_id; bundle_version
@dataclass class ScoredCandidate: text; score: float; position: int
@dataclass class ReadResult: content: str; truncated: bool; chunk_count: int
class CorpusReader(Protocol):   # dense/bm25 legs + enrichment + read
    def dense_search(self, graph_name, embedding, k, score_threshold, labels, filter_strategy) -> list[RetrievedChunk]: ...
    def bm25_search(self, graph_name, query, labels, filter_strategy) -> list[RetrievedChunk]: ...
    def enrich_file_ids(self, graph_name, chunks) -> None: ...
    def read_chunks(self, graph_name, file_id, max_chunks) -> ReadResult: ...
class IdentityResolver(Protocol):
    def resolve(self, graph_name, concept_ids: list[str]) -> dict[str, ResolvedIdentity]: ...
class EmbeddingSource(Protocol):
    def embed_query(self, text) -> EmbeddedQuery: ...
class RerankingSource(Protocol):
    def rerank(self, query, texts, strategy, top_n, threshold, chunk_embeddings=None, query_embedding=None) -> list[ScoredCandidate]: ...

# core/policy.py — PURE (no I/O imports; stdlib only)
def normalize_chunk_id(chunk_id) -> str|None
def chunk_passes_label_filter(chunk_labels, labels_to_filter, filter_strategy) -> bool
def rrf_fuse(dense, bm25, k=60, dense_weight=1.0, lexical_weight=1.0) -> list   # items {"chunk": RetrievedChunk, "score": float}
def apply_ceiling(chunks, allowed_repos) -> list   # drop rows whose repo_id is set and not in allowed; rows with no repo_id PASS (nothing to narrow against)
def fuse_candidates(dense, bm25, *, k, hybrid_enabled, rrf_k, dense_weight, lexical_weight) -> (list, degraded:bool)
```
`rrf_fuse` ports legacy `rrf_fuse` verbatim semantics (weighted RRF, per-channel dedup best rank kept, `__unkeyed_N` distinct, sorted desc — Python stable sort keeps dense-first insertion on ties). Threshold AFTER cut is the caller's (adapter) job — pinned in Task 7.

- [ ] Failing tests porting legacy behavior: two-channel fusion score arithmetic (rank 1 dense + rank 1 bm25 → w/(k+1) + w/(k+1)); per-channel dedup keeps best rank; unkeyed docs stay distinct; tie order dense-first; `apply_ceiling` drops an out-of-set repo row, keeps in-set, keeps repo-less; label filter AND/OR/empty semantics.
- [ ] Implement; PASS; ruff; commit `feat(retrieval-service): ports and the pure retrieval policy core`.

### Task 4: TEI embedding adapter + query-instruction port

**Files:** Create `retrieval_service/adapters/__init__.py`, `retrieval_service/adapters/query_instruction.py`, `retrieval_service/adapters/tei_embedding.py`, `tests/test_adapter_tei_embedding.py`.

**Interfaces (produces):** `TeiEmbeddingAdapter(endpoint, connect_timeout_seconds=30.0, total_timeout_seconds=300.0, transport=None, tls_verify=True, bearer="").embed(text) -> EmbeddedQuery` — port of agent's `tei_embedding.py` (same body `{"inputs": [prefixed]}`, [[floats]] shape check, error surfaces). `get_query_instruction(model_id)` + `resolve_embed_model()` + `TEI_EMBED_MODEL` read — port of agent's `query_instruction.py` verbatim (check that file during impl; it is self-contained).

- [ ] Failing tests (httpx.MockTransport): prefixed text sent when instruction resolves; raw passthrough when None; non-200 → RuntimeError naming status+endpoint; misshaped body → RuntimeError; happy path returns floats.
- [ ] Implement; PASS; ruff; commit `feat(retrieval-service): TEI embedding adapter and the query-instruction contract`.

### Task 5: TEI reranking adapter (the TEI call + the five selection strategies)

**Files:** Create `retrieval_service/adapters/tei_reranking.py`, `tests/test_adapter_tei_reranking.py`.

**Interfaces (produces):** `TeiRerankingAdapter(endpoint, rerank_timeout_seconds, connect_timeout_seconds, top_n, threshold, strategy, calibration="none", temperature=1.0, adaptive_config, transport=None, tls_verify=True, bearer="")` with `.rerank(query, texts, chunk_embeddings=None, query_embedding=None) -> list[ScoredCandidate]` and `.calibrate(score) -> float`. Port of agent's `tei_reranking.py` + `adaptive_context_selection` verbatim (strategies: slice/threshold/slice_threshold/knee_threshold/adaptive; 422+Validation → RerankerInputTooLongError; other non-200/non-list → RuntimeError; out-of-range TEI index skips doc; adaptive hard-fails without aligned embeddings). `RerankerInputTooLongError(RuntimeError)` defined here (agent defines it in retrieval.py — check import path; self-contain it).
`AdaptiveConfig` fields port from agent `env_config.py` (read names+defaults during impl: `AGENT_RERANK_*`? — NO: the ADAPTIVE knobs on the legacy chain are `RERANKING_*`/`ADAPTIVE_*`; read agent's env_config AdaptiveConfig.load() env names and carry THE SAME names).

- [ ] Failing tests: each strategy's selection over a fixed decoded list; 422 mapping; non-200 mapping; count-mismatch warning path; adaptive happy + misaligned hard-fail; calibrate none/sigmoid/overflow.
- [ ] Implement; PASS; ruff; commit `feat(retrieval-service): TEI reranking adapter with the recorded selection strategies`.

### Task 6: okf-server batched identity client

**Files:** Create `retrieval_service/adapters/okf_identity.py`, `tests/test_adapter_okf_identity.py`.

**Interfaces (produces):** `OkfIdentityAdapter(url, client_id, client_secret, token_url, transport=None)` with `.resolve(graph_name, concept_ids: list[str]) -> dict[str, ResolvedIdentity]`. Ports legacy `_resolve_identity_join`/`_service_token`/`_post_oauth_token`: client-credentials grant, token cached until 60 s before expiry (`max(30, expires_in-60)`), unique pairs deduped, 500-pair slicing, response rows mapped back onto every key sharing the file id, `resolved:false` rows skipped. Unconfigured (empty quadruple) → adapter not assembled; the CALLER treats `IdentityResolver is None` as skip-with-one-warn (config state). Transport errors raise; the corpus layer catches + leaves metadata as-is (Task 7).

- [ ] Failing tests (MockTransport): token minted once then reused (second call no token request); 500-slicing issues ceil(n/500) posts; resolved+unresolved mapping; same concept id on two keys → both enriched; endpoint 500 → raises (caller degrades).
- [ ] Implement; PASS; ruff; commit `feat(retrieval-service): okf-server batched identity resolver adapter`.

### Task 7: Arango corpus reader

**Files:** Create `retrieval_service/adapters/arango_corpus.py`, `tests/test_adapter_arango_corpus.py`.

**Interfaces (produces):** `ArangoCorpusAdapter(db, config-objects, identity: IdentityResolver|None)` implementing `CorpusReader`:
- `dense_search`: the agent-recorded AQL (filter clause pre-SORT, `COSINE_SIMILARITY`/`L2_DISTANCE` per strategy + DESC/ASC, `LIMIT k`, RETURN key/text/embedding/score) then Python: skip null-score rows, float(), threshold AFTER the cut, defense-in-depth label post-filter. Every blocking call via `asyncio.to_thread`.
- `bm25_search`: legacy `_bm25_search` AQL (ANALYZER TOKENS, bind-var analyzer/query/n, BM25 score, label clause + Python re-check). Candidate cap `max(k, RETRIEVER_HYBRID_BM25_CANDIDATES)`.
- `_check_bm25_view`: port legacy link-SPEC verification (view properties, link on `<g>_SOURCE`, analyzer membership, text+chunk_labels fields, includeAllFields rule, per-field analyzer override drift), TTL 60 s monotonic cache, episode-discipline warnings (missing/drift:signature/check_error), never raises.
- `enrich_file_ids`: batched AQL `FILTER doc._key IN @chunk_ids` → `file_ids=[fid]|[]`.
- `enrich_identity`: when identity resolver present — unique file ids → resolver → repo_id/bundle_version written in place; resolver failure caught → logged, chunks left as-is, `identity_degraded=True` reported.
- `read_chunks`: port of agent `chunks.py` AQL (bind `@collection`, `FILTER doc.file_id == @file_id SORT doc._key ASC LIMIT @max_chunks+1`, join "\n\n", truncated flag).
- Graph/collection validation (legacy `_extract_for_graph` pre-flight): graph exists, vertex collection in graph, count > 0 — each failure returns []/logged (leg shapes, not exceptions); graph names pre-validated by contract.
Fake db in tests: object with `.aql.execute(aql, bind_vars)`, `.view(name)`, `.has_graph`, `.graph(name).has_vertex_collection`, `.collection(name).count()` — asserting the exact AQL strings + bind vars the legacy module produces (copy the AQL templates verbatim).

- [ ] Failing tests: dense AQL text + bind vars + cut-then-threshold order (synthetic rows prove a 4th-ranked row above threshold is NOT admitted past a k=3 cut); BM25 spec check verdicts (missing/drift-analyzer/drift-field/good+TTL/good-then-drift); enrichment shapes; read_chunks truncation; ceiling narrowing via fuse path; identity failure leaves metadata + degrades flag.
- [ ] Implement; PASS; ruff; commit `feat(retrieval-service): ArangoDB corpus reader with the ported legs and enrichment`.

### Task 8: Host — assembly, app, endpoints

**Files:** Create `tracing.py` (trim agent's to `setup_tracing`-equivalent no-op gate + JSON access log or minimal — keep SMALL: OTel init gated on ENABLE_OBSERVABILITY, otherwise no-op), `assembly.py`, `app.py`, `tests/test_app_endpoints.py`.

**Interfaces (produces):**
- `assembly.py`: `build_assembly() -> Assembly` — constructs adapters from config; fail-closed: missing `ARANGO_PASSWORD` or `TEI_EMBEDDING_ENDPOINT`/`TEI_RERANKING_ENDPOINT` → the RETRIEVE/READ paths answer `503 {"error":"service_unconfigured","message": names the knob}` (constructed lazily per request like agent's lazy assembly, or at startup with /ready failing — CHOOSE startup: /ready fails until resolvable, matching R5's ready-fails posture; construct adapters at first request, readiness reports unresolved knobs).
- `app.py`: FastAPI, lifespan builds assembly; `/healthz` → `{"status":"ok"}`; `/ready` → 200 when arango reachable (db.version()) + knobs resolved, 503 naming what is missing; `POST /v1/retrieve`: 422 via contract; per-graph legs (sequential; leg exception → [] + `degraded`), `fuse_candidates` per graph (Level-1), cross-graph Level-2 RRF (port `_merge_per_graph_results` — key `(graph_name, chunk_key)`, unweighted `1/(rrf_k+rank)`, truncate `min(k, 200)`), ceiling, identity enrichment, optional rerank+selection, response. `POST /v1/read`: graph validation, read_chunks, ceiling refusal when resolved repo ∉ allowed_repos → `404 {"error":"read_refused"}` (indistinguishable from missing — no signal). Request `embedding` honored (skip re-embed); else EmbeddingSource.
- Rerank path: `rerank=true` → texts from fused rows → RerankingSource → selected rows re-ordered; adaptive → chunk_embeddings attached rows.

- [ ] Failing tests (TestClient + fake adapters injected into a test assembly): dense query happy path shape (all D11 fields); BM25-only graph (no view → dense-only + degraded note); hybrid fusion order; graph_names validation 422; extra field 422; unconfigured knob 503 naming it; read happy + truncated; read ceiling refusal 404; rerank=true exercises RerankingSource (fake); embedding round-trip on first row.
- [ ] Implement; PASS; ruff; commit `feat(retrieval-service): FastAPI host with the versioned retrieve and read surface`.

### Task 9: Architecture test + planted-violation proof

**Files:** Create `tests/test_architecture.py`.

- [ ] Test 1 (refusal): walk SHIPPED modules (`app.py`, `assembly.py`, `tracing.py`, `retrieval_service/**/*.py`) with AST; any import whose top-level name is `comps` / module path containing `genieai_retriever` / `genie-ai-overlay` / `genie_ai_overlay` FAILS naming module+line.
- [ ] Test 2 (hexagon): `core/` imports no I/O module (httpx, arango, fastapi, uvicorn); `ports.py` imports stdlib only; adapters import `ports`/`core`/config, never `app`/`assembly`; `app`/`assembly` import everything except `comps`/overlay.
- [ ] PROVE RED: `git stash`-free method — temporarily append `from comps import OpeaComponent  # planted` to `retrieval_service/core/policy.py`, run the test, observe FAIL naming the planted line, revert the file (verify with git diff empty).
- [ ] Commit `test(retrieval-service): architecture ratchet — no comps, no overlay, hexagon layers`.

### Task 10: Dockerfile

**Files:** Create `components/retrieval-service/Dockerfile`.

Port agent-service Dockerfile shape: python:3.11-slim, uid 10002 user `rtsvc`, CACHE_BUST apt layer, COPY requirements + install, COPY app.py assembly.py tracing.py retrieval_service/, USER, EXPOSE 7010, HEALTHCHECK urllib /ready:7010, CMD uvicorn app:app --host 0.0.0.0 --port 7010 (single worker).

- [ ] Commit `feat(retrieval-service): container image`.

### Task 11: Deployment wiring — compose, chart, parity allowlist, CI lanes, chart bump

**Files:** Modify `docker-compose.yaml`, `charts/genieai-umbrella/{Chart.yaml,values.yaml,values.schema.json}`, create `charts/genieai-umbrella/templates/services/retrieval-service.yaml`, modify `scripts/ci/config-parity-allowlist.json`, `.gitlab-ci.yml`.

- [ ] **Compose block** (mirror agent-service hardening: profiles [agent], cap_drop ALL, no-new-privileges, restart unless-stopped, fluent logging): env rows — `ARANGO_URL/ARANGO_USERNAME/ARANGO_PASSWORD/ARANGO_DB` (`${ARANGO_USERNAME:-root}` convention; own-credential overrides documented), `ARANGO_GRAPH_NAME`, `TEI_EMBEDDING_ENDPOINT=${EMBEDDING_SERVICE_URL:-http://tei:80}`, `TEI_RERANKING_ENDPOINT=${RERANKER_SERVICE_URL:-http://tei_reranker:80}`, `TEI_EMBED_MODEL` + `EMBEDDING_QUERY_INSTRUCTIONS` (SAME derivation rows the agent block carries — copy them), `OKF_ENABLED`, `OKF_IDENTITY_JOIN_URL` (derived from okf-server when pillar on — copy the legacy retriever block's row), `OKF_IDENTITY_CLIENT_ID/SECRET`, `OKF_KEYCLOAK_TOKEN_URL`, `RERANKING_STRATEGY`, `RERANKER_TOP_N`, the `RETRIEVER_HYBRID_*` rows the service reads, `LOG_LEVEL`, `ENABLE_OBSERVABILITY`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_SERVICE_NAME=retrieval-service`.
- [ ] **Chart template** gated `agent.enabled` (the tier's switch — the compose profile's twin; header comment states why there is no separate flag): `genieai-umbrella.serviceDeployment` factory ($services merge "retrievalService", component "retrieval-service", port 7010), Service, Deployment env rows mirroring compose (in-cluster derivations via the same helpers the agent template uses: arango from data.arangodb, TEI from GPU block, okf-server URL when okf.enabled), NO ingress NetworkPolicy rows (nothing calls it — the header says #2464 wires the caller), egress rows: DNS, ArangoDB 8529 (ipBlock 0.0.0.0/0 — the agent policy's "pending verified peer labels" convention), okf-server podSelector 3002 gated okf.enabled, keycloak pods 8080 (token endpoint for the identity join), tei 80 / tei-reranker 80 per GPU mode, OTLP.
- [ ] **values.yaml** `retrieval:` block: `server: {image: {repository: genie-ai-retrieval-service, tag: ""}, replicas: 1, securityContext {runAsNonRoot, runAsUser 10002, drop ALL}, resources, env: {}}` + comments. values.schema.json rows for the new surface.
- [ ] **Chart.yaml** version bump (read current → +1), appVersion mirrored.
- [ ] **config-parity-allowlist.json**: `"retrieval-service": {"compose": "retrieval-service", "chart": "retrieval-service", mayDiffer: {in-cluster address rows, ENABLE_OBSERVABILITY, OTEL endpoint — copy the agent-service entries' wording for the rows that apply}}`.
- [ ] **.gitlab-ci.yml**: `lint:retrieval-service` (ruff check app.py assembly.py tracing.py retrieval_service/ tests/), `test:retrieval-service` (pip install -r requirements-test.txt; pytest tests/ -q --junitxml), `build:retrieval-service` (CONTEXT components/retrieval-service, IMAGE_NAME genie-ai-retrieval-service — copy build:agent-service's variable set), `scan:retrieval-service`, `promote:retrieval-service`. Rules mirror the agent lanes' changes-path patterns + tag/web.
- [ ] **Local gates** (helm via `rtk proxy helm`): `helm dependency update charts/genieai-umbrella`, `helm lint --strict charts/genieai-umbrella/`, render with `-n genieai` + render-base-flags + agent tier on (`--set agent.enabled=true $(cat charts/ci/render-agent-flags)`) → parse; `python3 scripts/ci/config-parity-check.py /tmp/rendered.yaml`; `python3 scripts/ci/chart-version-check.py` (per its CLI); `python3 scripts/ci/values-surface-check.py` + `env-types-check.py` + `instance-count-check.py` + `networkpolicy-crosscheck.py` + `render-guards-check.sh` (each per its help; fix what they name). Every gate green before commit.
- [ ] Commit `feat(retrieval-service): compose and chart deployment in the agent tier (chart 0.2.N+1)`.

### Task 12: Parity harness + LIVE parity proof

**Files:** Create `components/retrieval-service/tests/test_parity_legacy_retriever.py`.

Double skip-guard: skip unless env `RETRIETY_PARITY_ARANGO_URL` (typo-guard: name it `RETRIEVAL_PARITY_ARANGO_URL`) AND `RETRIEVAL_PARITY_LEGACY_ROOT` point at the overlay checkout. Harness installs a minimal `comps` stub into sys.modules (OpeaComponent, OpeaComponentRegistry.register no-op, CustomLogger→logging, EmbedDoc, ServiceType, proto pydantic models with `model_dump`), then imports the legacy module. Deterministic embedder: pure char-trigram hashing → 16-dim normalized vector, shared by both sides (legacy: monkeypatch `HuggingFaceEndpointEmbeddings` etc. in the legacy module namespace; service: FakeEmbeddingSource). Seed temp DB (name `parity_2411_<ts>`, DROPPED in fixture teardown): graphs `GRAPH` + `OKF_PARITY_V1` (edge defs HAS_SOURCE/LINKS_TO minimal), `<g>_SOURCE` chunks (text/embedding/chunk_labels/file_id), `<g>_BM25_VIEW` (text_en, fields text+chunk_labels), plus `PARITY_DENSEONLY` without a view. Queries: dense-pure, BM25-rescue (lexical term the dense top-k misses), hybrid both-channels, label-filtered. Compare: row count, key ORDER, key set, score tolerance 1e-9, per-row field-set shape. Legacy side: `GenieaiArangoRetriever` `_extract_for_graph` per graph; service side: its corpus+policy path with identical params.

- [ ] Write harness; run unit-level with a fake db offline first (shape assertions only).
- [ ] LIVE: discover cluster (`kubectl config current-context`, arango svc in genieai ns), port-forward, create temp DB + seed via python-arango script, run parity INSIDE a venv carrying BOTH dep trees (overlay retriever pins + service deps; `uv venv` + targeted installs), record verdict (per-query PASS/FAIL + field-shape diff) into `/tmp/parity-verdict.md` → summarized in the MR. Cleanup: drop temp DB, verify gone, kill port-forward. Report cleanup.
- [ ] Any parity MISMATCH: fix the service port (never the test's expectations without understanding) — systematic-debugging skill if non-obvious.
- [ ] Commit `test(retrieval-service): live parity harness against the legacy retriever` (the harness file; verdict lives in the MR text).

### Task 13: CHANGELOG + README, full local gates, draft MR

- [ ] CHANGELOG `[Unreleased]` → `### Added`: one entry (service exists, :7010, contract, deployment wiring, knob family, nothing switched, #2464 wires the caller; operator-facing: agent tier on ⇒ service deploys; credential rows; not wired to any caller).
- [ ] README.md: what it is, contract, knob table, credential model, what is NOT carried (traversal/fan-out/routing/summarizer/approx flip — with the ADR pointers), auth posture (NetworkPolicy-only).
- [ ] Full local suite: pytest green, ruff green, all chart gates green (Task 11 list), docker-compose config parse (`docker compose config` unavailable — validate YAML parse + profiles semantics by inspection + parity gate).
- [ ] Rebase check: `git fetch origin feat/agentic-foundations/prd && git rebase origin/feat/agentic-foundations/prd` (seat base is the umbrella tip, NOT main — Addition 7's rebase instruction applies to the BASE BRANCH the MR targets).
- [ ] Push, open DRAFT MR → `feat/agentic-foundations/prd`, body: what/why, Closes #2411, parity verdict, gate list, extracted findings (see below), explicit "no merge without orchestrator GO". CI watched with `ci-monitor.sh gitlab <pipeline_id>` via Bash run_in_background.

### Task 14: Review protocol (Addition 8 — run after MR open)

- [ ] Run `python3 /home/jerome/.claude/skills/issue-orchestrator/scripts/review_policy.py --facts <run-facts.json> --log ~/.claude/state/review/issue-2411-review.jsonl --cap 5 --require-global`; on action=global_review invoke `/code-review` once on the full diff. Disposition every finding: smallest FIX / ALREADY HANDLED / EXTRACTED linked issue (new issue, `status::backlog` once, linked under "Extracted findings").
- [ ] Each correction: record BASE_SHA..HEAD_SHA, run `superpowers:requesting-code-review` fix-review (fresh context, ≤3 per chain, clean-or-park). Push corrections.
- [ ] Then `/simplify` → `/test-audit` quality phase (same fix-review chain shape, f=0 cap 3; broad/unknown impact resets c=0 per the standing rule).
- [ ] Finish only when: global + clean scoped reviews cover current HEAD, no reviewer in flight, decision log finish, CI green. Final report → un-draft as the LAST action, then wait for orchestrator GO (never merge).

## Extracted findings expected (file only if genuinely out of scope, each `status::backlog`)

- Approx-search flip (T16 measurement, #2459 owns the flip family) — only if the refusal surfaces a real consumer.
- Least-privilege Arango user for retrieval-service — ALREADY #2457; reference, do not refile.
- vLLM/OpenAI/local embedding backends of the legacy ladder are not carried (TEI is the deployment source) — extract if reviewers read it as a gap.
- Deploy-repo overlay chart-version bump — merge-prep note for the orchestrator, not a repo issue.
