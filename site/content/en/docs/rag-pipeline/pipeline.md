---
title: Pipeline Architecture
description: End-to-end request lifecycle of a GENIE.AI chat request, from query to grounded, translated response — the agentic answering path.
weight: 2
aliases:
  - /docs/rag/pipeline/
mode: explanation
persona: developer
owner: "docs-stewards"
last_reviewed: 2026-12-30
---

An answer is produced by the **agentic answering path**: the backend
(BFF) owns the turn, the **agent-service** runs a governed loop that
retrieves evidence, drafts the answer, and verifies the draft against
its citations. The retired alternative — the ChatQnA mega-service DAG
— was removed with the legacy query family (#3127 Phase 2); the git
history keeps it.

This page describes the lifecycle of a single chat request — from the
browser submitting a query to the streamed tokens reaching the screen —
and the configuration surface that governs it.

## Service roles

| Stage | Service | Stack | Role |
|---|---|---|---|
| Turn ownership | **Backend (BFF)** | Node.js / Express | Auth, rate limit, conversation history, language resolution, SSE relay, translation legs. |
| Governed run | **agent-service** | Python / FastAPI | The run loop: budget, cancellation, tool dispatch, the grounding verdict. The only answering entry point (`POST /v1/runs`). |
| Search | **retrieval-service** | Python | Query embedding (TEI) → ArangoDB dense/hybrid search → rerank (TEI). |
| Generation | **vLLM** | vLLM (OpenAI-compatible) | Produces the grounded answer. |
| Translation | **backend legs** (optional) | vLLM-hosted translation model | Translates the stream into the user's UI language. |

All services are containerised and communicate over the internal Docker
network. Only the backend (BFF) and the public gateway (Nginx/Envoy) are
reachable from outside the cluster.

## Request lifecycle

```
1. Client (Web/Mobile)
2. → API Gateway (Kong / Envoy)
3. → Backend BFF (Node.js/Express)      — auth, rate limit, history, language
4. → agent-service  POST /v1/runs       — governed run (deadline_ms budget)
   4a. → retrieval-service              — embed → search → rerank → evidence
   4b. → vLLM                           — draft (streamed deltas when enabled)
   4c. → verdict pipeline               — grounding check against citations
5. ← BFF relays: chunk / agent_activity / agent_verdict / metadata / done
```

### Request lifecycle (visual)

```mermaid
flowchart LR
    U[User Query] --> BE[Backend BFF<br/>auth + history + language]
    BE -->|deadline_ms + turns| AG[agent-service<br/>governed run]
    AG --> RS[retrieval-service<br/>embed + search + rerank]
    RS --> ADB[(ArangoDB)]
    RS --> TEI[TEI<br/>embed + rerank]
    AG --> LM[vLLM<br/>grounded answer]
    AG -->|verdict| BE
    LM -->|deltas| AG
    AG -->|seam events| BE
```

### 1. The run request

The BFF validates the JWT, loads the conversation, resolves the
requested language and scope, then opens `POST /v1/runs` on the
agent-service. The request carries `question`, `deadline_ms` (the
remaining budget the caller communicated), `context` (the scope REQUEST,
assembled server-side — never by the model), the caller's `bearer`, the
UI `language`, and the bounded prior `turns`. No identity rides the body
(it is derived from the validated token — ADR agentic-018), and no
budget value rides it (bounds are server configuration).

The full field table and the pre-stream refusals (429 admission, 403
scope, 503 budget/surface):
`docs/agentic-wire-contract.md` §1 (repo).

### 2. Evidence — retrieval + rerank

The agent's retrieval capability executes through retrieval-service:
the query is embedded by TEI, searched against ArangoDB (dense or
hybrid dense+BM25+RRF under `RETRIEVER_HYBRID_RETRIEVAL_ENABLED`), and
the candidates are re-scored by the TEI reranker, which applies the
selection strategy (`slice` default, `threshold`, `knee_threshold`,
`adaptive`, …) and keeps the top `RERANKER_TOP_N` chunks.

The knob surface is the frozen one: same names, same defaults as the
retired query path (`RETRIEVER_ARANGO_*`, `RETRIEVER_HYBRID_*`,
`RERANKING_*` — see
[The OPEA ingestion tier → The frozen retrieval knob surface](/docs/architecture/opea-microservices/#3-the-frozen-retrieval-knob-surface)).
See [Retrieval]({{< relref "retrieval" >}}) and
[Reranking]({{< relref "reranking" >}}).

### 3. Draft + verdict

The agent drafts the answer from the kept evidence with vLLM serving
`VLLM_LLM_MODEL_ID` (compose default **`ibm-granite/granite-4.1-8b`**;
there is no in-code fallback name — the served model is discovered at
`/v1/models`). When the deployment's streaming switch is on
(`STREAMING_TRANSLATION_ENABLED`, default on) the draft's deltas stream
out of the run as `text_message_content` events while the model writes.

After the last text event, the verification pipeline runs the grounding
judge and emits the **verdict**: `grounding_status` (`grounded` /
`ungrounded` / `unverified`), `insufficient_evidence`, and — when
ungrounded — the `grounding_unsupported` quote annotations. Abstention
is a mechanism, not a prompt: the verdict policy
(`AGENT_VERDICT_POLICY`, fail-closed insufficiency) delivers the
standard insufficiency message when the draft cannot be grounded, and
`confidence_score` is `null` on every agentic turn — no synthetic score
is fabricated. See [Generation]({{< relref "generation" >}}).

### 4. The relay — what the client sees

The BFF parses the seam stream and writes every client frame itself:
`chunk` (the answer text), `agent_activity` (tool calls),
`agent_verdict`, `metadata`, `translation`, `done`. The five legacy
frame types are byte-compatible with the pre-agentic dialect; the three
additive ones are ignored by a client that does not know them. The
exact wire format: [Streaming & metadata events]({{< relref "streaming-sse" >}})
and [API Contracts](/docs/reference/api-contracts/).

### 5. Translation (optional)

For multilingual deployments the backend translates the answer into the
user's UI language. The default per-unit relay translates markdown
units as they stream (`STREAMING_TRANSLATION_ENABLED=1`); the
English-then-flip leg is GPU-only. The translation model is served by
`vllm-translation-guardrail` (`VLLM_TRANSLATION_MODEL_ID`).
See [Streaming translation]({{< relref "streaming-translation" >}}).

## Multi-turn

The model — not a blending formula — handles follow-ups: the BFF sends
the bounded prior dialogue (`turns`, capped by
`AGENT_TURNS_MAX_MESSAGES` / `AGENT_TURNS_MAX_CHARS`, default 8 / 12000)
and the agent writes its own standalone retrieval queries from it.
The retired `MULTI_TURN_*` blend/condense knobs do not exist on this
path. See [Multi-Turn Retrieval]({{< relref "multi-turn-retrieval" >}}).

## Configuration surface

| Group | Representative variables |
|---|---|
| Run governance | `AGENT_RUNTIME_ID`, `AGENT_RUN_SYSTEM_PROMPT`, `AGENT_VERDICT_POLICY`, `AGENT_RUN_MAX_MODEL_CALLS`, `AGENT_RUN_MAX_STEPS`, `AGENT_TURNS_MAX_MESSAGES`, `AGENT_TURNS_MAX_CHARS`, `AGENT_UPSTREAM_TIMEOUT_MS` |
| Retrieval (frozen surface) | `RETRIEVER_ARANGO_K`, `RETRIEVER_ARANGO_SEARCH_MODE`, `RETRIEVER_HYBRID_RETRIEVAL_ENABLED`, `RETRIEVER_HYBRID_*`, `RETRIEVER_ARANGO_FILTER_STRATEGY` |
| Reranker | `RERANKING_STRATEGY`, `RERANKER_TOP_N`, `RERANKING_THRESHOLD`, `RERANKER_SCORE_CALIBRATION`, `RERANKER_SCORE_TEMPERATURE` |
| Models | `VLLM_LLM_MODEL_ID`, `VLLM_TRANSLATION_MODEL_ID`, `TEI_EMBED_MODEL`, `EMBEDDING_QUERY_INSTRUCTIONS` |
| Translation | `STREAMING_TRANSLATION_ENABLED`, `GPU_NODE_HOST`, `TRANSLATION_BACKEND` |
| Contextual (ingest-time) | `CONTEXTUAL_RETRIEVAL_ENABLED`, `CONTEXTUAL_STRATEGY`, `CONTEXTUAL_LABEL_RAW` |

> **Two-tier prompt priority.** `AGENT_RUN_SYSTEM_PROMPT` (env,
> highest) overrides the built-in production default (lowest). The
> canonical default lives in
> `components/agent-service/agent/prompt.py` (`PRODUCTION_SYSTEM_PROMPT`).

See the top-level `env` file for the canonical variable list and
[Choosing models]({{< relref "choosing-models" >}}) for model/GPU-profile
guidance.

## Tracing

The BFF injects a W3C `traceparent`; agent-service and retrieval-service
propagate it to vLLM, TEI and ArangoDB, so a single user query produces
one contiguous trace in VictoriaTraces / Grafana. dataprep's ingest
spans ride the same collector. See
[Observability]({{< relref "/docs/observe" >}}) and the
[Tracing how-to](/docs/operate/tracing-howto/) for the per-stage
attribute reference.

> **Verification recipe.** After sending a chat request, open the
> resulting `trace_id` in VictoriaTraces (or Grafana → Explore) — one
> contiguous trace should span Backend, agent-service,
> retrieval-service and vLLM. If the chain breaks, the span link is
> missing — check that `traceparent` is forwarded by your ingress and
> that `OTEL_EXPORTER_OTLP_ENDPOINT` is set on the services.

## Related

- [Agent runtime](/docs/operate/agent-runtime/) — runtimes and the frozen knob surface.
- [Streaming & metadata events]({{< relref "streaming-sse" >}}) — the client frames.
- [Retrieval]({{< relref "retrieval" >}}) / [Reranking]({{< relref "reranking" >}}) — the search stage.
- [Generation]({{< relref "generation" >}}) — the verdict and translation.
