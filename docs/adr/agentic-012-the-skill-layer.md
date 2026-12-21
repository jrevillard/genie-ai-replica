# ADR agentic-012: The skill layer — a deployment-owned procedure the run loads on demand

- **Status**: Proposed (2026-12-02 — the shape settled from the cross-harness integration
  points; accepted at merge)
- **Date**: 2026-12-02
- **Decision owners**: GENIE.AI engineering (operator accepts at merge)
- **Binds**: ADR agentic-004 (the runtime port), ADR agentic-005 (tool sources and MCP
  consumption), ADR agentic-006 (pause as a run outcome), ADR agentic-009 (the core knows
  nothing of the outside), ADR agentic-011 (the agent's memory)
- **Stories**: the skill-layer slice (`feat/agentic-foundations/skill-layer`) — the loader, the
  two catalogued tools and the assembly knob of this record, as built
- **Design**: `docs/superpowers/specs/2026-11-25-agentic-iteration-2-architecture-design.md`, §4

## FR-29 traceability

```
use case (a run meets a task it has no procedure for: the deployment ships a procedure
     — a catalogue of permits, a triage checklist, a report template — and the agent loads
     it when the task calls for it)
  -> requirement (operator constraint: the agentic framework needs a skill layer; the
     procedure is deployed content, never the agent's own writing)
    -> decision (this record: the format is the Agent Skills standard's SKILL.md; the bytes
       are the deployment's; the three disclosure tiers land on a catalogued activation
       tool and a catalogued, directory-confined resource read; the body enters the run as
       a message, outside the evidence channel; the audit records what the run loaded)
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

So the format is **not** the decision. The decision is the **progressive disclosure** the
standard defines — the three tiers — and the integration points each tier lands on.

### The trust constraint (ADR agentic-011)

ADR agentic-011 splits the agent's durable knowledge in two, by **who wrote it**: the
memory is what the agent wrote itself (untrusted, tainted, bounded), and the procedure is
deployed content (trusted, versioned, auditable). This record is the deployed home of that
procedural layer. The consequence that matters: **the agent never writes a skill** — that
would move the procedural layer into the self-written trust tier, which is exactly the
persistent injection surface ADR agentic-011 closes.

## Decision

**The skill layer follows the Agent Skills standard's format and its three-tier progressive
disclosure, keeps the deployment as the owner of the bytes, and loads through two catalogued
tools.**

### The three tiers, and where each lands

The standard's core principle is progressive disclosure: « *Every skills-compatible agent
follows the same three-tier loading strategy* » — the catalogue at session start, the
instructions when the skill is activated, the resources when the instructions reference them
([the client-implementation guide](https://github.com/agentskills/agentskills/blob/main/docs/client-implementation/adding-skills-support.mdx)).

| Tier | What is loaded | When | The standard's cost | Our landing |
|---|---|---|---|---|
| 1 | the catalogue: `name` + `description` | every run | ~50–100 tokens per skill | the **activation tool's description**, assembled by the host at assembly |
| 2 | the `SKILL.md` body | when the model activates the skill | < 5 000 tokens (recommended) | the **activation tool's result**, wrapped in the standard's identifying tags |
| 3 | the resources (`scripts/`, `references/`, `assets/`) | when the body references them | varies | a **second catalogued tool**, confined to the activated skill's directory |

1. **The format is the standard's.** `SKILL.md` with the specification's frontmatter
   (`name`, `description`, `license`, `compatibility`, `metadata`, `allowed-tools`) and the
   optional `scripts/`, `references/`, `assets/` directories. The repository invents no
   format: a skill written for another platform is readable here, and ours is readable
   there.

2. **The bytes are the deployment's.** A versioned directory shipped in the image, read by
   the **host** at assembly — the same discipline as the tool catalog: the core never
   learns what a skill is. The directory is **read-only at runtime**: the model reads
   skills, it never writes one.

3. **Tier 1 — the catalogue rides the activation tool's description.** The host assembles
   it at assembly from the deployment's skill directory: the behavioural block (the
   standard's « *when a task matches a skill's description, call the activation tool* »
   wording) plus the served skills' names and descriptions. The **deployed prompt stays
   byte-stable** — the catalogue is per-deployment, and the prompt is a single artifact
   every deployment shares.
   The standard's filtering rule applies: a skill the deployment will not serve is
   **hidden entirely** from the catalogue, not listed and blocked at activation time
   (« *this prevents the model from wasting turns attempting to load skills it can't
   use* »). And when the deployment serves no skill at all, **no catalogue and no tool**:
   an empty catalogue confuses the model.

4. **Tier 2 — one activation tool, its name parameter constrained to the served set.** The
   standard's two activation patterns are a file read or a dedicated tool; ours is the
   dedicated tool, because the model cannot read files directly and because the tool is
   where the permissions and the audit live. The standard's tip is binding here: « *constrain
   the `name` parameter to the set of valid skill names (e.g., as an enum in the tool
   schema). This prevents the model from hallucinating nonexistent skill names* » — the
   tool's schema carries the served names, and **the executor refuses a name outside them**
   (the schema is the hint; the executor is the enforcement).
   The result is the standard's **structured wrapping** — the body inside identifying tags
   naming the skill, its directory (« *relative paths in this skill are relative to the
   skill directory* ») and the `<skill_resources>` listing. The listing **surfaces the
   resources without reading them** (« *it should not eagerly read them* »), and the
   frontmatter is stripped, as most implementations do.

5. **Tier 3 — a second catalogued tool, confined to the skill's directory.** The model
   reads a resource when the body references it. The read is **confined**: the resolved path
   must stay inside the activated skill's directory; an escaping path is refused
   (fail-closed). This is our version of the standard's permission allowlisting (« *allowlist
   skill directories so the model can read bundled resources without triggering user
   confirmation prompts* ») — the confinement replaces the prompt.

6. **A skill adds guidance, never capability.** The standard's `scripts/` are **read, never
   run**: the deployment's tool catalog remains the only executable surface (ADR
   agentic-005). A skill can tell the model how to use the deployment's capabilities; it
   cannot introduce one. The model's write tools stay the deployment's.

7. **The budget holds every tier.** The catalogue is resident on every run (the standard's
   ~50–100 tokens per skill), a body costs the standard's recommended < 5 000, and the
   resources cost what they cost. All of it counts against the **run's** token budget — the
   same counter the campaign measured — and a load that would breach the budget is refused
   (**fail-closed**, like the other limits).

8. **The context over time.** The standard asks implementations to exempt skill content
   from compaction and to deduplicate activations. Ours has no compaction — the budget
   refuses rather than pruning (ADR agentic-013 names the posture and reserves
   `run_compacted` on the additive envelope) — so the exemption is true by construction; the
   **deduplication is real**: a skill already in the run's context is not injected twice.

9. **The governance.** The served set is the deployment's; the catalogue hides what is not
   served; the executor refuses an unserved name; the resource read is confined; and the
   frontmatter's `allowed-tools` is a **declaration** of what the procedure needs, not a
   grant — the deployment's catalog decides what may be called. (A deliberate difference
   from Claude Code, where `allowed-tools` *is* the grant — two different meanings under a
   similar name, and the confusion is a known trap across harnesses.)

10. **The audit.** The usage record and the events carry the served catalogue, each
    activation and each resource read: a run's story must name the procedures that shaped
    it, exactly as it names its tools and its citations.

11. **The refusals** — the points where the survey shows the platforms diverging and this
    service decides otherwise:
    - **The agent never writes a skill** (nor one of its resources). Letta lets an agent
      author skills into its own memory repository; Zep compiles them from traces. Both are
      refused: the procedural layer stays deployed content.
    - **The body never enters the system prompt**, and the skill layer never touches the
      memory store (ADR agentic-011): two tiers, two trust levels.
    - **The scripts are not executed** (§6).
    - **No MCP skills server yet.** The MCP Skills extension (SEP-2640) is Final and would
      add a distribution channel, but its activation clause keeps the governance ours — « *the
      host routes the read through its skill-loading path, which verifies the content and
      applies any required user approval before loading it into model context* ». A source is
      an addition to the catalog, not a new trust model; it is a later step, not this one.

### What this record does NOT settle

The skill set itself, the authoring workflow, the versioning policy (per deployment or per
release), the interaction with the pipelines (a pipeline step may declare the procedure it
needs), and the MCP distribution. Those are the next breakdown's business. What is settled
is the format, the owner, the three tiers and their landing points, the budget, the
governance, the audit — and the refusals.

## Alternatives considered

| Alternative | Status | Reason |
|---|---|---|
| Adopt Deep Agents to get its skills | Rejected | it replaces the loop: ADR agentic-004 reopens, and the measured governance would have to survive a foreign runtime. Its skills are the standard's format anyway — adopting it later is a **mapping**, not a rewrite |
| Adopt LangChain v1's middleware as the skill layer | Deferred | there is no first-class skills object (the upstream issue is open); the middleware extension point exists, but the layer would still be ours to write |
| Letta's memory model (blocks, recall, archival) for the procedural tier | Rejected | Letta Code implements the standard's `SKILL.md`, so the format was never the blocker; the server's memory model is a memory shape, not a procedure shape |
| A skills server over MCP (SEP-2640) now | Deferred | the extension is Final and the distribution is the standard's next step, but the activation clause keeps the governance ours either way |
| One tool per skill (the catalogue as N tools) | Rejected | the standard's dedicated-tool pattern with a **constrained name parameter** serves the same purpose with one tool; N tools would put N schemas in every run's tool list, and the catalogue would then be paid twice (as tool schemas and as a catalogue) |
| File-read activation (the model reads `SKILL.md` through a file-read tool) | Rejected | the model has no filesystem access here, and a file-read tool would put the deployment's filesystem behind the model — the confinement of §5 is the whole point |
| Keep the procedures in the pipelines only | Rejected | it is today's state: the procedure is caller-selected and static, and the model cannot pick one |
| Let the model write its own skills | Rejected | it moves the procedural layer into the self-written trust tier — the injection surface ADR agentic-011 closes |
| A skill layer inside the memory store | Rejected | the memory store is the self-written tier; a procedure there would be unversioned, unreviewed and un-auditable |

## Consequences

- Positive: the format is portable (the standard's ecosystem, 70+ platforms); the harness,
  the governance and the audit stay ours; a procedure is deployed content with a human
  review, not a runtime guess; a skill adds guidance without adding capability.
- Negative: a new context surface (the catalogue is resident on every run, and a body
  competes with the passages for the budget); a skill load invalidates the provider's
  prompt cache for that run; the deployment acquires a new artifact to maintain and review.
- Neutral: revisit triggers — (a) a skill that cannot be expressed as a `SKILL.md` (a
  procedure needing a state of its own) means the layer's shape is wrong; (b) a harness
  adoption (ADR agentic-004 reopened) re-opens this record, and the standard's format makes
  it a mapping; (c) if the skills are served from a repository rather than deployed with
  the image, the trust boundary moves and §5's confinement must be re-decided; (d) if the
  deployment needs a skill that must be **executed** rather than read, the layer's shape
  changes and the executable surface moves — which is a decision for the operator, not a
  default.

## References

- Agent Skills specification: <https://agentskills.io/specification> — repository
  <https://github.com/agentskills/agentskills>, client-implementation guide (the three
  tiers, the activation patterns, the structured wrapping, the permission allowlisting,
  the context management):
  <https://github.com/agentskills/agentskills/blob/main/docs/client-implementation/adding-skills-support.mdx>
- MCP Skills extension (SEP-2640, Final):
  <https://modelcontextprotocol.io/seps/2640-skills-extension.md> — overview
  <https://modelcontextprotocol.io/extensions/skills/overview>
- Claude Code skills: <https://code.claude.com/docs/en/skills> — Anthropic platform
  overview: <https://platform.claude.com/docs/en/agents-and-tools/agent-skills/overview>
- Deep Agents skills (the three levels, L1/L2/L3):
  <https://docs.langchain.com/oss/python/deepagents/skills> —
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
