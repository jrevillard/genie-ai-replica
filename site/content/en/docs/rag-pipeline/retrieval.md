---
title: Retrieval
description: Hybrid dense-vector + lexical (BM25) retrieval over ArangoDB, reciprocal-rank fusion, and label filtering — the search stage retrieval-service executes for the agent run.
weight: 3
aliases:
  - /docs/rag/retrieval/
mode: how-to
persona: developer
owner: "docs-stewards"
last_reviewed: 2026-12-30
---

Retrieval is the stage that decides **which** chunks of the knowledge base the
run is allowed to see. GENIE.AI does not rely on a single signal: it
fuses **dense-vector** search with **lexical (BM25)** search. The
result is high recall (semantic matches the exact-keyword search would miss)
without losing precision on proper nouns, codes, and rare terms that dense
models handle poorly.

The search stage is **retrieval-service** (`components/retrieval-service/`)
backed by **ArangoDB**, which stores chunks as
documents with three fields used at query time: `text`, `embedding`, and
`file_id`. The agent run reaches it through the agent-service's retrieval
capability.

This page is for developers and deployers who need to tune retrieval quality
or debug why a query returned (or failed to return) a particular chunk.

## Prerequisites

- A running GENIE.AI stack with **retrieval-service** healthy
  (`docker compose ps retrieval-service`).
- ArangoDB seeded — see [Knowledge base → Ingestion]({{< relref "/docs/knowledge-base/ingestion" >}}).
- Familiarity with [Labelling & Taxonomy]({{< relref "/docs/knowledge-base/labelling-taxonomy" >}})
  — labels are how chunks are filtered to a user's intent.

## The signals

### 1. Dense-vector search

The query is embedded with the same model used at ingest time (default
`BAAI/bge-large-en-v1.5`, 1024-dim, configured by `TEI_EMBED_MODEL` /
`EMBEDDING_MODEL_ID`) and
compared against chunk embeddings by cosine similarity. This catches
semantic matches ("how do I renew my permit?" matching a "licence renewal"
chunk).

### 2. Lexical search (BM25)

A BM25 ranking over chunk text catches exact-token matches — IDs, acronyms,
names, legislation references — that dense models tend to blur. Enabled by
`RETRIEVER_HYBRID_RETRIEVAL_ENABLED=true` (the docker-compose runtime
default). Set it to `false` in `.env` to fall back to dense-only.
The lexical analyzer is set by
`RETRIEVER_HYBRID_BM25_ANALYZER` (default `text_en`). The English analyzer
is correct because the corpus is English by construction — do not switch it
for a non-English UI without re-verifying the corpus language and recreating
the BM25 view: the same env var is also the query-time analyzer, so changing
it against an existing view mismatches query analyzer and indexed field and
breaks the BM25 leg (see
[Multilingual Architecture]({{< relref "/docs/architecture/multilingual-ssot" >}})).

> **Retired signal: knowledge-graph traversal.** The legacy retriever could
> follow graph edges from vector-hit chunks. Traversal is NOT part of the
> agent path's recorded contract — the `RETRIEVER_ARANGO_TRAVERSAL_*` knobs
> are retired (maintainer decision on #2360, 2026-12-06), retrieval-service
> does not read them, and the git history keeps the legacy implementation.

## Fusion: reciprocal rank

The dense and lexical result lists are merged with **reciprocal-rank fusion
(RRF)**, a rank-based combiner that does not need the two scores to be on
the same scale. The fusion knobs are independent of the
`RETRIEVER_ARANGO_*` knobs below — those govern the dense-leg candidate
selection only.

| Variable | Default | Meaning |
|---|---|---|
| `RETRIEVER_HYBRID_RETRIEVAL_ENABLED` | `true` (docker-compose) | Master switch. When `false`, the retriever skips the BM25 channel entirely (dense-only). |
| `RETRIEVER_HYBRID_DENSE_WEIGHT` | 1.0 | Weight of the dense-vector ranking. |
| `RETRIEVER_HYBRID_LEXICAL_WEIGHT` | 1.0 | Weight of the BM25 ranking. |
| `RETRIEVER_HYBRID_RRF_K` | 60 | RRF smoothing constant (literature standard). |
| `RETRIEVER_HYBRID_BM25_CANDIDATES` | 50 | BM25 candidate fetch depth before fusion. |
| `RETRIEVER_HYBRID_BM25_ANALYZER` | `text_en` | ArangoSearch analyzer on the text field. Assumes an English corpus — see §2. |

## Label filtering

Every chunk carries one or more **labels** drawn from the service-category
taxonomy (see [Knowledge base → Labelling & Taxonomy]({{< relref "/docs/knowledge-base/labelling-taxonomy" >}})
— the curated vocabulary chunks are labelled against at ingest time).
At query time the retriever applies a label filter so a query only returns
chunks whose labels are relevant to the user's intent (for example,
restricting to a service category). This is what prevents cross-topic bleed
in a multi-domain knowledge base.

The filter travels with the retrieval request: the labels a scoped query
named (the request's `context.labels`) constrain which chunks the search
returns (the agent path carries no per-request label override field; the
retired one is documented in
[Per-request overrides]({{< relref "per-request-overrides" >}}), a
historical record).

The filter speaks ENGLISH — the SSOT the corpus filters on. The tree carries
both spellings of every entity (localized `name` for display, `nameEN` for
the wire), and an empty filtered result stays empty: the run's grounding
verdict answers it (`insufficient_evidence.required: true` — the standard
no-evidence message), and a retry without the filter would answer a
question nobody asked, from a corpus the request never scoped. Both rules are
described in [Data labelling strategy]({{< relref "data-labeling" >}}).

## Knobs

The `RETRIEVER_*` / `RERANKING_*` family is retrieval-service's
deployment configuration (pinned by its parity manifest, #2403); the
surface is frozen to the recorded contract (see
[The OPEA ingestion tier](/docs/architecture/opea-microservices/)). The
legacy in-code fallbacks died with the legacy family — the code default
is retrieval-service's own.

| Variable | Default | Effect |
|---|---|---|
| `RETRIEVER_ARANGO_K` | `20` | Chunks returned after retrieval — the reranker's input set size. |
| `RETRIEVER_ARANGO_SCORE_THRESHOLD` | `0.2` (docker-compose) | Minimum fused score to keep a chunk. |
| `RETRIEVER_ARANGO_SEARCH_MODE` | `vector` | Frozen: `vector` is the only accepted value — anything else refuses at load. |
| `RETRIEVER_ARANGO_SEARCH_START` | `chunk` | Frozen: `chunk` is the only accepted value. |
| `RETRIEVER_ARANGO_FILTER_STRATEGY` | `AND` | `AND` requires every filter label on a chunk; `OR` requires one. |
| `RETRIEVER_ARANGO_DISTANCE_STRATEGY` / `RETRIEVER_ARANGO_USE_APPROX_SEARCH` | (code defaults) | Dense-leg candidate selection tuning. |

Retired knobs, not read by retrieval-service: `RETRIEVER_ARANGO_FETCH_K`,
`RETRIEVER_ARANGO_DISTANCE_THRESHOLD`, `RETRIEVER_ARANGO_LAMBDA_MULT`
(MMR), and the `RETRIEVER_ARANGO_TRAVERSAL_*` family (graph traversal).

> **Tuning order.** Start with the defaults, then adjust
> `RETRIEVER_ARANGO_K` for breadth, and the
> thresholds for precision. Enable hybrid (BM25) when proper nouns, codes,
> or rare terms matter for recall. Enable graph traversal last — it helps
> when a domain is densely cross-referenced but adds latency.

## Embedding-model note

Changing `EMBEDDING_MODEL_ID` requires **re-ingesting** the whole knowledge
base, because existing chunk vectors live in the old model's space. Pick the
embedding model deliberately at deploy time; see
[Choosing models]({{< relref "choosing-models" >}}).

## Verification

After a tuning change, send a known-good query and check the per-chunk spans
in VictoriaTraces (see
[Observability → Traces]({{< relref "/docs/observe" >}})). The
retrieved chunk count and top-K scores should reflect the new thresholds.
Cross-check the `ingestion_log` collection in ArangoDB for label-filter
hits — if zero, the label scope may be too narrow for the test query.

For ArangoDB inspection:

```bash
# In a swarm node:
docker exec $(docker ps --format '{{.Names}}' | grep arango-vector-db | head -1) \
  arangosh --server.endpoint tcp://localhost:8529 \
  --server.authentication true \
  --server.username root --server.password "$ARANGO_PASSWORD" \
  --javascript.execute-string "db._query('FOR d IN chunks LIMIT 1 RETURN {file_id: d.file_id, labels: d.labels}').toArray()"
```

A useful probe of the search path is a scoped chat request whose answer
lives in one labelled document — the `filter_labels` on the stored turn
names the scope the retrieval applied (see
[Streaming & metadata events]({{< relref "streaming-sse" >}})).

## Related

- [Pipeline architecture]({{< relref "pipeline" >}}) — where retrieval fits in
  the end-to-end flow.
- [Reranking]({{< relref "reranking" >}}) — what happens to the chunks
  retrieval returns.
- [Multi-turn retrieval]({{< relref "multi-turn-retrieval" >}}) — how
  `RETRIEVER_HYBRID_RETRIEVAL_ENABLED` interacts with vector-space blending.
- [Per-request overrides]({{< relref "per-request-overrides" >}}) — how to
  override `RETRIEVER_ARANGO_K` etc. on a single chat request.