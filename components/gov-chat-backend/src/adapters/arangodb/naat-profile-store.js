'use strict';

// src/adapters/arangodb/naat-profile-store.js — the ArangoDB connector of the
// naat-profile-store port. The last-applied replication state lives on the
// user's own document (users collection), in a dedicated muslimPreferences
// field — NOT the customSettings bag (which retires). Field shape:
//
//   muslimPreferences: {
//     profile: {...},        // the profile as applied, verbatim
//     profileVersion: N,     // the payload version applied
//     appliedGroups: [...],  // groups the reconcile added
//     removedGroups: [...],  // groups the reconcile removed
//     replicationId, iss, appliedAt
//   }
//
// The update is a full-field SET (the reconciler owns ordering; last write
// wins at the payload's profileVersion, guarded upstream by the 409 rule).

const { aql } = require('arangojs');

/**
 * @param {{getDb: () => Promise<Object>}} deps - resolves the live Arango handle
 * @returns {import('../../ports/naat-profile-store').NaatProfileStore}
 */
function createNaatProfileStore({ getDb }) {
  async function getApplied(genieSub) {
    const db = await getDb();
    const cursor = await db.query(aql`
      FOR u IN users
        FILTER u._key == ${genieSub}
        RETURN u.muslimPreferences
    `);
    const rows = await cursor.all();
    return rows[0] && rows[0].profileVersion !== undefined ? rows[0] : null;
  }

  async function saveApplied(genieSub, state) {
    const db = await getDb();
    await db.query(aql`
      UPDATE ${genieSub} WITH { muslimPreferences: ${state} } IN users
    `);
  }

  return { getApplied, saveApplied };
}

module.exports = { createNaatProfileStore };
