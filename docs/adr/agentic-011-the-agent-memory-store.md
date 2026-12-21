# ADR agentic-011: The agent's memory — one store, owned by the agent-service, behind a port

- **Status**: Proposed (2026-12-02 — the operator decided the store's owner; this record settles
  the shape. Accepted at merge)
- **Date**: 2026-12-02
- **Decision owners**: GENIE.AI engineering (operator accepts at merge)
- **Amends**: ADR agentic-007 — its constraint « *No new store in `agent-service`; the core
  imports no storage client* » and its table row « *Run-internal state: in memory, for the
  duration of the request* »; and the iteration-2 design spec §7 / §102 (« *the map
  deliberately contains no storage port* »)
- **Binds**: ADR agentic-004 (the runtime port), ADR agentic-006 (pause as a run outcome),
  ADR agentic-009 (the core knows nothing of the outside), ADR agentic-012 (the skill layer —
  the deployed home of the procedural layer this record keeps out of the memory), AD-12
- **Stories**: none yet — this record is an input of the next breakdown
- **Design**: `docs/superpowers/specs/2026-11-25-agentic-iteration-2-architecture-design.md`, §7

## FR-29 traceability

```
use case (an agent answers the next question with what it learned from the previous ones —
     across runs, not across turns)
  -> requirement (operator decision: the memory store is dedicated to the agent-service)
    -> decision (this record: the store is owned by the agent-service and reached through a
       port; the memory is episodic + semantic, written by the service and never by the
       model's freehand; a memory is scoped, bounded and tainted like any retrieved content)
      -> investigation (the runtime port and its measured governance; the taint discipline's
         scope — retrieved content only)
        -> merge request (the ADR MR, on the PRD branch)
          -> validation evidence (the port + the adapter + their gates, green on the venue)
            -> released version (the merge into feat/agentic-foundations/prd)
```

## Context

The operator decided (2026-12-02) that the memory store belongs to the agent-service: a store
dedicated to the agent, not a block in the BFF's per-turn record. That decision reopens the
persistence question this initiative settled on 2026-11-25, and it reopens it in a shape the
existing records do not describe — so the shape is settled here, before any code.

### The harness question comes first

A memory library is not a free choice: it is chosen against the harness that will carry it.
The harness today is **hand-rolled** — `components/agent-service/agent/loop.py` builds the
`custom-minimal-loop` runtime behind the `RuntimeDriver` port, and ADR agentic-004 §8 rejects
« *A new agent loop* ». No `langchain`, `langgraph` or `deepagents` import exists in the
agentic service (the `langchain` hits in the repository are the legacy OPEA overlay — the RAG
path). The harness is deployed and measured: the `agent-service` compose service, the
`POST /v1/runs` seam, and the three protocol legs that exercise it on the venue.

Three harness choices, three different consequences for a memory:

| Harness | What it means for the memory |
|---|---|
| Keep the hand-rolled loop | The memory is a **capability**, not a runtime: a port + an adapter. Everything the loop's governance already guarantees (budget, scopes, verification, taint) stays untouched. |
| Adopt Deep Agents | Its `State` and checkpointer contradict the persistence this initiative chose; its value is the Layer 2 (skills, subagents), not its state. Adopting it reopens ADR agentic-004. |
| Adopt Letta | Letta *is* a harness (a memory hierarchy + an archive); adopting it replaces the loop, with the same consequence. |

### The hard constraint: a memory the agent writes about itself is an injection surface

The taint discipline (`components/agent-service/agent/taint.py`) covers **retrieved** content:
a dispatched tool result's text is scanned for instruction patterns, an attempt is recorded as
a finding, and the content is still passed to the model as data. A memory is not retrieved
content — it is something the agent's own previous run wrote down. It outlives the run, it is
re-read by later runs, and it can carry a sentence that looks like an instruction. Nothing in
the shipped discipline covers it, because nothing in the shipped design writes one.

A memory that is read back without a guard is a **persistent injection channel**: one poisoned
run poisons every later run of the same scope. Any design that opens the memory without
closing this is not shippable, whatever its retrieval quality.

### What "memory" is not

The word covers several things this initiative already placed elsewhere. Keeping them apart is
what makes the decision small:

| Kind | Owner | Where | Status |
|---|---|---|---|
| The conversation | BFF | `conversations`, `messages`, `queryMessages` | unchanged (ADR agentic-007) |
| The run's state | agent-service | in the request, for the request's duration | unchanged (ADR agentic-007 §3) |
| The run's checkpoint | — | — | not adopted (ADR agentic-007, alternatives) |
| The turn's audit | BFF | `queries.metadata.agent_run` | unchanged (ADR agentic-007 §5) |
| **What the agent LEARNS** | **agent-service** | **the store this record opens** | **this record** |

The last row is the only gap: a fact the agent established that the corpus does not carry (the
user's preferred phrasing, the constraint they stated once, the fact that the "renewal" form
means the annual one here). It is not the conversation, and it is not the run's state — it is
what survives the run.

## Decision

**The agent-service owns one memory store, reached through a port, holding episodic and
semantic memory, written by the service and read back as untrusted, scope-filtered content.**

1. **The harness stays hand-rolled.** ADR agentic-004 stands: this record adds a capability,
   not a runtime. A memory library is a candidate for the **adapter** (§5), never for the core.

2. **The store is owned by the agent-service.** The operator's decision. It is a store of its
   own — not a block in the BFF's `queries` record — because the owner of the write and the
   owner of the read are the same service, and because a memory that dies with the turn is not
   a memory.

3. **The core stays storage-free.** The store is reached through a port declared in the
   capabilities layer (`capabilities/memory.py`, a `typing.Protocol`), and its implementation
   lives in the leaves (`capabilities/adapters/arangodb/memory.py`). The architecture test's forbidden
   imports in the core (`arango`, `sqlite3`, `redis`, …) already bind this: **no rule changes**.

4. **The model is episodic + semantic. There is no procedural layer.**
   - *Episodic*: what happened — the run, its outcome, the tool calls, the citations.
   - *Semantic*: the facts distilled from the episodes — each carrying its provenance, so a
     reader can tell a claim from a corpus fact.
   - The procedural layer (how the work is done) stays in deployed content: the prompt, the
     ADRs, the tool catalog and the skill layer (ADR agentic-012 — the deployed home of the
     procedures a run loads on demand). A memory that carries procedure is an unbounded
     instruction channel, and the taint discipline has no way to bound it.

5. **The write contract.**
   - **Who writes**: the agent-service, from the run's own recorded outcome. Never the model
     freehand — a write is a side effect with a shape, not a sentence.
   - **When**: an explicit, bounded extraction step at the end of a run, off the hot path. A
     run that ended on a refusal, a cancellation or a budget breach writes **nothing**: a
     failed run teaches nothing, and its partial output is the least trustworthy input there
     is.
   - **What**: a typed memory item — its kind (episodic | semantic), its text, its provenance
     (run id, tool calls, citations) and the scope it belongs to.
   - **How long**: a TTL and a per-scope cap. A memory nobody recalls expires; a scope cannot
     grow without bound.

6. **The read contract.**
   - The memory is **injected** into the next run's context as a bounded block, beside the
     turns (ADR agentic-007 §4) — not as a tool call, not as a retrieval the model chooses.
   - It is **scope-filtered at read time**, exactly like a retrieval: a memory that mentions a
     repository the caller may not read is not returned. The scope that applies to a retrieval
     applies to a memory.
   - It is **tainted on the way out**: the scan that covers a tool result's text covers the
     memory block, an attempt is recorded as a finding, and the content is passed as data. A
     memory is not more trusted than a document it retrieved — it is *less* trusted, because
     it was written by a model that read untrusted content.
   - The write is **governed like the other side effects**: the same limit vocabulary, the same
     budget discipline (`capabilities/contract.py`).

7. **A library is an adapter, not a decision.** The port and the write/read contract above are
   what the code implements. A library (Mem0's extraction, Zep/Graphiti's temporal graph) is
   admissible **behind** the port, provided it satisfies §5 and §6 — in particular, provided its
   store lives in the agent-service and its writes are not freehand model writes.

### What this record does NOT settle

The schema of the memory items, the extraction prompt, the retrieval strategy (vector,
keyword, or both), the deployment (which collection, which ArangoDB index), the compaction
policy and the migration of an existing corpus. Those are the next breakdown's business. What
is settled is the owner, the port, the model, and the write/read discipline — the decisions
that constrain every one of them.

## Alternatives considered

| Alternative | Status | Reason |
|---|---|---|
| Keep the memory in the BFF's `queries.metadata.agent_run` block | Rejected | the operator decided the store is dedicated to the agent-service; and a memory that dies with the turn is not a memory |
| Adopt Letta (a harness with a memory hierarchy) | Rejected | it replaces the loop: ADR agentic-004 reopens and the measured governance has to survive a foreign runtime |
| Adopt Deep Agents for its `State` | Rejected | its state/checkpoint contradicts the persistence this initiative chose; the Layer 2 value is its skills and subagents, not its storage |
| Mem0 as the adapter's extraction engine | Deferred | admissible behind the port (§7); the decision needs the port and the write contract first, and Mem0's own store would live in the agent-service anyway |
| Zep / Graphiti as the store | Deferred | a temporal graph fits the episodic layer well, but it is a second store with a second owner — one owner per store, or the memory splits |
| A checkpointer inside the agent-service (ADR agentic-007's « *Not adopted* ») | Still not adopted | a checkpoint is a run's state, not a memory; the two share a persistence shape but not a purpose |
| No memory at all | Rejected | the operator asked for one; and the episodic/semantic split gives the agent a continuity across runs that the RAG path has no equivalent for |

## Consequences

- Positive: the agent-service owns one store, with one owner and one write path; the core
  stays storage-free and the architecture test binds it without a change; a memory is scoped,
  bounded and tainted like every other content the agent reads.
- Negative: a second write path in the service — a second thing that can fail, and a second
  thing to observe. A semantic item is the agent's own **claim**, not a fact of the corpus, so
  it must carry its provenance and must be read as a claim.
- Neutral: revisit triggers — (a) if the memory's recall shows no measurable effect on the
  answers after N runs, the store is dead weight and comes out; (b) if the harness is ever
  replaced (ADR agentic-004 reopened), this record is reopened with it; (c) if the injection
  guard is ever weakened, the store's reads become a persistent injection channel and this
  record's §6 is void.

## References

- ADR agentic-007 — persistence for iteration 2 (the record this one amends)
- ADR agentic-004 — the runtime port and governance by construction
- ADR agentic-006 — pipelines and pause as a run outcome
- ADR agentic-009 — the core knows nothing of the outside
- Design: `docs/superpowers/specs/2026-11-25-agentic-iteration-2-architecture-design.md` (§7)
- The taint discipline: `components/agent-service/agent/taint.py`
- The ports: `components/agent-service/capabilities/model.py`, `.../retrieval.py`,
  `.../contract.py`
