---
title: Reranking
description: Cross-encoder reranking strategies, score calibration, and the grounding verdict that replaced the legacy confidence score.
weight: 4
aliases:
  - /docs/rag/reranking/
mode: how-to
persona: developer
owner: "docs-stewards"
last_reviewed: 2026-12-30
---

Retrieval hands the reranker a candidate set of chunks; the reranker's job
is to re-order them by **true relevance** to the query and decide **how
many** (if any) are good enough to send to the model. A cross-encoder reranker
is more accurate than the bi-encoder used for retrieval because it reads the
query and each chunk together, but it is also slower — which is why it runs
only on the small candidate set, not the whole corpus.

The rerank leg runs inside **retrieval-service** against the TEI reranking
endpoint (`TEI_RERANKING_ENDPOINT`); the default reranker model is
`BAAI/bge-reranker-v2-m3` (set via `RERANKER_MODEL_ID`).

This page is for developers tuning the reranker and operators debugging
what reaches the run's context window.

## Prerequisites

- Retrieval is returning chunks (see [Retrieval]({{< relref "retrieval" >}})).
- The TEI reranker endpoint is reachable from retrieval-service.
- For strategy debugging, familiarity with VictoriaTraces (per-chunk
  reranker spans) helps.

## Selection strategies

The reranker supports five strategies for turning a scored list into a final
set. Choose one with `RERANKING_STRATEGY` (default `slice`):

| Strategy | How it decides the cut | When to use |
|---|---|---|
| **`slice`** (default) | Top-N by TEI cross-encoder score (`RERANKER_TOP_N` = 3). | Predictable context size. The right default for most deployments. |
| **`adaptive`** | Utility-cost selection: `relevance × novelty − token_cost`; penalises near-duplicates (novelty sigmoid) and large context windows (context decay). | Dynamic context; tune `CONTEXT_DECAY_FACTOR` and friends. |
| **`threshold`** | Keeps every chunk above `RERANKING_THRESHOLD`. | Strict quality gate. |
| **`slice_threshold`** | Top-N, but only chunks that also clear `RERANKING_THRESHOLD`. | Predictable size + a quality floor. |
| **`knee_threshold`** | Keeps chunks up to the largest score drop ("knee"). | Adapts to varied query difficulty. |

An invalid `RERANKING_STRATEGY` is not a boot error: the deployment logs a
warning naming the bad value and falls back to `slice`.

### Adaptive knobs

`adaptive` activates four knobs at once:

| Variable | Default | Effect |
|---|---|---|
| `NOVELTY_SIGMOID_A` | 20.0 | Novelty → weight logistic steepness. Higher = sharper novelty penalty. |
| `NOVELTY_SIGMOID_B` | 0.25 | Novelty → weight logistic midpoint. Higher = chunks need to be less duplicative to be picked. |
| `CONTEXT_DECAY_FACTOR` | 0.0025 | Per-token context-window cost coefficient. Larger = shorter kept context. |
| `MIN_VALUE_THRESHOLD` | -1.0 | Select a chunk only if `relevance × novelty − token_cost` exceeds this. |

The exact arithmetic is implemented in
`components/retrieval-service/retrieval_service/adapters/tei/tei_reranking.py`
(the `adaptive_select` path).

## Score calibration

Raw reranker outputs are logits and are **not comparable across models or
queries**. GENIE.AI *can* map them into the `[0, 1]` range with a sigmoid
(`RERANKER_SCORE_CALIBRATION=sigmoid`), but this is **off by default**
(`none`) — raw scores pass through untouched. Enable `sigmoid` only after
verifying the TEI reranker emits raw logits: applied naively it
*compresses* scores and makes score-based comparisons misleading.

| Variable | Default | Effect |
|---|---|---|
| `RERANKER_SCORE_CALIBRATION` | `none` | Raw-score → `[0,1]` mapping (`sigmoid` is opt-in). |
| `RERANKER_SCORE_TEMPERATURE` | 1.0 | Temperature for sigmoid calibration (only used when `sigmoid`). |

> **Failure signature.** A misconfigured sigmoid typically shows
> calibrated scores clustered around 0.5 across all queries. Revert to
> `none` and compare the before/after distribution in VictoriaMetrics.

## The grounding verdict (what replaced the confidence score)

The legacy path derived a user-facing confidence number — a rank-weighted
aggregate of calibrated reranker scores (`CONFIDENCE_RANK_DECAY`), with an
optional LLM self-grade (`LLM_SELF_CONFIDENCE_ENABLED`). That synthetic
score is **retired with the legacy path**: on the agentic answering path
the user-facing signal is the **grounding verdict**, decided at finalize by
the verification pipeline against the evidence the run actually served:

- `grounding_status: grounded | ungrounded | unverified` — the tri-state
  verdict (see [Generation → The grounding verdict]({{< relref "generation" >}}#the-grounding-verdict-abstention)).
- `insufficient_evidence: {required, reasons}` — when `required: true`,
  the delivered text is the standard insufficiency message: nothing was
  drafted from evidence.
- `confidence_score` is **always `null`** on an agentic turn — no number is
  fabricated, and clients hide the confidence row on it.
- `source_documents` — the answer's citation basis (what the delivered
  answer rests on), not the served chunk pool.

The reranker still matters operationally: it decides what evidence the run
sees, which drives both the answer's quality and the verdict. Tuning the
strategies above is how you tune that.

## Knobs

| Variable | Default | Effect |
|---|---|---|
| `RERANKING_STRATEGY` | `slice` | Selection strategy. |
| `RERANKER_TOP_N` | 3 | Chunks kept (for `slice` / `slice_threshold`, and as a cap). |
| `RERANKING_THRESHOLD` | 0.75 | Score gate. Read by `threshold` / `slice_threshold` **only** — `slice`, `knee_threshold` and `adaptive` never read it, so tuning it on those strategies changes nothing. |
| `RERANKER_SCORE_CALIBRATION` | `none` | Raw-score → `[0,1]` mapping (`sigmoid` is opt-in). |
| `RERANKER_SCORE_TEMPERATURE` | 1.0 | Temperature for sigmoid calibration. |
| `NOVELTY_SIGMOID_A` | 20.0 | `adaptive` only — novelty logistic steepness. |
| `NOVELTY_SIGMOID_B` | 0.25 | `adaptive` only — novelty logistic midpoint. |
| `CONTEXT_DECAY_FACTOR` | 0.0025 | `adaptive` only — per-token context cost. |
| `MIN_VALUE_THRESHOLD` | -1.0 | `adaptive` only — marginal-value cut. |

Retired with the legacy path: `CONFIDENCE_RANK_DECAY` (the rank-weighted
score aggregate) and `LLM_SELF_CONFIDENCE_ENABLED` (the `[[CONF:n]]`
token) — the verdict replaced both.

> **Retrieval quality first.** A reranker re-orders; it cannot rescue
> chunks that were never retrieved. If answers feel off, widen retrieval
> (`RETRIEVER_ARANGO_K`, thresholds, enable `RETRIEVER_HYBRID_RETRIEVAL_ENABLED`)
> before tuning the reranker.

## Verification

After changing the strategy, run a small A/B over 5–10 known queries and
compare what the run kept (the `source_documents` on the turns, and the
per-chunk spans in [Observability → Traces]({{< relref "/docs/observe" >}})).
The kept set should change in line with the strategy:

- `threshold` → drop chunks below `RERANKING_THRESHOLD`.
- `knee_threshold` → drop chunks past the largest score drop.
- `adaptive` → drop near-duplicates and large context-window chunks.
- `slice` → keep exactly the top-N regardless of score.

## Related

- [Retrieval]({{< relref "retrieval" >}}) — produces the chunks the
  reranker consumes.
- [Generation]({{< relref "generation" >}}) — the verdict and what the
  kept chunks are used for.
- [Streaming & metadata events]({{< relref "streaming-sse" >}}) — the
  frames that expose the verdict to the client.
