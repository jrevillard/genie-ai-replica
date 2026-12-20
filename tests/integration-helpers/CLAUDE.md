# tests/integration-helpers/ — the shared real-service scaffolding

One implementation of the scaffolding every real-service integration suite in
the repository uses. Components consume it through a one-line re-export at
`components/<component>/__tests__/integration/helpers/arango.js`:

```js
module.exports = require('../../../../../tests/integration-helpers/arango.js');
```

The suites keep importing `./helpers/arango`; the logic lives here once. The
okf-server copy grew during its hexagonal migration (!1600), the BFF copy
before it, and #2909 merged them rather than keeping two parallel copies.

## The model (the `test:backend-arango` convention)

- A suite is **gated on its service's `<SERVICE>_TEST_URL`** and SKIPS itself
  when unset (`const describeWithDatabase = TEST_URL ? describe : describe.skip`):
  a developer without a database is not a failure.
- The **CI job refuses a run where everything skipped** (`numPassedTests`
  guard over the jest JSON report) — a job that lost its URL variable would
  otherwise go green having run nothing.
- The service container is a throwaway on the runner's private network, and
  the suite owns a **throwaway database**: checked stale-drop, create fresh,
  drop in `afterAll` (see `arango.js`'s module comment for why every half is
  checked).
- Suites never touch the deployment's own data: the throwaway name is the
  isolation.

## What `arango.js` exports

| Export | Purpose |
|---|---|
| `WAIT_BUDGET_MS` / `HOOK_TIMEOUT_MS` | the server wait's budget and the matching hook timeout (pass it as the `beforeAll`/`afterAll` timeouts) |
| `authHeader(user, password)` | the Basic header shared by the driver and the HTTP lifecycle calls |
| `waitForServer(url, headers, timeoutMs, probe, serverName)` | bounded readiness poll of `url + probe` (defaults: `/_api/version`, "ArangoDB"; other real services pass their own probe) |
| `recreateDatabase(url, name, headers)` | checked stale-drop, then create |
| `dropDatabase(url, name, headers)` | the `afterAll` drop |
| `databaseConfig(url, databaseName, user, password)` | the arangojs 8 connection config |
| `openArango(databaseName)` | the whole lifecycle in one call: `{skip:true}` without the env, else `{db, close}` |

## Not shared with the E2E suite

`tests/e2e/` (Playwright) is a browser-level suite against a real venue; this
scaffolding is jest-shaped (driver handles, HTTP lifecycle calls). What the
two suites share is the PRINCIPLE (env-gated, self-skipping, guard against a
vacuous green run) and the repo-root `tests/` home — not code. A helper for
one is noise for the other; do not merge them.
