# `capabilities/` — the hexagon's boundary

> Audience: anyone working under `components/agent-service/capabilities/`.
> Parent guide: `../CLAUDE.md`. Architecture rules: `tests/test_architecture.py`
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
| `retrieval.py` | embedding, reranking, per-leg retrieval driver |
| `model.py` | the bounded model client |
| `memory.py` | conversation memory |
| `sources.py` | source reading (document capability) |
| `contract.py` | the request contract |
| `identifiers.py` | identifier guards |
| `citations.py` | citation surface |
| `executor.py` | the authorization executor — the port's enforcement point (authorization precedes resolution; the contract declares, the executor enforces) |

## `adapters/` in one line each

`env_config.py` (THE env-knob surface of the search adapters),
`arango_retrieval.py` (corpus reads), `tei_embedding.py` / `tei_reranking.py`
(TEI calls + evidence selection), `vllm.py` (model endpoint), `docrepo.py`
(document repository), `okf.py` (OKF), `chunks.py` (legacy chunk reads),
`mcp.py` (MCP servers), `web_search.py` (SearxNG), `memory.py` (memory
store), `query_instruction.py` (embedding-instruction contract: reads
`TEI_EMBED_MODEL` and `EMBEDDING_QUERY_INSTRUCTIONS`), `http.py` / `httpx.py`
(the transport).

## Conventions

- Every adapter module docstring names the system it reaches and the
  recorded contract it ports.
- `env_config.py` is the single place env knobs are read, under the SAME
  names and defaults as the legacy query path; the set is pinned by
  `tests/config-validator/parity-manifest.json` (#2403, ADR-017 D18) with
  three gates (compose forward parity, agent-code defaults, chart render).
  A new knob = a manifest row + compose + chart forwarding.
- Configuration errors are the adapter's fail-closed load, caught by the
  host's LAZY runtime assembly (first request — the pod boots and stays
  up, the failed build is not cached): every agentic run is refused with
  a 503 `run_surface_unconfigured` naming the knob, never a request-time
  400, and the failed build is not cached — the corrected value is
  picked up at the next assembly. (The deployed
  retriever's import-time crash-loop is the legacy behaviour, not this
  tier's.)
- An adapter never decides the policy: the strategy (weights, selection
  strategy, thresholds) arrives as config values; the adapter applies them.
