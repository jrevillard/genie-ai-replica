# tests/integration-helpers/ — the shared real-service scaffolding

One implementation of the scaffolding every real-service integration suite in
the repository uses. JavaScript components consume it through a one-line
re-export at `components/<component>/__tests__/integration/helpers/arango.js`:

```js
module.exports = require('../../../../../tests/integration-helpers/arango.js');
```

The suites keep importing `./helpers/arango`; the logic lives here once. The
okf-server copy grew during its hexagonal migration (!1600), the BFF copy
before it, and #2909 merged them rather than keeping two parallel copies.
The Python suites consume the twin `arango.py` directly (the agent service's
`tests/integration/arangodb/conftest.py` loads it; the module name is loaded
by path so it never shadows the `arango` driver package).

## The model (the `test:integration` convention)

- A suite is **gated on its service's `<SERVICE>_TEST_URL`** and SKIPS itself
  when unset (`const describeWithDatabase = TEST_URL ? describe : describe.skip`):
  a developer without a database is not a failure.
- The **CI job refuses a run where anything skipped** (`numPassedTests` +
  `numPendingTests` guards over the jest JSON reports; the Python twin
  `check_report.py` refuses any skipped test in the pytest JUnit report) — a
  job that lost its URL variable would otherwise go green having run nothing.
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

## What `arango.py` exports (the Python twin)

Same contract, one implementation for the Python suites:
`WAIT_BUDGET_S`, `auth_header`, `wait_for_server`, `recreate_database`,
`drop_database`, `database_handle`.

## The Python guard and the agent store provisioner

- `check_report.py <junit.xml>` — the Python twin of the CI job's anti-skip
  guard: refuses an empty report, a report with no passing test, or any
  skipped (pending) test. Its mutation gate lives in
  `components/agent-service/tests/integration/test_check_report.py`.
- `agent_store_provision.js` — invoked by the agent-service's conftest after
  the shared helper created the throwaway database: calls the REAL
  migrate-tier provisioner (`components/gov-chat-backend/scripts/run-store/
  000-provision-agent-store.js`) so the schema literals stay in one place.
  It needs `node` and `components/gov-chat-backend/node_modules` (`npm ci`
  there) for `arangojs`.

## Not shared with the E2E suite

`tests/e2e/` (Playwright) is a browser-level suite against a real venue; this
scaffolding is jest-/pytest-shaped (driver handles, HTTP lifecycle calls).
What the two suites share is the PRINCIPLE (env-gated, self-skipping, guard
against a vacuous green run) and the repo-root `tests/` home — not code. A
helper for one is noise for the other; do not merge them.
