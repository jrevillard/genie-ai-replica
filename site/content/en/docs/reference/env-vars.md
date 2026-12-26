---
title: "Environment variables (single source)"
weight: 1
description: "Every supported env-var with default, scope, and the container that reads it — generated from env and docker-compose.yaml."
mode: reference
persona: mixed
owner: docs-stewards
last_reviewed: 2026-12-24
---

## Purpose

This page is the **single source of truth** for GENIE.AI environment
variables. It supersedes the three divergent tables that previously lived in
`deploy/install-guide.md`, `deploy/docker-compose-setup.md`, and
`deploy/docker-swarm-setup.md` (22 drift errors in Wave 1).

The defaults are pulled from the root `env` file and
`docker-compose.yaml`. When a default disagrees with this table, **fix the
source first** (the file in the repo), then regenerate.

## Required secrets (no default — must be set)

| Variable | Used by | Notes |
|---|---|---|
| `ARANGO_PASSWORD` | backend, dataprep, retriever, document-repository | Root DB password. Must be URL-safe; avoid `+`, `/`, `=` |
| `POSTGRES_PASSWORD` | postgres (kong-db, keycloak-db) | Kong + Keycloak shared PostgreSQL instance |
| `KONG_DB_PASSWORD` | kong-db, kong | Dedicated Kong DB user |
| `KEYCLOAK_DB_PASSWORD` | keycloak-db, keycloak | Dedicated Keycloak DB user |
| `KEYCLOAK_ADMIN_PASSWORD` | keycloak | Master admin console password |
| `KEYCLOAK_CLIENT_SECRET` | backend (BFF) | OIDC client secret for `genie-app` |
| `KEYCLOAK_PROXY_CLIENT_SECRET` | backend (admin proxy) | Service account secret for Admin API proxy |
| `KC_DATAPREP_CLIENT_SECRET` | dataprep | `client_credentials` grant secret |
| `EMAIL_HOST` | keycloak | SMTP server hostname |
| `EMAIL_PORT` | keycloak | SMTP server port (default 587) |
| `EMAIL_USER` | keycloak | SMTP username |
| `EMAIL_PASSWORD` | keycloak | SMTP password |
| `EMAIL_FROM` | keycloak | From address for user-verification emails |
| `HUGGING_FACE_HUB_TOKEN` | vllm, embedding, reranker (via HF_TOKEN) | Required to pull models |
| `VLLM_API_KEY` | all OPEA clients | Bearer token sent as `Authorization: Bearer` |
| `GRAFANA_ADMIN_PASSWORD` | grafana | Required when `ENABLE_OBSERVABILITY=1` |
| `GENIE_ADMIN_PASSWORD` | backend (BFF) | Realm-level admin bootstrap password — created on first run if absent. See [Keycloak Admin Guide](/docs/configure/keycloak-admin-guide/) |

## Keycloak realm & OIDC clients (defaults — override per deployment)

| Variable | Default | Used by | Notes |
|---|---|---|---|
| `KEYCLOAK_URL` | `https://localhost/auth` | backend, frontend, mobile | Public URL users reach your Keycloak at. BFF validates tokens against `<KEYCLOAK_URL>/realms/<KEYCLOAK_REALM>`. |
| `KEYCLOAK_REALM` | `genie` | backend, frontend, mobile | Realm name. Switch via Keycloak admin console dropdown. |
| `KEYCLOAK_CLIENT_ID` | `genie-app` | backend, frontend | Web SPA OIDC client id (must match the realm client). |
| `KC_DATAPREP_CLIENT_ID` | `dataprep-service-client` | dataprep | Service-account client for the `client_credentials` grant. |
| `KC_MOBILE_CLIENT_ID` | `genie-mobile-<institution>` | mobile | Mobile OIDC client id (PKCE flow). Per-flavor suffix — see `mobile/genie_ai_mobile/lib/config/flavors/<flavor>.dart` (e.g. `genie-mobile-itu`). |
| `KC_MOBILE_REDIRECT_SCHEME` | `com.<institution>.genieai` | mobile | Deep-link scheme registered on Android/iOS for the OIDC redirect. Android package convention (`com.<institution>.genieai[.<flavor>]`). |

## Realm-level admin bootstrap (defaults — override per deployment)

| Variable | Default | Used by | Notes |
|---|---|---|---|
| `GENIE_ADMIN_USERNAME` | `genie-admin` | backend (BFF) | Realm-level admin username; created on first run if absent. |
| `GENIE_ADMIN_EMAIL` | _(unset)_ | backend (BFF) | Email for the bootstrap admin user; recommended for `emailVerified: true` on first login. |
| `TRANSLATION_CACHE_PASSWORD` | _(random per-service, persisted in volume)_ | backend (BFF) | Password for the translation-cache Redis user (set when a Redis password is enabled). |

## Deployment-specific

| Variable | Default | Used by | Notes |
|---|---|---|---|
| `VLLM_TRANSLATION_MODEL_ID` | `google/gemma-3-4b-it` | translation | e.g. `facebook/m2m100-418M` |
| `EMBEDDING_MODEL_ID` | `BAAI/bge-large-en-v1.5` | embedding | Any TEI-supported encoder |
| `RERANKER_MODEL_ID` | `BAAI/bge-reranker-v2-m3` | reranker | Any TEI-supported cross-encoder |
| `VLLM_LLM_MODEL_ID` | `meta-llama/Meta-Llama-3.1-8B-Instruct` | vllm, okf-server | Must support guided JSON (`response_format={"type":"json_object"}`). The name the vLLM container is started with (`--served-model-name`) — the pin every service reads (`VLLM_MODEL_ID` is filled from it). |
| `VLLM_MODEL_ID` | _(empty)_ | chatqna, retriever, dataprep, okf-server | Pin the LLM name and skip discovery. Empty = discover the served model at `/v1/models`; `LLM_MODEL` is no longer read. It is the SPELLING the Python services read — their compose blocks fill it from `VLLM_LLM_MODEL_ID`, the name the vLLM container serves. okf-server receives both spellings RAW (compose and Ansible) and `envPin()` decides (`VLLM_LLM_MODEL_ID` first): the raw spelling is its escape hatch for a deployment whose OKF legs talk to another server (a proxy whose `/v1/models` is not readable), and it wins only while `VLLM_LLM_MODEL_ID` is unset. A pin must name a model the CALLED endpoint serves — a name the endpoint does not serve 404s every call. |
| `MODEL_LLM_TIMEOUT_SECONDS` | `180` | dataprep, retriever | vLLM chat completions. Read by `core/model_http_policy.py`. On every shipped topology it is parsed but unused: its only consumer is the retriever's OpenAI-key probe, and no service is given `OPENAI_API_KEY`. |
| `MODEL_LLM_MAX_RETRIES` | `2` | dataprep, retriever | SDK retries on 408/409/429/5xx and connection errors. `0` is honoured as a real value. Values above 10 are rejected. |
| `MODEL_SUMMARIZER_TIMEOUT_SECONDS` | `600` | retriever | Document summarizer. A NEW ceiling, not the openai default kept. Not lowered: the call has no fallback, so its timeout becomes a 500 on the chat request. |
| `MODEL_EMBEDDING_TIMEOUT_SECONDS` | `600` | retriever | Embedding client, OpenAI-API branch ONLY. Also a NEW ceiling — `langchain-openai` forwards `request_timeout` (default `None`), which overrides the SDK default. Lowering it yields a silently EMPTY retrieval: the except clause returns `[]` ahead of the BM25 leg. |
| `MODEL_HUB_EMBED_TIMEOUT_SECONDS` | `600` | dataprep, retriever | The `huggingface_hub` clients under the TEI-branch `HuggingFaceEndpointEmbeddings` — the embed calls dataprep makes per node/edge/source during the graph write AND the retriever's query embed. Bounded post-construction (the langchain class cannot take a timeout kwarg; its pydantic field set moves with the pin) because both hub clients re-read their `timeout` attribute per request. Unbounded until #1381: a wedged `/embed` connection behind the shared GPU gateway accepts TCP but never answers, and one such call silently held an ingest thread — and a drain lane — for 30+ minutes with no log line. Residual: the async client's CONNECT phase stays unbounded (aiohttp `ClientTimeout(total=...)` drops it); the sync client dataprep's ingest threads actually run bounds both. |
| `MODEL_RERANK_TIMEOUT_SECONDS` | `300` | reranker | TEI rerank. Not lowered for the same reason as the summarizer. |
| `MODEL_AUTH_TIMEOUT_SECONDS` | `300` | dataprep | Keycloak service-account token fetch. Separate from the control-plane budget because every ingestion-log write and status update waits on it, one attempt, no retry, re-raises on failure. |
| `MODEL_CONTROL_PLANE_TIMEOUT_SECONDS` | `30` | dataprep, chatqna | Ingestion-log writes, doc-status updates, doc-repo callbacks. Not the Keycloak token fetch. |
| `MODEL_CONNECT_TIMEOUT_SECONDS` | `30` | dataprep, reranker | The CONNECT phase ceiling for every aiohttp session this policy budgeted. `aiohttp`'s default session already carried 30 s; passing an explicit `ClientTimeout(total=...)` drops it, and `None` means no limit rather than "inherit". Raise for slow DNS or a routed mesh. |
| `MODEL_PROBE_TIMEOUT_SECONDS` | `10` | dataprep, retriever, chatqna, okf-server | The `/v1/models` probe behind the TTL-cached model-id lookup. With no pinned name, a probe failure: chatqna → request fails closed (503); dataprep → the ingest job fails and rolls back; retriever → the summarizer is silently skipped; okf-server → the call fails loudly (503) instead of naming an unpinned model — unless the cache is warm, in which case the last known id serves (one `vllm_model_cache.serving_stale` warn per probe class and budget bucket per failure window — the quiet best-effort provenance probes share one bucket, the loud resolution paths span several, so one outage can announce itself in more than one line) and the call succeeds with the stale name; the 503 is the cold path. Raise it on a remote GPU node whose models load slowly. It is a CEILING on the probe, not the probe's budget: the probe takes at most half of the caller's own timeout, and the chat call gets what is left of it — so on the first call after each cache expiry the chat window is shorter than on the calls that follow. The remainder is per ATTEMPT: a retried call re-runs with the same window, so the wall time of a failing call can exceed the declared timeout. |
| `MODEL_DETECT_TTL` | `60` | dataprep, retriever, chatqna, okf-server | TTL of the `/v1/models` model-id cache (seconds) — one knob for the Python services and the OKF Node services. Lower = fresher model ids, more probes. |
| `RAGAS_JUDGE_API_KEY` | _(empty)_ | ragas-service, okf-server | Bearer for the judge endpoint. The ragas sidecar falls back to `VLLM_API_KEY` (its judge base is the deployment vLLM); okf-server uses it only when the operator names it, and otherwise sends the deployment credential only when the judge base IS the deployment endpoint. |
| `RAGAS_JUDGE_MODEL` | explicit only (okf-server + sidecar compose) | ragas-service, okf-server | The judge model name. okf-server defaults NOTHING — the deployment's model name must not be sent to another endpoint. The ragas SIDECAR is the same since #1217: compose no longer inherits `VLLM_LLM_MODEL_ID`; unset, the sidecar DISCOVERS the served model on the judge base (`GET {base}/models`, TTL-cached per base via `RAGAS_MODEL_DISCOVERY_TTL`, 60s default) and a base that cannot be listed is named by the benchmark leg's error. A pin still wins — set one for a judge whose listing does not name the model you want first, or whose `/models` is unreadable. |
| `RAGAS_JUDGE_BASE_URL` | `http://vllm:8000/v1` (compose) / the GPU URL when a remote GPU is configured (Ansible) | ragas-service, okf-server | Judge endpoint. Point it at the deployment's own model server: okf-server sends the deployment credential ONLY when the judge base is the deployment endpoint (same host, same port, same or version-prefixed path) — a judge on any other endpoint needs `RAGAS_JUDGE_API_KEY` named explicitly. |
| `RERANKING_STRATEGY` | `slice` | chatqna | `slice` / `threshold` / `slice_threshold` / `knee_threshold` / `adaptive` |
| `RERANKER_TOP_N` | `3` | chatqna | Top chunks kept by `slice`/`slice_threshold` |
| `CONTEXTUAL_RETRIEVAL_ENABLED` | `true` | dataprep | On by default; prepends doc-context prefix |
| `DATAPREP_CONTEXTUAL_MODEL` | _(empty = reuse `VLLM_LLM_MODEL_ID`)_ | dataprep | Must support guided JSON |
| `DATAPREP_CONTEXTUAL_DOC_BUDGET` | `0` | dataprep | Max chars fed to the context LLM, under `CONTEXTUAL_STRATEGY=per_chunk` (the `doc_level` strategy has its own budget). `0` = **derived** from the window the endpoint serves, discovered at runtime from `VLLM_ENDPOINT`. `>0` sets a maximum — the window still caps it whenever it is known, so a budget copied from a larger-window deployment cannot overflow a small one; the rejected calls would otherwise fall back to raw chunks silently. `<0` disables contextualization for the document. |
| `DATAPREP_CONTEXTUAL_DOC_BUDGET_DOC_LEVEL` | `100000` | dataprep | The document-context budget under `CONTEXTUAL_STRATEGY=doc_level` ONLY (one call for the whole document, so the static default can be large — on the default 65536-token window the DERIVED per-chunk budget is ~220k chars, larger still). Same cap and silent fallback as the row above: a MAXIMUM the served window caps, so the ~25k-token default cannot overflow a deployment that serves less. `0` lets the window decide entirely. Documents larger than the budget get their context truncated (recorded in the ingestion log). |
| `DATAPREP_CONTEXTUAL_MAX_TOKENS` | `512` | dataprep | Per-call max output tokens for context generation |
| `DATAPREP_MAX_MODEL_LEN` | `0` | dataprep | The context window (tokens) dataprep sizes document contexts against. `0` = discover it at runtime from `VLLM_ENDPOINT`: the window of the model the requests name (`DATAPREP_CONTEXTUAL_MODEL`, else `VLLM_MODEL_ID`), even when the endpoint lists that model after another one. `>0` = the deployer states the window — the only lever on a strict OpenAI-compatible provider (its `/v1/models` carries no `max_model_len`). An override wins over discovery, so it also disables the per-model lookup: state it only when discovery cannot answer. |
| `DATAPREP_EMBED_MAX_INPUT_LENGTH` | `0` | dataprep | The EMBEDDING endpoint's per-input token cap — the embed-side counterpart of `DATAPREP_MAX_MODEL_LEN`, on a different endpoint (TEI answers `GET /info` with `max_input_length`, the TEI image default is **512**; the ROCm profile's vLLM pooling backend answers `/v1/models` with `max_model_len`). `0` = discover it from the active embedding backend at kick time. `>0` = the deployer states the cap — the only lever when the discovery route does not answer; when it disagrees with a discovered cap dataprep warns. A kick is REFUSED (422) when neither tier answers, or the window cannot hold a minimum chunk — chunks sized against a guessed cap get concepts retracted mid-drain. Never copy a value between deployments: a pin copied from a larger endpoint re-breaks ingestion exactly like a misplaced `DATAPREP_MAX_MODEL_LEN`. See the embed-window lever in the large-repository sizing doc. |
| `CONTEXTUAL_STRATEGY` | `per_chunk` | dataprep | `per_chunk` (Anthropic recipe — default) or `doc_level` (N× cheaper, same context for every chunk). Selects which budget applies: `DATAPREP_CONTEXTUAL_DOC_BUDGET` (per_chunk) / `DATAPREP_CONTEXTUAL_DOC_BUDGET_DOC_LEVEL` (doc_level). |
| `CONTEXTUAL_LABEL_RAW` | `true` | dataprep | `true` = label raw chunk, use context only for embedding |
| `DATAPREP_LLM_PHASE_TIMEOUT_SECONDS` | `900` | dataprep | Wall clock for a whole LLM phase (not one call) — the labelling and context-generation phases. When it expires the phase is abandoned: labelling DEGRADES to file labels, context generation to the raw chunk, and the document still ingests. It does NOT cover the graph phase, which has its own ceiling (`DATAPREP_GRAPH_PHASE_TIMEOUT_SECONDS`) and no fallback. Raise it when a large document needs more than the ceiling, or raise `DATAPREP_MAX_CONCURRENT_BATCHES` to shorten the phase's wall clock. |
| `DATAPREP_GRAPH_PHASE_TIMEOUT_SECONDS` | `0` | dataprep | Wall clock for the whole graph phase (not one call) — its own ceiling, separate from `DATAPREP_LLM_PHASE_TIMEOUT_SECONDS` (which covers the labelling and context-generation phases only). `0` (or unset) = **derived**: dataprep derives the budget from the phase's worst case AT A FIXED REFERENCE DOCUMENT SIZE, not from the document being ingested. That worst case is the reference's batch count over the batch gate (`DATAPREP_MAX_CONCURRENT_BATCHES`), times the chunks per batch (`DATAPREP_GRAPH_BATCH_SIZE`), times the graph call's designed envelope — the resilient retry ladder's attempts and the forward + per-document retry rounds, each burning the vendored attempt ladder (its retries and its per-attempt timeout; the `MODEL_LLM_*` budgets do not reach that ladder) — and the budget is that worst case times a fixed headroom factor over it, so retuning the batch gate moves it at the next dataprep start; a positive value pins the budget. The graph phase has NO fallback: when it expires the ingest FAILS — `Ingestion Error`, the partial graph is retracted, the file needs a manual re-kick (the automatic re-ingest covers OKF re-indexes only). dataprep warns at startup, naming this knob and the arithmetic, when the budget does not exceed what one graph phase needs at that reference size. The derived headroom is a fixed margin over the reference's own waves and does not grow with the document: a document big enough to need another wave exceeds the budget and fails the ingest — raise the knob for it. Raise it when the derived budget does not cover the deployment's graph documents, or raise `DATAPREP_MAX_CONCURRENT_BATCHES` to shorten the wave count. |
| `DATAPREP_GRAPH_BATCH_SIZE` | `10` | dataprep | Chunks per batch of the graph-extraction phase. **Read from the container environment ONLY** — it ships on no deployment surface (no compose entry, no chart value, no `env` template line), so a deployment runs the default unless the environment is set by hand. Accepted range **≥ 1**, enforced on every read (one shared parser serves the phase's batch split AND the derived-budget arithmetic, so the two cannot disagree): unset, empty or non-numeric falls back to the default, a value below 1 runs as 1, and an unusable value warns once naming the knob. One of the multipliers of the DERIVED graph-phase budget (arithmetic at `DATAPREP_GRAPH_PHASE_TIMEOUT_SECONDS`); smaller batches = finer parallelism under the same gate (see `DATAPREP_MAX_CONCURRENT_BATCHES`). |
| `DATAPREP_LLM_PROGRESS_INTERVAL_SECONDS` | `60` | dataprep | How often a still-running LLM phase (labelling, context generation, graph insertion) reports progress to the ingestion log: `LLM labeling in progress: N/M batches completed, K in flight, Ts elapsed (budget Xs)`. The log is the only channel an operator watches during an ingest (the admin UI reads it), so silence from a live-but-slow phase is what makes a stall undiagnosable. The value must be `> 0`: `0`, a negative or a non-numeric value is silently rejected and the 60 s default applies (no warning). Raise it to quiet a busy log; lower it for more detail. |
| `DATAPREP_MAX_CONCURRENT_BATCHES` | `20` | dataprep | Concurrent LLM batches per phase: the labelling and context-generation phases each cap at this many in-flight batches, and the graph phase shares one module-level gate sized by it across every ingest. Raising it shortens the graph phase's wall clock: the gate bounds BATCHES, not chunks — a batch makes one model call per chunk, sequentially, so a wave's wall clock is one batch's worth of sequential calls, and the waves are the batch count over the gate. |
| `DATAPREP_LLM_LABEL_BATCH_SIZE` | `4` | dataprep | Chunks sent per LLM labelling / context-generation call: one model call carries the whole batch, so batching cuts round-trips to the (often remote) vLLM. A batch that fails to parse falls back to per-chunk labelling, so output stays correct. Also a multiplier of the derived ceilings (the per-chunk doc-context budget's output reservation and the OKF document ceiling derivation read it): raising it raises those ceilings. Raise to 8 on models validated for batched JSON (e.g. `granite-4.1-8b`). |
| `DATAPREP_LLM_TEMPERATURE` | `0.0` | dataprep | Sampling temperature for LLM labelling and context generation (both phases' call sites read it). `0.0` = greedy → deterministic, maximal JSON-format adherence — the deliberate default for every instruction model. **Read from the container environment ONLY** — it ships on no deployment surface, so a deployment runs the default unless the environment is set by hand. |
| `DATAPREP_INGEST_CONCURRENCY` | `1` | dataprep | Concurrent ingest slots per dataprep container (a flock slot pool; an ingest that finds all slots busy answers 429 and the caller retries). One half of the **drain pair**: `OKF_INGEST_CONCURRENCY` = `DATAPREP_INGEST_CONCURRENCY` move together — raising one alone queues (429) or backs off. Sized against the model services' headroom (labelling calls the LLM and the embedding service), not the core count. |
| `CORS_ALLOWED_ORIGINS` | `http://localhost:3000,http://localhost:8090,http://127.0.0.1:8090,https://${NGINX_PUBLIC_DOMAIN:-localhost}` | backend | Comma-separated origins; localhost dev default |
| `CSP_CONNECT_SRC` | `'self' http://localhost:3000 http://localhost:8090 http://127.0.0.1:8090 ws://localhost:3000 ws://localhost:8090` | nginx | Content-Security-Policy `connect-src`; localhost dev default |
| `NGINX_PUBLIC_DOMAIN` | `localhost` | nginx | Public domain |
| `VUE_APP_API_URL` | `/api` | frontend | Frontend API base |
| `VUE_APP_AVAILABLE_LOCALES` | _(unset = all)_ | frontend | Comma-separated codes (e.g. `en,es`) — see [Restrict active locales](/docs/configure/locale-whitelist/) |
| `KEYCLOAK_SUPPORTED_LOCALES` | _(curated default)_ | keycloak | JSON array (e.g. `["en","es"]`) — see [Restrict active locales](/docs/configure/locale-whitelist/) |
| `STREAMING_TRANSLATION_ENABLED` | `1` | backend, agent-service | `1`/`0` (unset counts as `1`); stream the target-language translation during generation instead of translating the finished answer at the end of the stream. The frontend never translates chat answers client-side. On the agentic path the per-unit relay needs a GPU-backed translator, and the end-of-stream translation is GPU-only: it is skipped (and the answer stays in English) when no GPU translation API is configured — a `GPU_NODE_HOST` or an explicit translation endpoint (the in-cluster worker alone is compose’s pass-through default, not a configuration). The agent-service reads the same var as its delta-stream switch, at config load (a restart takes the change there). |
| `CHAT_STREAMING_ENABLED` | `true` | backend, agent-service | SSE streaming for chat responses. Disabled only by the exact lowercase `false`; any other value enables it. Ansible accepts `true`/`false`/`1`/`0` and renders the canonical lowercase value. |
| `MODEL_SSL_SKIP_VERIFY` | `0` | backend, agent-service, retrieval-service, dataprep-arango-service | `1` skips TLS verification for model-serving calls (self-signed GPU nodes). The transitional chart spelling `OPEA_SSL_SKIP_VERIFY` is read as a fallback until chart wave #3144. |
| `KC_GRAFANA_CLIENT_ID` | `grafana` | keycloak, grafana | OIDC client ID for Grafana SSO |
| `KC_GRAFANA_CLIENT_SECRET` | _(required when observability enabled)_ | keycloak, grafana | OIDC client secret |

## Agent tier (the agentic path)

The agent tier is the **only answering path** (the legacy chatqna relay was
retired by #3145). Its knobs ship as deployment configuration: the code
invents no number, and a run against a deployment that has not sized its own
runs is answered 503 naming the missing knob. An EMPTY value is not a budget:
the reader refuses it, and the CHART refuses an emptied row at render — but
the Compose and Ansible surfaces SUBSTITUTE the reference for an unset or
emptied value (`${VAR:-reference}`), so a knob emptied there runs the
reference instead of being refused.

### The tier's posture and credentials

| Variable | Default | Used by | Notes |
|---|---|---|---|
| `AGENT_SERVICE_URL` | `http://agent-service:8010` | backend | The BFF's routing target on the agentic branch. |
| `AGENT_ARANGO_PASSWORD` | _(no default — must be set)_ | agent-service, the run-store one-shot | The agent run store's own ArangoDB credential (least privilege: the store write, no foreign grants). The provisioning one-shot creates the `agent-service` user with it; an empty value fails the one-shot by name. |
| `AGENT_AUDIT_KEY` | _(no default — must be set)_ | agent-service | The run store's integrity key (ADR-018 R9): the audit rows' digest, the row MAC, the MAC'd call count and the approval rows' at-rest encryption key from it. A run whose evidence cannot be keyed is refused (503 naming the knob). |
| `AGENT_RUNTIME_ID` | `custom-minimal-loop` | agent-service | The runtime the service serves — it must match the IMAGE the deployment pulls (the base image serves the reference loop; a variant build serves its harness). The service resolves the runtime at startup and its readiness answer is a 503 naming the refusal until it resolves — but only a surface that DELIVERS an empty value reaches it: the chart refuses an emptied row at render, and Ansible refuses an emptied runtime id at deploy time while the tier is on; Compose substitutes the reference for an unset or emptied value. |
| `AGENT_RETRIEVAL_SERVICE_URL` | _(empty — the run surface refuses)_ | agent-service | The retrieval service the corpus reads go behind (the service holds the corpus credential; the agent holds only its own store's). Unset = the run surface refuses (503 naming the knob). |
| `AGENT_RETRIEVAL_TIMEOUT_SECONDS` | `120` | agent-service | The retrieval client's per-call HTTP bound (the operation budget still bounds the whole run). |
| `AGENT_AUTHORIZED_GRAPHS` | the deployment's corpus graph (`ARANGO_GRAPH_NAME` on Compose, the retriever's corpus graph — else the dataprep's — on the chart) | agent-service | The DECLARED corpus (ADR agentic-017 P5): the graphs that carry no per-user rights. The operator's own row wins; an emptied row is refused at render. |
| `AGENT_AUTHORIZED_REPOS` | _(empty)_ | agent-service | The per-user repositories the declared corpus covers. |
| `AGENT_PROBE_BEARER` | _(empty)_ | agent-service | The bearer the corpus probes present. |

### The run budget

Every knob in this section is a **whole number of at least 1**: the run surface's
readers reject a decimal spelling of an integer knob outright, and the translation
leg's reader truncates one — so the chart refuses a decimal at render, by name,
rather than letting a budget change silently. An empty value is a refusal too (the
reader is fail-closed), not a budget.

| Variable | Default | Used by | Notes |
|---|---|---|---|
| `AGENT_RUN_MAX_STEPS` | `8` | agent-service | Loop iterations (one iteration = one model call plus its tool dispatches). |
| `AGENT_RUN_MAX_MODEL_CALLS` | `12` | agent-service | The fleet budget: loop calls AND auxiliary calls (grounding judge, classification, preparation translation) spend it; the auxiliary calls are tallied separately in the usage record. |
| `AGENT_RUN_MAX_TOOL_CALLS` | `12` | agent-service | Tool dispatches, bounded independently of the step cap. |
| `AGENT_RUN_MAX_TOTAL_TOKENS` | `30000` | agent-service | Served token usage per run (prompt + completion as the endpoint reports). |
| `AGENT_RUN_MAX_EVIDENCE_BYTES` | `200000` | agent-service | Executed tool-result bytes per run (each result is truncated to `AGENT_TOOL_MAX_RESULT_BYTES` before it counts). |
| `AGENT_RUN_MAX_WALL_CLOCK_SECONDS` | `240` | agent-service | The deployment ceiling on every run's wall clock (seconds); a request may communicate a shorter deadline, never a longer one. |
| `AGENT_TOOL_TIMEOUT_MS` | `30000` | agent-service | The per-tool-operation bound. The frontend's idle timeout must sit above it — see the idle-timeout page. |
| `AGENT_TOOL_MAX_RESULTS` | `10` | agent-service | The results one tool dispatch returns. |
| `AGENT_TOOL_MAX_RESULT_BYTES` | `50000` | agent-service | The bytes one tool result may contribute to the run's evidence budget. |
| `AGENT_VERDICT_JUDGE_TIMEOUT_MS` | `30000` | agent-service | The grounding judge's hard bound — the one finalize-time call that can extend the agent phase past its wall clock. |
| `AGENT_LANE_SLOTS` | `1` | agent-service | The admission lane: the slot pool in the agent's own store that bounds the runs in flight (a saturated lane answers 429 with Retry-After). Size it with the concurrent workers strictly below the slot count. |
| `AGENT_LANE_HEARTBEAT_MS` | `10000` | agent-service | How often a run renews its store claim. |
| `AGENT_LANE_LEASE_FRESH_MS` | `60000` | agent-service | How long a claim without a refresh stays unstealable (must exceed the heartbeat). |
| `AGENT_RUN_RETENTION_DAYS` | `90` | agent-service | The retention of the audit rows, the run record and the usage ledger (they expire at the same figure). |

### The answer translation leg (the BFF)

| Variable | Default | Used by | Notes |
|---|---|---|---|
| `AGENT_UPSTREAM_TIMEOUT_MS` | `3600000` | backend | The BFF's upstream timeout on the agent leg (`POST /v1/runs`). The run's deadline derives from it minus the named translation and finalization reserves, so it must exceed the run's wall clock plus those reserves. |
| `AGENT_TRANSLATION_MAX_TOKENS` | `40000` | backend | The translation leg's token allowance — **the TURN's budget**: the run's own usage is spent from it, so it covers the run's cap AND the translation's pass. The reference is that sum (the run cap 30000 tokens plus the translation pass 10000; the run's tokens are counted once). An allowance below the run's own spend leaves the translation nothing to spend: the leg skips (`token_allowance_spent`) and the answer silently stays English. |
| `AGENT_TRANSLATION_MAX_CALLS` | `34` | backend | The same shape, in calls — but the run's CHARGED calls are more than its fleet tally: the residual contract charges `model_calls + aux_model_calls` and the run's tally counts its auxiliary calls (the grounding judge, the preparation translation) in both counters, so a run that spends its whole 12-call fleet budget is charged 12 + 12 = 24. The reference is that plus the pass's 10 core calls. |

### The optional sub-tier knobs

| Variable | Default | Used by | Notes |
|---|---|---|---|
| `AGENT_TURNS_MAX_MESSAGES` | _(empty = the service's own)_ | agent-service, backend | The bounded prior dialogue carried in the run request (the service truncates it, keeping the most recent). |
| `AGENT_TURNS_MAX_CHARS` | _(empty = the service's own)_ | agent-service, backend | The character bound on the same prior dialogue. |
| `AGENT_TOOL_CATALOG_PATH` | `/app/config/tool-catalog.json` | agent-service | The tool catalog the run surface reads at assembly (fail-closed: a missing or broken catalog is a 503 naming it). |
| `AGENT_VERDICT_POLICY` | _(empty = verdict-marked)_ | agent-service | The citation-verification policy. Only `verdict-marked` ships; any other value is refused at the first run request. |
| `AGENT_RUN_SYSTEM_PROMPT` | _(empty = the governed default)_ | agent-service | An optional two-tier prompt override. |
| `AGENT_PAUSE_TTL` | `86400` | agent-service | The lifetime the core mints into a pause continuation (seconds). |
| `AGENT_PAUSE_SECRET` | _(no default — set it to enable the pause path)_ | agent-service | The pause continuation's HMAC key: the mint signs it, the resume verifies the signature. Unset = the pause path stays dark (an honest error naming the knob). |
| `AGENT_MEMORY_ENABLED` | `0` | agent-service | The agent's memory store (ADR agentic-011): dark until a deployment declares it. |
| `AGENT_MEMORY_TTL_SECONDS` | `604800` | agent-service | The memory entries' lifetime. |
| `AGENT_MEMORY_MAX_PER_SCOPE` | `100` | agent-service | The entries one scope holds. |
| `AGENT_MEMORY_RECALL_LIMIT` | `10` | agent-service | The entries one recall returns. |
| `AGENT_MEMORY_BLOCK_MAX_BYTES` | `4096` | agent-service | The bytes one memory block holds. |
| `AGENT_MEMORY_ITEM_MAX_BYTES` | `1024` | agent-service | The bytes one memory item holds. |
| `AGENT_MEMORY_TIMEOUT_MS` | `2000` | agent-service | The memory leg's own deadline (it fails soft on it). |
| `AGENT_DOCREPO_URL` | _(empty — the run surface refuses)_ | agent-service | The document repository the run surface reads. Unset = 503 naming the knob (`run_surface_unconfigured`). |
| `AGENT_OKF_URL` | _(empty)_ | agent-service | The OKF pillar's address; `OKF_ENABLED` is the pillar's own posture flag. |
| `AGENT_WEB_SEARCH_ENABLED` | _(empty)_ | agent-service | The web-search sub-tier's switch (the searxng sidecar plus the PII sidecar). |
| `AGENT_SEARXNG_URL` | _(empty)_ | agent-service | The search endpoint the web-search sub-tier dials. |
| `AGENT_MCP_SERVER_SCHEDULER_URL` | _(empty = the scheduler entries cost themselves)_ | agent-service | The scheduler mock's MCP URL — set it to point the agent at a scheduler the venue runs. |

## Observability

| Variable | Default | Used by | Notes |
|---|---|---|---|
| `ENABLE_OBSERVABILITY` | `0` | root | `0`/`1` (not `true`/`false`) |
| `GRAFANA_ADMIN_USER` | `admin` | grafana | |
| `GRAFANA_PORT` | `3002` | grafana | Host port; avoids Backend port conflict |
| `VICTORIAMETRICS_RETENTION` | `30d` | victoriametrics | |
| `VICTORIALOGS_RETENTION` | `30d` | victorialogs | |
| `VICTORIALOGS_URL` | _(no in-code default — `VictoriaLogsClient` constructor must receive `baseURL`; Ansible `env.j2:243` sets `http://victorialogs:9428`)_ | backend | VL HTTP base URL. Injected by `env.j2`; bypass only when running outside Ansible and set it explicitly. |
| `VICTORIALOGS_TENANT_ID` | _(no in-code default — read by `shared/lib/melt/victorialogs-client.js:144`, defaults `AccountID:0, ProjectID:0` when unset)_ | backend | Tenant header for `/select/logsql/*` (`AccountID:ProjectID`). Ansible splits `VICTORIALOGS_TENANT_ID` into `VICTORIALOGS_TENANT_ID_ACCOUNT_ID` + `VICTORIALOGS_TENANT_ID_PROJECT_ID` for the underlying VL request. |
| `VICTORIATRACES_RETENTION` | `30d` | victoriatraces | |
| `MELT_PROVIDER` | `victorialogs` (hardcoded constant in `components/shared/lib/melt/index.js`) | backend | Future-proof seam selector for the OTel metrics/logs/traces exporter. Whitelisted by `tests/config-validator/` so a deployer may override the env file; the runtime constant is the actual current value. Today there is only one backend implementation. |
| `OTEL_TRACES_SAMPLER_RATE` | `100.0` | backend, opea | 0.0–100.0 |
| `KONG_TRACING_INSTRUMENTATIONS` | `request` | kong | |
| `KONG_TRACING_SAMPLING_RATE` | `1.0` | kong | 0.0–1.0 |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `http://otel-collector:4318` | backend, opea, kong | Base URL for OTLP |
| `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` | _(not set — collector derives `/v1/logs` from `OTEL_EXPORTER_OTLP_ENDPOINT`)_ | backend, opea | Set only when the logs endpoint must override the inferred one (signal-specific URL is used as-is; no path appended). |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | _(not set — collector derives `/v1/traces` from `OTEL_EXPORTER_OTLP_ENDPOINT`)_ | backend, opea | Set only when the traces endpoint must override the inferred one. |
| `VL_QUERY_TIMEOUT_MS` | `30000` | backend | axios timeout for VictoriaLogs `query` / `hits` |

## Prompts (override defaults)

| Variable | Default | Used by | Notes |
|---|---|---|---|
| `CHATQNA_SYSTEM_PROMPT` | _(built-in)_ | chatqna | LLM system prompt |
| `CHATQNA_ABSTENTION_INSTRUCTIONS` | _(built-in)_ | chatqna | |
| `CHATQNA_ENFORCE_ABSTENTION` | `true` | chatqna | |
| `LABEL_SELECTOR_SYSTEM_PROMPT` | _(built-in)_ | dataprep | `{labels_list}` placeholder |
| `CONTEXTUAL_RETRIEVAL_PROMPT` | _(built-in)_ | dataprep | `{document_context}` placeholder |

## Service ports (with defaults baked in)

See [Core → Project Overview](/docs/core/project-overview/) for
the `nginx` / `kong` / `keycloak` port map.

## Variables with code-side defaults (not in `env`)

Ports, database URLs, and service configurations default in
`docker-compose.yaml` / code, **not** in `env`. The full list is too long
to reproduce here — see `docker-compose.yaml` for the canonical values.

## GPU profile overlays

`env.t4` and `env.rtx6000` (NVIDIA) and `env.strixhalo` (AMD ROCm / Strix
Halo) overlay these on top of `env` to set GPU-memory utilization and
model-length limits per profile. The NVIDIA profiles are read via
`docker compose --env-file .env --env-file env.<profile> up -d`;
`env.strixhalo` is read together with the `rocm-models` compose profile
(`--profile rocm-models` on `docker-compose.yaml`, or on
`docker-compose.gpu.yaml` for a GPU node) — see
[GPU Deployment → ROCm](/docs/deploy/gpu/).

| Variable | env.t4 default | env.rtx6000 default | env.strixhalo default | Notes |
|---|---|---|---|---|
| `VLLM_GPU_UTILIZATION` | `0.4` | `0.55` | `0.28` | Fraction of GPU memory vLLM pre-allocates (on ROCm: of the 45.8 GiB GTT aperture) |
| `VLLM_MAX_MODEL_LEN` | `2048` | `65536` | `49152` | Context length — the vLLM-side memory knob (`--max-model-len`). Dataprep does NOT read it: it discovers the served window at runtime from `VLLM_ENDPOINT` (see `DATAPREP_MAX_MODEL_LEN`). The shipped Strix Halo values target a shared host (27 GB ceiling, granite-3.1-2b main model); the 8B-class models on a mostly-dedicated host fit 0.55/49152, and 65536 does NOT fit at 0.55 (engine estimate 54064) |
| `VLLM_MAX_NUM_SEQS` | `16` | `16` | `16` | Max concurrent sequences |
| `VLLM_DTYPE` | `half` | _(unset, defaults in docker-compose)_ | `half` | Compute dtype |
| `VLLM_TRANSLATION_GPU_UTILIZATION` | `0.3` | `0.4` | `0.12` | |
| `VLLM_TRANSLATION_MAX_MODEL_LEN` | `2048` | `8192` | `8192` | |
| `VLLM_TRANSLATION_MAX_NUM_SEQS` | `16` | `32` | `16` | |
| `VLLM_TRANSLATION_DTYPE` | `half` | _(unset)_ | `auto` | |

### ROCm-only variables (env.strixhalo)

`env.strixhalo` additionally carries the image pins, model IDs, device
paths, device group GIDs and shared-host port plan. Values exactly as
shipped:

| Variable | env.strixhalo value | Notes |
|---|---|---|
| `VLLM_IMAGE` | `rocm/vllm:rocm10.1.0_ubuntu24.04_py3.14-pytorch_2.13.0_vllm-0.29.0` | vLLM ROCm 10.1 build (0.29.x) — the image behind all four vLLM instances of the ROCm profile (llm / translation / reranker / embedding). Compose default: `vllm/vllm-openai:v0.29.0` (the NVIDIA build) |
| `TEI_EMBEDDING_IMAGE` | `ghcr.io/huggingface/text-embeddings-inference:cpu-1.9.3` | CPU image — the ROCm TEI build fails on gfx1151. Compose default: the NVIDIA-capable `1.9.3` image |
| `TEI_RERANKING_IMAGE` | `ghcr.io/huggingface/text-embeddings-inference:cpu-1.9.3` | CPU image (same) — kept for the TEI backend; the reranker wrapper defaults to the GPU vLLM instance on this profile |
| `GPU_DEVICE_KFD` | `/dev/kfd` | The `devices:` row's host path (compose default `/dev/null` — a path that exists on every host, because a missing device path is a hard create-time error) |
| `GPU_DEVICE_DRI` | `/dev/dri` | Same story (compose default `/dev/zero`) |
| `TEI_RERANKING_MAX_BATCH_TOKENS` | `2048` | TEI CPU-footprint caps (the base compose's GPU-side values inflate candle's buffer pools on CPU; the reranker measured 16.3 GiB RSS at 8192/32) |
| `TEI_RERANKING_MAX_CONCURRENT_REQUESTS` | `8` | paired with the batch-token cap above |
| `TEI_EMBEDDING_MAX_BATCH_TOKENS` | `2048` | same story, embedding side — cuts the footprint ~3x with no quality effect |
| `TEI_RERANKING_AUTO_TRUNCATE` | `true` | required with the 2048 batch cap (bge-reranker-v2-m3's max input is 8192; chunks are ~500 chars, so truncation is theoretical in the RAG path) |
| `VLLM_LLM_MODEL_ID` | `ibm-granite/granite-3.1-2b-instruct` | Spike-sized main LLM (fits the 27 GB shared-host ceiling) |
| `VLLM_TRANSLATION_MODEL_ID` | `google/gemma-3-1b-it` | Spike-sized translation LLM |
| `DOCLING_DEVICE` | `cpu` | No docling ROCm support on the ROCm path |
| `NGINX_HTTP_PORT` | `8180` | Shared-host port plan (reference machine) |
| `NGINX_HTTPS_PORT` | `8443` | |
| `ARANGO_PORT` | `18529` | |
| `GPU_HTTP_PORT` | `8181` | GPU-node venue (split topology) |
| `GPU_HTTPS_PORT` | `18443` | |
| `RENDER_GID` | `990` | Distro-specific — `getent group render` |
| `VIDEO_GID` | `44` | Distro-specific — `getent group video` |
| `RERANKER_BACKEND` | `vllm` | Task-14 reranker backend switch: `tei` (default everywhere; NVIDIA path) or `vllm`. On Strix Halo the TEI ROCm image cannot run on gfx1151, so the reranker is a THIRD vLLM instance on the GPU (`vllm-reranker` service, activated by the `rocm-models` profile) and the profile flips the switch. Unknown values fall back to `tei` |
| `RERANKER_VLLM_ENDPOINT` | `http://vllm-reranker:8000` | Where the wrapper posts `{model, query, documents}` to `/v1/rerank` (Cohere shape). Split topology: the app-stack value is the nginx-gpu `/rerank` route (`https://<gpu-node>:<port>/rerank`), rendered by SECTION 18B |
| `RERANKER_VLLM_MODEL` | `BAAI/bge-reranker-v2-m3` | The cross-encoder the vLLM instance serves with `--served-model-name` |
| `VLLM_RERANKER_MODEL_ID` | `BAAI/bge-reranker-v2-m3` | Same model, the `vllm-reranker` service's own knob |
| `VLLM_RERANKER_GPU_UTILIZATION` | `0.05` | ~2.3 GiB of GTT (spike measured 1.56 GiB touched) — sits inside the 27 GB ceiling beside granite (0.28) + gemma (0.12) |
| `VLLM_RERANKER_MAX_MODEL_LEN` | `8192` | Rerank window; vLLM truncates silently at this length (TEI's strict 422 path is backend-specific and stays on `tei`) |
| `RERANKER_VLLM_MAX_MODEL_LEN` | `8192` | The **client-side** pin of that window — the value the reranker wrapper believes the `vllm-reranker` instance serves. It must equal `VLLM_RERANKER_MAX_MODEL_LEN` (the value the instance is *started* with), because vLLM truncates an over-long `(query, doc)` pair at its window instead of refusing it: with the pin, the wrapper raises the same typed error TEI's HTTP 422 produces and chatqna abstains with a reason; without it the wrapper discovers the served window from `/v1/models`, and when that cannot be answered the contract cannot be enforced — warned once, the request is still served (a wrong ranking beats no ranking). The compose default chains to `VLLM_RERANKER_MAX_MODEL_LEN`; a non-integer value is rejected with a warning and falls through to discovery |
| `EMBEDDING_BACKEND` | `vllm` | Task-14-mirror embedding backend switch: `tei` (default everywhere; NVIDIA path) or `vllm`. On Strix Halo ALL THREE embedding consumers (dataprep corpus embeds, the retriever's query embeds, and chatqna's RAG-graph query encoder) move to the FOURTH vLLM instance (`vllm-embedding` service, activated by the `rocm-models` profile) — they move together, a split would mix vector spaces in one collection. Unknown values fall back to `tei`; `vllm` with no endpoint fails soft to `tei` with a warning |
| `EMBEDDING_VLLM_ENDPOINT` | `http://vllm-embedding:8000` | The pooling endpoint answering the OpenAI shape (`POST /v1/embeddings {model, input}` → `data[].embedding`). The client appends `/v1` itself. **Read by three consumers**: the retriever's and dataprep's vLLM branch, and chatqna's RAG graph — its `embedding` node derives host/port/protocol/endpoint from this base URL, so the query is encoded by the same model that embedded the corpus (unset = the embedding microservice, i.e. TEI — the NVIDIA path) |
| `VLLM_EMBEDDING_MODEL_ID` | *(docker-compose.yaml default)* `BAAI/bge-large-en-v1.5` | The pooling model the instance serves with `--served-model-name`; the embedding clients send the same id (override per consumer with `EMBEDDING_MODEL_ID`). Not set in `env.strixhalo` — the compose file ships the default |
| `VLLM_EMBEDDING_GPU_UTILIZATION` | *(compose default)* `0.05` | bge-large bf16 weights are ~0.6 GiB — the smallest slice of the GTT, beside the reranker (0.05) + granite (0.28) + gemma (0.12) |
| `VLLM_EMBEDDING_MAX_MODEL_LEN` | *(compose default)* `512` | Embed window; sized for the ~500-char chunk size — the endpoint bounds what langchain is told NOT to pre-chunk (`check_embedding_ctx_length=False`, bge is not tiktoken-tokenizable) |

### OKF-stack variables (venue-level, not ROCm-exclusive)

These apply on any deployment running the OKF stack; they surfaced as
required on the live ROCm venue and are recorded here because they are
**not** GPU-profile variables:

| Variable | Default | Notes |
|---|---|---|
| `OKF_ENABLED` | `0` | Master flag: starts okf-server + pii-service (profile `okf` / Swarm replicas), adds/strips the Kong `/api/okf` route (kong-config apply), and drives `window.APP_CONFIG.okfEnabled`. Changing it requires bringing up `kong-config okf-server pii-service` and recreating the frontend |
| `VLLM_ENDPOINT` (okf-server) | *(empty)* | **Opt-in gate for the OKF LLM legs** (LLM-Assisted import curation, topic links, manifest summaries). Empty = the legs refuse ("LLM not configured") and the Studio LLM-Assisted flow stalls after the raw import. Set to the serving vLLM (`http://vllm:8000`) to opt in; the deployment's own model is discovered per the !631 policy. Other compose consumers of this variable already default to the same URL, so setting it moves only okf-server |
| `OKF_TOPIC_LINK_TIMEOUT_MS` | `60000` | Per-batch budget for LLM topic-link proposals. On 2B-class models (granite-3.1-2b) batches of 8 sometimes exceed 60 s — measured 7 of 19 batches on a 144-concept import; failures are fail-soft (skipped), re-running densifies |
| `OKF_TOPIC_LINK_BATCH` | `8` | Concepts per LLM call — lower it to shorten prompts before raising the timeout |
| `OKF_TOPIC_LINK_LANES` | `4` | Parallel topic-link batches |
| `OKF_TOPIC_LINK_MAX_PER_CONCEPT` | `6` | Cap on links accepted per concept (over-cap proposals dropped) |
| `OKF_TOPIC_LINK_HEARTBEAT_MS` | `10000` | How often a running topic-link pass renews its lease on the repository. The lease stops a second instance from resuming a live run. |
| `OKF_TOPIC_LINK_HEARTBEAT_FRESH_MS` | `60000` | How long a topic-link lease without a refresh still counts as alive — and therefore how long a run that died waits before the next start may resume it. |

The split-URL Keycloak trio (`KEYCLOAK_DISCOVERY_URL` /
`KEYCLOAK_JWKS_URL` / `KEYCLOAK_PUBLIC_URL`) applies per service; on the
ROCm venue the overlay wires it for **backend, okf-server and
document-repository** (the last one is required for OKF publishing —
see [OKF Deployment & Lifecycle](/docs/knowledge-base/okf-deployment/)).

### Keycloak issuer pin (`KEYCLOAK_HOSTNAME`)

Optional, unset by default (the historical hostname-only behavior). Set
to the FULL public frontend URL (`https://<domain>:<port>/auth`) to pin
Keycloak's hostname-v2 `KC_HOSTNAME`: every token mint — browser AND
in-network `client_credentials` — then carries the public issuer,
regardless of which route reached Keycloak. Needed on deployments where
containers cannot reach the host-published edge (the service-token mint
silently fails over to the in-network URL and self-reports an internal
issuer, which validators accepting only the public issuer reject —
symptom: `chatqna HTTP 401` on every RAGAS serve leg). NVIDIA venues
that leave it unset are unaffected.

### Reranker backend (`RERANKER_BACKEND`)

The reranker wrapper (`genie-ai-overlay/reranker/`) has two backends,
selected per deployment by `RERANKER_BACKEND`:

| Backend | Serves | Request shape | Notes |
|---|---|---|---|
| `tei` (default) | TEI `/rerank` | `{query, texts, truncate: false}` | NVIDIA path unchanged. Strict mode: over-long (query, doc) pairs get TEI's HTTP 422, surfaced as `RerankerInputTooLongError` → chatqna abstains |
| `vllm` | vLLM `/v1/rerank` (Cohere-compatible shape — not an OpenAI standard; OpenAI has no rerank endpoint) | `{model, query, documents}` | ROCm/gfx1151 path: the TEI ROCm image carries Instinct-only kernels, so the reranker runs as a third vLLM instance on the GPU. The wrapper normalizes `results[].relevance_score` to its internal `{index, score}` contract; all five reranking strategies are backend-agnostic |

An unknown value falls back to `tei` with a warning, mirroring the
strategy resolver. The `reranker.backend` span attribute records which
backend answered each request.

### Embedding backend (`EMBEDDING_BACKEND`)

The same mechanism, mirrored for embeddings (Task-14 mirror). The three
embedding consumers — dataprep (corpus), the retriever (queries) and
chatqna's RAG graph (the query) — select their client per deployment:

| Backend | Serves | Notes |
|---|---|---|
| `tei` (default) | TEI `/embed` via the hub clients | NVIDIA path unchanged, byte-identical |
| `vllm` | vLLM `/v1/embeddings` (OpenAI-compatible pooling shape) | ROCm/gfx1151 path: the TEI ROCm image cannot run on the GPU, so embeddings run as the fourth vLLM instance. Dataprep swaps its comps-built client post-construction; the retriever puts the branch first in its embedding ladder. Both log one `[ embed-backend ]` line when the branch runs |

The vllm branch activates only when `EMBEDDING_BACKEND=vllm` AND
`EMBEDDING_VLLM_ENDPOINT` is set — a `vllm` value with an empty endpoint
fails soft to `tei` with a warning naming the remedy. The consumers move
together: dataprep writes the corpus vectors and the retriever answers
queries in the same vector space, so the compose overlay flips both or
neither.

**chatqna's query encoder.** chatqna's RAG graph encodes the query
through its `embedding` node. That node points at the OPEA `embedding`
microservice — which fronts the CPU TEI container — so on a GPU venue
the GPU embedder would serve ingestion only and every chat query would
be encoded by the CPU image. chatqna therefore reads the same
`EMBEDDING_VLLM_ENDPOINT` base URL and derives the node's host, port,
protocol and endpoint from it, posting the same OpenAI-shaped body to
`{base}/v1/embeddings`. The response shape is identical (the
microservice's own route is OpenAI-shaped too), so the parse path is
unchanged, and chatqna applies the bge query instruction itself before
the text leaves the service. **Unset = the NVIDIA path, byte-identical:**
the node keeps the microservice and sends no Authorization header.

## Validation

```bash
cd tests/config-validator
npm install
npm test
```

The validator fails CI if a required env-var is undocumented here.

## Related

- [Deployment → Install guide](/docs/deploy/install-guide/) — deployment narrative
- [Configure → CORS / CSP](/docs/configure/cors-csp/) — public-domain knobs
- [Configure → Keycloak admin guide](/docs/configure/keycloak-admin-guide/) — realm/service configuration
- [Configure → Restrict active locales](/docs/configure/locale-whitelist/) — `VUE_APP_AVAILABLE_LOCALES` / `KEYCLOAK_SUPPORTED_LOCALES` / mobile whitelist