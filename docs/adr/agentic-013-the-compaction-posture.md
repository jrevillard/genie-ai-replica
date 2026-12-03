# ADR agentic-013: The compaction posture — the harness owns the trigger, the seam owns the envelope

- **Status**: Proposed (2026-12-03 — the shape settled from the S7 harness survey; accepted at merge)
- **Date**: 2026-12-03
- **Decision owners**: GENIE.AI engineering (operator accepts at merge)
- **Binds**: ADR agentic-004 (the runtime port — the port carries no trigger knob), ADR agentic-006
  (the budget's honest terminal — `budget_exhausted` stays the refusal, never a silent prune),
  ADR agentic-012 (the skill layer — §8's compaction note is this record's subject)
- **Stories**: #2319 (the alignment decision — this record is that issue's compaction deliverable;
  no implementation ships in it)

## Context

A harness-class runtime compacts its context mid-run: Deep Agents' summarization middleware
watches the token count and, past a threshold, replaces the aged turns with a summary before
the next model call. The survey that settled the skill layer (ADR agentic-012) raised the
alignment question: what does OUR side name, so a harness driving the runtime port never
forks the wire to compact?

What exists today, read precisely:

- **The core has no compaction.** `components/agent-service/` carries no summarization and no
  history pruning. The bounded model client and the budget monitor do the opposite of pruning:
  when a call would breach the budget, the run ends on the honest `budget_exhausted` terminal
  (ADR agentic-006's refusal rule) — fail-closed, measured, audited. ADR agentic-012 §8
  records the same posture from the skill side: « *the budget refuses rather than pruning* ».
- **The envelope is additive and proven.** The BFF tolerates an event kind it does not know:
  an unknown seam kind produces no frame and leaks nothing of its payload (pinned in
  `components/gov-chat-backend/__tests__/routes/agent-frame-writer.test.js`, the
  « additive envelope » test, whose unknown-kind example is exactly `run_compacted`). A newer
  agent service may add a kind an older BFF drops — the tolerance is the migration contract.
- **The budget accounting is per-call.** The monitor counts actual model calls and their
  measured tokens; nothing in it assumes an intact history. A context that shrank between two
  calls is visible only as a smaller `prompt_tokens` — no budget field assumes it did not
  happen.

## Decision

**Compaction is the harness's concern, the port stays trigger-free, and IF a runtime ever
surfaces a compaction on the wire, it rides the existing additive envelope under the name the
BFF pin already tolerates.**

1. **The trigger is the harness's.** The threshold source, the cadence and the choice of what
   to summarize belong to the runtime serving the run — they are serving-window questions, and
   the serving window is the runtime's own fact. The core adds no `AGENT_*` compaction knob:
   a trigger knob in the port would either duplicate the harness's (two sources of truth) or
   fake one for the reference loop (a knob with no honest reader).

2. **The core's own posture stays fail-closed.** The reference loop does not gain a
   summarization middleware. When a call would breach the budget it still ends on
   `budget_exhausted` — the campaign's signed measurement surfaces count on that refusal, and
   any future compaction-trigger change to a measured pipeline re-runs the affected
   measurements (the standing measurement rule).

3. **What survives compaction is the harness's discipline; what it re-enters AS is the
   port's.** A summary returns to the model as an ordinary message in the turns vocabulary
   (ADR agentic-010's shapes — the summary is a turn like any other, never a side channel).
   The port's message contract is already all a compaction needs: a harness that swaps
   history for a summary feeds turns, and nothing in the seam changes.

4. **The wire reports the swap — when a runtime needs it to — through the reserved additive
   name.** `run_compacted` is RESERVED, not implemented: the closed `EventKind` set gains no
   member today (no vocabulary without a producer), and the BFF projects no `run_compacted`
   frame today. When a harness-class runtime must surface the swap (an operator-facing
   stream that should show the context collapsed), the port adds the one member, emits it
   with a payload naming the summary and the identity of what it replaced (the dropped turn
   positions), and every BFF already in the field tolerates it — the additive-envelope pin
   IS the compatibility proof, minted before the member exists. A newer BFF MAY project the
   kind; an older one drops it, and neither forks.

5. **The budget needs no compaction field.** The per-call accounting is already honest about
   a shrunken context: the next call's measured `prompt_tokens` reflects it, and the usage
   record carries the measured values. When the event lands, the audit adds the record of the
   swap beside it (ADR agentic-012 §10's rule, extended: a run's story names what shaped it) —
   a field added WITH the producer, never before.

## Alternatives considered

| Alternative | Status | Reason |
|---|---|---|
| A core-owned summarization middleware in the reference loop | Rejected | the threshold is the serving window's question and the harness owns it; a core middleware would re-decide per deployment what the runtime already decides, and the measured refusal posture (the campaign's `budget_exhausted` surfaces) would silently change shape |
| A silent prune in the bounded model client at the window edge | Rejected | a prune the audit cannot see is the dishonesty the budget terminal exists to prevent; fail-closed is the measured posture |
| A `run_compacted` EventKind member now, with no producer | Rejected | vocabulary without a producer — the closed set earns members when a runtime mints the event, not in anticipation |
| A BFF projection of `run_compacted` now (a client frame for a future event) | Rejected | the frame would never arrive; dead projection code on every stream, and the additive pin already proves the tolerance |

## Consequences

- Positive: a harness-class runtime compacts without forking the wire (the envelope is
  already the proof); the core's measured refusal posture is untouched; the reserved name
  makes the future event a one-member port extension, contract-sized like the substep channel
  was.
- Negative: until a runtime mints the event, an operator watching the stream cannot see a
  harness-side compaction happen (the token drop in the usage record is the only trace).
- Neutral: revisit triggers — (a) a harness whose compaction cannot be expressed as turns
  (a summary needing tool-call shape) re-opens the message contract; (b) a measured pipeline
  growing a compaction trigger re-runs the campaign's affected measurements; (c) an operator
  visibility requirement that outranks the token-drop trace moves the reserved member's
  landing forward — the decision, not the envelope, is what changes.

## References

- ADR agentic-004 (the runtime port), ADR agentic-006 (pipelines, the budget terminal), ADR
  agentic-010 (turns in the run request), ADR agentic-012 (the skill layer, §8) — `docs/adr/`
- The additive-envelope pin:
  `components/gov-chat-backend/__tests__/routes/agent-frame-writer.test.js`
- The budget terminal: `components/agent-service/agent/governance.py` (`budget_exhausted`)
- The harness facts: Deep Agents' summarization middleware —
  <https://docs.langchain.com/oss/python/deepagents/overview> (the middleware reference:
  <https://reference.langchain.com/python/deepagents/middleware/summarization>)
