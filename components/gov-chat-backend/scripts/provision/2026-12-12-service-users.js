'use strict';

/**
 * 2026-12-12-service-users.js (#2457, ADR agentic-018 T15): the per-service
 * ArangoDB users and their grants.
 *
 * The deployment used to hand every corpus consumer the root credential.
 * This entry gives each owner its own user: the database-level row, then -
 * for an owner whose schema this tier creates - its DDL, then the serving
 * grants, and a corrective sweep of everything else the user holds.
 *
 * The wanted set is computed from provision/manifest.json alone, so the
 * suite can pin it without a database, and the sweep's floor is the
 * manifest, never a partially-applied run.
 */

const fs = require('fs');
const path = require('path');

const { ensureUser, setGrants } = require('./lib');

const MANIFEST_PATH = path.join(__dirname, 'manifest.json');

function readManifest(manifestPath = MANIFEST_PATH) {
  return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
}

/** The corpus database's real name: the deployment's ARANGO_DB, never a
 * literal - the manifest names it by the key 'corpus'. */
function corpusDatabase(env = process.env) {
  return env.ARANGO_DB || 'genie-ai';
}

/**
 * Every grant one run wants, flattened: [{user, database, collection|null,
 * grant}]. The database row first (databaseGrant, else 'ro'), then one row
 * per collection the owner names. An owner whose databaseGrant is 'rw'
 * keeps it: its DDL needs database-level rw (measured on ArangoDB 3.12:
 * collection-level rw never allows create/rename).
 */
function wantedGrants(manifest, database) {
  const rows = [];
  for (const [user, owner] of Object.entries(manifest.users || {})) {
    rows.push({ user, database, collection: null, grant: owner.databaseGrant || 'ro' });
    for (const [collection, grant] of Object.entries(owner.collections || {})) {
      rows.push({ user, database, collection, grant });
    }
  }
  return rows;
}

async function up(db, { manifestPath = MANIFEST_PATH, corpusDb = null } = {}) {
  const manifest = readManifest(manifestPath);
  const database = corpusDatabase();
  const rows = wantedGrants(manifest, database);

  // Passwords first: an owner missing its password fails before any write.
  // EVERY missing key is named in ONE run (#2930): an operator upgrading a
  // deployment whose .env predates the per-service keys must not discover
  // them one failed run at a time — the served services wait on this
  // one-shot, so each failed run is a down deployment.
  const passwords = {};
  const missing = [];
  for (const user of Object.keys(manifest.users || {})) {
    const envName = manifest.users[user].passwordEnv;
    const value = process.env[envName];
    if (!value) {
      missing.push(`${envName} (${user})`);
      continue;
    }
    passwords[user] = value;
  }
  if (missing.length > 0) {
    throw new Error(
      `${missing.length} required ArangoDB password env(s) missing: ${missing.join(', ')}. ` +
        "Each is the named user's password, supplied by the deployment's .env (Compose/Ansible) or Secret (Kubernetes). " +
        'A deployment whose .env predates the per-service keys must add them BEFORE the upgrade: ' +
        'the served services wait on this one-shot (service_completed_successfully) and never start while it fails.'
    );
  }

  const knownUsers = await db.listUsers();
  for (const [user, owner] of Object.entries(manifest.users)) {
    await ensureUser(db, user, passwords[user], knownUsers);
    const serving = rows
      .filter((row) => row.user === user)
      .map(({ database: dbName, collection, grant }) => ({ database: dbName, collection, grant }));
    let ddlFailure = null;
    if (owner.ddl) {
      // The DDL runs while the user holds database-level rw; the serving
      // grants below narrow it back. A failed DDL must STILL narrow - the
      // user would otherwise keep rw until a later successful run.
      await db.setUserAccessLevel(user, { database, grant: 'rw' });
      const modulePath = path.join(__dirname, owner.ddlModule);
      try {
        // The DDL indexes CORPUS collections: it runs on a corpus-scoped
        // connection when the caller supplies one (the CLI does - the same
        // shape run-migrations.js uses). Handing it the _system connection
        // would create every index in _system instead of the corpus.
        await require(modulePath).up(corpusDb || db, database);
      } catch (err) {
        ddlFailure = err;
      }
    }
    const result = await setGrants(db, user, serving);
    console.log(`  ${user}: ${result.applied} grant(s) set, ${result.cleared} cleared`);
    if (ddlFailure) throw ddlFailure;
  }
}

module.exports = { up, wantedGrants, corpusDatabase };

// The CLI entrypoint: the chart hook Job and the compose one-shot run THIS
// file with `node`; the suite's require() stays inert. Same connection shape
// as run-migrations.js (the migrations credential, _system database).
if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '../../../../.env'), quiet: true });
  const { Database } = require('arangojs');

  async function main() {
    const dbUrl = process.env.ARANGO_URL || 'http://127.0.0.1:8529';
    const user = process.env.ARANGO_USER || 'root';
    const password = process.env.ARANGO_PASSWORD;
    if (!password) {
      console.error('[provision] ERROR: ARANGO_PASSWORD is required');
      process.exit(1);
    }
    const systemDb = new Database({ url: dbUrl, auth: { username: user, password } });
    await systemDb.get();
    console.log(`[provision] Connected to ArangoDB at ${dbUrl}`);
    // The corpus connection the DDL runs on (run-migrations.js's shape). The
    // provisioning itself (users, grants) is a _system operation.
    const corpusDb = new Database({ url: dbUrl, databaseName: corpusDatabase(), auth: { username: user, password } });
    await module.exports.up(systemDb, { corpusDb });
    console.log('[provision] Done');
  }

  main()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('[provision] Fatal error:', err.message);
      process.exit(1);
    });
}
