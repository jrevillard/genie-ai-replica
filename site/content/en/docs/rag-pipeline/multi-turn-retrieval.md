---
title: Multi-Turn Retrieval
description: How follow-up questions retrieve the subject of the previous turn on the agentic answering path — bounded turns in, the model's own standalone queries out.
weight: 10
aliases:
  - /docs/rag/multi-turn-retrieval/
mode: explanation
persona: developer
owner: "docs-stewards"
last_reviewed: 2026-12-30
---

Follow-up questions are the hard case for retrieval:

> **User (turn 1):** How do I renew my residence permit?
> **User (turn 2):** Can you elaborate on this?

"Can you elaborate on this?" has no semantic content on its own.
Embedding it in isolation retrieves nothing useful, even though the
conversation is clearly about permit renewal.

On the agentic answering path (the only answering path since the legacy
query family was retired, #3127 Phase 2) the model solves this: the
backend sends the bounded prior dialogue with every run, and the agent
**writes its own standalone retrieval queries** from it. There is no
vector-space blend formula and no separate condense service to
configure.

## How it works

1. The BFF loads the conversation and carries the prior turns on the
   run request (`turns` — plain user/assistant text).
2. The agent-service truncates them keeping the MOST RECENT within the
   bounds (`AGENT_TURNS_MAX_MESSAGES` / `AGENT_TURNS_MAX_CHARS`,
   defaults 8 / 12000). The history's tokens count against the run's
   token budget.
3. The model reads the bounded dialogue and issues its own retrieval
   queries — rewriting "Can you elaborate on this?" against the prior
   turn into a standalone query itself. What it actually searched for
   is visible in the run's trace (the search capability's calls) and in
   the turn's `source_documents`.

| Knob | Default | Purpose |
|------|---------|---------|
| `AGENT_TURNS_MAX_MESSAGES` | `8` | Maximum prior turns carried on a run. |
| `AGENT_TURNS_MAX_CHARS` | `12000` | Maximum prior-dialogue characters (most-recent kept). |

{{% alert title="Distinct from Contextual Retrieval" color="note" %}}
This is a **query-time** mechanism.
[Contextual Retrieval](./contextual-retrieval/) is an **ingest-time**
feature that prepends doc-context to chunks *before* they are embedded.
They are independent and complementary.
{{% /alert %}}

## What was retired

The legacy ChatQnA path exposed a configured pipeline for the same
problem — the `MULTI_TURN_*` family:

- **Vector-space blending** (`MULTI_TURN_BLEND_ENABLED`,
  `MULTI_TURN_BLEND_ALPHA`, `MULTI_TURN_HISTORY_TURNS`): blend the
  query embedding with a history embedding before retrieval.
- **Condense mode** (`MULTI_TURN_MODE=condense`): rewrite the query
  text through an extra LLM call before retrieval.

Both are **retired with the legacy path** — the knobs are not read on
the agentic path, and the recorded contract deliberately leaves them
out (the delta audit, issue #2360). The model's own rewriting replaces
both: the same prior-turn signal reaches the retrieval query without a
blending weight to tune or an extra fixed round-trip to pay. The git
history keeps the retired pages' benchmark discussion (blending
outperformed stateless retrieval on pronoun-heavy queries — the
motivation the model-side mechanism inherits).

## Verification

Send a pronoun-heavy follow-up and confirm the prior turn reached the
run: the request's `turns` carried it (the BFF logs the run request's
shape at debug), and the kept `source_documents` cover the prior
turn's subject — the retrieval ran on a rewritten query, not the
pronoun. To see the model's own queries, open the run's trace in
VictoriaTraces: the search capability's model calls show the queries it
issued.

## Related

- [Generation → Query preparation]({{< relref "generation" >}}#query-preparation-multilingual-retrieval) —
  the display-language side of the same pipeline.
- [Retrieval]({{< relref "retrieval" >}}) — what the model's queries are fed into.
- [Pipeline architecture]({{< relref "pipeline" >}}) — the run lifecycle.
