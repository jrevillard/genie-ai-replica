# `capabilities/` — the hexagon's boundary

> Audience: anyone working under `components/agent-service/capabilities/`.
> Parent guide: `../CLAUDE.md`. Architecture rules: `components/agent-service/tests/test_architecture.py`
> (rules L1, L2).

## Why this directory exists

It separates the three roles the boundary plays, and the layer test enforces
which module may do which:

| Role | Modules | Rule |
|---|---|---|
| **Ports** (contracts, Protocols) | `retrieval.py`, `model.py`, `memory.py`, `sources.py`, `contract.py`, `identifiers.py`, `citations.py`, `executor.py` | CORE layer — they declare, they decide nothing about transport |
| **The capability** | `search_knowledge.py` | CAPABILITY layer — accesses only the ports (L2), never an adapter |
| **The adapters** | `adapters/` | LEAF layer — each accesses only the ports it implements (L1) |

The capability asks the host-injected factory for the connector; it never
builds one (ADR agentic-009, F2). That is the rule that keeps "the code that
decides" apart from "the code that reaches".

## Ports, named by datum

| Port module | Exposes |
|---|---|
| `retrieval.py` | the retrieval-service port (retrieve + read) and its row/answer shapes |
| `model.py` | the bounded model client |
| `memory.py` | conversation memory |
| `sources.py` | source reading (document capability) |
| `contract.py` | the request contract |
| `identifiers.py` | identifier guards |
| `citations.py` | citation surface |
| `executor.py` | the authorization executor — the port's enforcement point (authorization precedes resolution; the contract declares, the executor enforces) |

## `adapters/` in one line each

One directory per TECHNOLOGY (the fleet convention — the BFF's
`src/adapters/<tool>/` shape); the modules inside keep their names:

| Directory | Modules | Technology |
|---|---|---|
| `adapters/arangodb/` | `lane.py` (the admission lane over the store), `pause.py` (the pause store over `agentPauses` — Fernet-encrypted blobs, the TTL index as the erasure, the conditional consume/unconsume), `memory.py` (memory store) | ArangoDB |
| `adapters/okf/` | `okf.py` (OKF), `okf_scope.py` (scope resolution) | okf-server |
| `adapters/vllm/` | `vllm.py` (model endpoint) | vLLM |
| `adapters/docrepo/` | `docrepo.py` (document repository) | document-repository |
| `adapters/retrieval_service/` | `retrieval_service.py` (THE corpus door: retrieval-service's `POST /v1/retrieve` and `POST /v1/read`, ADR agentic-018 T5) | retrieval-service |
| `adapters/web_search/` | `web_search.py` (SearxNG) | SearxNG + PII sidecar |
| `adapters/mcp/` | `mcp.py` (MCP servers) | MCP |
| `adapters/http/` | `http.py` (the `HttpTransport` protocol), `httpx.py` (driver) — the transport seam the other adapters ride | HTTP transport |
| `adapters/env/` | `env_config.py` (the env-knob surface: the store, the model transport and the retrieval-service client) | process environment |

The architecture test adds the confinement gate (C3, the BFF's shape): an
adapter imports the ports, its own technology directory and the declared
`http/` seam — never another technology's directory; an adapter module on
the adapters root is refused.

## Conventions

- Every adapter module docstring names the system it reaches and the
  recorded contract it ports.
- `env_config.py` is the single place the agent's env knobs are read. The
  `RETRIEVER_*`/`RERANKING_*` family is retrieval-service's deployment
  configuration since the corpus split (#2464); the agent keeps only the
  confidence-time calibration pair (`capabilities/score_calibration.py`),
  and the parity manifest (`tests/config-validator/parity-manifest.json`,
  ADR-017 D18) pins the family against the service's reader with three gates
  (compose forward parity, code defaults, chart render).
  A new knob = a manifest row + compose + chart forwarding.
- Configuration errors are the adapter's fail-closed load, caught by the
  host's LAZY runtime assembly (first request — the pod boots and stays
  up): every agentic run is refused with a 503 `run_surface_unconfigured`
  naming the knob, never a request-time 400, and the failed build is not
  cached — the corrected value is picked up at the next assembly. (The deployed
  retriever's import-time crash-loop is the legacy behaviour, not this
  tier's.)
- An adapter never decides the policy: the strategy (weights, selection
  strategy, thresholds) arrives as config values; the adapter applies them.
