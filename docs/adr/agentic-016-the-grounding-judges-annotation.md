# ADR agentic-016: The grounding judge's annotation — the verdict names what it refused

- **Status**: Proposed (2026-12-07; accepted at merge)
- **Date**: 2026-12-07
- **Binds**: the grounding judge's output contract (`components/agent-service/agent/verification.py`
  `JUDGE_RESPONSE_FORMAT` / `parse_judge_reply`), the verdict seam event (the wire delta this
  record carries), the BFF verdict projection (`components/gov-chat-backend/services/agent-run-contract.js`)
- **Stories**: #2387 (web answers marked ungrounded — the unattributable verdict)

## Context

An ungrounded verdict was unattributable. The judge's guided-JSON contract carried the bare
`verdict` enum — one key, two values, "no room for a reasoning field" — so when the strict
judge refused a web-sourced answer (every factual assertion must be supported by the cited
passages), nothing anywhere named WHICH assertion failed. The user saw only
"AI-generated — not based on library documents"; the operator had no substrate to measure the
judge's strictness against, and #2387's design question (tighten the answer discipline, or
measure first?) was undecidable for lack of data.

## Decision

The judge's output contract grows ONE advisory key:

- `"unsupported"` — an array of at most `UNSUPPORTED_MAX_ITEMS` (10) verbatim quotes of
  `UNSUPPORTED_MAX_CHARS` (200) characters, requested only when the verdict is `ungrounded`.
  The bounds are module constants; the guided schema, the prompt prose and the parser all
  read them — one edit moves all three.

The verdict path keeps every failure mode of the bare contract (prose, fenced JSON, a third
key, an unknown verdict value are judge errors; an error is `unverified`). The annotation is
part of the contract in STRUCTURE — a non-list `unsupported` is a judge error (a model
dumping its reasoning prose under the annotation key gets the same treatment as prose under
the old one-key contract) — and advisory in CONTENT: out-of-contract items drop item by item
and never poison the verdict.

Projection: `Verdict.payload()` carries `grounding_unsupported` (empty on every path that did
not come from a completed judged call); a `grounded` verdict annotated with noise drops the
annotation, logged. The BFF metadata assembly forwards it additively — ABSENT when empty or
when the verdict predates the field.

## The wire delta

The verdict seam event gains two always-present fields on a judged run: the payload's
top-level `grounding_unsupported` list and the judge record's `unsupported` list. This is
recorded as **Delta 3** of the frozen event-stream gate
(`tests/test_event_stream_gate.py`) — baseline + deltas 1-3 == the recorded fixture.

## Consequences

- The ungrounded verdict becomes attributable at the source: the quotes ride the metadata
  frame and the persisted doc, giving #2387's "measure first" branch its substrate.
- The judge's reply grows from ~12 tokens to up to ~600 under budget pressure; a
  near-exhausted run can truncate the reply into a judge error (`unverified`, `finish_reason`
  logged). Accepted: the marking loss is diagnosable and bounded by the run's own remaining
  output allowance.
- The consumer surface (a UI note naming the refused assertions) is deliberately NOT built
  here — measurement precedes presentation.
- No answer-prompt bytes change; the answer-discipline question stays open, to be decided on
  the measured ratio of refused assertions.
