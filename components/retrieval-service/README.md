# GENIE.AI retrieval-service

The in-house retrieval service (ADR agentic-018 T5, issue #2411): the
retrieval stages — dense + BM25 + weighted RRF fusion, query embedding, TEI
reranking with the recorded selection policies, corpus enrichment — behind
a versioned HTTP contract, in a hexagon of its own.

It carries **no `comps`, no `OpeaComponent`, no OPEA protocol**, and imports
nothing from `genie-ai-overlay` (the architecture test refuses a planted
violation). The retrieval logic is PORTED from the legacy retriever
(`genieai_retriever_arangodb.py`); the TEI
embedding/reranking contracts and the selection policies are ported from the
recorded query path (`components/retrieval-service/retrieval_service/adapters/` and `components/agent-service/capabilities/adapters/`). The
legacy retriever this was ported from no longer runs as a Compose or Ansible
service (#3142) and its module was deleted with the legacy-query family
(#3143 — the git history keeps it); the agent-service reads the corpus
behind this service
(#2464, the corpus split) through the versioned contract below.

## The contract

FastAPI on `:7010`. No caller authentication: this is an internal data-plane
surface behind the NetworkPolicy — caller authentication on the internal
data plane is the ADR's recorded NOT-settled item.

### `GET /healthz`, `GET /ready`

`/ready` fails (503) until the assembly resolves: the corpus credential, the
ArangoDB connection and `TEI_EMBEDDING_ENDPOINT`, each named in the answer.

### `POST /v1/retrieve`

```json
{
  "query": "...",                      // required
  "graph_names": ["GRAPH"],            // 1..64, ^[A-Za-z0-9_-]+$
  "allowed_repos": ["repo-1"],         // the ceiling; optional
  "k": 10, "score_threshold": null,
  "labels": [], "filter_strategy": "OR",
  "embedding": null,                   // the caller's own query embedding
  "rerank": false
}
```

→ `{"results": [row...], "degraded": {"bm25": ["g1"], "identity": ["g1"]}}`

Each row is the D11 result shape: `chunk_key`, `text`, `score`,
`chunk_labels`, `file_ids`, `graph_name`, `concept_id`, `repo_id`,
`bundle_version`, and the embedding round-trip (`query_embedding` on the
first row when the service computed the embedding; `chunk_embedding` on
every row when the adaptive selection ran).

Authorization follows ADR agentic-018 T5: the CALLER derives its scope and
passes the allowed repositories as a filter; the service treats the filter
as a **ceiling** — it may narrow, never widen. A chunk whose resolved
repository sits outside the ceiling is dropped. A chunk with NO identity
row is unattributable — no fence can be applied to what cannot be
attributed — so it serves (the same rule `apply_ceiling` applies on
retrieve); this is the legacy free-form corpus's contract, not a gap.

The `score_threshold` applies AFTER the top-k cut (the recorded order —
reordering changes the result set).

**Recorded quirk (parity, not a defect here):** the dense leg projects
`key/text/score` only — the exact row shape `langchain-arangodb` 1.2.0
returns, whose metadata is empty — so dense rows carry no `chunk_labels`.
Under an active label filter the defense-in-depth post-filter therefore
drops every dense row and only BM25 rows survive, on this service AND on
the legacy retriever module it ports (the two answer identically by
construction). Retiring the quirk means changing both together, or the
port's parity proof breaks.

### `POST /v1/read`

```json
{"graph_name": "GRAPH", "file_id": "f1", "max_chunks": 40, "allowed_repos": ["repo-1"]}
```

→ `{"graph_name", "file_id", "content", "truncated", "chunk_count"}` — the
chunk texts of one file, joined with blank lines, sorted by `_key`, capped
by the AQL `LIMIT`. A ceiling refusal is a 404 `{"error": "read_refused"}`,
indistinguishable from a missing read.

## The credential model

Two deployment credentials, never a caller token:

- **Corpus**: `ARANGO_URL` / `ARANGO_USERNAME` / `ARANGO_PASSWORD` — the
  deployment service credential scoped to the whole serving set
  (ADR agentic-017 D12), authenticating as the least-privilege read-only
  `retrieval-service` user the migrate tier provisions (#2457). Compose
  carries `RETRIEVAL_SERVICE_ARANGO_USERNAME`/`_PASSWORD` overrides.
- **Identity join**: `OKF_IDENTITY_*` — a client-credentials service
  account for the okf-server batched endpoint
  (`POST /api/okf/concepts/resolve-repos`, #2412). Unset = the enrichment
  is SKIPPED with one warn (a config state, not a leg failure).

## The knob family

Every `RETRIEVER_*` / `RERANKING_*` / `TEI_*` / `ARANGO_*` /
`OKF_IDENTITY_*` knob the ported stages read is read under the SAME name
with the SAME code default as in the legacy retriever module it ports (no
Compose or Ansible service runs that module since #3142). Invalid values
are load-time refusals naming the knob (the pod crash-loops — the legacy
convention).

## What is NOT carried

Deliberately — these belonged to the legacy retriever, whose compose
service is retired (ADR agentic-018 R3, #3142); this service does not
carry them:

- the graph traversal (`RETRIEVER_ARANGO_TRAVERSAL_*` — the search modes
  `node`/`edge` are refused; the service serves `chunk` only),
- the multi-graph fan-out governance and its routing/sticky machinery
  (`RETRIEVER_FANOUT_*`, `RETRIEVER_ROUTE_*` — the service merges N graph
  legs with the Level-2 RRF only),
- the summarizer (`RETRIEVER_SUMMARIZER_ENABLED`),
- the approximate-search flip (`RETRIEVER_ARANGO_USE_APPROX_SEARCH=true`
  is refused at request time — the flip is gated on a measured recall
  delta, ADR agentic-018 T16, slice #2459).

The parity manifest of the `RETRIEVER_*` / `RERANKING_*` family (#2403) is
this service's reader-side contract since #2464: the agent-service keeps only
the confidence-time calibration pair.

## Development

```bash
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements-test.txt
python -m pytest tests/ -q
ruff check . && ruff format --check .
```

The parity harness (`test_parity_legacy_retriever.py`) that proved the
port against the legacy retriever was retired with it; the git history
keeps its module docstring and the env it needed.
