# Story: #2223 — the drain-claim poll gates on the armed set and backs off when idle

**Date:** 2026-12-01 · **Branch:** `fix/okf-2223-drain-claim-gate` · **Issue:** un/itu/genie-ai#2223

## The defect (measured live, 2026-11-28)

ArangoDB pinned at ~120% of one core continuously on a 244,237-concept
corpus with **0 of 76 repos drain-armed**: the OKF RAG drain-lane worker's
fifo claim (`claimNextJob`) evaluated its workflow gate PER SCANNED META
ROW — a per-row `DOCUMENT('okf_repositories', …)` point read — so with
the armed set empty the query still walked the entire
`(index_status, updated_at)` range (244k parsed rows) before proving
emptiness. Measured **12–15 s per query, 433 MB peak, ~60 slow-query
warnings/hour**, polls every ~11 s overlapping across lanes.

Three defects: **D1** no cheap exit when nothing is armed; **D2** per-row
`DOCUMENT()` in the scan; **D3** no idle backoff. (The `fair` strategy
already gates in-query via its `LET armed` subquery — the defect was the
DEFAULT `fifo` strategy.)

## The fix

1. **D1 — gate first:** a 76-doc query on `okf_repositories`
   (`rag_drain_active == true AND deleted_at == null`, the same predicate
   as the fair strategy and the lifecycle writer) returns the armed ids;
   an empty set ends the claim WITHOUT touching `okf_concepts_meta`.
2. **D2 — scoped scan:** the meta scan gains
   `FILTER m.repo_id IN @armed`, so the existing
   `(repo_id, index_status, updated_at)` persistent index does per-armed-
   repo range scans instead of a collection walk.
3. **D3 — idle backoff:** `claimNextSerialized` notes each claim's
   outcome (one place, both strategies); `nextPollDelayMs()` returns
   `interval × OKF_INGEST_WORKER_IDLE_BACKOFF_MULT` (default 12 → 60 s at
   the 5 s default) while the last claim was idle, and the lane re-arms
   through `scheduleNext(poll)`. Pickup latency after the ingest
   transition stays within one backoff cycle — the issue's acceptance
   bound.

## The proof (TDD, RED first — measured)

RED: the 4 new gate tests fail on the pristine worker (the meta scan runs
with an empty armed set; no `nextPollDelayMs`/`scheduleNext` exist);
all 78 pre-existing tests stay green under the harness's armed-by-default
intercept. GREEN: 82/82 — including the two bind-lookup assertions
updated to select the KEEP projection list by its CONTENTS (the new
`IN @armed` bind precedes it in the bind map; the intent — the projection
names the claim/attempt fields — is unchanged).

## Live verification (pending deploy)

The issue's CI-guard EXPLAIN plan-shape item needs a live ArangoDB; the
unit suite pins the query SHAPE (gate-first call order, IN-bind present,
scan never issued when the armed set is empty). The deploy-time check:
with 0 repos armed, ArangoDB CPU drops to ~idle and the slow-query
warnings stop; the OKF smoke harness re-run covers the drain path end to
end.
