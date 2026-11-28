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
2. **One computation, memoized.** `access-holders-service` computes "who holds
   this repository's access" ONCE per repository (2 levels x (attribute search +
   role members)) and memoizes it for 30 s. The read, the summary and the two
   pickers' searches share that computation instead of asking Keycloak each.
3. **Negative cache.** A role that does not exist yet is a FACT ("no grant ever
   ran"), not a transient failure — `keycloak-access-service` remembers the 404
   for the session TTL (30 min) and drops the entry the moment a grant creates
   the role (`ensureRole`).

### The write paths

`putAccess`, `grantAccess`, `revokeAccess`, `grantGroupAccess` and
`revokeGroupAccess` all call `holdersService.invalidate(repo_id)` — a write shows
up at once (acceptance: "grant/revoke still reflect immediately"). The negative
cache is dropped on the create path, so a role that gains members is never hidden
behind a stale "missing" entry.

### Additive

- The summary route is NEW; `GET /access`, `/access/users` and `/access/groups`
  keep their current shapes and stay available to their other callers.
- `getAccess` still exists but now reads the memo — the same computation, not a
  second one.
- The panel's `model` shape is unchanged (`user_holders` / `group_holders`); only
  where the data comes from moved.

## Acceptance (from the issue)

- Panel mount <= 3 backend calls, zero redundant Keycloak lookups -> **2 calls**
  (one summary + one group search), one holders computation per repository per
  30 s window.
- Grant/revoke still reflect immediately (cache invalidation on write) -> every
  write path invalidates the memo; the negative cache is dropped on create.

## Verification

- okf-server **2640/2640** (baseline 2626); coverage **88.68 / 76 / 89.72 /
  90.15** vs main **88.66 / 76 / 89.68 / 90.14** — at or above on all four
  (branches 8846/11638 vs 8819/11603: the ratio rose).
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
then drove the real browser against the real server.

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
1  OKF access: holders computed
3  OKF access: holders served from the memo
2  OKF access: role does not exist — negative-cached
2  OKF access: role users failed
2  OKF access: role groups failed
4  OKF access: role lookup answered from the negative cache
```

- **One computation for the whole mount**: the first panel computed the
  holders, and the second panel plus both group searches were served from the
  memo — the "second and third asking cost NOTHING" claim, measured.
- **The negative cache**: the only Keycloak 404s in the whole window
  (`role users failed` / `role groups failed` = 2 each) happened on the FIRST
  computation. Every later lookup — 4 of them, after the 30 s memo expired and
  the smoke re-read the summary — was answered **from the negative cache with
  zero Keycloak round-trips**.

That is the issue's acceptance, measured end to end: the panel mount costs two
backend calls and one Keycloak computation, and a repository with no grant yet
costs no Keycloak admin call after the first answer.

## The logging this wave adds

Both caches are silent by nature, and a silent cache is invisible to whoever
wonders why an answer is the same twice. The wave therefore logs every
decision: the holders computation, the memo hit, the memo invalidation, the
negative-cache population and the negative-cache hit — all with the repository
id and the scope, at INFO.
