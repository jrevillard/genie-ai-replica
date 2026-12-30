---
title: RAG Pipeline
description: Sovereign retrieval-augmented generation pipeline — hybrid retrieval, reranking, a governed agentic run, and optional translation.
weight: 70
aliases:
  - /docs/rag/
---

The RAG (Retrieval-Augmented Generation) pipeline turns a user question into a
grounded answer drawn from the indexed knowledge base. Every stage runs on
infrastructure you control: no third-party model API is required.

## How a query flows

```
Query → Backend (BFF) → agent-service (governed run) → retrieval-service (Embedding → ArangoDB → Reranker) → vLLM → verdict → [Translation] → Response
```

Every stage emits OpenTelemetry spans, propagated across service boundaries
with the W3C `traceparent` header, so a single query can be traced end to end
in VictoriaTraces and Grafana. See the
[Observability section]({{< relref "/docs/observe" >}}) for the full
debugging workflow.

## Pages in this section

The list is ordered to follow the pipeline end-to-end, from ingest (step 0)
through query and back to the user.

### Core flow

- [Ingestion and chunking]({{< relref "ingestion" >}}) — **step 0** of the
  pipeline: chunking strategies, the contextual-retrieval knobs (`per_chunk`
  vs `doc_level`), the labelling + embedding stage, what gets stored in
  ArangoDB, and per-chunk observability. Pairs with the user-facing
  [Knowledge base → Ingestion]({{< relref "/docs/knowledge-base/ingestion" >}}).
- [Pipeline architecture]({{< relref "pipeline" >}}) — the end-to-end flow,
  service roles, request lifecycle, and configuration surface.
- [Retrieval]({{< relref "retrieval" >}}) — hybrid dense-vector + BM25 retrieval
  over ArangoDB, score thresholds, reciprocal-rank fusion, and label filtering.
- [Reranking]({{< relref "reranking" >}}) — reranker strategies, score
  calibration, and the grounding verdict that replaced the confidence score.
- [Generation]({{< relref "generation" >}}) — the governed run's system
  prompt, the mechanical abstention (the grounding verdict), and translation.
- [Data labelling strategy]({{< relref "data-labeling" >}}) — how ingested
  chunks are labelled against the taxonomy and filtered at retrieve time.
- [Contextual retrieval]({{< relref "contextual-retrieval" >}}) — the on-by-
  default per-chunk context prefix that improves retrieval precision.
- [Streaming translation]({{< relref "streaming-translation" >}}) — translate
  the answer in the target language WHILE the English stream is being
  delivered (unit-by-unit, with markdown AST preservation), gated by
  `STREAMING_TRANSLATION_ENABLED`.
- [Streaming & metadata events]({{< relref "streaming-sse" >}}) — the SSE
  frames the backend writes to the client: `chunk`, the metadata envelope
  (verdict fields, citations), the additive agentic frames
  (`agent_activity`, `agent_verdict`, `agent_pause`), and `done`.

### Knowledge-base alignment

- [Multi-turn retrieval]({{< relref "multi-turn-retrieval" >}}) — how
  follow-up questions retrieve the subject of the previous turn: bounded
  `turns` in, the model's own standalone retrieval queries out.
- [Per-request overrides]({{< relref "per-request-overrides" >}}) — the
  RETIRED v1.5 request-shape record (the agent path carries no per-request
  retrieval overrides).
- [Choosing models]({{< relref "choosing-models" >}}) — model and GPU-profile
  selection for embedding, reranking, generation, and translation.
- [Model capability cache]({{< relref "model-capability-cache" >}}) —
  TTL-cached auto-detection of the model served by a remote vLLM endpoint
  so services pick up model swaps without a restart (`MODEL_DETECT_TTL`).

### Related

- [Knowledge base]({{< relref "/docs/knowledge-base" >}}) — managing the
  documents the pipeline retrieves from (ingestion, taxonomy, lifecycle).

## Design principles

- **Grounded by default.** The run's verification pipeline decides — the
  draft is checked against the evidence it actually served, and an
  unsupported draft is replaced by the standard insufficiency message
  (`insufficient_evidence.required: true`). A mechanism, not a prompt — see
  [Generation → The grounding verdict]({{< relref "generation" >}}#the-grounding-verdict-abstention).
- **Sovereign and self-hosted.** Every model (embedding, reranker, LLM,
  translation) runs on infrastructure you control via vLLM / TEI.
- **Configurable, not hardcoded.** Knobs such as retrieval depth, reranker
  strategy, and the system prompt are environment variables with safe defaults,
  so deployments can tune behaviour without code changes.
- **Observable.** Each stage is an instrumented span (the BFF's server span,
  the agent-service run spans, retrieval-service and vLLM children), making
  latency and retrieval-quality regressions visible in VictoriaTraces and
  VictoriaMetrics.
