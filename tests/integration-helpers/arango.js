'use strict';

/**
 * The shared scaffolding of every real-ArangoDB integration suite in this
 * repository (#2909) — one implementation, grown from the okf-server
 * hexagonal migration's helper (!1600) and the BFF's original one, so the
 * two component copies cannot drift apart.
 *
 * Components consume it through their own `__tests__/integration/helpers/
 * arango.js`, which is a one-line re-export of this file (the component
 * tree stays importable by its own suites; the logic lives here once).
 *
 * What it owns:
 * - the wait for the SERVER (a CI service container is RUNNING long before
 *   ArangoDB serves) with a caller-supplied readiness probe;
 * - the hardened throwaway-database lifecycle: a database left behind by an
 *   interrupted run is dropped FIRST with the result checked (a drop that
 *   silently failed would surface later as an opaque duplicate error), and
 *   ANY create error is fatal (the stale database was just dropped, so a
 *   tolerated 'duplicate' here would mean a concurrent run racing the same
 *   throwaway name, which must not be won by whoever got there second);
 * - the arangojs 8 connection config (auth lives in the `auth` option; the
 *   legacy top-level username/password keys are ignored).
 *
 * The suites SKIP themselves when ARANGO_TEST_URL is unset (a developer
 * without a database is not a failure); the CI job refuses a run where
 * everything skipped (its own numPassedTests check).
 */

const WAIT_BUDGET_MS = 120000;
const HOOK_TIMEOUT_MS = WAIT_BUDGET_MS * 3;

// The HTTP lifecycle calls carry the same credentials the driver does.
// No user (the local no-auth database): no header at all.
function authHeader(user, password) {
  if (!user) {
    return {};
  }
  return {
    Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`
  };
}

// Bounded, and it fails loudly instead of skipping. Every poll is bounded
// TOO (a fetch with no signal can stall on the headers far past the
// deadline — the poll that hangs must not outlive the wait). `probe` is the
// readiness path appended to `url` (ArangoDB's version endpoint by
// default; the Keycloak suite passes its master-realm well-known document);
// `serverName` only names the server in the failure diagnostic.
async function waitForServer(
  url,
  headers,
  timeoutMs = WAIT_BUDGET_MS,
  probe = '/_api/version',
  serverName = 'ArangoDB'
) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${url}${probe}`, {
        headers,
        // AbortSignal.timeout THROWS RangeError on a negative delay: a
        // scheduling stall between the loop check and this call would put
        // that throw into lastError and mask the wait's real diagnostic.
        // The clamp keeps the poll honest — 0 aborts at once, which is the
        // right answer once the deadline has passed.
        signal: AbortSignal.timeout(Math.max(0, deadline - Date.now()))
      });
      if (response.ok) {
        return;
      }
      lastError = new Error(`HTTP ${response.status}`);
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`${serverName} at ${url} did not answer within ${timeoutMs}ms: ${lastError?.message}`);
}

// The body of an HTTP lifecycle answer, guarded: an intermediate proxy
// answering 502 with an HTML page must surface as a named status, not as
// a JSON parse error that hides it.
async function jsonBody(response) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`HTTP ${response.status} returned a non-JSON body: ${text.slice(0, 120)}`, { cause: err });
  }
}

// The database lifecycle the suites open with: drop a database left
// behind by an interrupted run (the test must be repeatable), then
// create it fresh. Both halves checked — see the module comment. Each
// HTTP call is bounded by the wait budget (a single stalled call must not
// outlive the hook that called it and die as a generic Jest timeout).
async function recreateDatabase(url, name, headers) {
  const dropped = await fetch(`${url}/_api/database/${name}`, {
    method: 'DELETE',
    headers,
    signal: AbortSignal.timeout(WAIT_BUDGET_MS)
  });
  if (!dropped.ok && dropped.status !== 404) {
    throw new Error(
      `dropping a stale ${name} failed (HTTP ${dropped.status}) - remove it by hand on ${url} and re-run this suite.`
    );
  }
  const created = await fetch(`${url}/_api/database`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ name }),
    signal: AbortSignal.timeout(WAIT_BUDGET_MS)
  });
  const body = await jsonBody(created);
  if (body.error) {
    throw new Error(`creating ${name}: ${JSON.stringify(body)}`);
  }
}

// The afterAll drop. A failure here leaves a database behind — caught
// loudly by the next run's checked stale-drop above.
async function dropDatabase(url, name, headers) {
  await fetch(`${url}/_api/database/${name}`, {
    method: 'DELETE',
    headers,
    signal: AbortSignal.timeout(WAIT_BUDGET_MS)
  });
}

// The arangojs 8 connection config: auth lives in the `auth` option (the
// legacy top-level username/password keys are ignored by arangojs 8).
// No user: the config stays anonymous.
function databaseConfig(url, databaseName, user, password) {
  const config = { url, databaseName };
  if (user) {
    config.auth = { username: user, password };
  }
  return config;
}

/**
 * The suite's whole lifecycle in one call. Answers {skip: true} when the
 * env is unset (the caller does `if (...) return;`), else the db handle and
 * the teardown that drops the database and closes the driver.
 */
async function openArango(databaseName) {
  const url = process.env.ARANGO_TEST_URL;
  if (!url) return { skip: true };
  const user = process.env.ARANGO_TEST_USER || '';
  const password = process.env.ARANGO_TEST_PASSWORD || '';
  const headers = authHeader(user, password);
  await waitForServer(url, headers);
  await recreateDatabase(url, databaseName, headers);
  const { Database } = require('arangojs');
  const db = new Database(databaseConfig(url, databaseName, user, password));
  return {
    skip: false,
    db,
    async close() {
      await db.close();
      await dropDatabase(url, databaseName, headers);
    }
  };
}

module.exports = {
  WAIT_BUDGET_MS,
  HOOK_TIMEOUT_MS,
  authHeader,
  waitForServer,
  recreateDatabase,
  dropDatabase,
  databaseConfig,
  openArango
};
