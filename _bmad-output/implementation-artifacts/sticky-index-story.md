# Sticky-lookup index (#2434) — wave record

- **Issue**: #2434 (type::bug, area::backend) — sticky lookup full-scans `queries` per engaged chat
  query; no index on (sessionId/userId/okfRoutedGraphs), nothing prunes. Found by the !1313
  efficiency review (pre-existing).
- **Branch**: `feat/okf-2434-sticky-index`, worktree `okf-drain-2434`, off merged main b00e3cc33.
- **EXPLAIN FIRST** (the issue's own prescribed step, on the local build's queries collection,
  412 real rows): unindexed plan = EnumerateCollection + SortNode, estimated cost **4097.84**;
  with a trial persistent index (sessionId, userId, timestamp) = IndexNode -> LimitNode, **no
  SortNode** (the index serves filter AND sort), cost **14.06**. Trial index dropped after the
  proof. The triple (not the issue's bare pair) is what the proof licensed: same equality prefix,
  plus the sort served by the index.
- **Fix — one definition, three surfaces** (identical five keys; ensureIndex-by-name silently
  keeps a mismatch if they drift — the erased_key warning, kept):
  - `QueryService.init()` ensures `idx_queries_sessionId_userId_timestamp` at boot (the
    erased_key precedent: operators never re-run migrations, so running deployments pick it up
    with no ops step). try/catch warn — a boot never crashes for an index; only the lookup speed
    degrades until next boot.
  - `002-create-indexes.js` entry (operators).
  - `arango-schema.json` queries entry (arango-schema-creator, fresh DBs).
  - Deliberately NOT sparse — the AQL binds `userId || null`; a sparse index may be skipped
    where the optimizer cannot prove the bound non-null (the erased_key comment's reasoning).
- **Tests (RED-witnessed)**: init ensures the compound index (RED: calledWith failed); boot vs
  migration SAME-definition consistency test (RED: bootCall undefined); schema contract pair
  (RED: index absent / migration mismatch). Full backend suite: 2463 passed; the 3 failures
  (analytics date-locale, path-sanitizer platform) PRE-EXIST on this Windows host — verified on
  the main dev tree; CI's Linux passes them.
- **Deferred (filed #2439, cross-linked on the issue)**: the retention half — nothing prunes
  `queries` (GDPR exposure + storage creep). Data-loss policy = David's decision; not
  implemented without the call.
