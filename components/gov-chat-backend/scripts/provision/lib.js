'use strict';

/**
 * The migrate tier's ArangoDB provisioning helpers (ADR-017 D2, ADR-018 T15).
 *
 * Both one-shots of this tier - the agent run store's and the per-service
 * users' - create a user, grant it, and sweep every grant nobody wants.
 * The sweep is what makes a run corrective as well as idempotent: a stale
 * grant from an older deployment never outlives it.
 */

/**
 * Every access level the user holds, flattened: [{database, collection|null,
 * grant}] - database levels first, then the per-collection levels each
 * database object carries.
 *
 * 'none' entries are NOT held access: ArangoDB lists every database of the
 * server with permission 'none' for a user who holds nothing there, and
 * clearing one would be a spurious API write per database per run.
 */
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

/**
 * Create the user, or refresh an existing one's password and re-activate it.
 * The password is the deployment Secret's value: one Secret, one value, so a
 * rotation lands on the next run. `knownUsers` is the listUsers() read the
 * caller already did (the provisioner loops over every user - one read, not
 * one per user).
 */
async function ensureUser(systemDb, user, password, knownUsers) {
  const users = knownUsers || (await systemDb.listUsers());
  if (users.some((entry) => entry.user === user)) {
    await systemDb.updateUser(user, { passwd: password, active: true });
    console.log(`  User already exists (password refreshed): ${user}`);
  } else {
    await systemDb.createUser(user, password);
    console.log(`  Created user: ${user}`);
  }
}

/**
 * Apply the wanted grants, then clear everything else the user holds.
 * Idempotent AND corrective: shrinking the wanted set revokes on the next
 * run, which is how an owner's grant is narrowed without a manual step.
 * The sweep is SERVER-WIDE, not corpus-scoped: heldGrants lists every
 * database the user can see, so a grant an operator added by hand on
 * another database is revoked too - the provisioner is the ONE source of
 * these users' grants, by design.
 * @returns {Promise<{applied: number, cleared: number}>}
 */
async function setGrants(systemDb, user, wanted) {
  for (const grant of wanted) {
    await systemDb.setUserAccessLevel(user, {
      database: grant.database,
      ...(grant.collection ? { collection: grant.collection } : {}),
      grant: grant.grant
    });
    console.log(`  Granted ${grant.grant}: ${grant.database}${grant.collection ? '/' + grant.collection : ''}`);
  }
  const isWanted = (held) =>
    wanted.some(
      (want) => want.database === held.database && want.collection === held.collection && want.grant === held.grant
    );
  let cleared = 0;
  for (const held of await heldGrants(systemDb, user)) {
    if (isWanted(held)) continue;
    await systemDb.clearUserAccessLevel(user, {
      database: held.database,
      ...(held.collection ? { collection: held.collection } : {})
    });
    console.log(`  Cleared ${held.grant}: ${held.database}${held.collection ? '/' + held.collection : ''}`);
    cleared++;
  }
  return { applied: wanted.length, cleared };
}

module.exports = { ensureUser, heldGrants, setGrants };
