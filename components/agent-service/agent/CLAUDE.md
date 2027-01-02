# `agent/` — the agentic core

> Audience: anyone working under `components/agent-service/agent/`. Parent
> guide: `../CLAUDE.md`. Project rules: `.claude/rules/*` (Hexa rules in
> `components/agent-service/tests/test_architecture.py`).

## Why this directory exists

It is the CORE layer: it DECIDES. No I/O library is imported here (rule R1
of `components/agent-service/tests/test_architecture.py`), no adapter is imported here (R2) except
through the host's injection. Everything in this directory is pure
decision logic over ports — plus the deployment's knob reads
(`config.py`), which read the environment and decide nothing.

## The modules, grouped by concern

| Concern | Modules |
|---|---|
| The run envelope | `governance.py` (the one place a runtime is driven: handshake, runtime call, delivered text, verdict, terminal), `orchestrator.py` (one instance answers one HTTP run end to end), `runtime.py` (the runtime port: `runtime_id` + `run(inputs)`) |
| The loop | `loop.py` (the provisional minimal loop: model call → dispatch → drafted text), `dispatcher.py` (tool dispatch) |
| Tool authorization | `registry.py` (the server-side tool registry: the one place a tool becomes callable) |
| The seam | `kernel_contracts.py` (the types a tool source exchanges with the kernel — the ONE module a pack imports) |
| Delegation | `delegation.py` (a declared sub-agent = a scoped CHILD RUN under the parent's machinery) |
| The SEAM surface | `events.py` (the envelope `{run_id, call_id, seq, kind, payload}`), `stream_sink.py` (text deltas → wire events; the insufficiency gate's reach) |
| Lifecycle | `pause.py` (mint/emit the pause, `new_pause_id`), `pause_store.py` (the pause store's port: `PauseRecord`, `consume`/`unconsume` single-use, the Fernet-backed at-rest home's contract — the leaf adapter is `capabilities/adapters/arangodb/pause.py`), `resume.py`, `continuation.py` (the pause→resume handoff carried by a paused segment), `cancellation.py`, `budget.py` |
| The deployment's shape | `config.py` (the frozen env-knob surface: the model, window and lane knobs the serving path and the config-B pipeline read — one reader for those; the knobs read elsewhere too are listed in the module's docstring), `lane.py` (the admission lane's port: the slot a run holds, the claim handle a lost lease is observable through, and the typed refusal it answers; the store pool is the leaf adapter, `capabilities/adapters/arangodb/lane.py`) |
| Context | `memory.py` (the memory disciplines as the core enforces them), `sources.py` (a source = a set of tools the deployment DECLARES), `prompt.py` (the orchestrator's default prompt), `skills.py`, `run_filesystem.py` (no disk, no traversal), `version_record.py` (the five versions one run is attributable to) |
| Trust | `taint.py` (tool output is data, never instructions), `verification.py` (grounding, one tri-state verdict) |
| Harness selection | `runtimes/` (the drivers + `RUNTIME_REGISTRY` in `runtimes/__init__.py`; note `registry.py` is the TOOL registry, not the harness one) |

## `runtimes/` — the harness registry

`AGENT_RUNTIME_ID` names the driver and is REQUIRED — an unset (or blank)
value refuses (no default runtime to fall back to), an unknown name
refuses, and the runtime whose dependency the image lacks refuses. The
SELECTION is resolved at startup (the readiness gate reports the refusal);
the assembly itself stays lazy. `RUNTIME_REGISTRY` is the resolver.
Drivers:
`deep_agents.py` (the deepagents harness), `pydantic_ai.py` (the second
in-tree driver). The harness reaches the model only through the core's
bounded client; its tool calls come back as deferred requests the
dispatcher measures. A new harness is a new file here, registered in
`__init__.py` — nothing else in the core changes.

## Conventions specific to this directory

- The loop is a PROBE candidate, not a production commitment: the selected
  runtime plugs onto the same seam (envelope, vocabulary, registry, budget
  and cancellation hooks).
- The loop emits NO event itself; the handshake and the events are the
  envelope's.
- Runtime-agnostic by construction (ADR agentic-006): code here must work
  whichever driver is selected.
