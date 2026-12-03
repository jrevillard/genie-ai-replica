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

`AGENT_RUNTIME_ID` names the runtime the service serves. Unset (or
blank) = the **reference loop** (`custom-minimal-loop`), the deployment's
default; the choice never changes by accident.

| Runtime id | What it is | Ships in |
|---|---|---|
| `custom-minimal-loop` | The reference loop: model call → dispatcher → the drafted text. The default. | the base image |
| `deep-agents` | The deep-agents harness, adapted to the seam. Its harness packages (deepagents, langchain) live in the component's TEST tree — serving this runtime from an image is a separate slice. | not in an image yet |
| `pydantic-ai` | The pydantic-ai harness, adapted to the seam. The model is reached only through the core's bounded client; the tool calls are external and come back as deferred requests the core's dispatcher measures. | the `runtime-pydantic-ai` image (the second build target of the agent service's Dockerfile) |

The selection is **fail-closed**, in two steps:

- An **unknown name refuses at the orchestrator's assembly**, naming what
  was asked and what is served. A typo never serves the default runtime
  the operator did not choose.
- A runtime whose **dependency the image does not carry refuses too**,
  naming the package it does not have. The base image does not install
  the pydantic-ai runtime's dependency (the base image's weight stays
  untouched), so a base image asked for `pydantic-ai` refuses with a
  message naming `pydantic_ai` — it never half-serves the run on a
  harness it does not have. The deep-agents harness refuses the same way —
  every runtime that declares a dependency is refused at the selection when
  the image does not carry it, by the same mechanism; only a dependency
  that is PRESENT but broken reaches the harness's own factory refusal.

**When** the refusal lands is the service's own shape: the orchestrator is
built lazily, on the first run request (the infra-only surface —
`/health`, `/ready` — never needs it), so a refusal arrives on that
request, BEFORE the run executes. It is not a boot-time refusal: the
service starts, and the runtime it was asked for is refused when the first
run asks for it.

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
