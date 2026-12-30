---
title: "The OPEA ingestion tier"
description: "The surviving OPEA surface — the dataprep ingestion service and its model-serving tier — and where the answering path lives now (the agentic architecture)."
weight: 2
section: "architecture"
mode: reference
persona: developer
owner: "docs-stewards"
last_reviewed: 2026-12-30
---

# The OPEA ingestion tier

GENIE.AI started on the OPEA mega-service framework: a DAG of chat
microservices (chatqna, retriever, reranker, embedding, textgen,
translation) orchestrated by a chatqna service. That family is
**retired** — the answering path is the agentic architecture (the BFF →
agent-service run API; see
[Agent runtime](/docs/operate/agent-runtime/)), and the legacy query
family's code, compose services, chart templates and CI jobs were
deleted (#3127 Phase 2; the git history keeps it).

What survives of the OPEA layer is the **ingestion tier**: the dataprep
microservice (`genie-ai-overlay/dataprep/`), built on the OPEA `comps`
framework, plus the model-serving services it and the answering path
share. This page is the architectural reference for that tier.

> **Audience:** integrators extending ingestion, deployers debugging the
> model tier. For the answering path, see
> [Agent runtime](/docs/operate/agent-runtime/) and the
> [RAG Pipeline]({{< relref "/docs/rag-pipeline" >}}) section.

---

## 1. Service map

```mermaid
graph TB
    DR[Document Repository] -->|client_credentials| DATAPREP[dataprep<br/>Ingestion]
    DATAPREP --> ADB[(ArangoDB)]
    DATAPREP -->|parse| DOCLING[Docling<br/>content extraction]
    DATAPREP -->|LLM labelling + doc context| VLLM[vLLM]
    DATAPREP -->|chunk + query embeddings| TEI_EMB[TEI Embedding]
    AGENT[agent-service] -->|retrieval| RS[retrieval-service]
    RS --> ADB
    RS --> TEI_EMB
    RS --> TEI_RERANK[TEI Reranking]
    AGENT -->|generation| VLLM
```

| Service | Source | Owns | Key contract surface |
|---------|--------|------|----------------------|
| **dataprep** | `genie-ai-overlay/dataprep/genieai_dataprep_arangodb.py` | Docling parse → dynamic-size chunk → contextual prefix (optional) → LLM labeling → vector embedding → ArangoDB write. Emits the `ingestion_log` to the backend. | `POST /v1/dataprep/ingest_file`, `POST /v1/dataprep/retract_file` (called by Document Repository via admin service account) |
| **retrieval-service** | `components/retrieval-service/` | Executes the answering path's search: TEI query embedding → ArangoDB dense/hybrid search → TEI rerank. | the `RETRIEVER_*` / `RERANKER_*` knob surface (see below) |
| **agent-service** | `components/agent-service/` | The governed run loop: budget, cancellation, tools, verdict. The only answering entry point. | `POST /v1/runs` — `docs/agentic-wire-contract.md` |
| **vllm / tei / tei_reranker** | compose `gpu-models` profile, chart `opea.gpu.*` | Model serving, shared by dataprep (labelling, doc context, chunk embedding) and the answering path (generation, query embedding, rerank). | `VLLM_*`, `TEI_EMBEDDING_ENDPOINT`, `TEI_RERANKING_ENDPOINT` |

## 2. The ingestion flow (dataprep)

The dataprep service is the OPEA-derived worker behind every document:
`POST /v1/dataprep/ingest_file` runs Docling parse → dynamic-size chunk →
optional Contextual Retrieval prefix → LLM labeling (guided JSON) →
embedding → ArangoDB write, and reports each phase to the backend's
`ingestion_log`. `POST /v1/dataprep/retract_file` removes a document's
chunks and graph writes. The full stage-by-stage contract, its knobs and
its failure modes:

- [Knowledge Base — Ingestion](/docs/knowledge-base/ingestion/)
- [Contextual Retrieval](/docs/rag-pipeline/contextual-retrieval/)
- [Data Labelling Strategy](/docs/rag-pipeline/data-labeling/)

**Auth:** dataprep accepts a Keycloak `client_credentials` service
account (`KC_DATAPREP_CLIENT_ID/SECRET`), never a user token. It writes
back to document-repository with the `dataprep-service` role.

## 3. The frozen retrieval knob surface

The answering path reads the retrieval knobs the retired query-path
services read, under the SAME names with the SAME code defaults. Since
the corpus split (#2464) the `RETRIEVER_*` / `RERANKING_*` family is
**retrieval-service's deployment configuration** (`components/retrieval-service/retrieval_service/config.py`),
pinned by its parity manifest (#2403); the agent service keeps only
`RERANKER_SCORE_CALIBRATION` / `RERANKER_SCORE_TEMPERATURE` and forwards
the family on the deployed stack (audit: issue #2360; record:
`docs/baselines/v02-opea-query-path-contract.md`). Two recorded
exceptions live in `retrieval_service/adapters/tei/query_instruction.py`
(`TEI_EMBED_MODEL`, `EMBEDDING_QUERY_INSTRUCTIONS`).

Carried 1:1:

| Group | Knobs |
|---|---|
| Retrieval | `RETRIEVER_ARANGO_{SEARCH_MODE, SEARCH_START, DISTANCE_STRATEGY, USE_APPROX_SEARCH, K, SCORE_THRESHOLD, NUM_CENTROIDS, FILTER_STRATEGY}` and the six `RETRIEVER_HYBRID_*` (BM25 analyzer/candidates, dense/lexical weights, RRF k, enabled) |
| Reranking | `RERANKING_STRATEGY`, `RERANKING_THRESHOLD`, `RERANKER_TOP_N`, `RERANKER_SCORE_CALIBRATION`, `RERANKER_SCORE_TEMPERATURE` |
| Embedding | `TEI_EMBEDDING_ENDPOINT`, `TEI_EMBED_MODEL`, `EMBEDDING_QUERY_INSTRUCTIONS` |
| Serving | `VLLM_API_KEY`, `OPENAI_API_KEY`, `ARANGO_*`, the `MODEL_{CONNECT,HUB_EMBED,RERANK}_TIMEOUT_SECONDS` trio, `MODEL_SSL_SKIP_VERIFY` |

**Frozen means frozen:** the adapter accepts the recorded values only
(`RETRIEVER_ARANGO_SEARCH_MODE=vector`, `RETRIEVER_ARANGO_SEARCH_START=chunk`);
anything else refuses at load and every run answers 503
`run_surface_unconfigured` naming the knob. Graph traversal
(`RETRIEVER_ARANGO_TRAVERSAL_*`) and MMR (`LAMBDA_MULT`) are **retired
with the legacy retriever** — they are outside the agent path's recorded
contract (maintainer decision on #2360, 2026-12-06). The legacy
`MULTI_TURN_*` knobs are also retired: the model receives the bounded
`turns` and writes its own standalone retrieval queries.

## 4. Telemetry

dataprep emits OTel spans through the shared `genie-ai-overlay/tracing.py`;
the agent-service and retrieval-service emit their own (Node-free,
OTel SDK init gated by `ENABLE_OBSERVABILITY`). Trace context flows via
W3C `traceparent` — the BFF injects on the first hop, every downstream
service extracts and propagates.

| Span | Emitter | Key attributes |
|------|---------|----------------|
| `dataprep.ingest` / `dataprep.retract` | dataprep | `dataprep.file_type`, `dataprep.file_size_bytes`, `dataprep.file_id` |
| `dataprep.chunking` | dataprep | `dataprep.chunk_count` |
| `dataprep.llm.label_chunk` / `dataprep.llm.label_batch` | dataprep | `dataprep.chunk_index`, `dataprep.llm_attempt`, `dataprep.llm_model`, `dataprep.llm.completion_tokens` |
| the run's spans | agent-service | see `docs/agentic-wire-contract.md` §2 and the [Tracing how-to](/docs/operate/tracing-howto/) |

For the full per-phase breakdown and an end-to-end debug recipe, see
[Debugging with Tracing & Logs](/docs/operate/tracing-howto/).

## 5. Where the retired services went

| Retired | What answered it |
|---|---|
| chatqna (orchestrator, `POST /v1/chatqna`) | the BFF's run relay to agent-service `POST /v1/runs` (`docs/agentic-wire-contract.md`) |
| retriever microservice | retrieval-service (`components/retrieval-service/`) on the agent path |
| reranker microservice | retrieval-service's TEI rerank leg |
| embedding microservice | direct TEI calls from dataprep and retrieval-service |
| textgen microservice | direct vLLM calls (discovery via `/v1/models`) |
| translation microservice | the backend's translation legs (GPU-only on the agentic path) — [Streaming translation](/docs/rag-pipeline/streaming-translation/) |
| the legacy `MULTI_TURN_*` blend/condense family | the model's own query rewriting over the bounded `turns` |
| `CHATQNA_*` prompts and abstention flags | `AGENT_RUN_SYSTEM_PROMPT` and the verdict policy (`AGENT_VERDICT_POLICY`) |
| the synthetic confidence score | the grounding verdict (`grounded`/`ungrounded`/`unverified`); `confidence_score` is `null` on every agentic turn |

## 6. Verifying after a stack update

```bash
# The ingestion tier is healthy
docker compose ps dataprep-arango-service arango-vector-db
# End-to-end smoke: ingest a document, then ask a question whose answer
# is in it — the answer must cite the file (source_documents)
```

A trace that returns fewer spans than expected means one stage silently
no-ops — usually a model endpoint that is reachable but misconfigured
(e.g. TEI pointing at the wrong embedding model).

---

## 7. Where to go next

| Concern | Where |
|---------|-------|
| The answering path | [Agent runtime](/docs/operate/agent-runtime/) |
| The BFF ↔ agent-service seam | `docs/agentic-wire-contract.md` (repo) |
| Ingestion stages (parse, chunk, label, embed) | [Knowledge Base — Ingestion](/docs/knowledge-base/ingestion/) |
| Grounding verdict and citations | [RAG Pipeline → Generation](/docs/rag-pipeline/generation/) |
| Contextual Retrieval | [Contextual Retrieval]({{< relref "/docs/rag-pipeline/contextual-retrieval" >}}) |
| HTTP API shapes | [API Contracts — Backend]({{< relref "/docs/reference/api-contracts" >}}) |
| Live trace debugging | [Tracing how-to](/docs/operate/tracing-howto/) |
