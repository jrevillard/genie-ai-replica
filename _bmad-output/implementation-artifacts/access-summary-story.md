# Story — #2192: one-shot access summary + negative-cache the Keycloak role lookups

**Status:** IN PROGRESS (2026-11-28)
**Issue:** #2192 (`perf(okf-server)`)
**Branch:** `feat/okf-access-summary` (off main `b56ea4c1e`)
**Worktree:** `D:\ITU-Gitlab\.claude\worktrees\okf-access-summary`

## Evidence (measured 2026-11-26, David's issue)

Every AccessPanel mount fires ~12 Keycloak admin calls in one second:
`GET /auth/.../roles/okf:t:<repo>:read|admin/users|groups?max=100` x 3 full sets —
**all 404** when the repo's roles don't exist yet (pre-first-grant), repeated per
mount and per group search. Two `GET /access` and three `GET /access/groups?q=`
also race on mount.

## Design

1. **One summary read.** `GET /okf/repos/:id/access/summary` returns
   `{repo_id, restricted, required_scopes, users[], groups[], role_state, configured}`
   — the restriction, the holders, and which of the repository's roles exist at
   all. The AccessPanel consumes it instead of the fan-out.
2. **One computation PER LEVEL, memoized.** `access-holders-service` computes
   "who holds this repository's access" once per (repository, level) — the
   attribute search plus the role members — and memoizes it for 30 s. The read,
   the summary and the two pickers' searches share that computation instead of
   asking Keycloak each.
   - **Per level, not per repository:** the pickers only ever need the READ
     level. Before this wave they touched `okf:t:<repo>:read` alone, so a
     failure in the ADMIN level must not take the picker down with it — and
     the picker must not pay for a level it did not ask about.
3. **Negative cache.** A role that does not exist yet is a FACT ("no grant ever
   ran"), not a transient failure — `keycloak-access-service` remembers the 404
   for the session TTL (30 min) and drops the entry the moment a grant creates
   the role (`ensureRole`).

### The write paths

`grantAccess` (both shapes), `revokeAccess`, `grantGroupAccess` and
`revokeGroupAccess` all call `holdersService.invalidate(repo_id)` — a write
shows up at once (acceptance: "grant/revoke still reflect immediately").

`putAccess` — the restriction toggle — deliberately does NOT invalidate:
`acl.restricted` is read LIVE from the repository document on every request,
so it is never memoized and never stale. (The first draft of this story
claimed the toggle invalidated the memo; the code review caught that it does
not, and that it does not need to.)

### The invalidation race

Both caches are written AFTER their reads, so a write that lands while a
computation is in flight would be overwritten by the pre-write answer the
computation finishes with. Both carry a **generation counter**: `invalidate`
(and `ensureRole`) bumps it, and the completing computation sees the bump and
refuses to cache its now-stale answer — the next asking recomputes.

### Additive

- The summary route is NEW; `GET /access`, `/access/users` and `/access/groups`
  keep their current shapes and stay available to their other callers.
- `getAccess` still exists but now reads the memo — the same computation, not a
  second one. The read model's rows are byte-identical to the pre-wave shape
  (the attribute holders of every level first, then the role members — so a
  holder of any level by attribute is still `via: 'user'`).
- The panel's `model` shape is unchanged (`user_holders` / `group_holders`); only
  where the data comes from moved.

## Acceptance (from the issue)

- Panel mount <= 3 backend calls, zero redundant Keycloak lookups -> **2 calls**
  (one summary + one group search), one holders computation per level per
  30 s window.
- Grant/revoke still reflect immediately (cache invalidation on write) -> every
  write path invalidates the memo; the negative cache is dropped on create.

## The review round (security-review + code-review, 2026-11-28)

Both reviews ran over the full diff. Every finding was verified against the
code before it was acted on. **Fixed:**

1. **The negative cache cached a PARTIAL failure** (MEDIUM, both reviews). A
   lookup whose users leg 404'd while its groups leg answered 200 (the role
   created between the two legs) was cached as "the role does not exist", and
   the next 30 minutes reported zero group holders for a repository whose
   grant had just landed. The entry is now written only when **both** legs
   404 — a genuine "no grant ever ran" — and a partial failure is returned as
   it is, cached nowhere.
2. **The negative cache could be re-poisoned after the grant** (MEDIUM, both
   reviews). `ensureRole` now bumps the scope's generation, so a lookup that
   was already in flight cannot re-create the negative entry behind the
   grant's back.
3. **The read model changed shape** (MEDIUM, code review). The first draft
   merged level by level, so a holder of one level by attribute and the other
   by a direct role assignment came back `via: 'role'` (the panel renders that
   as a "direct role" pill) and in a different order. The merge now mirrors the
   pre-wave order exactly — the attribute holders of every level first, then
   the role members — so `GET /:repo_id/access` answers byte-identically.
4. **The pickers inherited the admin level's blast radius** (MEDIUM, code
   review). `holdersAtLevel(repo, 'read')` computed BOTH levels, so a 502 on
   the admin level broke the user picker (which only needs the read level) and
   doubled the picker's cold cost. The memo is now per level.
5. **The invalidation race** (LOW, security review) — the generation counter
   described above.
6. **The memo retained Keycloak's whole user representation** (LOW, security
   review) — email, name, attributes — in process memory, for repos whose
   entry was never re-read. The memo now keeps only `{id, username}` (the two
   fields the response ever carried) and the expired entries are pruned.
7. **No HTTP-level test covered the new route** (MEDIUM, code review) — the
   route was only exercised at the controller level, so a typo in the path or a
   lost scope gate would have passed every test in the repo. The route suite
   now covers the summary: 200 with the holders and the role state, 404 for an
   unknown repo, 403 for another repository, the unconfigured deployment, and
   the proof that the summary and the read model share one computation.
8. **Three of the five memo invalidations were unpinned** (LOW, code review) —
   only the single-username grant was tested. Revoke, group-grant and
   group-revoke now each have a test that fails without their `invalidate`.
9. **The frontend's "the mount asks the server ONCE" test pinned nothing**
   (LOW, code review) — the group search is debounced by 300 ms and the test
   never flushed the debounce, so the count was 1 against ANY implementation.
   The test now waits for the debounce and asserts exactly two calls; the
   panels of the earlier tests were also leaking their timers into it, so
   every mounted panel is now unmounted after its test.
10. **The story claimed the toggle invalidates the memo** (LOW, security
    review) — corrected above.

**Accepted as the issue's own design (RISK-ACCEPTED, by the issue's text):**
a role created OUTSIDE this server (the Keycloak console) stays invisible
until the negative entry expires — the issue says the entry "stays true until
a grant creates it — invalidate on grant/revoke", and the TTL is the session
TTL it asks for. The enforcement path never reads these caches: access is
decided from the caller's token scopes and the repository document.

## Verification

- okf-server **2655/2655** (baseline 2626); coverage **88.69 / 76.07 / 89.75 /
  90.18** vs main **88.66 / 76 / 89.68 / 90.14** — up on all four.
- frontend **4689/4689** (baseline 4685); coverage **89.89 / 78.06 / 70.35 /
  90.20** vs main **89.88 / 78.01 / 70.33 / 90.19** — up on all four.
- Baselines measured in a scratch worktree at `b56ea4c1e` (origin/main) with the
  IDENTICAL command and the IDENTICAL tooling, so the numbers are like-for-like.
- npm audit on both touched components: no new dependency was added
  (`package.json` untouched), so the findings are the pre-existing ones
  (`xlsx`, `webpack-dev-server`, `minimatch`) — unchanged by this wave.
- eslint + prettier clean on every touched file.

## The live proof (local build, 2026-11-28)

Deployed to `C:\Dev\builds\main` (frontend + okf-server rebuilt and recreated;
the markers `holdersFor`, `missingRoles`, `access/summary` and the new log
lines were grepped in the RUNNING containers). `tests/e2e/okf/__smoke2192.spec.js`
then drove the real browser against the real server. **That spec is a LOCAL
artifact** — it lives in the local checkout, not in the branch, like the other
waves' smoke specs; the branch's own regression proof is the suite above.

The subject repository (`e057868b…`, published) has **no grant yet** — the case
the issue measured, where every role lookup 404s.

**Client side (the browser's own network log):**

```
[smoke #2192] access panels in the DOM=2
[smoke #2192] backend calls on the panel mount=4
[smoke #2192]   GET /api/okf/repos/<id>/access/summary
[smoke #2192]   GET /api/okf/repos/<id>/access/summary
[smoke #2192]   GET /api/okf/repos/<id>/access/groups?q=
[smoke #2192]   GET /api/okf/repos/<id>/access/groups?q=
[smoke #2192] summary=2 legacy-read=0 group-search=2 user-search=0
```

- **2 backend calls per panel** (one summary + one group search) — the
  acceptance asks for <= 3. The studio mounts the editor twice, so the total is
  4 for 2 panels.
- **The old `GET /access` read is gone** (0 calls) — the fan-out the issue
  named is not there any more.
- **No user search on mount** (0 calls) — the picker only asks when it opens.

**Server side (the okf-server's own log, same window):**

```
4  OKF access: holders computed
6  OKF access: holders served from the memo
2  OKF access: role does not exist — negative-cached
2  OKF access: role users failed
2  OKF access: role groups failed
2  OKF access: role lookup answered from the negative cache
```

- **One computation per level for the whole mount**: the first panel computed
  the read and the admin level (2 computations), and the second panel plus both
  group searches were served from the memo (6 hits) — the "second and third
  asking cost NOTHING" claim, measured. The other 2 computations are the
  smoke's re-read after the 30 s memo expired.
- **The negative cache**: the only Keycloak 404s in the whole window
  (`role users failed` / `role groups failed` = 2 each) happened on the FIRST
  computation — one per scope. Every later lookup — the two scopes of the
  re-read, after the memo expired — was answered **from the negative cache
  with zero Keycloak round-trips**.

That is the issue's acceptance, measured end to end: the panel mount costs two
backend calls and one Keycloak computation, and a repository with no grant yet
costs no Keycloak admin call after the first answer.

## The logging this wave adds

Both caches are silent by nature, and a silent cache is invisible to whoever
wonders why an answer is the same twice. The wave therefore logs every
decision: the holders computation, the memo hit, the memo invalidation, the
negative-cache population and the negative-cache hit — all with the repository
id and the level or scope, at INFO.
