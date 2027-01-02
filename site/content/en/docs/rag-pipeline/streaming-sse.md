---
title: Streaming & Metadata Events
description: The SSE wire the client sees — the BFF's frames, the metadata envelope, the additive agentic frames, and the translation frames.
weight: 9
aliases:
  - /docs/rag/streaming-sse/
mode: reference
persona: developer
owner: 'docs-stewards'
last_reviewed: 2026-12-30
---

The client-facing answer stream is the **backend's** (BFF's)
`POST /api/queries/stream`: the BFF opens a governed run on the
agent-service, parses the seam stream, and writes every client frame
itself (`components/gov-chat-backend/services/agent-frame-writer.js`). Each event is one line
`data: <json>\n\n`; the terminal frame is `type: done`.

This page documents the frames a chat client renders. The internal
seam (BFF ↔ agent-service, the envelope `{run_id, call_id, seq, kind,
payload}` over `POST /v1/runs`) is a frozen contract documented in
`docs/agentic-wire-contract.md` (repo) — the client never sees it.

## Prerequisites

- A running deployment with the agent tier up (it is always on).
- The full route and error semantics:
  [API Contracts — SSE streaming protocol](/docs/reference/api-contracts/).
- Familiarity with [Generation]({{< relref "generation" >}}) — the
  verdict and the translation legs are computed there.

## Wire format

```text
data: {"type":"agent_activity","v":1,"activity":[...]}

data: {"type":"chunk","content":"The policy states that "}

data: {"type":"chunk","content":"applicants must..."}

data: {"type":"agent_verdict","v":1,...}

data: {"type":"metadata","queryId":"abc123","responseTime":0,...}

data: {"type":"done","queryId":"abc123","translationFailed":false}
```

### Frame types

| Type | Fields | Notes |
|---|---|---|
| `chunk` | `content: string` | One chunk of the answer text. With per-unit streaming translation on, the content is the translated unit (the client cannot tell the difference — markdown structure is preserved across translation boundaries). |
| `metadata` | `queryId`, `responseTime`, `source_documents?`, `confidence_score?`, `grounding_status?`, `insufficient_evidence?`, `filter_labels?`, `query_translation_status?`, … | The run's attribution, captured from the run's terminal and forwarded. On the agentic path the verdict fields ride additively — see the metadata table below. |
| `agent_activity` (version 1) | tool-call started/completed/failed entries | Additive. A tool call dispatched by the run — an older client that does not know the type ignores it. |
| `agent_verdict` (version 1) | the verification payload | Additive. Emitted after the last chunk, before the metadata. |
| `agent_pause` (version 1) | display fields + the turn's `queryId` | Additive. The turn's decision surface for a paused run awaiting an approval/choice; the decision endpoint is `POST /api/queries/:queryId/agent-pause/:pauseId/decision`. |
| `translation` | `content: string` | Only on the post-stream translation path (`STREAMING_TRANSLATION_ENABLED=0`). On the agentic path that leg is GPU-only: with no GPU translation API configured it is skipped and NO `translation` frame is emitted — the `done` frame still reports `translationFailed: false`. |
| `error` | `message`, `code` | Closes the stream; no `done`, no metadata follows. |
| `done` | `queryId`, `translationFailed`, `queryTranslationStatus?` | ALWAYS last. `translationFailed: true` = a translation was attempted and failed, the English original stands. `queryTranslationStatus` rides only where the post-stream leg ran (see below). |

The five legacy types (`chunk`, `metadata`, `translation`, `error`,
`done`) are byte-compatible with the pre-agentic dialect; the three
additive ones (`agent_activity`, `agent_verdict`, `agent_pause`) are
ignored by a client that does not know them.

Keepalive comment lines (`: keepalive`) are emitted on a fixed interval
so intermediate proxies do not time out the connection.

## The metadata envelope

| Field | Meaning |
|---|---|
| `source_documents` | The ANSWER'S BASIS, not the served pool: the citations the delivered answer rests on. A grounded answer lists exactly what its citations claim; an insufficiency answer cites nothing (empty projection even when the run's diagnostics hold served passages); an ungrounded answer's rows stay as diagnostics. |
| `confidence_score` | **Always `null`** on an agentic turn — the tri-state verdict replaced the synthetic score, so no number is fabricated. Consumers must accept `null` and hide the confidence row. |
| `grounding_status` | The tri-state verdict: `grounded` / `ungrounded` / `unverified`. |
| `insufficient_evidence` | `{required, reasons}` — `required: true` means the delivered text is the standard insufficiency message; render the dedicated no-evidence caption keyed on this field beside `grounding_status: "unverified"`. |
| `grounding_unsupported` | Verbatim short quotes of the assertions the judge could not ground (only on `ungrounded`). Diagnostic — no client renders it yet. |
| `abstained` / `abstention_reason` | Legacy mechanical-abstention flags retained for compatibility with stored records. |
| `filter_labels` | The labels the retrieval filtered on — the Inspector's scope. |
| `query_translation_status` | What the query-translation step fed the embedder: `translated`, `passthrough_english`, `passthrough_unknown_language`, `fallback_timeout`, `fallback_error`. Diagnostic — describes the retrieval query, not the answer. |

The metadata frame is written before the answer-side translation
settles, so the ANSWER's own translation outcome rides the `done`
frame as `queryTranslationStatus` (and `answer_translation_status` on
the stored record) — present only where the post-stream leg ran; the
per-unit relay (the shipped default) produces no answer-side status.

## Failure modes (SSE)

| Symptom | Likely cause |
|---|---|
| HTTP 501 `STREAMING_DISABLED` | `CHAT_STREAMING_ENABLED=false` |
| HTTP 401 `UNAUTHENTICATED` | Bearer token missing or invalid |
| HTTP 400 `UNSUPPORTED_LANGUAGE` | The requested language is not one the deployment can serve — refused before the stream opens |
| HTTP 502 `AGENT_SERVICE_UNAVAILABLE` | The agent service could not be reached before anything was answered |
| Stream starts then stops with `AGENT_STREAM_ERROR` | The agent service's stream was cut before the answer completed |
| Stream starts then stops with `AGENT_RUN_ERROR` | The run failed honestly; the frame's message is the agent's own |
| Answer arrives in English, `done` carries `translationFailed: true` | The translation backend did not answer — the answer is complete, only its language is not |
| Stream silently hangs and times out | The agent service is not answering; check `AGENT_UPSTREAM_TIMEOUT_MS` (default 3600000 ms = 60 min) |

## Tracing

The same fields are visible per run in VictoriaTraces: the BFF's
server span (`POST /api/queries/stream`), the agent-service run spans,
retrieval-service and vLLM child spans. See the
[Tracing how-to](/docs/operate/tracing-howto/) for the span taxonomy.

## Curl probe

```bash
curl -sk -N -X POST "https://<domain>/api/queries/stream" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"question":"Summarise the ingestion pipeline","context":{"language":"en"}}'
```

You should see `chunk` frames (`agent_activity` interleaved when tools
run), then `agent_verdict`, then `metadata`, then `done` — the pinned
order (`agent_verdict` after the last chunk, before the metadata;
`done` always last).
Obtain the token per the
[API contracts recipe]({{< relref "/docs/reference/api-contracts" >}}).

## Related

- [Generation]({{< relref "generation" >}}) — the verdict and the translation legs.
- [Pipeline architecture]({{< relref "pipeline" >}}) — the run lifecycle behind the frames.
- [Reference → API contracts]({{< relref "/docs/reference/api-contracts" >}}) — the canonical route/error reference.
