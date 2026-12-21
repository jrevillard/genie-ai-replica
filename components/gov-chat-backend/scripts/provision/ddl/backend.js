'use strict';

/**
 * The BFF's ArangoDB schema (#2457): the two indexes its services used to
 * ensure at boot. The migrate tier is their only creator now - a boot-time
 * ensure needs collection-level DDL rights the serving credential no longer
 * holds (measured on ArangoDB 3.12: a user with database ro + collection rw
 * is refused index creation).
 *
 * The definitions are byte-for-byte the boot code's: ensureIndex-by-name
 * silently keeps a mismatched first definition, so the 002 migration entry,
 * the schema snapshot (arango-schema.json) and this file must carry exactly
 * the same keys.
 */

module.exports = {
  async up(db) {
    // Erasure tombstone lookup. NOT sparse: the optimizer cannot prove a
    // bound equality value is non-null, so a sparse index may be skipped.
    await db.collection('users').ensureIndex({
      type: 'persistent',
      fields: ['erased_key'],
      unique: false,
      name: 'idx_users_erased_key'
    });
    // The provisioned-identity lookup and the uniqueness guarantee behind
    // it (#2679): every tier carries the same definition (002 migration,
    // arango-schema.json, this file). NOT the write's load-bearing means —
    // the provisioning write names its target's _key — but the race a
    // concurrent provision loses must refuse, not silently duplicate.
    await db.collection('users').ensureIndex({
      type: 'persistent',
      fields: ['iss_sub'],
      unique: true,
      sparse: true,
      name: 'idx_users_iss_sub_unique'
    });
    // The sticky lookup (#2434): equality on (sessionId, userId) + timestamp
    // DESC. NOT sparse - the AQL binds `userId || null`.
    await db.collection('queries').ensureIndex({
      type: 'persistent',
      fields: ['sessionId', 'userId', 'timestamp'],
      unique: false,
      sparse: false,
      deduplicate: false,
      name: 'idx_queries_sessionId_userId_timestamp'
    });
  }
};
