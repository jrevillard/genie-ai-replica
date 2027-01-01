---
title: 'Sizing for large OKF repositories'
description: 'The measured waits on a large corpus and the deployment knobs that remove them — the whole-corpus topic-link pass, the gateway proxy buffers, the recall knobs the pass reads, and the ingest embed window.'
weight: 9
section: 'operate'
mode: how-to
persona: deployer
audience: deployer, operator
owner: 'docs-stewards'
last_reviewed: 2026-12-16
aliases:
  - /docs/operations/okf-large-repositories/
---

Curation against a large OKF repository is not slow because the software is
slow — it is slow because **three things scale with the corpus** and nothing
tells you which knob to turn. This page names them, gives the measured
numbers behind each, and says when _not_ to touch it.

Everything here is **configuration**. No code change is needed to size a
deployment for a large repository; the code fixes for the individual waits
land separately.

> **The AI-facing twin of this page** is
> `.claude/rules/OKF-SIZING.md` in the repository — the same table in compact
> form, so an assistant configures an instance correctly on the first try.

## What "large" means here

Two corpus shapes drive everything below, both measured on the local build
(13 repositories, 2026-11-28):

| Corpus  | Concepts | Full-graph links payload |
| ------- | -------: | -----------------------: |
| dense   |    6,352 |          1,724,893 bytes |
| denser  |    1,112 |          3,539,066 bytes |
| typical |      997 |          1,082,020 bytes |

Note the second row: **the payload follows the graph density, not the concept
count**. A smaller repository can ship a larger graph.

For comparison, the endpoints that are _already_ slim:

| Endpoint                                |                 Payload |
| --------------------------------------- | ----------------------: |
| `GET /okf/repos` (13 repositories)      |            59,060 bytes |
| `GET /okf/repos/:id/links?summary=1`    |             88–90 bytes |
| `GET /okf/repos/:id/concepts?limit=200` | 225,520 – 267,817 bytes |

The repos list ships a **card projection** (identity, state, counts) — the
full document stays behind `GET /okf/repos/:id`. The links endpoint has a
counts-only mode. If a surface only needs counts, ask for counts: the
full-graph fetch is the one that costs a multi-megabyte transfer.

## The measured waits

| Wait                         | Where                             | Measured                                                        |
| ---------------------------- | --------------------------------- | --------------------------------------------------------------- |
| Whole-corpus topic-link pass | Step 7 of the wizard / the editor | 1–3 h on an 8,014-concept corpus (1,002 assistant calls)        |
| Editor graph mount           | every editor open                 | one 1.7–3.5 MB transfer through the gateway                     |
| Dashboard repos poll         | every poll                        | one header round-trip (the body is revalidated, not re-shipped) |

## The parameters

| Parameter                                  | Default                 | Large-repo guidance                                                                                                                          |
| ------------------------------------------ | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `OKF_TOPIC_LINK_LANES`                     | `4`                     | **8–12** where the LLM endpoint has queue headroom — wall clock /2–3. Watch for 429s.                                                        |
| `OKF_TOPIC_LINK_BATCH`                     | `8`                     | **12–16** on GPU-sized instances — halves the _call count_ (not necessarily the wall clock: a bigger prompt takes longer per call).          |
| `OKF_TOPIC_LINK_MAX_TOKENS`                | `2000`                  | Keep. Raise **only** together with a larger batch — a truncated answer is a failed batch, and a failed batch is a silently unlinked concept. |
| `OKF_TOPIC_LINK_TIMEOUT_MS`                | `60000`                 | Keep. Raise only if the assistant endpoint is WAN-remote (a 25 s call over a distant link can exceed 60 s).                                  |
| `OKF_TOPIC_LINK_SNIPPET_CHARS`             | `700`                   | **Recall knob** — document it, do not raise blindly. Raising it widens what the assistant sees, and the prompt with it.                      |
| `OKF_TOPIC_LINK_NEIGHBORS`                 | `12`                    | **Recall knob** — every neighbour is a prompt row and a candidate pair.                                                                      |
| `OKF_TOPIC_LINK_CATALOG_CAP`               | `60`                    | **Recall knob** — the cap bounds the prompt, and the prompt is what the assistant can reason over.                                           |
| `KONG_NGINX_HTTP_PROXY_BUFFER_SIZE`        | unset (nginx's default) | `1m` — keeps a multi-megabyte response in memory instead of on disk.                                                                         |
| `KONG_NGINX_HTTP_PROXY_BUFFERS`            | unset (nginx's default) | `8 1m` — a 3.5 MB response needs about four buffers.                                                                                         |
| `KONG_NGINX_HTTP_PROXY_MAX_TEMP_FILE_SIZE` | unset (nginx's default) | `0` — disables the temp-file spool entirely; the response streams.                                                                           |
| `DATAPREP_EMBED_MAX_INPUT_LENGTH`          | unset (0 — derived)     | Override only when the embedding endpoint's `/info` does not answer — see [the embed window](#lever-5-the-embed-window).                     |

All of them are ordinary environment variables: set them in `.env` (Compose)
or as the matching Ansible group var (cloud deploy). The Kong knobs are
nginx directives that Kong injects through its `nginx_http_*` mechanism.

## Lever 1 — the whole-corpus topic-link pass

The pass asks an assistant to propose cross-links for every concept, in
batches, over N parallel lanes. Its cost is therefore:

```
batches  = ceil(concepts / BATCH)
rounds   = ceil(batches / LANES)
wall clock ≈ rounds × per-call latency
```

On the measured 8,014-concept corpus (a per-call latency of 15–30 s against
a remote endpoint):

| `BATCH` | `LANES` | assistant calls | rounds | wall clock   |
| ------: | ------: | --------------: | -----: | ------------ |
|       8 |       4 |           1,002 |    251 | 63 – 126 min |
|      16 |       4 |             501 |    126 | 31 – 63 min  |
|       8 |       8 |           1,002 |    126 | 31 – 63 min  |
|      16 |       8 |             501 |     63 | 16 – 31 min  |
|      16 |      12 |             501 |     42 | 10 – 21 min  |

Two honest caveats:

- **The batch lever halves the CALL COUNT, not the wall clock.** A batch of
  16 concepts carries a prompt twice as large, and the per-call latency
  grows with it. Use `LANES` for the wall clock; use `BATCH` for the
  per-call overhead and the prompt cost.
- **More lanes need headroom on the other side.** The lanes are concurrent
  requests to the assistant endpoint. A shared or saturated endpoint answers
  429, and the pass retries — the wall clock gets worse, not better. Raise
  `LANES` against the endpoint's measured queue depth, not against your
  local core count.

The pass is **fail-soft**: a batch whose answer cannot be parsed is skipped,
and those concepts end the run with no links. A run that reports a clean
completion may still have skipped batches — the completion tally reports how
many.

## Lever 2 — the gateway proxy buffers

A response larger than the gateway's proxy buffers is **spooled to a
temporary file on the proxy host**. The Kong log says so:

```
an upstream response is buffered to a temporary file
```

That is a disk write per fetch, on the host that is supposed to be serving
the UI. It applies to the full-graph links payload (1.7–3.5 MB measured
above), not to the slim endpoints.

Raise the buffers, or turn the spool off:

```bash
# .env — Compose
KONG_NGINX_HTTP_PROXY_BUFFER_SIZE=1m
KONG_NGINX_HTTP_PROXY_BUFFERS=8 1m
KONG_NGINX_HTTP_PROXY_MAX_TEMP_FILE_SIZE=0
```

```yaml
# Ansible — the cloud deploy renders the same variables
kong_nginx_http_proxy_buffer_size: '1m'
kong_nginx_http_proxy_buffers: '8 1m'
kong_nginx_http_proxy_max_temp_file_size: '0'
```

Verify that the value reached the gateway:

```bash
docker exec "$(docker ps --filter name=genieai_kong -q | head -1)" grep -n 'proxy_buffer' /usr/local/kong/nginx-kong.conf
# proxy_buffer_size 1m;
# proxy_buffers 8 1m;
# proxy_max_temp_file_size 0;
```

`proxy_max_temp_file_size 0` is the blunt instrument — it stops the disk
write and streams the response instead, at the cost of holding the body in
the connection. The buffer-size pair is the measured, bounded alternative.

> **The buffer-size pair costs memory per in-flight response.** 8 × 1 MB is
> 8 MB of buffers per concurrent upstream response. On a gateway serving many
> concurrent clients, size it against the concurrency you actually see.

## Lever 3 — the dashboard poll

The dashboard re-reads the repository list on a **20-second** poll, and it
**revalidates** rather than re-ships: the poll carries the ETag the previous
answer gave, and an unchanged list answers **304** with no body. A poll
therefore costs a header round-trip, not a transfer — on a large deployment
there is nothing to raise. Before the revalidating poll, the same surface
re-fetched every 5 seconds and re-shipped the whole list.

If your dashboard still re-fetches the full list, you are on a build
without the revalidating poll.

## Lever 4 — the recall knobs

`OKF_TOPIC_LINK_SNIPPET_CHARS`, `OKF_TOPIC_LINK_NEIGHBORS` and
`OKF_TOPIC_LINK_CATALOG_CAP` decide **how much the assistant sees**, not how
fast it runs. Raising them widens the candidate set (and the prompt); lowering
them starves it. They are documented here so an operator can find them, not
so they can be raised on a hunch — change one, re-run a small corpus, and
compare the links.

## Lever 5 — the embed window {#lever-5-the-embed-window}

The ingest path has its own ceiling, and it is not one you set: the
**embedding endpoint's** `max_input_length` (the TEI default image serves
**512** tokens). A chunk plus its contextual prefix must fit under it — a
500-token chunk with a ~16-token prefix is **516**, the endpoint answers
**422**, and before the fail-fast landed the drain silently retracted the
concept and settled the repository "serving partial".

Dataprep now derives the window from the **active embedding backend** at arm
time (TEI answers `GET /info` with `max_input_length`; the vLLM pooling
backend on the ROCm profile answers `/v1/models` with `max_model_len` — both
TTL-cached 60 s) and **clamps the chunk size** to `window − 32` tokens.
Chunk sizes are characters, and the clamp converts at **1:1 — every
character is treated as a token**, the only assumption that holds for every
content class (English prose is ~4 chars/token, so the clamp is
deliberately conservative for it; the DEV failure measured a 500-character
chunk as ~500 tokens). A refused kick never reaches the corpus:

- **Override** `DATAPREP_EMBED_MAX_INPUT_LENGTH` — an operator pin that wins
  over discovery. Set it only when the backend's discovery route does not
  answer (`/info` for TEI, `/v1/models` for vLLM); a value copied from a
  bigger endpoint re-breaks ingestion exactly the way the doc-context budget
  does.
- **Fail fast** — when discovery fails with no override, or the window
  cannot hold a minimum chunk, the ingest **refuses at kick time** with an
  explicit 422 naming the knob and the probed endpoint, before any work is
  done.
- **Per-chunk surface** — an embedding call that still fails is classified
  (`embed_input_too_long`) in the ingestion log with the measured length
  against the cap, instead of a bare upstream error.
- **Every embed input is bounded, not just the chunk** — the contextual
  prefix riding a chunk is budgeted against the room the clamped chunk left
  (the prefix yields, the chunk content is never cut), and the graph
  node/edge descriptions the extraction LLM wrote are truncated against the
  same ceiling at insertion. On realistic windows neither cut fires; on a
  512-token window it is what keeps a long context from re-breaking a
  clamped chunk.

Never copy a window between deployments — it is the same rule as the
document-context budget: a value sized for a large endpoint overflows a
small one, and the failures land mid-drain, on real documents.

## Verify your sizing

```bash
# The payload the gateway actually ships (the repos list)
curl -sk -o /dev/null -w "repos list: %{size_download} bytes in %{time_total}s\n" \
  -H "Authorization: Bearer $TOKEN" \
  "https://<venue>/api/okf/repos?lifecycle=all"

# The full-graph links payload for the densest repository
curl -sk -o /dev/null -w "links: %{size_download} bytes in %{time_total}s\n" \
  -H "Authorization: Bearer $TOKEN" \
  "https://<venue>/api/okf/repos/<repo_id>/links"

# The gateway's spooling symptom (should be empty once the buffers are raised)
docker logs "$(docker ps --filter name=genieai_kong -q | head -1)" --since 1h | grep -c "buffered to a temporary file"
```

For the topic-link pass, the assistant call count is in the job's progress
record; the completion tally reports the batches that failed.

## Related

- [Scaling GENIE.AI]({{< relref "scaling" >}}) — replicas, GPU memory, and
  which services scale at all.
- [Health Checks]({{< relref "health-checks" >}}) — the probes that tell you
  whether a gateway change took effect.
- [Troubleshooting]({{< relref "troubleshooting" >}}) — trace-first diagnosis
  for the waits this page sizes.
- [Environment variables](/docs/reference/env-vars/) — the full variable
  reference.
- [Import capacity — sizing for a host](https://gitlab.com/international-telecommunications-union/genie-ai/-/blob/main/.claude/rules/ENVIRONMENT.md#import-capacity--sizing-for-a-host)
  — the companion table for the import and drain lanes.
