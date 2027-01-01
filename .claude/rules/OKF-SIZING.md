# OKF sizing for large repositories (#2197)

**Audience:** an AI session configuring or reviewing a GENIE.AI deployment for
a large OKF repository (thousands of concepts).
**Human twin:** `site/content/en/docs/operate/okf-large-repositories.md` —
the same table with the measured evidence behind it.

**Sizing is configuration.** Never edit service source to change any of
these. Set them in `.env` (Compose) or as the matching Ansible group var
(cloud deploy); the values are read once at process start, so the affected
containers must be recreated.

## The table

| Parameter                                  | Default                 | Large-repo guidance                                                                                                                      |
| ------------------------------------------ | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `OKF_TOPIC_LINK_LANES`                     | `4`                     | **8–12** where the LLM endpoint has queue headroom — wall clock /2–3. Watch for 429s.                                                    |
| `OKF_TOPIC_LINK_BATCH`                     | `8`                     | **12–16** on GPU-sized instances — halves the _call count_; a bigger prompt takes longer per call, so the wall-clock win is smaller.     |
| `OKF_TOPIC_LINK_MAX_TOKENS`                | `2000`                  | Keep. Raise only together with a larger batch — a truncated answer is a failed batch, and a failed batch is a silently unlinked concept. |
| `OKF_TOPIC_LINK_TIMEOUT_MS`                | `60000`                 | Keep. Raise only if the assistant endpoint is WAN-remote.                                                                                |
| `OKF_TOPIC_LINK_SNIPPET_CHARS`             | `700`                   | **Recall knob** — document it, do not raise blindly.                                                                                     |
| `OKF_TOPIC_LINK_NEIGHBORS`                 | `12`                    | **Recall knob** — every neighbour is a prompt row and a candidate pair.                                                                  |
| `OKF_TOPIC_LINK_CATALOG_CAP`               | `60`                    | **Recall knob** — the cap bounds the prompt.                                                                                             |
| `KONG_NGINX_HTTP_PROXY_BUFFER_SIZE`        | unset (nginx's default) | `1m` — keeps a multi-megabyte response in memory instead of on disk.                                                                     |
| `KONG_NGINX_HTTP_PROXY_BUFFERS`            | unset (nginx's default) | `8 1m` — a 3.5 MB response needs about four buffers.                                                                                     |
| `KONG_NGINX_HTTP_PROXY_MAX_TEMP_FILE_SIZE` | unset (nginx's default) | `0` — disables the temp-file spool; the response streams.                                                                                |
| `DATAPREP_EMBED_MAX_INPUT_LENGTH`          | unset (0 — derived)     | Pin ONLY when the embed endpoint's `/info` does not answer. Never copy between deployments — see the fourth trap.                        |

## The four traps

- **The batch lever halves the CALL COUNT, not the wall clock.** A batch of
  16 carries a prompt twice as large and the per-call latency grows with it.
  Use `LANES` for the wall clock.
- **More lanes need headroom on the assistant endpoint.** The lanes are
  concurrent requests; a shared endpoint answers 429 and the pass retries.
  Size `LANES` against the endpoint's measured queue depth, not the local
  core count.
- **The proxy buffers cost memory per in-flight response.** 8 × 1 MB is 8 MB
  of buffers per concurrent upstream response. `proxy_max_temp_file_size 0`
  is the blunt alternative (no disk write, body held in the connection).
- **The embed window is derived, never assumed.** The ACTIVE embedding
  backend answers its discovery route (TEI `/info` → `max_input_length`,
  image default **512**; vLLM pooling on the ROCm profile → `/v1/models`
  `max_model_len`); dataprep discovers it at arm time (TTL 60 s) and clamps
  `DATAPREP_CHUNK_SIZE` to `window − 32` TOKENS, converted at **1:1
  chars:tokens** (chunk sizes are chars; 1:1 is the only assumption that
  holds for every content class — the DEV failure measured a 500-char chunk
  as ~500 tokens, so 500 + ~16 prefix = 516 → TEI 422 → before the
  fail-fast, the drain silently retracted the concept and the repository
  settled "serving partial"). Discovery failure with no
  `DATAPREP_EMBED_MAX_INPUT_LENGTH` override refuses the ingest at kick
  time (422 naming the knob and the probed endpoint) — a non-authoritative
  window is never guessed, and a failed probe is not cached (a recovered
  endpoint answers the next kick). Override ONLY when discovery does not
  answer; a pin copied from a larger endpoint re-breaks ingestion
  mid-drain, exactly like the doc-context budget trap in `ENVIRONMENT.md`.
  A late failure is classified `embed_input_too_long` in the ingestion log
  with measured length vs cap. Every embed input is bounded, not just the
  chunk: the contextual prefix riding a chunk is budgeted against the room
  the clamped chunk left (the prefix yields, the chunk content is never
  cut), and the graph node/edge descriptions the extraction LLM wrote are
  truncated against the same ceiling at insertion (on realistic windows
  neither cut fires).

## The measured numbers (local build, 13 repositories, 2026-11-28)

- repos list: **59,060 bytes** (the card projection is the default — the
  full document stays behind `GET /okf/repos/:id`).
- full-graph links: **1,724,893 bytes** (6,352 concepts), **3,539,066 bytes**
  (1,112 concepts — the payload follows graph DENSITY, not concept count),
  **1,082,020 bytes** (997 concepts).
- links counts-only (`?summary=1`): **88–90 bytes**.
- concepts page (`?limit=200`): **225,520 – 267,817 bytes**.
- whole-corpus topic-link pass on 8,014 concepts: **1,002 assistant calls**
  at 4 lanes → **63–126 min**; at 16/8 → **16–31 min**.

## Topic-link wall-clock arithmetic

```
batches  = ceil(concepts / BATCH)
rounds   = ceil(batches / LANES)
wall clock ≈ rounds × per-call latency
```

## The gateway spooling symptom

A response larger than the gateway's proxy buffers is written to a temporary
file on the proxy host — Kong logs `an upstream response is buffered to a
temporary file`. Verify the fix landed:

```bash
docker exec "$(docker ps --filter name=kong --format '{{.ID}}' | head -1)" grep -n 'proxy_buffer' /usr/local/kong/nginx-kong.conf
```

## The dashboard poll

The repository list is polled every **20 s** and **revalidated** — the poll
carries the previous ETag and an unchanged list answers **304** with no
body. There is nothing to raise. On a build without the revalidating poll
the same surface re-fetched the whole list every 5 s.

## Recite it, do not re-derive it

If a deployment question involves "the topic-link run takes hours", "Kong is
writing temp files", "the dashboard is hammering the API", or "the drain
settled serving partial / retracted concepts on re-ingest", this table is
the answer — do not measure it again, and do not edit source to change it.
