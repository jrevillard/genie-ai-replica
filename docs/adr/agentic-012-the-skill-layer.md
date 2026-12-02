# ADR agentic-012: The skill layer — a deployment-owned procedure the run loads on demand

- **Status**: Proposed (2026-12-02 — the shape settled from the cross-harness integration
  points; accepted at merge)
- **Date**: 2026-12-02
- **Decision owners**: GENIE.AI engineering (operator accepts at merge)
- **Binds**: ADR agentic-004 (the runtime port), ADR agentic-005 (tool sources and MCP
  consumption), ADR agentic-006 (pause as a run outcome), ADR agentic-009 (the core knows
  nothing of the outside), ADR agentic-011 (the agent's memory)
- **Stories**: none yet — this record is an input of the next breakdown
- **Design**: `docs/superpowers/specs/2026-11-25-agentic-iteration-2-architecture-design.md`, §4

## FR-29 traceability

```
use case (a run meets a task it has no procedure for: the deployment ships a procedure
     — a catalogue of permits, a triage checklist, a report template — and the agent loads
     it when the task calls for it)
  -> requirement (operator constraint: the agentic framework needs a skill layer; the
     procedure is deployed content, never the agent's own writing)
    -> decision (this record: the format is the Agent Skills standard's SKILL.md; the bytes
       are the deployment's; the load is a catalogued tool; the body enters the run as a
       message, outside the evidence channel; the audit records which procedure ran)
      -> investigation (the seven integration points every harness shares, and where they
         diverge — the cross-harness survey of 2026-12-02)
        -> merge request (the ADR MR, on the PRD branch)
          -> validation evidence (the port + the adapter + their gates, green on the venue)
            -> released version (the merge into feat/agentic-foundations/prd)
```

## Context

### The gap this record closes

The agent-service has **no skill mechanism**: the word does not occur in
`components/agent-service/`. The procedural layer exists, but it is **static and chosen by
the caller**:

| Today | What it is | Who chooses it |
|---|---|---|
| the tool catalog (`configs/`, `tool_catalog.py`) | the SURFACE — what a run may call | the deployment, at startup |
| the pipelines (`pipelines/`, the run request's `plan`) | the PROCEDURE — a declared sequence of steps | the caller (the BFF) |
| the deployed prompt (`agent/prompt.py`) | the DISCIPLINE — the three governed mandates | the deployment |
| the ADRs | the design record | humans |

Nothing lets the model decide « *this task needs procedure X* » and load it. Every new
procedure costs a new pipeline, a new prompt, a new catalog entry and a new image — the
fixed-pipeline limitation the RAG path shares, and the one that makes an agentic framework
feel like a workflow engine.

### The harness question, settled first

The choice of a skill mechanism follows the choice of the harness — not the other way round.
The harness is **hand-rolled** (`agent/loop.py` builds the `custom-minimal-loop` runtime
behind the `RuntimeDriver` port; ADR agentic-004 §8 rejects « *A new agent loop* »). The
survey of the harnesses that ship a skill layer (2026-12-02, sources in the references) shows
that **every one of them implements the same open specification**: the *Agent Skills*
specification, published at
[agentskills.io/specification](https://agentskills.io/specification) and donated by Anthropic
to the Agentic AI Foundation (Linux Foundation) on 2026-10-22 — « *More than 70 agent
platforms … have integrated Agent Skills … 1 million skills have been published* »
([Anthropic](https://www.anthropic.com/news/donating-agent-skills-to-the-agentic-ai-foundation)).
The format is `SKILL.md` with a YAML frontmatter and optional `scripts/`, `references/` and
`assets/` directories.

So the format is **not** the decision. The decision is the seven integration points, which
every harness shares — and therefore the points at which our own architecture must answer.

### The trust constraint (ADR agentic-011)

ADR agentic-011 splits the agent's durable knowledge in two, by **who wrote it**: the
memory is what the agent wrote itself (untrusted, tainted, bounded), and the procedure is
deployed content (trusted, versioned, auditable). This record is the deployed home of that
procedural layer. The consequence that matters: **the agent never writes a skill** — that
would move the procedural layer into the self-written trust tier, which is exactly the
persistent injection surface ADR agentic-011 closes.

## Decision

**The skill layer follows the Agent Skills standard's format, keeps the deployment as the
owner of the bytes, loads through a catalogued tool, and enters the run as a message
outside the evidence channel.**

1. **The format is the standard's.** `SKILL.md` with the specification's frontmatter
   (`name`, `description`, `license`, `compatibility`, `metadata`, `allowed-tools`) and the
   optional `scripts/`, `references/`, `assets/` directories. The repository invents no
   format: a skill written for another platform is readable here, and ours is readable
   there.

2. **The bytes are the deployment's.** A versioned directory shipped in the image, read by
   the **host** at assembly — the same discipline as the tool catalog: the core never
   learns what a skill is. The deployment owns the review of the procedure; the runtime
   trusts what the deployment deployed.

3. **The load is a catalogued tool.** The seam each integration point lands on:

   | # | Integration point | Our landing |
   |---|---|---|
   | 1 | discovery | the host reads the deployment's skill directory at assembly |
   | 2 | the catalogue in context | the catalogued tool's `name` + `description` — the registry the model already reads |
   | 3 | the load action | the model calls the catalogued tool; the host answers with the body |
   | 4 | the injection point | a **message** in the run's conversation |
   | 5 | the budget | the run's token budget, plus a per-skill ceiling |
   | 6 | the governance | the catalog gate, and the approval pause for a write |
   | 7 | the audit | the run's usage record and its events |

4. **The body enters as a message, never as a privileged channel.** No harness puts a skill
   body in the system prompt (the survey: the body is a message, a tool result, or a
   dedicated `HumanMessage`). Ours is a tool result: the run's conversation carries it, the
   model's own discipline (the deployed prompt) stays intact, and the body cannot outrank
   it.

5. **A procedure is not evidence.** The retrieved-content channel is extracted **per tool
   name** (`agent/verification.py`: the search and web hits, and the read path's content).
   A skill load is neither, so the skill body enters **neither the ledger's citation
   candidates nor the taint scan** — the seam already exists, and the consequence is
   explicit: **the deployment is the trust boundary for a skill's content**, the runtime is
   not. The consequence is deliberate: a skill is reviewed when it is deployed, once,
   by a human — not scanned on every run.

6. **The budget holds the body.** The standard's client guide caps the catalogue entry at
   roughly 50–100 tokens per skill and the body under 5 000; Claude Code re-attaches the
   loaded skills after a compaction under a combined 25 000-token budget, 5 000 per skill.
   Ours: the body's tokens count against the **run's** token budget (the same counter the
   campaign measured), and a skill that would breach the run's budget is refused —
   **fail-closed**, like the other limits.

7. **The catalog is the grant.** A skill is loadable only if the deployment's catalog says
   so. The frontmatter's `allowed-tools` is a **declaration** of what the procedure needs,
   not a grant: the deployment's catalog decides what may be called. (This is a deliberate
   difference from Claude Code, where `allowed-tools` *is* the grant — two different
   meanings under a similar name, and the confusion is a known trap across harnesses.)

8. **The run says which procedure it used.** The usage record and the events carry the
   loaded skill, its size and when it was loaded: a run's story must name the procedure
   that shaped it, exactly as it names its tools and its citations.

9. **The refusals** — the points where the survey shows the platforms diverging and this
   service decides otherwise:
   - **The agent never writes a skill.** Letta lets an agent author skills into its own
     memory repository; Zep compiles them from traces. Both are refused: the procedural
     layer stays deployed content.
   - **The body never enters the system prompt**, and the skill layer never touches the
     memory store (ADR agentic-011): two tiers, two trust levels.
   - **No MCP skills server yet.** The MCP Skills extension (SEP-2640) is Final and would
     add a distribution channel, but its activation clause keeps the governance ours — « *the
     host routes the read through its skill-loading path, which verifies the content and
     applies any required user approval before loading it into model context* ». A source is
     an addition to the catalog, not a new trust model; it is a later step, not this one.

### What this record does NOT settle

The skill set itself, the authoring workflow, the versioning policy (per deployment or per
release), the interaction with the pipelines (a pipeline step may declare the procedure it
needs), and the MCP distribution. Those are the next breakdown's business. What is settled
is the format, the owner, the load path, the injection point, the budget, the governance,
the audit — and the refusals.

## Alternatives considered

| Alternative | Status | Reason |
|---|---|---|
| Adopt Deep Agents to get its skills | Rejected | it replaces the loop: ADR agentic-004 reopens, and the measured governance would have to survive a foreign runtime. Its skills are the standard's format anyway — adopting it later is a **mapping**, not a rewrite |
| Adopt LangChain v1's middleware as the skill layer | Deferred | there is no first-class skills object (the upstream issue is open); the middleware extension point exists, but the layer would still be ours to write |
| Letta's memory model (blocks, recall, archival) for the procedural tier | Rejected | Letta Code implements the standard's `SKILL.md`, so the format was never the blocker; the server's memory model is a memory shape, not a procedure shape |
| A skills server over MCP (SEP-2640) now | Deferred | the extension is Final and the distribution is the standard's next step, but the activation clause keeps the governance ours either way |
| Keep the procedures in the pipelines only | Rejected | it is today's state: the procedure is caller-selected and static, and the model cannot pick one |
| Let the model write its own skills | Rejected | it moves the procedural layer into the self-written trust tier — the injection surface ADR agentic-011 closes |
| A skill layer inside the memory store | Rejected | the memory store is the self-written tier; a procedure there would be unversioned, unreviewed and un-auditable |

## Consequences

- Positive: the format is portable (the standard's ecosystem, 70+ platforms); the harness,
  the governance and the audit stay ours; a procedure is deployed content with a human
  review, not a runtime guess.
- Negative: a new context surface (a skill's body competes with the passages for the run's
  budget); a skill load invalidates the provider's prompt cache for that run; the
  deployment acquires a new artifact to maintain and review.
- Neutral: revisit triggers — (a) a skill that cannot be expressed as a `SKILL.md` (an
  executable procedure, a stateful tool) means the layer's shape is wrong; (b) a harness
  adoption (ADR agentic-004 reopened) re-opens this record, and the standard's format makes
  it a mapping; (c) if the skills are served from a repository rather than deployed with
  the image, the trust boundary moves and this record's §5 must be re-decided.

## References

- Agent Skills specification: <https://agentskills.io/specification> — repository
  <https://github.com/agentskills/agentskills>, client-implementation guide
  <https://github.com/agentskills/agentskills/blob/main/docs/client-implementation/adding-skills-support.mdx>
- MCP Skills extension (SEP-2640, Final):
  <https://modelcontextprotocol.io/seps/2640-skills-extension.md> — overview
  <https://modelcontextprotocol.io/extensions/skills/overview>
- Claude Code skills: <https://code.claude.com/docs/en/skills> — Anthropic platform
  overview: <https://platform.claude.com/docs/en/agents-and-tools/agent-skills/overview>
- Deep Agents skills: <https://docs.langchain.com/oss/python/deepagents/skills> —
  middleware reference: <https://reference.langchain.com/python/deepagents/middleware/skills>
- LangChain v1 skills pattern (no first-class object):
  <https://docs.langchain.com/oss/python/langchain/multi-agent/skills> — upstream issue
  <https://github.com/langchain-ai/langchain/issues/38170>
- Letta Code skills: <https://docs.letta.com/configuration/skills/index> — memory hierarchy:
  <https://docs.letta.com/v1-sdk/memory/context-hierarchy>
- Zep v4 memory security (« *Do not insert retrieved context into a system message,
  developer message, or another privileged instruction channel* »):
  <https://help.getzep.com/v4/memory-security> — Graphiti (host-owned store):
  <https://github.com/getzep/graphiti>
- ADR agentic-004 (the runtime port), ADR agentic-005 (tool sources), ADR agentic-011 (the
  agent's memory) — `docs/adr/`
- The retrieved-content channel (per tool name): `components/agent-service/agent/verification.py`
- The tool catalog (the host's gate): `components/agent-service/tool_catalog.py`
