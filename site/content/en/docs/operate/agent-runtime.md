---
title: "Agent runtime"
weight: 48
description: Which runtime drives an agent run, what a deployment may choose, and how a runtime's dependency is updated.
---

# Agent runtime

A runtime drives an agent run: it calls the model, dispatches the tools
and returns the drafted text. The seam keeps every governance fact in the
core — the budget, the cancellation token, the approval interception, the
wire events — so a runtime only has to drive the loop. The design record
is ADR agentic-004 (`docs/adr/`).

## Choosing a runtime

`AGENT_RUNTIME_ID` names the runtime the service serves. The service
**requires** it: an unset (or blank) value refuses — a deployment that
serves the agent names the runtime it serves, and the choice never changes
by accident.

The deployment surfaces ship that name: Compose, the umbrella chart and
Ansible default it to `custom-minimal-loop`, the runtime the BASE image
serves, so a default deployment serves the reference loop without a
decision. A deployment that pulls a VARIANT image names the runtime that
image serves, and the two halves of the pair move together (the chart's
`agent.runtime.id` and `agent.runtime.imageTagSuffix`).

An **explicitly empty** value reaches the service only where a surface
DELIVERS it: the chart refuses an emptied row at render, and Ansible
refuses an emptied runtime id at deploy time while the tier is on (its
deploy path has no render step, so the refusal belongs there). Compose
substitutes the reference for an unset or emptied value, so the service
never sees an empty runtime there. Where a surface does deliver it, the
service resolves the runtime at startup and its readiness answer is a 503
naming the refusal until it resolves.

| Runtime id | What it is | Ships in |
|---|---|---|
| `custom-minimal-loop` | The reference loop: model call → dispatcher → the drafted text. | the base image |
| `deep-agents` | The deep-agents harness, adapted to the seam. Its harness packages (deepagents, langchain) live in the component's TEST tree — serving this runtime from an image is a separate slice. | not in an image yet |
| `pydantic-ai` | The pydantic-ai harness, adapted to the seam. The model is reached only through the core's bounded client; the tool calls are external and come back as deferred requests the core's dispatcher measures. | the `runtime-pydantic-ai` image (the second build target of the agent service's Dockerfile) |

The selection is **fail-closed**, in three steps:

- An **unset (or blank) value refuses**, naming the knob and the
  runtimes this image serves. The service falls back to nothing: the base
  loop is named like any other — only the DEPLOYMENT surfaces ship a name
  (the base image's runtime), and a deployment that empties it gets the
  refusal.
- An **unknown name refuses**, naming what was asked and what is
  served. A typo never serves a runtime the operator did not choose.
- A runtime whose **dependency the image does not carry refuses too**,
  naming the package it does not have. The base image does not install
  the pydantic-ai runtime's dependency (the base image's weight stays
  untouched), so a base image asked for `pydantic-ai` refuses with a
  message naming `pydantic_ai` — it never half-serves the run on a
  harness it does not have. The deep-agents harness refuses the same way —
  every runtime that declares a dependency is refused at the selection when
  the image does not carry it, by the same mechanism; only a dependency
  that is PRESENT but broken reaches the harness's own factory refusal.

**When** the refusal lands is the startup: the runtime is resolved when
the service starts, and `/ready` answers 503 (naming the refusal) until
it resolves — the chart's readiness probe calls `/ready`, so a deployment
that names no runtime never reports itself ready (the liveness and
startup probes judge the process at `/health`: a configuration refusal
leaves the pod unready against the old, working revision, it does not
restart-loop it). The orchestrator itself stays lazily built (on the first
run request); it is the SELECTION that moved to startup, so the refusal
never waits for a run to arrive.

On Kubernetes, the deployment states the runtime in ONE value —
`agent.runtime`, carrying the runtime id and the image variant suffix
together — and the chart refuses a deployment that names no runtime or
names a pair that does not match the image it pulls. See
[Kubernetes deployment](/docs/deploy/kubernetes/).

To serve the pydantic-ai runtime, build the variant image — the base
runtime plus the runtime's own dependency — from the component directory,
and set `AGENT_RUNTIME_ID=pydantic-ai` on it:

```bash
docker build -f components/agent-service/Dockerfile \
  --target runtime-pydantic-ai -t genie-ai-agent-server:pydantic-ai \
  components/agent-service
```

**No lane publishes the variant yet.** CI builds and publishes the BASE
image only (`build:agent-service` pins `--target runtime`, and so does the
compose file) — the variant is built on demand, by the command above,
until the tier's publishing slice lands (issue #2324). A deployment
selecting `AGENT_RUNTIME_ID=pydantic-ai` on a published base image gets
the refusal naming `pydantic_ai`; that is the fail-closed contract doing
its job, not a defect.

## Updating a runtime dependency

A runtime's dependency is pinned EXACTLY in a **lock** — the artifact, not
a range and not the image. The pydantic-ai runtime's lock is
`components/agent-service/requirements-pydantic.txt`: the base tree plus
the runtime's own dependency, compiled by `uv pip compile` from
`requirements-pydantic.in`. An update is ONE deliberate commit moving that
pin.

The sequence an update follows — the standing gates, in order:

1. **Re-resolve the lock** (`uv pip compile requirements-pydantic.in -o
   requirements-pydantic.txt`) and commit the result.
2. **Run the wire-contract suite** (`components/agent-service/tests/
   test_pydantic_ai_wire_contract.py`): the runtime must produce the same
   event stream, the same message shapes and the same budget behaviour as
   the reference loop. A bump that breaks the driver goes red HERE.
3. **Re-run the venue row** against the real endpoint: the facts a
   major bump can move (the tool-call shapes, the deferred-tool flow) are
   what the venue row proves.
4. **Regenerate the licence evidence**: the new version's licence goes
   into the disclosure record, and the tree stays in the scanned surface
   GitLab License Compliance reads.
5. **Retag the image** in the normal release flow.

**The version axes stay separate.** The library pin (in the lock), the
image tag, the chart version and the product release are four different
things; a deployment picks an IMAGE TAG, and the rollback is the previous
image tag — the immutables bring the previous lock back with them.

Updates happen **on need** — a CVE in the tree, a feature the driver
requires, an end-of-life. Each bump costs the full cycle above, on
purpose.

**The variants are independent.** The deep-agents harness's packages live
in the test tree (`requirements-test.txt`); the pydantic-ai runtime's
dependency lives in its own lock (`requirements-pydantic.txt`). A bump of
one never moves the other.

## The retrieval knob surface — RAG→agentic parity

The agent path reads the retrieval knobs the legacy (OPEA query-path)
services read, under the SAME names with the SAME code defaults: the
frozen knob surface of `capabilities/adapters/env/env_config.py` (the agent
service) — with two recorded exceptions carried by their own ported
module, `retrieval_service/adapters/tei/query_instruction.py`
(`TEI_EMBED_MODEL`, `EMBEDDING_QUERY_INSTRUCTIONS`). A deployment that
tunes the legacy path tunes the agent path identically — one tuning
moves both. The same-default claim is the chatqna query-path reading:
for `RETRIEVER_ARANGO_SEARCH_START` the retriever microservice's own
code default differed (`node`, in the retired
genie-ai-overlay/retriever/config.py, deleted with the legacy family —
#3143), while the agent freezes the chatqna value the record measured
(`chunk`) and refuses the rest. The audit behind this section is
issue #2360; the recorded contract the surface implements is the v02
query-path record (`docs/baselines/v02-opea-query-path-contract.md`).

Carried 1:1 (same name, same default):

| Group | Knobs |
|---|---|
| Retrieval | `RETRIEVER_ARANGO_{SEARCH_MODE, SEARCH_START, DISTANCE_STRATEGY, USE_APPROX_SEARCH, K, SCORE_THRESHOLD, NUM_CENTROIDS, FILTER_STRATEGY}` and the six `RETRIEVER_HYBRID_*` (BM25 analyzer/candidates, dense/lexical weights, RRF k, enabled) |
| Reranking | `RERANKING_STRATEGY`, `RERANKING_THRESHOLD`, `RERANKER_TOP_N`, `RERANKER_SCORE_CALIBRATION`, `RERANKER_SCORE_TEMPERATURE` |
| Embedding | `TEI_EMBEDDING_ENDPOINT`, `TEI_EMBED_MODEL`, `EMBEDDING_QUERY_INSTRUCTIONS` (the ported instruction contract) |
| Serving | `VLLM_API_KEY`, `OPENAI_API_KEY`, `ARANGO_*`, the `MODEL_{CONNECT,HUB_EMBED,RERANK}_TIMEOUT_SECONDS` trio, `MODEL_SSL_SKIP_VERIFY` |
| Ingest + OKF | shared automatically — the same dataprep/okf-server services serve both paths, so their knobs (chunk sizes, labeling, contextual retrieval, the concept ceiling, the lane pairs) cannot drift |

**The surface is frozen and validated.** The adapter accepts the
RECORDED values only: `RETRIEVER_ARANGO_SEARCH_MODE=vector` and
`RETRIEVER_ARANGO_SEARCH_START=chunk`; anything else refuses at the
adapter's fail-closed load, surfaced per run by the lazy runtime
assembly (the pod boots and stays up; every agentic run is answered
503 `run_surface_unconfigured` naming the knob, and the failed build
is not cached — the corrected value is picked up at the next
assembly). The record defines
behavior for the recorded surface and for nothing else; a knob outside
it is an unmeasured configuration on the governed path.

**Two knobs are read and deliberately unused** (they stay read, faithful
to the record, and the docstring names them): `RETRIEVER_ARANGO_DISTANCE_THRESHOLD`
(read by nobody on the deployed stack) and `RETRIEVER_ARANGO_FETCH_K`
(consulted only by the `mmr` search mode, which the deployed `vector`
mode never selects).

### The deliberate deltas

| Legacy knob(s) | Agent-path status |
|---|---|
| `CHATQNA_SYSTEM_PROMPT` | Replaced by `AGENT_RUN_SYSTEM_PROMPT` — same two-tier override (env over built-in default), with the prompt version recorded per run |
| `CHATQNA_ABSTENTION_INSTRUCTIONS` / `CHATQNA_ENFORCE_ABSTENTION` | Replaced by a mechanism, not a prompt: the governed tri-state verdict (`AGENT_VERDICT_POLICY`) with fail-closed insufficiency — prompt-only abstention was rejected as enforcement |
| `LLM_SELF_CONFIDENCE_ENABLED`, `CONFIDENCE_RANK_DECAY` | Replaced by the grounding verdict + findings in metadata. The legacy synthetic confidence SCORE is not reproduced: the frontend renders the verdict, not a score |
| `MULTI_TURN_{BLEND_*, MODE, CONDENSE_*, HISTORY_TURNS}` | N/A by design — the model receives bounded structured `turns` and writes its own standalone retrieval queries. The knobs remain available on the legacy path |
| `RETRIEVER_ARANGO_{TRAVERSAL_ENABLED, TRAVERSAL_MAX_DEPTH, TRAVERSAL_MAX_RETURNED, TRAVERSAL_SCORE_THRESHOLD}`, `LAMBDA_MULT` (mmr) | **Frozen out — legacy-only** (the maintainer decision on #2360, 2026-12-06): graph traversal and MMR stay legacy-retriever capabilities, outside the agent path's recorded contract. Widening later is a contract addition to `env_config.py` + a record addendum, taken when evidence demands it |
| `EMBEDDING_SERVER_*`, `*_SERVER_{HOST,PORT}` | N/A — microservice-addressing knobs; the agent calls TEI/vLLM/Arango directly |
| `GUARDRAIL_SERVICE_*` | Replaced: taint detection on tool results; PII filtering at the tracing layer |
| `TRANSLATION_SERVICE_*`, `STREAMING_TRANSLATION_ENABLED`, `VLLM_TRANSLATION_*` | Carried identical |
