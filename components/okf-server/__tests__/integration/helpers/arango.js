'use strict';

/**
 * The shared scaffolding of the okf-server real-ArangoDB integration
 * suites - the same model as the BFF's
 * (components/gov-chat-backend/__tests__/integration/helpers/arango.js):
 * wait for the server (a CI service container is RUNNING long before
 * ArangoDB serves), recreate a throwaway database, drop it at the end.
 *
 * The suites SKIP themselves when ARANGO_TEST_URL is unset - a developer
 * without a database is not a failure; the CI job refuses a run where
 * everything skipped (its own numPassedTests check).
 */

const WAIT_BUDGET_MS = 120000;
const HOOK_TIMEOUT_MS = WAIT_BUDGET_MS * 3;

function authHeader(user, password) {
  if (!user) return {};
  return {
    Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`
  };
}

async function waitForServer(url, headers, timeoutMs = WAIT_BUDGET_MS) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${url}/_api/version`, {
        headers,
        signal: AbortSignal.timeout(Math.max(0, deadline - Date.now()))
      });
      if (response.ok) return;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`ArangoDB at ${url} did not answer within ${timeoutMs}ms: ${lastError && lastError.message}`);
}

async function jsonBody(response) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`HTTP ${response.status} returned a non-JSON body: ${text.slice(0, 120)}`, { cause: err });
  }
}

async function recreateDatabase(url, name, headers) {
  const dropped = await fetch(`${url}/_api/database/${name}`, {
    method: 'DELETE',
    headers,
    signal: AbortSignal.timeout(WAIT_BUDGET_MS)
  });
  if (!dropped.ok && dropped.status !== 404) {
    throw new Error(`dropping a stale ${name} failed (HTTP ${dropped.status}) - remove it by hand on ${url}.`);
  }
  const created = await fetch(`${url}/_api/database`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ name }),
    signal: AbortSignal.timeout(WAIT_BUDGET_MS)
  });
  const body = await jsonBody(created);
  if (body.error) throw new Error(`creating ${name}: ${JSON.stringify(body)}`);
}

async function dropDatabase(url, name, headers) {
  await fetch(`${url}/_api/database/${name}`, {
    method: 'DELETE',
    headers,
    signal: AbortSignal.timeout(WAIT_BUDGET_MS)
  });
}

function databaseConfig(url, databaseName, user, password) {
  const config = { url, databaseName };
  if (user) config.auth = { username: user, password };
  return config;
}

/** The suite's whole lifecycle in one call. Answers {skip} when the env is
 * unset (the caller does `if (...) return;`), else the db handle + teardown. */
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
