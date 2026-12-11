'use strict';

/**
 * 000-provision-agent-store.js
 *
 * The agent run store's provisioning (ADR-017 D2, slice 5): the database,
 * the least-privilege user and the agent's collections, as one versioned
 * idempotent migration of the migrate/ tier. Runs in the _system database
 * as the migrations credential:
 *
 *   1. create the agent database when absent;
 *   2. create (or adopt) the agent user, its password from the deployment's
 *      Secret (AGENT_ARANGO_PASSWORD);
 *   3. grant the two-step credential:
 *      - the agent database: read at database level (access, NO schema
 *        rights - creating collections and indexes requires database-level
 *        rw, which the agent must never hold), read/write on the agent's
 *        own collections (the store's writes);
 *      - the corpus database: read at database level - the interim grant
 *        for the corpus reads the current path still performs
 *        (<GRAPH>_SOURCE, okf_concepts_meta). Named honestly: ArangoDB
 *        grants collection access only inside a database the user can
 *        already read, so this interim grant is corpus-wide. Slice 11
 *        revokes it;
 *   4. sweep every other grant the user holds - idempotent AND corrective,
 *      so a stale grant from an older deployment never outlives this run.
 *
 * The manifest (manifest.json, beside this file) is the ONE source of the
 * database name, the user, the collections and the password variable.
 *
 * Why no grant on the _system database: ArangoDB resolves a collection's
 * access level as the HIGHEST of its specific grant, the database
 * wildcard, the current database's level and the _system database's level
 * (User::collectionAuthLevel) - a single _system grant would hand the user
 * the whole server.
 *
 * Known and accepted for this slice: on a deployment whose corpus database
 * IS _system (the chart's data.arangodb.database default), the interim
 * corpus read above lands on _system and therefore reaches every
 * database - the same corpus-wide interim read the ADR names, at its
 * widest. Slice 11 (#2411) revokes it and tightens D19's check; until
 * then the credential is still far narrower than root (no writes outside
 * the agent's collections, no schema rights anywhere).
 */

const fs = require('fs');
const path = require('path');

const MANIFEST_PATH = path.join(__dirname, 'manifest.json');

function readManifest() {
  return JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
}

/** The wanted grants: [{database, collection|null, grant}]. A null
 * collection is the database-level grant. ARANGO_DB names the corpus
 * database the interim read grant TARGETS - not one this connection
 * reads: the script runs in _system (grants are a _system API), and the
 * chart orders its Job after db-migrations so the corpus exists. */
function wantedGrants(manifest, env) {
  const corpusDatabase = env.ARANGO_DB || 'genie-ai';
  const grants = [
    { database: manifest.database, collection: null, grant: 'ro' },
    ...manifest.agentCollections.map((collection) => ({
      database: manifest.database,
      collection,
      grant: 'rw'
    }))
  ];
  if (corpusDatabase !== manifest.database) {
    grants.push({ database: corpusDatabase, collection: null, grant: 'ro' });
  }
  return grants;
}

/** Every access level the user holds, flattened:
 * [{database, collection|null, grant}] - database levels first, then the
 * per-collection levels each database object carries.
 *
 * 'none' entries are NOT held access: ArangoDB lists every database of the
 * server with permission 'none' for a user who holds nothing there, and
 * clearing one would be a spurious API write per database per run. */
async function heldGrants(systemDb, user) {
  const held = [];
  const databases = await systemDb.getUserDatabases(user, true);
  for (const [database, entry] of Object.entries(databases || {})) {
    const databaseGrant = typeof entry === 'string' ? entry : entry && entry.permission;
    if (databaseGrant && databaseGrant !== 'none') held.push({ database, collection: null, grant: databaseGrant });
    const collections = (entry && entry.collections) || {};
    for (const [collection, collectionGrant] of Object.entries(collections)) {
      held.push({ database, collection, grant: collectionGrant });
    }
  }
  return held;
}

async function ensureDatabase(systemDb, name) {
  const existing = await systemDb.listDatabases();
  if (!existing.includes(name)) {
    await systemDb.createDatabase(name);
    console.log(`  Created database: ${name}`);
  } else {
    console.log(`  Database already exists: ${name}`);
  }
}

async function ensureUser(systemDb, user, password) {
  const users = await systemDb.listUsers();
  if (users.some((entry) => entry.user === user)) {
    await systemDb.updateUser(user, { passwd: password, active: true });
    console.log(`  User already exists (password refreshed): ${user}`);
  } else {
    await systemDb.createUser(user, password);
    console.log(`  Created user: ${user}`);
  }
}

/** The agent's collections and the indexes the memory store demands
 * (components/agent-service/capabilities/adapters/memory.py,
 * require_provisioned): every entry of `collections` is created; the two
 * memory indexes (the TTL index retires expired docs, the compound index
 * keeps the recall and the prune bounded to one user's compartment) are
 * applied ONLY to the entries of `memoryCollections`. The admission
 * lane's slot collection (#2406, ADR-017 D7) carries NO index: claims
 * are _key conditional writes, and a TTL index would delete expired
 * claim docs behind the TTL monitor's timing - the lazy reclaim is the
 * claim's own conditional write instead, deterministic.
 * Idempotent - a collection/index that exists is left alone. The handle
 * is the migrations connection's own view of the agent database
 * (Database.database(name) reuses the connection and its credential), so
 * no second client or credential is spelled here. Deliberate: the handle
 * inherits the MIGRATIONS credential's rights (root on this tier), which is
 * exactly the split the slice establishes - the migrations credential owns
 * schema, the agent user owns data and holds no schema rights. */
async function ensureStoreSchema(systemDb, database, collections, memoryCollections) {
  const storeDb = systemDb.database(database);
  for (const name of collections) {
    const collection = storeDb.collection(name);
    if (!(await collection.exists())) {
      await storeDb.createCollection(name);
      console.log(`  Created collection: ${database}/${name}`);
    }
    if (!memoryCollections.includes(name)) continue;
    const indexes = await collection.indexes();
    if (!indexes.some((index) => index.type === 'ttl' && index.fields && index.fields[0] === 'expires_at')) {
      await collection.ensureIndex({ type: 'ttl', fields: ['expires_at'], expireAfter: 0 });
      console.log(`  Created ttl index: ${database}/${name}(expires_at)`);
    }
    if (!indexes.some((index) => index.type === 'persistent' && index.fields.join() === 'scope.user_id,created_at')) {
      await collection.ensureIndex({ type: 'persistent', fields: ['scope.user_id', 'created_at'] });
      console.log(`  Created persistent index: ${database}/${name}(scope.user_id, created_at)`);
    }
  }
}

module.exports = {
  wantedGrants,
  async up(db) {
    const manifest = readManifest();
    const password = process.env[manifest.passwordEnv];
    if (!password) {
      throw new Error(
        `${manifest.passwordEnv} is required: it is the agent user's password, supplied by the deployment's Secret`
      );
    }

    await ensureDatabase(db, manifest.database);
    await ensureUser(db, manifest.user, password);
    // The schema the agent DEMANDS at assembly (it never creates it):
    // created here, before the grants, so a failure leaves no
    // half-provisioned credential behind.
    if (!Array.isArray(manifest.memoryCollections)) {
      // A manifest copy without the key would silently skip ALL index
      // creation - the drift the manifest's own comment says must fail
      // loudly instead of half-working (the agent's demand then refuses
      // every boot).
      throw new Error(
        'manifest.json is missing "memoryCollections": the array naming which agentCollections carry the memory store\'s indexes is required'
      );
    }
    await ensureStoreSchema(db, manifest.database, manifest.agentCollections, manifest.memoryCollections);

    const wanted = wantedGrants(manifest, process.env);
    for (const grant of wanted) {
      await db.setUserAccessLevel(manifest.user, {
        database: grant.database,
        ...(grant.collection ? { collection: grant.collection } : {}),
        grant: grant.grant
      });
      console.log(`  Granted ${grant.grant}: ${grant.database}${grant.collection ? '/' + grant.collection : ''}`);
    }

    // The sweep: anything held that is not wanted is cleared. Clearing a
    // stale grant is what makes this migration corrective as well as
    // idempotent - and it is the mechanism slice 11 uses: shrinking the
    // wanted set revokes the corpus grant on the next run.
    const isWanted = (held) =>
      wanted.some(
        (want) => want.database === held.database && want.collection === held.collection && want.grant === held.grant
      );
    for (const held of await heldGrants(db, manifest.user)) {
      if (isWanted(held)) continue;
      await db.clearUserAccessLevel(manifest.user, {
        database: held.database,
        ...(held.collection ? { collection: held.collection } : {})
      });
      console.log(`  Cleared ${held.grant}: ${held.database}${held.collection ? '/' + held.collection : ''}`);
    }
  }
};

// The CLI entrypoint: the compose one-shot and the chart hook Job run THIS
// file with `node`, so the module must provision when executed and stay
// inert when required by the suite. Same connection shape as
// run-migrations.js (the migrations credential, _system database).
if (require.main === module) {
  // quiet: the password check below is the one named refusal - dotenv's own
  // banner would ride stderr ahead of it (and a developer's .env must not
  // turn the refusal into a connection attempt).
  require('dotenv').config({ path: path.join(__dirname, '../../../../.env'), quiet: true });
  const { Database } = require('arangojs');

  async function main() {
    const dbUrl = process.env.ARANGO_URL || 'http://127.0.0.1:8529';
    const user = process.env.ARANGO_USER || 'root';
    const password = process.env.ARANGO_PASSWORD;
    if (!password) {
      console.error('[run-store] ERROR: ARANGO_PASSWORD is required');
      process.exit(1);
    }
    const systemDb = new Database({ url: dbUrl, auth: { username: user, password } });
    await systemDb.get();
    console.log(`[run-store] Connected to ArangoDB at ${dbUrl}`);
    await module.exports.up(systemDb);
    console.log('[run-store] Done');
  }

  main()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('[run-store] Fatal error:', err.message);
      process.exit(1);
    });
}
