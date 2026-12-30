---
title: "OPEA protocol surface"
weight: 3
description: "The surviving OPEA protocol surface — the dataprep request contract — and where the answering-path wire lives now."
mode: reference
persona: developer
owner: docs-stewards
last_reviewed: 2026-12-30
---

## Purpose

GENIE.AI started on the OPEA mega-service protocol: a DAG of chat
microservices exchanging `retriever_parameters`/`reranker_parameters`
dicts, with a chatqna terminal SSE event carrying confidence fields.
That answering wire is **retired** with the legacy query family
(#3127 Phase 2; the git history keeps it). This page documents what
survives of the protocol layer and points at the wires that replaced it.

The implementation that survives lives in
`genie-ai-overlay/core/genieai_api_protocol.py`; its only consumer is
the dataprep service.

## The dataprep request contract

The dataprep service accepts ingestion and retraction requests through
the OPEA `comps` protocol layer:

```json
{
  "file_id": "…",
  "file_name": "…",
  "file_url": "…",
  "graph_name": "…",
  "file_type": "pdf"
}
```

The concrete schema is `ArangoDBDataprepRequestFromDocRepo`
(`genie-ai-overlay/core/genieai_api_protocol.py`), mounted at
`POST /v1/dataprep/ingest_file` and `POST /v1/dataprep/retract_file`.
Document-repository calls it with the `dataprep-service` Keycloak
service account. The stage-by-stage ingestion contract (chunking,
labeling, contextual retrieval, the concept ceiling) is documented in
[Knowledge Base — Ingestion](/docs/knowledge-base/ingestion/).

## The answering-path wires

The user-facing chat wire is NOT an OPEA protocol. Two contracts
replace the retired chatqna SSE:

| Hop | Contract | Documented in |
|---|---|---|
| client ↔ backend | the BFF's SSE frames (`chunk`, `metadata`, `agent_activity`, `agent_verdict`, `agent_pause`, `translation`, `done`, `error`) | [API Contracts — SSE streaming protocol]({{< relref "/docs/reference/api-contracts" >}}#sse-streaming-protocol) |
| backend ↔ agent-service | the seam envelope (`{run_id, call_id, seq, kind, payload}`) over `POST /v1/runs` | `docs/agentic-wire-contract.md` (repo, frozen) |

Fields the old protocol described — `retrieval_confidence_score`,
`self_confidence`, `is_grounded`, `metadata.source_documents` with
pre-signed URLs, per-request `retriever_parameters`/`reranker_parameters`
— were chatqna's wire and are gone. The replacements:

- the grounding verdict (`grounding_status`: `grounded` / `ungrounded` /
  `unverified`) and `insufficient_evidence` replace `is_grounded` and
  the abstention flags;
- `confidence_score` is `null` on every agentic turn (the synthetic
  score is not reproduced);
- `source_documents` is the answer's citation basis (not the served
  chunk pool);
- retrieval/rerank tuning is deployment-level environment configuration
  (the frozen `RETRIEVER_*`/`RERANKER_*` surface — see
  [The OPEA ingestion tier](/docs/architecture/opea-microservices/)),
  not a per-request payload.

## Service-registry enum

The canonical enum of service types still lives in
`genie-ai-overlay/core/constants.py` as `ServiceType`. It is a framework
artifact of the `comps` layer dataprep is built on; the deployment's
live service list is the compose/chart service map, not this enum. OTel
`service.name` values of the live services:

| Service | OTel `service.name` | Notes |
|---|---|---|
| `dataprep` | `genieai-dataprep` | `setup_tracing("genieai-dataprep")` in the dataprep microservice |
| `agent-service` | `agent-service` | Node-free OTel SDK init in `components/agent-service/` |
| `retrieval-service` | `retrieval-service` | same pattern |
| `vllm` / `tei` | _(external)_ | vLLM and TEI carry their own telemetry |
| `backend` | `backend` | `components/gov-chat-backend/src/host/tracing.js` |

## Related

- [Architecture → The OPEA ingestion tier](/docs/architecture/opea-microservices/)
- [API Contracts — SSE streaming protocol]({{< relref "/docs/reference/api-contracts" >}})
- [Operations → Tracing](/docs/operate/tracing-howto/)
