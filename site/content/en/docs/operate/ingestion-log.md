---
title: Ingestion Log
description: The per-chunk ingestion progress log surfaced by dataprep — how to read it, where it lives, and what its messages mean.
weight: 6
aliases:
  - /docs/operations/ingestion-log/
mode: how-to
persona: deployer
owner: "docs-stewards"
last_reviewed: 2026-09-18
pins:
  - "components/document-repository/src/controllers/fileController.js:125: permanent rejection on the dataprep side"
  - "components/document-repository/src/controllers/fileController.js:296: level: Joi.string().valid('INFO'"
---

The **ingestion log** is the per-chunk progress feed that dataprep writes
during document ingestion. Every chunk event — parse, label, embed, context
generation, fallbacks — produces one row, addressed by `file_id`. The log is
the operator's primary tool for answering "why did this document land in
`failed` state?" or "what step was reached before the pipeline broke?"

This page consolidates what the ingestion log is, how to read it (UI and
ArangoDB), the canonical messages you will learn to grep for, and how to
correlate a log entry with the matching RAG-pipeline trace.

## Prerequisites

- A deployed GENIE.AI stack with the document-repository service running
  (the component that owns the `ingestion_log` collection and exposes the
  `/api/files/:fileId/ingestion-log` endpoints). See
  [Deployment &rarr; Docker Swarm]({{< relref "/docs/deploy/docker-swarm-setup" >}})
  if the stack is not yet up.
- An admin Keycloak user (the `Admin` role reads the log from the admin UI).
  Service-to-service callers authenticate as the `dataprep-service-client`
  OIDC client (mapped to the realm role `dataprep-service`).
- For ArangoDB-level reads: shell access to a Swarm node and the deployed
  `.env` file (`<deploy_dir>/.env` for Ansible Swarm — default
  `/opt/genieai/.env`, the path follows the `deploy_dir` group var; project-root
  `.env` for Docker Compose) so you can read `ARANGO_PASSWORD`, `ARANGO_USERNAME`, and
  `ARANGO_DB`.
- For trace correlation: the observability stack must be enabled —
  `ENABLE_OBSERVABILITY=1` in `.env`, otherwise VictoriaTraces carries no
  spans and step 4 of the correlation recipe cannot work.

## Goal

Read the per-chunk ingestion log to answer "what happened to file `X`?":
identify the failing stage (`Labeling`, `Embedding`, `Contextualization`, …),
find the canonical failure message, and pivot to the matching RAG-pipeline
trace in VictoriaTraces to confirm the root cause.

## Data flow

```mermaid
flowchart LR
    AdminUI["Admin UI<br/>(Document Management tab)"] -->|"GET /api/files/:id/ingestion-log"| DocRepo["document-repository<br/>validates: level INFO/WARN/ERROR"]
    AdminUI -->|"GET /api/files/:id"| DocRepo
    Dataprep["dataprep-arango-service<br/>service.name=genieai-dataprep"] -->|"POST /api/files/:id/ingestion-log<br/>(rate-limited, semaphore-guarded)"| DocRepo
    Dataprep -->|"PATCH /api/files/:id/status"| DocRepo
    Dataprep -. "OTel spans<br/>dataprep.ingest (file_id)<br/>dataprep.llm.label_chunk" .- VictoriaTraces
    DocRepo --> Arango[("ArangoDB<br/>ingestion_log collection<br/>indexed on file_id + timestamp")]
    DocRepo --> Arango2[("ArangoDB<br/>files.dataprep.status")]
    AdminUI -. "step-by-step view" .-> Dataprep
```

## What it is, and what it is not

| Ingestion log | Document state (Document lifecycle) |
|---|---|
| Per-event progress feed — one row per dataprep action on a chunk or file | Per-document state machine (`uploaded` → `processing` → `completed` / `failed`) |
| Lives in the ArangoDB `ingestion_log` collection (admin-readable via `/api/files/:fileId/ingestion-log`) | Lives in the `files` collection as `dataprep.status` |
| Append-only — a chunk can have many rows | Single field — one value at a time |
| Written by **dataprep only** | Written by dataprep (`PATCH /api/files/:fileId/status`) |

The two views are correlated: a `failed` document status almost always has
one or more `failed`-themed ingestion-log rows leading up to it.

## Endpoints

| Method | Path | Caller | Role | Purpose |
|---|---|---|---|---|
| `POST` | `/api/files/:fileId/ingestion-log` | dataprep (`dataprep-arango-service`) | `Admin` OR `dataprep-service` | Append a new log row for the file. |
| `GET` | `/api/files/:fileId/ingestion-log` | admin UI (`FileDetailsDialog.vue`), dataprep | `Admin` OR `dataprep-service` | Read the log entries for the file. |
| `PATCH` | `/api/files/:fileId/status` | dataprep | `Admin` OR `dataprep-service` | Set the document state and `chunk_count`. Valid statuses: `Pending`, `Ingesting`, `Ingested`, `Ingested with Warnings`, `Ingestion Error`, `Retracted`, `Killed`. Optional `ingest_date` / `retract_date` ISO 8601 strings also accepted. |

The admin Logs tab does not show the ingestion log directly — the per-file
ingestion log is read from the **Document Management tab → File Details
Dialog** in the admin UI.

## Schema of an entry

Stored in ArangoDB `ingestion_log` collection:

| Field | Type | Description |
|---|---|---|
| `file_id` | string | The file the row belongs to (NOT `fileId`). |
| `message` | string | Human-readable event description — see canonical messages below. |
| `timestamp` | ISO 8601 | When the event happened. |
| `level` | string | `INFO`, `WARN`, `ERROR` (uppercase — set by the `level` field of `ingestionLogSchema` in `components/document-repository/src/controllers/fileController.js`; dataprep emits these strings verbatim). |
| `stage` | string | Pipeline stage emitting the event. Free-form, not a validated enum — Joi only checks `level`. Common values: `Labeling`, `Contextualization`, `Chunking`, `Graph`, `System`, `Guardrail`, `Retract`, and the phase-level reports below (`LLM labeling`, `Contextual Retrieval`, `Graph insertion`), which carry spaces rather than the PascalCase of the older ones. Group by it with care: an exact-match filter written against the older values will not see the newer rows. |

## Canonical messages you will grep for

These are the strings produced by `genie-ai-overlay/dataprep/genieai_dataprep_arangodb.py`
via `_write_ingestion_log(...)`. Learning them saves hours of debugging.

| Message (substring) | Example full message | Meaning | Operator action |
|---|---|---|---|
| `Final labels` | `Chunk 12: Final labels (3): ["Tax:IVA","Topic:Property","Audience:Citizen"].` | Labelling for this chunk is complete (with the chosen labels listed). | None — this is the happy path. |
| `failed` | `Chunk 7: Batch labeling call failed for chunks [7, 8] (vLLM timeout); falling back to per-chunk.` | A stage failed for this chunk/file. Read the surrounding message for the cause. | Cross-reference the trace in VictoriaTraces and the service logs. |
| `using raw chunks` | `Doc-level context generation failed after 3 attempts — using raw chunks.` | Contextual Retrieval / doc-context generation failed; ingestion continued with raw chunks (no contextual prefix). | Investigate per-chunk cause. Common: vLLM client init failed, LLM timeout, JSON parse error. |
| `using raw chunk` | `Chunk 14: context generation failed after 3 attempts — using raw chunk.` | A single chunk's context-generation retries were exhausted; that chunk ingested with the raw text. | Usually transient (vLLM load). Investigate per chunk if persistent. |
| `Batch labeling parse failure` | `Batch labeling parse failure for chunks [3, 4, 5]; falling back to per-chunk.` | The batched labelling answer was unusable: non-JSON, not a JSON object, or missing one of the requested chunk indices (the prompt requires every index present). | Model compatibility issue — see [RAG Pipeline &rarr; Choosing models]({{< relref "/docs/rag-pipeline/choosing-models" >}}). |
| `in progress` | One shape, one grep key, but the budget in it differs per phase. The labelling phase: `LLM labeling in progress: 18/65 batches completed, 20 in flight, 124s elapsed (budget 900s)`. The graph phase carries its OWN derived budget instead — hundreds of thousands of seconds at the shipped knobs, not 900 (derivation: [configuration reference]({{< relref "/docs/reference/env-vars" >}}), `DATAPREP_GRAPH_PHASE_TIMEOUT_SECONDS`): `Graph insertion in progress: 40/65 batches completed, 20 in flight, 124s elapsed (budget 675000s)`. (Contextual Retrieval emits the labelling shape.) | A phase is still running and reporting on its timer. The presence of these rows is what distinguishes a slow phase from a stalled one. | None while it keeps ticking. If the elapsed time stops advancing between rows, the phase is stuck — check the trace. |
| `Batch labeling call failed` | `Batch labeling call failed for chunks [7, 8] (vLLM timeout); falling back to per-chunk.` | A labelling batch failed; per-chunk fallback engaged. | Usually transient (vLLM load). Retry; if persistent, lower `DATAPREP_LLM_LABEL_BATCH_SIZE`. |
| `context generation failed` | `Chunk 14: context generation failed after 3 attempts — using raw chunk.` | Contextual Retrieval's per-chunk doc-context call failed; chunk ingested without the context prefix. | Non-fatal — the chunk is still retrievable but with weaker labels. |

## Reading the log via ArangoDB

When the admin UI is unavailable (or you want a one-off script), query
ArangoDB directly. Use the base64 remote-script pattern from
[`.claude/rules/DEBUGGING-TRACING.md`](https://gitlab.com/international-telecommunications-union/genie-ai/-/raw/main/.claude/rules/DEBUGGING-TRACING.md) §3 / §5 to keep quoting sane.

```python
# Save as /tmp/analyze_ingestion_log.py, base64-encode, ssh + run on the swarm node
# Adjust ENV_PATH to match your deployment:
#   /opt/genieai/.env    — Ansible Swarm
#   <project-root>/.env  — Docker Compose (run on the Swarm node where arango lives)
import json, urllib.request, base64
ENV_PATH = "/opt/genieai/.env"
env = {k:v for k,v in (l.strip().split("=",1) for l in open(ENV_PATH)
       if "=" in l and not l.startswith("#"))}
env = {k:v.strip().strip('"').strip("'") for k,v in env.items()}
url = "http://localhost:%s/_db/%s/_api/cursor" % (
    env.get("ARANGO_PORT","8529"), env.get("ARANGO_DB","genie-ai"))
auth = base64.b64encode(("%s:%s" % (env.get("ARANGO_USERNAME","root"),
       env.get("ARANGO_PASSWORD",""))).encode()).decode()
def q(aql):
    req = urllib.request.Request(url, data=json.dumps({"query":aql}).encode(),
        headers={"Authorization":"Basic "+auth, "Content-Type":"application/json"})
    return json.load(urllib.request.urlopen(req)).get("result",[])

FILE_ID = "<file_id>"

# All log rows for the file, newest first
for m in q('FOR d IN ingestion_log FILTER d.file_id=="%s" '
           'SORT d.timestamp DESC RETURN {ts: d.timestamp, msg: d.message}' % FILE_ID):
    print(m)

# Just the failures
for m in q('FOR d IN ingestion_log FILTER d.file_id=="%s" AND d.message LIKE "%%failed%%" '
           'RETURN d.message' % FILE_ID):
    print(m)
```

> **AQL gotcha:** the field is `file_id` (snake_case), not `fileId`. The
> `%%` is an escaped `%` in AQL string literals. The default ARANGO_DB is
> `genie-ai` (see `docker-compose.yaml`); the script falls back to that
> only if the env var is unset. The default `ARANGO_USERNAME` is `root`
> (the actual env var name is `ARANGO_USERNAME`, not `ARANGO_USER`).

## Correlating the ingestion log with the RAG-pipeline trace

A failed ingestion usually corresponds to a failed trace in VictoriaTraces.
The trace ID is propagated via the W3C `traceparent` header from the admin
UI / backend → dataprep. To find the matching trace:

1. Note the `file_id` from the admin UI Document Management tab.
2. Open the Trace Explorer dashboard in Grafana
   ([Observability &rarr; Dashboards]({{< relref "/docs/observe/dashboards" >}})).
3. Filter by `service.name=genieai-dataprep` and
   `attribute.dataprep.file_id=<file_id>`.
4. Open the trace and look for `dataprep.llm.label_chunk` / `dataprep.llm.label_batch`
   spans with red status — those are the per-chunk failures that produced
   `failed` / `raw-chunk fallback` ingestion-log rows.

For the trace-fetch recipe (including the `startTime` / `duration` microsecond
gotcha), see [`.claude/rules/DEBUGGING-TRACING.md`](https://gitlab.com/international-telecommunications-union/genie-ai/-/raw/main/.claude/rules/DEBUGGING-TRACING.md) §1.

## When to re-ingest vs when to fix

| Symptom in the log | First action | Re-ingest? |
|---|---|---|
| `Batch labeling parse failure` on every chunk | Check the model supports `response_format=json_object` ([RAG Pipeline &rarr; Choosing models]({{< relref "/docs/rag-pipeline/choosing-models" >}})). | No — fix the model config, then re-ingest. |
| A document lands as `Ingested with Warnings` instead of `Ingested` | One LLM phase degraded. The `System` log line names which cause and the knob that fixes it: **budget exhausted** → raise `DATAPREP_LLM_PHASE_TIMEOUT_SECONDS` (or `MODEL_LLM_TIMEOUT_SECONDS` with it); **client could not be built** → check `VLLM_ENDPOINT` and the model id; **no context generated** or **no labels generated** → the endpoint is unreachable or the model does not support `response_format=json_object`. The affected chunks carry the document's file labels (labelling) or raw text (Contextual Retrieval) instead of the model's output. | Yes, after fixing the cause — the document is indexed and searchable, only the enrichment is incomplete. Re-ingesting a degraded document clears its existing chunks first, so it replaces rather than duplicates. |
| `in progress` rows whose elapsed time stops advancing | The phase is stuck rather than slow, or it is about to end at its phase budget. Check the trace, then the phase's own ceiling: `MODEL_LLM_TIMEOUT_SECONDS` and `DATAPREP_LLM_PHASE_TIMEOUT_SECONDS` (raise both) for the labelling and Contextual Retrieval phases; `DATAPREP_GRAPH_PHASE_TIMEOUT_SECONDS` for the graph phase (`MODEL_LLM_TIMEOUT_SECONDS` does not reach the graph call's ladder). | Depends on the phase. The labelling and Contextual Retrieval phases DEGRADE — the document still ingests on its fallback (file labels / raw chunk). The graph phase has no fallback: the ingest FAILS, the partial graph is retracted, and the file needs a manual re-kick. |
| `failed` on the **context generation** step only | The doc-context budget is too large for the loaded context window: lower `DATAPREP_CONTEXTUAL_DOC_BUDGET` (or `DATAPREP_CONTEXTUAL_DOC_BUDGET_DOC_LEVEL` under the `doc_level` strategy), or disable Contextual Retrieval (`CONTEXTUAL_RETRIEVAL_ENABLED=false`) temporarily. | Only if you want the context prefix on existing documents. |
| `Graph insertion exceeded its ...s budget` | The graph-extraction phase ran out of `DATAPREP_GRAPH_PHASE_TIMEOUT_SECONDS` with batches still running — an endpoint wedged past every designed retry (the budget already prices the resilient retry ladder and both per-document retry rounds, so a merely wedged or dead endpoint fails earlier through the batch-failure refusal, not here). Its budget is its OWN (derived by default; a positive value pins it) and is NOT the 900 s labelling ceiling — raising `DATAPREP_LLM_PHASE_TIMEOUT_SECONDS` changes nothing for this phase. The ingest FAILED: the file lands `Ingestion Error` and the partial graph is retracted. | Raise `DATAPREP_GRAPH_PHASE_TIMEOUT_SECONDS`, or raise `DATAPREP_MAX_CONCURRENT_BATCHES` to shorten the phase's wall clock. Then re-ingest — the file is not re-ingested automatically (see [the retry contract]({{< relref "/docs/knowledge-base/document-lifecycle" >}}) § "A failed ingest is re-kicked by hand": the automatic re-ingest covers OKF re-indexes only). |
| `Purging the rows a graph insertion wrote after the retraction (attempt 1/2)` | A graph insertion was still running when the ingest failed or was killed, and its write landed after the rollback's cleanup. The purge deletes the rows the late write left behind — if the rollback's own cascade already removed them, the purge finds nothing left to delete; each attempt announces itself before it runs, and the cascade that follows a row is that attempt's deletion — unless the purge starts while the rollback's cascade is still finishing, in which case the two cascades' rows interleave. The document's own status is untouched by it. A purge that is cancelled (the service is going down) may leave this log missing the row it was writing when the cancellation landed (a request already sent can still commit). The trace carries the purge's outcome (`dataprep.purge_result` — `cancelled` only when no other outcome was recorded first; the first outcome always wins), and the service log says the purge was cancelled — when the line survives the shutdown — naming the outcome when one had already been recorded. The rows the purge did not delete stay indexed. | Not because of the purge — it only removes what the late write left behind. The document itself needs the manual re-kick of the retry contract: see [the retry contract]({{< relref "/docs/knowledge-base/document-lifecycle" >}}) § "A failed ingest is re-kicked by hand". |
| `raw-chunk fallback` on isolated chunks (most chunks labelled) | Usually transient vLLM load. Re-ingest if labels are critical. | Optional. |
| `failed` on **parsing** (docling) | Check the source file — scanned PDFs, password-protected files, etc. | After fixing the file (re-upload). |
| `failed` on **embedding** | Check the `tei` Docker service health (`docker service ps genieai_tei` or `docker compose ps tei`). Dataprep calls TEI directly at `TEI_EMBEDDING_ENDPOINT` (default `http://tei:80`) — it does **not** go through any embedding wrapper service (the answering path embeds through retrieval-service). | After the `tei` service is healthy again. |

## Verify it worked

After you read or query the ingestion log, confirm the full pipeline is consistent:

```bash
# 1. The collection exists and is indexed
docker exec $(docker ps --format '{{.Names}}' | grep arango-vector-db | head -1) \
  arangosh --server.password "$ARANGO_PASSWORD" --javascript.execute-string '
    print(db._collections().filter(c => c._name === "ingestion_log").length);
    print(db.ingestion_log.indexes.map(i => i.id).join(","));
'
# Expected: prints "1" and a list including idx_ingestion_log_file_id, idx_ingestion_log_timestamp.

# 2. A known file returns rows (replace FILE_ID with a real id from the admin UI)
docker exec $(docker ps --format '{{.Names}}' | grep arango-vector-db | head -1) \
  arangosh --server.password "$ARANGO_PASSWORD" --javascript.execute-string '
    print(db.ingestion_log.byExample({file_id: "FILE_ID"}).count());
'
# Expected: > 0 (the file is at least partially ingested).

# 3. The HTTP endpoint round-trips for an admin token
# Mint a realm access token from the admin Keycloak user, then call the endpoint.
# (Keycloak ROPC/direct grant is disabled by default; the admin-cli flow below uses
#  the master admin password already present in /opt/genieai/.env.)
KEYCLOAK_URL="https://$(grep ^NGINX_PUBLIC_DOMAIN= /opt/genieai/.env | cut -d= -f2)"
KC_ADMIN_PWD=$(grep ^KEYCLOAK_ADMIN_PASSWORD= /opt/genieai/.env | cut -d= -f2)
ADMIN_TOKEN=$(curl -sk -X POST "$KEYCLOAK_URL/realms/master/protocol/openid-connect/token" \
  -d "client_id=admin-cli" -d "username=admin" -d "password=$KC_ADMIN_PWD" \
  -d "grant_type=password" | python3 -c "import sys,json; print(json.load(sys.stdin)['access_token'])")
curl -sk -w "\nHTTP %{http_code}\n" \
  "$KEYCLOAK_URL/api/files/FILE_ID/ingestion-log" \
  -H "Authorization: Bearer $ADMIN_TOKEN" | tail -5
# Expected: HTTP 200 and a JSON array of ingestion_log rows.

# 4. The OTel Collector is reachable from dataprep
# (Reachability check — for an actual service.name probe see step 5.)
docker exec $(docker ps --format '{{.Names}}' | grep dataprep | head -1) \
  sh -c "echo \${OTEL_EXPORTER_OTLP_ENDPOINT:-http://otel-collector:4318}"
# Expected: prints the OTLP endpoint (default http://otel-collector:4318).

# 5. VictoriaTraces actually carries spans with service.name=genieai-dataprep
# (Requires ENABLE_OBSERVABILITY=1 and a recent ingest so a trace exists.)
VT_SERVICE=$(docker ps --format '{{.Names}}' | grep victoriatraces | head -1)
curl -sk "http://${VT_SERVICE}:10428/select/jaeger/api/services" \
  | python3 -c "import sys,json; d=json.load(sys.stdin); print('genieai-dataprep present:', 'genieai-dataprep' in d.get('data',[]))"
# Expected: prints "genieai-dataprep present: True" once a dataprep ingest has emitted spans.
```

If any step fails, the troubleshooting table below pinpoints the cause.

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| The admin UI shows "No log entries" for a file that has `Ingestion Error` status | The POST `/api/files/:id/ingestion-log` calls are silently dropped because dataprep lost its Keycloak `dataprep-service` token (e.g. `KC_DATAPREP_CLIENT_SECRET` rotated without redeploy). | Confirm the secret in `.env`, then `docker service update --force genieai_dataprep-arango-service`; new ingestion-log rows resume on the next ingest. |
| Every dataprep log POST returns `HTTP 429 Too Many Requests` in service logs | `_log_semaphore` throttles concurrent log writes (max 100 in `_write_ingestion_log`); 429 responses from doc-repo are silently dropped by the response handler in the same function. | Non-fatal — ingestion continues, only the *log* rows are dropped. Investigate the underlying stage error via the matching trace. |
| AQL `FOR d IN ingestion_log FILTER d.file_id==...` returns 0 rows even though the admin UI shows rows | AQL field is `file_id` (snake_case), not `fileId`. The query parser silently returns empty if the field name is wrong. | Use `FILTER d.file_id==...` and double-check the index `idx_ingestion_log_file_id` is built (see verify step 1). |
| The matching trace does NOT exist in VictoriaTraces for a `failed` file | Observability stack disabled (`ENABLE_OBSERVABILITY=0`); or the trace was sampled out (`OTEL_TRACES_SAMPLER_RATE` < 100). | Set `ENABLE_OBSERVABILITY=1` and `OTEL_TRACES_SAMPLER_RATE=100.0`; redeploy. Historical rows have no traces. |
| VictoriaTraces shows the parent `dataprep.ingest` span but not the `dataprep.llm.label_*` children | The parent span returned before children flushed (race on shutdown / OOM kill). | Re-trigger the ingest; child spans re-emit on the next attempt. |
| Status field never moves past `Ingesting` | Dataprep crashed mid-pipeline (OOM, Swarm node failure, network to vLLM). The `Killed` PATCH was never sent. | Inspect `docker service logs genieai_dataprep-arango-service --since 1h`; manually `PATCH` the file to `Killed` (allowed roles: `Admin` or `dataprep-service`) to free the lock, then re-ingest. |
| Chunk count is `0` even though the file is `Ingested` | `chunk_count` is set by dataprep at the end of the run; if the pipeline errored before `await _update_doc_status(..., chunk_count=len(chunks))` the value stays at the pre-ingest default. | Cross-reference with the `dataprep.chunk_count` attribute on the `dataprep.chunking` span (child of `dataprep.ingest`); the discrepancy is the unreported failure. |
| `Level: WARN` rows show `New (non-taxonomy) labels suggested` | The labelling LLM hallucinated labels that are not in the `serviceCategories` taxonomy. | Review the suggested labels in the admin UI under Knowledge Hierarchy; promote any valid ones, then re-ingest. |
| Many rows with `Doc-level context generation failed after 3 attempts` | vLLM is overloaded (queue full, OOM) or the doc-context budget is too large for the loaded context window. | Lower `DATAPREP_CONTEXTUAL_DOC_BUDGET_DOC_LEVEL` (the doc-level knob) — or, under `per_chunk`, `DATAPREP_CONTEXTUAL_DOC_BUDGET` — or temporarily set `CONTEXTUAL_RETRIEVAL_ENABLED=false` and re-ingest. |

## Troubleshooting by symptom

The table above maps symptoms to likely causes in one row. The playbook below
maps the most common symptoms to a numbered recipe — useful when the
diagnosis needs a probe, not a one-liner.

### Symptom: file stuck in `Ingesting` for > 1 hour

1. Open the ingestion log; check whether entries are still being written.
2. If yes — the worker is alive but slow. Check dataprep container CPU/memory
   (`docker service ps genieai_dataprep-arango-service` for Swarm — in Swarm
   mode, container names are randomized; the service-style command works,
   while `docker stats` requires the exact randomized container name).
3. If no — the worker probably crashed. Restart the dataprep container; the
   file stays in `Ingesting` until the worker resumes or you kill it.

### Symptom: file ends in `Ingestion Error` with labelling parse failures

`Ingestion Error` is the terminal state of a failed ingest: the failure
retracted whatever the run had written (and a graph insertion still in flight
at that moment is purged when it settles, as long as the service does not
restart first — the purge is held in memory), and **nothing re-ingests it
automatically**. Fix the cause below, then re-kick the document (admin
dashboard → Documents table → **Ingest** on the selected row, or
`POST /api/files/{fileId}/ingest`). The retry contract is documented in
[Document lifecycle]({{< relref "/docs/knowledge-base/document-lifecycle" >}}) §
"A failed ingest is re-kicked by hand".

The labelling LLM returned malformed JSON. Almost always a model issue, not
a document issue. Steps:

1. Probe the live vLLM with the real `LABEL_SELECTOR_SYSTEM_PROMPT` and a
   real chunk from the file (see [`.claude/rules/DEBUGGING-TRACING.md`](https://gitlab.com/international-telecommunications-union/genie-ai/-/raw/main/.claude/rules/DEBUGGING-TRACING.md) §7 —
   use the base64 ssh pattern).
2. If the probe succeeds — check whether the file's content includes very
   long sections that may have hit `DATAPREP_CONTEXTUAL_MAX_TOKENS` (default
   `512`).
3. If the probe fails — the model is overloaded or misconfigured; check
   vLLM health and the model's guided-JSON support.

### Symptom: many files show batch labelling fallbacks

The primary labelling model is degraded or returning malformed JSON for many chunks. Steps:

1. Check the `vllm-llm` / `vllm` container logs. The OTel `service.name` for queries in VictoriaLogs is `genieai-dataprep`.
2. Check the LLM endpoint is reachable from `dataprep-arango-service`:
   - `VLLM_LLM_MODEL_ID` (default labelling model)
   - `DATAPREP_CONTEXTUAL_MODEL` if `CONTEXTUAL_RETRIEVAL_ENABLED=true`
   The endpoint URL is `<vllm-host>:8000` (or `<gpu-node>:8000` for remote GPU). Probe liveness: `curl http://<vllm>:8000/v1/models`.
3. If vLLM is OOM-killed, scale down concurrency (`VLLM_MAX_NUM_SEQS`) or upgrade GPU memory.
4. If model supports guided JSON but vLLM is overloaded, lower concurrency and re-ingest.

Two parse-failure modes exist: batch-failures cite the chunk indices and trigger automatic per-chunk fallback; per-chunk failures are silent per-chunk downgrades logged individually. The Dataprep label-fallback flow is documented in [`.claude/rules/DEBUGGING-TRACING.md`](https://gitlab.com/international-telecommunications-union/genie-ai/-/raw/main/.claude/rules/DEBUGGING-TRACING.md) §3 (ArangoDB `ingestion_log` queries) and §7 (live vLLM probe).

### Symptom: file in `Ingested with Warnings`

Ingestion succeeded but at least one LLM phase could not complete. The document
IS retrievable, but part of it was indexed from a fallback rather than from the
model. Open the ingestion log: the `System` line written at the end of the
ingest names each cause and the knob that fixes it.

The status is `Ingested with Warnings` rather than `Ingested` because some of
the document really did not land. The document is not retracted — the batches
that did finish are real work and the chunks are indexed and searchable — but
the operator is not told "Ingested" for a document that was only partially
processed.

Four causes, with different fixes. The graph-extraction phase is not among
them: it has no fallback, so when its budget expires the ingest FAILS
(`Ingestion Error`, partial graph retracted) instead of landing in this
status — see the `Graph insertion exceeded its ...s budget` row of the
symptom table above.

| Cause in the `System` line | What happened | Fix |
|---|---|---|
| the phase budget ran out | The labelling or Contextual Retrieval batches still running when `DATAPREP_LLM_PHASE_TIMEOUT_SECONDS` expired were abandoned. Their chunks carry the document's own file labels (labelling) or raw text (context) instead of the model's output. Look for `exceeded its ...s budget`, which names how many batches completed and how many were abandoned. | Raise `DATAPREP_LLM_PHASE_TIMEOUT_SECONDS`, or `MODEL_LLM_TIMEOUT_SECONDS` together with it. |
| the vLLM client could not be built | The client could not be constructed at all — a bad `VLLM_ENDPOINT`, or no model id and auto-detection failed. No chunk reached the model, in either phase. | Fix the endpoint or the model id. Raising a budget will not help. |
| context generation returned nothing | The endpoint answered but no usable context came back — typically a model that does not support `response_format=json_object`. Every chunk was stored raw. | Use a model that supports guided JSON, or set `CONTEXTUAL_RETRIEVAL_ENABLED=false` deliberately. Raising a budget will not help. |
| the labelling model returned no labels | The endpoint answered but in a shape neither parser can read — typically a model that does not support `response_format=json_object`. Every chunk fell back to the document's own file labels rather than model-chosen ones, so the document is scoped to the labels it was uploaded with and not to what the model would have chosen. (With no file labels of its own, its chunks are stored unlabelled and unreachable by taxonomy search.) | Use a model that supports guided JSON. Raising a budget will not help. |

A handful of chunks falling back while the rest succeeded is normal operation
and does **not** set this status — that is what the per-batch fallback is for.
The status is reserved for a phase that accomplished nothing, so it keeps
meaning something.

After fixing the cause, re-ingest for a clean result. Do it from the **Documents
table in the admin dashboard**: tick the document's row checkbox, then the batch
**Ingest** action. Re-ingesting a degraded document clears its existing chunks
first, so it replaces the previous copy rather than adding a second one to the
knowledge base.

Do not use **Retract** in the file-details dialog for this. Retract is the right
tool when you want the document gone, but it also deletes its ingestion log —
the record of which cause degraded it, which you need before you can fix it.

## Related

- [Knowledge base &rarr; Document lifecycle]({{< relref "/docs/knowledge-base/document-lifecycle" >}}) — the per-document state machine
- [Knowledge base &rarr; Ingestion]({{< relref "/docs/knowledge-base/ingestion" >}}) — the ingestion pipeline overview
- [RAG Pipeline &rarr; Data labelling strategy]({{< relref "/docs/rag-pipeline/data-labeling" >}}) — labelling failure modes in detail
- [RAG Pipeline &rarr; Contextual Retrieval]({{< relref "/docs/rag-pipeline/contextual-retrieval" >}}) — what the context-generation step does
- [Troubleshooting]({{< relref "troubleshooting" >}}) — ingestion-stuck recipes
- [Admin Logs]({{< relref "admin-logs" >}}) — the VictoriaLogs search for service-level errors
