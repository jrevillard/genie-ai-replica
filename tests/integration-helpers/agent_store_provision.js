'use strict';

/**
 * Provision the agent store's schema into the throwaway test database with
 * the REAL migrate-tier script's provisioner (#3022): the collections and
 * index literals live in 000-provision-agent-store.js only, so a drift
 * between the CI-provisioned schema and the deployment's passes no green
 * suite.
 *
 * Env: ARANGO_TEST_URL, ARANGO_TEST_USER, ARANGO_TEST_PASSWORD,
 * ARANGO_TEST_DB. Invoked by components/agent-service/tests/integration/
 * arangodb/conftest.py after the shared helper created the database fresh.
 */
const path = require('node:path');
const { createRequire } = require('node:module');

const repoRoot = path.resolve(__dirname, '..', '..');
const backendRequire = createRequire(path.join(repoRoot, 'components', 'gov-chat-backend', 'package.json'));
const migration = require(
  path.join(repoRoot, 'components', 'gov-chat-backend', 'scripts', 'run-store', '000-provision-agent-store.js')
);

async function main() {
  const url = process.env.ARANGO_TEST_URL;
  const database = process.env.ARANGO_TEST_DB;
  if (!url || !database) {
    throw new Error('ARANGO_TEST_URL and ARANGO_TEST_DB are required');
  }
  let Database;
  try {
    ({ Database } = backendRequire('arangojs'));
  } catch (error) {
    throw new Error(
      `cannot load arangojs from components/gov-chat-backend/node_modules (run npm ci there): ${error.message}`
    );
  }
  const user = process.env.ARANGO_TEST_USER || '';
  const password = process.env.ARANGO_TEST_PASSWORD || '';
  const config = { url };
  if (user) {
    config.auth = { username: user, password };
  }
  const systemDb = new Database(config);
  await migration.provisionStoreSchema(systemDb, database);
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exit(1);
});
