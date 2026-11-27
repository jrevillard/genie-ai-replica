# ADR agentic-010: `turns` in the run request

- **Status**: Proposed
- **Date**: 2026-11-27
- **Decision owners**: GENIE.AI engineering (operator accepts at merge)
- **Binds**: ADR agentic-002 (the runtime port; the turns ride `messages`, no core change beyond the insertion), ADR agentic-006 (pipelines; this record resolves its « request fields » line for `turns` only), the wire contract (`docs/agentic-wire-contract.md` §1 and §8)
- **Design**: `docs/superpowers/specs/2026-11-25-agentic-iteration-2-architecture-design.md` §7.3 (conversation context), §11 (the S4 row)
- **Story**: the S4 slice (`feat/agentic-foundations/s4-turns`)

## Context

The design's §7.3 carries the conversation context in the request: the BFF
assembles the prior dialogue from the records it already persists and sends
it with every run, so the model sees a plain dialogue and writes standalone
search queries itself — no condense step. The frozen wire contract refused
this until the pipelines slice: its §8 listed `turns` among the pipelines'
request fields that `extra="forbid"` rejects. The refusal was a freezing
placeholder, not a considered prohibition — the field was planned from the
start (design §6.1) and deferred only because the request body was frozen
before the conversation-context slice existed.

## Decision

**`turns` joins the run request body, bounded and server-authoritatively
truncated.**

1. **The field.** A list of prior dialogue turns, each exactly `role`
   (`"user"` | `"assistant"`) and `content` (non-empty text) — no names, no
   tool messages, no metadata. Optional; an absent `turns` is an empty
   dialogue. A malformed turn (wrong role, empty content, an extra field)
   is a 422: a contract violation, never silently dropped.
2. **The bound is a budget, not a refusal.** A long-but-valid history is
   TRUNCATED server-side, keeping the MOST RECENT turns within
   `AGENT_TURNS_MAX_MESSAGES` (default `8`) and `AGENT_TURNS_MAX_CHARS`
   (default `12000`), dropping from the oldest end at whole-message
   granularity. The service re-bounds every request — the BFF pre-trims
   with the same defaults only to keep payloads small; the server's
   re-bound is authoritative. The knobs are deployment configuration with
   shipped defaults: absent = the defaults, never a failed read.
3. **The loop inserts them between the system instruction and the current
   question.** History tokens count against the run's token budget
   automatically — the bounded client's output-room estimate reads the
   whole `messages` list plus the tools' serialization, and the monitor
   records the endpoint-served `prompt_tokens`. No new accounting code.

## Consequences

- Positive: the wire change is ADDITIVE — the field is optional with
  defaults, so an older BFF that never sends `turns` runs unchanged; the
  contract's §1 records the row and the truncation rule.
- Upgrade order: the REVERSE direction is a hard failure — an older
  agent-service (no `turns` field, `extra="forbid"`) 422s every run body
  that carries turns. The agent-service must roll BEFORE or WITH the BFF;
  the pair is deployed as one release, so the window is a rolling-update
  interval only.
- Neutral: `extra="forbid"` still refuses every unknown field — `plan` and
  `resume` (the pipelines' remaining request fields) stay refused until
  the pipelines slice; only the `turns` bullet of §8 is resolved.
- Neutral: `extra="forbid"` still refuses every unknown field — `plan` and
  `resume` (the pipelines' remaining request fields) stay refused until
  the pipelines slice; only the `turns` bullet of §8 is resolved.
- Future: the S6 paused-reply rides `turns` unchanged — a free-text reply
  that answers a paused question is an ordinary turn (design §7.3); this
  record's shape needs no further wire change when that slice lands.

## References

- `docs/agentic-wire-contract.md` §1 (the request body) and §8 (the
  resolved refusals bullet)
- Design: `docs/superpowers/specs/2026-11-25-agentic-iteration-2-architecture-design.md` §7.3, §11
- Implementation: `components/agent-service/` (the `TurnItem` model, the
  re-bound at the orchestrator, the loop insertion), the BFF's
  `buildConversationTurns` (`components/gov-chat-backend/services/query-service.js`)
