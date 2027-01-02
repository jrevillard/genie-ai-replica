# Agent Service — Directory Guide

> Audience: anyone working under `components/agent-service/`. For repo-wide
> conventions see the root `CLAUDE.md`; for project rules (Hexa, testing,
> issue labels) see `.claude/rules/*`. This file explains the ARBORESCENCE:
> what each directory is for and which conventions its files follow.

## What this service is

The agentic RAG tier's internal-only HTTP surface: `POST /v1/runs` serves
the **SEAM stream** — the envelope `{run_id, call_id, seq, kind, payload}`
over SSE plus its own terminal usage record. The service never emits a
client frame name; the BFF parses this stream and writes every client
frame. The agent decides, capabilities reach the corpus, adapters speak
to the external services (ArangoDB, TEI, vLLM, doc-repo, OKF, MCP).

## The layers (enforced, not prose)

`components/agent-service/tests/test_architecture.py` classifies every module into a layer (host,
core, capability, leaf adapters, the measurement surfaces, plus the packs)
and fails the suite on a violation. Read it before adding a module. R1/R2
are a ratchet: the known violations are asserted equal to a listed set, so
a new leak goes red and closing a leak goes red until the list shrinks with
it.

| Layer | What it is | Where |
|---|---|---|
| **HOST** | composition root + telemetry wiring | `app.py`, `auth.py`, `assembly.py`, `lane.py`, `tracing.py`, `tool_catalog.py`, `skills_catalog.py`, `pipeline_registry.py`, `repo_layout.py` |
| **CORE** | decides | `agent/`, `pipelines/`, `preparation/`, and the contract modules of `capabilities/` |
| **CAPABILITY** | the search capability | `capabilities/search_knowledge.py` |
| **LEAF ADAPTERS** | reach the outside | `capabilities/adapters/` |
| **MEASUREMENT** | verifies a deployment | `measurement/` — the probe, the harnesses, the config-B pipeline |
| **PACKS** | the capabilities that ship outside the kernel | `packs/` — a port, an adapter, a tool source and the pack's own catalog entries |

The import rules (R1–R8, T, L1, L2): core imports no I/O library and no
other layer; the telemetry SDK is imported by `tracing` only; a leaf
adapter accesses only the ports it implements and the capability accesses
only the ports. The code that DECIDES never imports the code that REACHES
(ADR agentic-009, F2) — the host injects the connectors. A kernel module
imports no pack, and a pack imports the kernel through the seam
(`agent/kernel_contracts.py`) only — the extension contract is a seam,
and the seam is enforced (ADR agentic-018 T3).

## Directory map

| Path | Reason it exists |
|---|---|
| `agent/` | the agentic core: loop, orchestrator, dispatcher, governance, budget, cancellation, pause/resume, memory, the SEAM event surface (`events.py`), and `runtimes/` (the harness registry). See `agent/CLAUDE.md`. |
| `capabilities/` | the hexagon's boundary: driven ports as Protocols, the search capability, and the adapters. See `capabilities/CLAUDE.md`. |
| `capabilities/adapters/` | one directory per technology (the fleet convention), plus `env/env_config.py` — the single env-knob surface of the search adapters. |
| `pipelines/` | pipeline-as-runtime: `driver.py` implements the runtime port, `errand.py`/`extended_research.py` are the pipeline shapes, steps run through `runner.py`. Runtime-agnostic by construction (ADR agentic-006). |
| `preparation/` | query preparation: language resolution, detection, translation, bounds, config. |
| `packs/` | the capabilities that ship OUTSIDE the kernel: a pack carries its own port, its own adapter, its own tool source and its own catalog entries, and imports the kernel through the seam (`agent/kernel_contracts.py`) only. The host declares one with a single `DeclaredSource` row. The pilot pack is `packs/pii/` (the redaction service). |
| `measurement/` | the bounded smoke probe, the comparison harnesses and the config-B pipeline (evidence producers, not production paths). The architecture test names these surfaces as their own layer: a harness that assembles its own runtime to verify a deployment is NOT core. Config B — preparation → search_knowledge → prompt → one generation → verdict — lives in `measurement/noagent/`: it has no serving caller, so the core may not import it. |
| `tests/` | pytest suite mirroring the module names. |
| `app.py` | FastAPI surface: admission, stream, cancellation. Lazy per-process assembly. |
| `auth.py` | the run ingress's authentication: the caller's own Keycloak bearer, validated against the realm's JWKS (cached, single-flight). |
| `assembly.py` | the port assembly: builds the adapters and binds a caller's context to them. |
| `tool_catalog.py` / `skills_catalog.py` | the deployment-owned catalogs the HOST loads and validates. |
| `pipeline_registry.py` | the deployment's declared plan -> pipeline mapping: the host declares the plans it runs, and the core resolves a plan through the mapping it is handed. |
| `repo_layout.py` | one walk-up rule that lets tests/harnesses resolve peers outside this component (#2309). |

## Naming and code conventions

- **Header**: every `.py` file starts with
  `# Copyright (C) 2026 International Telecommunication Union (ITU)` and
  `# SPDX-License-Identifier: Apache-2.0` (the one exception today:
  `pipelines/__init__.py` opens on its docstring).
- **Module docstring states the layer role** first: "Host infrastructure:
  …", "Driven ports of the hexagonal design: …", "The … capability". This
  is how a reader knows which layer they are in without reading imports.
- **ADR references in docstrings** only when the WHY is not derivable from
  the code (`ADR agentic-009, F2` on an injection rule, `ADR agentic-006` on
  the pipeline/runtime direction) — never as decoration. The ref names the
  decision; the docstring still states the invariant in its own words.
- **Ports** are named by the datum they expose: `retrieval.py`, `model.py`,
  `memory.py`, `sources.py`, `contract.py`, `identifiers.py`,
  `citations.py`, `executor.py`.
- **Adapters** are grouped by TECHNOLOGY, one directory per external system
  (the fleet convention, the BFF's `src/adapters/<tool>/` shape); the module
  inside keeps its name: `arangodb/` (`lane.py`, `memory.py`), `okf/`
  (`okf.py`, `okf_scope.py`), `vllm/vllm.py`, `docrepo/docrepo.py`,
  `retrieval_service/retrieval_service.py` (THE corpus door - the agent reads
  behind retrieval-service, ADR agentic-018 T5), `web_search/web_search.py`,
  `mcp/mcp.py`, `http/` (`http.py`, `httpx.py` — the transport seam),
  `env/env_config.py`.
- **Environment knobs**: `capabilities/adapters/env/env_config.py` is the
  agent's env surface (the store, the model transport, the
  retrieval-service client). The `RETRIEVER_*`/`RERANKING_*` family is
  retrieval-service's deployment configuration since the corpus split
  (#2464) and its parity manifest pins it there (#2403); the agent keeps
  only `RERANKER_SCORE_CALIBRATION`/`_TEMPERATURE`
  (`capabilities/score_calibration.py`). Adding a knob means adding a
  manifest row and forwarding it on compose + chart.
- **Tests mirror the module name**: `test_adapters_<adapter>.py`,
  `test_agent_<topic>.py`, `test_app*.py`. Shared fixtures live in
  `tests/fixtures/` and `components/agent-service/tests/conftest.py`.

## Contracts to keep in mind

- **The SEAM stream**: the envelope in `agent/events.py` is the service's
  whole output. The BFF's `components/agent-service/tests/test_wire_contract.py` guards the
  vocabulary drift, so a rename here fails the agent-service lane too.
- **Admission**: a run is admitted through the store slot pool BEFORE any
  stream byte exists. Saturated lane → `429` (JSON naming the saturation,
  `Retry-After`), missing budget knobs → `503` naming every missing knob,
  malformed request → `422`. Refusal, never queueing.
- **Multi-replica posture** (ADR-018 R1): the lane is a store-backed GLOBAL bound
  (ADR-017 D7 — the conditional-write slot pool in the agent's own
  `agentLaneSlots` collection, lazy reclaim, heartbeat renewal, no
  reaper); the chart serves TWO replicas behind a PodDisruptionBudget and
  `capabilities/adapters/arangodb/lane.py` is the leaf adapter implementing the
  port (`agent/lane.py`).
- **Runtime selection**: `AGENT_RUNTIME_ID` names the driver in
  `agent/runtimes/` and is REQUIRED — an unset (or blank) value refuses,
  there is no default runtime to fall back to. The runtime is resolved at
  STARTUP: a deployment that names no runtime (or names one the image does
  not carry) is answered 503 by `/ready`, so the pod never reports itself
  ready; an unknown name refuses too, naming what was asked and what is
  served.
- **Deployment-owned catalogs**: the tool catalog (`configs/agent/*.json`)
  and the skills directory are read by the HOST at assembly; the core never
  learns what a catalog is.

## Testing

```bash
cd components/agent-service
pip install -r requirements-test.txt   # CI installs this exact set
python -m pytest tests/ -q            # the CI command (test:agent-service job)
```

Running the real-service suites locally needs a reachable ArangoDB, `node`
and the backend dependencies the provisioning bridge loads
(`cd components/gov-chat-backend && npm ci`), plus `ARANGO_TEST_URL` (and
`ARANGO_TEST_DB` when sharing a server); the bridge provisions the throwaway
database through `000-provision-agent-store.js` itself.

- A per-test timeout of 60 s (`pytest-timeout`, signal method) turns a
  wedged await into one red test, not a hung job.
- The suite includes architecture rules, wire-contract guards and mutation
  gates: a gate is expected to be proven RED on the exact broken variant
  it guards before it is trusted green.
- `pythonpath = ["."]` in `pyproject.toml` makes `capabilities`, `app` and
  `tracing` resolve from the component directory.

## CI

Job `test:agent-service` runs `python -m pytest tests/ -q
--junitxml=reports/pytest-report.xml` and publishes the JUnit report. The
lane triggers on `components/agent-service/**/*` AND on the seam's consumer
files (see `.agent_service_seam_changes` in `.gitlab-ci.yml`) — an MR that
touches only the BFF seam still runs this lane, by design.

The real-service suites (`tests/integration/arangodb` and the doc-repo HTTP
contract) run in the shared `test:integration` job (ArangoDB + doc-repo
containers), with the shared lifecycle/guard in `tests/integration-helpers/`.
The OKF HTTP contract is explicitly excluded from that lane (no okf-server
HTTP surface is served there; see `.gitlab-ci.yml`).
