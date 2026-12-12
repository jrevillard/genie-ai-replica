# Story record — #2589/#2590: the Testing Lab says why a suite came back empty

MR: !1435 (branch `fix/issue-2589-hollow-suite`, base 056053cac)

## The failure (live 2026-12-12, suite s1797076871213-ffaa8d)

Every suite-generation LLM call came back truncated at the token budget
(`finish_reason: "length"`). The loop's parse discarded each response whole; nothing
logged it; the tally had no field for it; the stall warn showed bare have/want counts.
The suite minted 0 positives + 15 deterministic-fallback negatives and — because the
#2476 hollow gate fired on ABORT only — carried no failed marker anywhere. Two filed
defects: #2589 (silent truncation) and #2590 (hollow stall renders as valid coverage).

## The fix (okf-server/services/head-suite-service.js, generateSuite)

1. Per-call inspection: `finish_reason` is read from the choice; every rejection logs
   `head-suite.generate.call_rejected` (finish_reason, content_length, rows_expected,
   outcome: truncated-vs-unparseable).
2. Tally: `payload.generation` gains `truncated_calls` / `parse_failures` /
   `rows_discarded` (the expected-batch upper bound) beside `discarded_invalid`.
3. Loud stalls: a shared `stallWhy()` builder feeds both the grace path
   (`no_progress`) and the cap-exit path (`call_cap_unmet`) — the truncated-but-parsed
   arm never claims rows were "written and discarded".
4. Hollow gate widened (#2590): `generation.status: "failed"` whenever
   `nPositive > 0 && dedupedPositives.length === 0` — abort OR stall. `error`/
   `guidance` stay abort-only; an explicit negatives-only ask is never hollow, and the
   #2476 abort stamp narrowed with the gate (deliberate, pinned by test, declared in
   the CHANGELOG).

## Verification

- 10 new tests; new-behavior REDs witnessed against pristine main (4), the review
  round's REDs witnessed against commit 1 / origin/main (cap-exit why; aborted
  negatives-only pin), the parse-arm RED via swap-to-HEAD.
- Full okf-server suite 3121/3121; every added line covered; prettier + eslint clean.
- /code-review (high): 4 nits, all fixed (cap-exit why, why-arm split, stale comment,
  stamp narrowing pinned).
- /security-review: no high-confidence findings; no secrets; no raw LLM content in
  new log/tally fields; the content guard `typeof content.content === 'string'`
  tightened a latent TypeError.
- /simplify: reuse CLEAN, efficiency CLEAN; simplification 3 findings applied (the stallWhy prefix deduped with a bind-once helper at both warn sites, choiceResponse hoisted to describe scope, minimalAsk reused); altitude 2 findings are named deeper changes OUT of scope — filed as #2591 (wire-layer truncation loudness; salvage-of-scored-rows as a product call).
- Deployed to the local build at the head sha with marker gates + runtime proofs +
  standing smokes before merge readiness.

## Follow-ups

- #2552: config-validator e2e-scanner tests fail on Windows checkouts (pre-existing).
- #2556: genie-ai-deploy overlay version bumps (chart 0.2.193 rode !1409).
