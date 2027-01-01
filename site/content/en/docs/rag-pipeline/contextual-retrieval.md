---
title: Contextual Retrieval
description: On-by-default per-chunk context prefix that improves retrieval precision by embedding chunks with their source context.
weight: 6
aliases:
  - /docs/rag/contextual-retrieval/
mode: explanation
persona: developer
owner: "docs-stewards"
last_reviewed: 2026-09-18
---

Standard retrieval embeds each chunk in isolation. A chunk removed from its
section can be hard to match: a paragraph about "renewing it" will not
retrieve well for a query about "permit renewal" because the chunk alone
does not say what "it" is. **Contextual Retrieval** (an Anthropic-style
technique) fixes this by prepending a short, LLM-generated **doc-context
prefix** to each chunk *before* it is embedded and labelled, so the chunk's
vector carries its surrounding meaning.

This feature is **on by default** (`CONTEXTUAL_RETRIEVAL_ENABLED=true`). It
is an **ingest-time** operation: it costs one extra LLM call per chunk (or
per document) at ingestion, and zero at query time. It never blocks
ingestion — if context generation fails for a chunk, the raw chunk is
embedded as a fallback.

This page is for developers tuning dataprep and operators debugging why
chunks are (or are not) landing well in the vector space.

## Prerequisites

- The Dataprep service is deployed with OPEA / vLLM available
  (`docker service ls | grep dataprep-arango-service`).
- The context-generation LLM (default = `VLLM_LLM_MODEL_ID`) supports
  OpenAI-compatible guided JSON output (`response_format={"type":
  "json_object"}`, returning `{"context": "..."}`). Validated on
  `ibm-granite/granite-4.1-8b`. See
  [Choosing models]({{< relref "choosing-models" >}}).
- Familiarity with [Knowledge base → Ingestion]({{< relref "/docs/knowledge-base/ingestion" >}})
  — Contextual Retrieval is an ingest-time enrichment.

## Configuration

| Variable | Default | Effect |
|---|---|---|
| `CONTEXTUAL_RETRIEVAL_ENABLED` | `true` | Master switch. On by default; set `false` to disable (a no-op beyond skipping context generation). |
| `CONTEXTUAL_STRATEGY` | `per_chunk` | Strategy selector. Both docker-compose and env-template now default to `per_chunk` (one context per chunk — the Anthropic recipe); `doc_level` is a cheaper opt-in. |
| `DATAPREP_CONTEXTUAL_MODEL` | _(reuses `VLLM_LLM_MODEL_ID`)_ | Model for context generation. Empty = reuse `VLLM_LLM_MODEL_ID`. Must support guided JSON. |
| `DATAPREP_CONTEXTUAL_DOC_BUDGET` | `0` | Max chars of doc text fed to the context LLM when `CONTEXTUAL_STRATEGY=per_chunk`. `0` = **derived** from the context window the endpoint actually serves (discovered at runtime from `VLLM_ENDPOINT`). `>0` sets a maximum: the served window caps it whenever that window is known, so a budget copied from a larger-window deployment cannot overflow a small one. `<0` disables contextualization for the document. |
| `DATAPREP_CONTEXTUAL_DOC_BUDGET_DOC_LEVEL` | `100000` | Max chars of doc text fed to the context LLM when `CONTEXTUAL_STRATEGY=doc_level`. A maximum, not a pin: the served window caps it (100 000 chars ≈ 25 000 tokens fit the default 65 536-token window; a 4096-token deployment gets ~13 500). When the window cannot be discovered at all, this shipped default still fails closed rather than being sent into a window nobody can vouch for. |
| `DATAPREP_MAX_MODEL_LEN` | `0` | The context window (tokens) dataprep sizes document contexts against. `0` = discover it at runtime from `VLLM_ENDPOINT`: the window of the model the requests name (`DATAPREP_CONTEXTUAL_MODEL`, else `VLLM_MODEL_ID`), even when the endpoint lists that model after another one. Set `>0` to state the window — the only lever on a strict OpenAI-compatible provider (its `/v1/models` carries no `max_model_len`). An override wins over discovery, so it also disables the per-model lookup: state it only when discovery cannot answer. |
| `DATAPREP_CONTEXTUAL_MAX_TOKENS` | `512` | Max OUTPUT tokens of generated context (avoids truncation under load; the model writes ~196). |
| `CONTEXTUAL_LABEL_RAW` | `true` | Decoupled mode: label the **raw** chunk but embed the **contextualised** chunk. |

## Strategies

- **`per_chunk`** (default — docker-compose, env template, code) — one
  context-generation call per chunk. Each chunk gets a context tailored to
  its own section; this is the canonical Anthropic recipe. Highest
  precision, highest cost (N calls for N chunks). Choose it when retrieval
  precision on individual chunks matters more than ingest cost.
- **`doc_level`** (opt-in) — one context-generation call per document, and
  the *same* context is prepended to every chunk in that document. N×
  cheaper than `per_chunk`, and enough to propagate the document's subject
  into every chunk's vector. The right choice for cost-sensitive deployments
  where subject propagation is the goal.

The choice is one env var: `CONTEXTUAL_STRATEGY=per_chunk|doc_level`.
Both can be re-applied to a corpus by re-ingesting.

## Decoupled labelling (`CONTEXTUAL_LABEL_RAW`)

On by default. The pipeline labels the **raw** chunk (preserving label
precision) while embedding the **contextualised** chunk (propagating the
subject via the vector). A/B testing showed that feeding the generated
context *to the labeler* distorts labelling — broad doc-level context
over-labels (~×3.6), focused per-chunk context under-labels (many empty
label sets). Labelling the raw chunk restores precision (~2.3 labels/
chunk) while the embedding still carries the subject. Set `false` only if
you want the labeler to see the context too.

## Resilience

- Context generation **never blocks ingestion**. On failure (model error,
  `0/N` JSON, timeout), the raw chunk is embedded and an error is logged
  so operators notice.
- Check VictoriaLogs for `dataprep.contextual.failure` events; if you see
  >5% of chunks failing, the contextual model is misconfigured and you
  are running on raw embeddings (silently degraded retrieval).
- Prefix caching (`--enable-prefix-caching` on vLLM) substantially
  reduces the cost of `per_chunk`, because the shared document text is
  cached across the per-chunk calls. In internal benchmarks this cut
  per-chunk context-generation cost by ~80% on multi-section documents.

## Model requirement

The context-generation model must support OpenAI-compatible guided JSON
output (`response_format={"type": "json_object"}`, returning
`{"context": "..."}`). Validated on `ibm-granite/granite-4.1-8b`. See
[Choosing models]({{< relref "choosing-models" >}}).

> **Disabling.** To run plain (non-contextual) retrieval, set
> `CONTEXTUAL_RETRIEVAL_ENABLED=false`. Everything else continues to
> work; chunks are simply embedded and labelled without the context
> prefix. Set `CONTEXTUAL_RETRIEVAL_ENABLED=false` only if you have a
> specific reason — the on-by-default behaviour is the recommended
> default.

## Verification

Confirm labels and the contextual prefix landed by inspecting a chunk
in ArangoDB:

```bash
docker exec $(docker ps --format '{{.Names}}' | grep arango-vector-db | head -1) \
  arangosh --server.endpoint tcp://localhost:8529 \
  --server.authentication true \
  --server.username root --server.password "$ARANGO_PASSWORD" \
  --javascript.execute-string 'db._query("FOR d IN chunks FILTER d.file_id==\"<file_id>\" LIMIT 1 RETURN {text: d.text, chunk_text: d.chunk_text, labels: d.labels}").toArray()'
```

You should see `text` (the contextualised chunk used for embedding and
the visible source text in citations), `chunk_text` (the original raw
chunk when `CONTEXTUAL_LABEL_RAW=true`), and `labels` (assigned against
the raw chunk). A missing `chunk_text` field indicates
`CONTEXTUAL_LABEL_RAW=false` or a disabled context pipeline.

### How many of your documents exceed the budget?

Documents are the unit, not chunks. Chunk text lives in the
`<GRAPH>_SOURCE` collections; join it per document and compare the total
against the budget.

**The budget is derived from the window your model endpoint actually
serves**, so it is a property of your deployment, not a constant to copy from
elsewhere. Measured on the shipped defaults (500-character chunks, `per_chunk`
strategy):

| Served context window | Derived document-context budget |
|---|---|
| 65 536 tokens (compose default, `env.rtx6000`) | ≈ **219 700 characters** |
| 4 096 tokens | **no room** — the output reservation alone (512 × 16 tokens) exceeds the window |
| 2 048 tokens (`env.t4`) | **no room** — the same |

With no room the deployment **fails closed**: the document is not
contextualised at all and its chunks are embedded raw, with an ERROR written
to the ingestion log naming the knobs to lower. That is the T4 failure mode
the derived budget exists to make visible — it was silent before.

Substitute your deployment's derived budget for the value below (the default
deployment's ≈ 219 700 is used here):

```aql
FOR d IN `OKF_<your-graph>_SOURCE`
  COLLECT doc = d.file_id, cid = d.concept_id
  AGGREGATE total = SUM(LENGTH(d.chunk_text)), n = LENGTH(d)
  FILTER total > 219700
  RETURN { doc: doc, concept: cid, chars: total, chunks: n }
  LIMIT 50
```

Rows mean truncation — a row with a very large `chars` is a document
mostly invisible to its own context. Use `chunk_text`, **not** `text`:
`text` is the LLM-enriched copy written *after* contextualization, so
measuring against it tells you nothing. On deployments running an older
image the truncation itself is invisible in the UI — grep the container
log instead:

```bash
docker logs "$(docker ps --filter name=dataprep -q | head -1)" --since 24h 2>&1 \
  | grep -i "document context truncated"
```

The message names the budget, the percentage of the document that was
kept, and the chunk count. Batches falling back to raw text, or an error
at a `0/{total} chunks contextualized` guard, mean contextualization is
effectively **off** for that document — most likely a context-window
overflow on a small-GPU profile.

## Related

- [Knowledge base → Ingestion]({{< relref "/docs/knowledge-base/ingestion" >}})
  — how the dataprep pipeline fits together.
- [Data labelling]({{< relref "data-labeling" >}}) — how labels are
  assigned and what `file_labels` scopes them to.
- [Choosing models]({{< relref "choosing-models" >}}) — model trade-offs
  for the context-generation LLM.