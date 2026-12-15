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
const { isArangoError } = require('arangojs/error');

/**
 * @param {{getDb: () => Promise<Object>}} deps - resolves the live Arango handle
 * @returns {import('../../ports/naat-profile-store').NaatProfileStore}
 */
// A save raced a concurrent apply and lost the version CAS (the guard in
// the UPDATE below). The service turns it into the 409 the caller already
// understands; the loser's Keycloak mutations converge on the re-push.
class VersionConflictError extends Error {
  constructor() {
    super('muslimPreferences changed under us — version CAS lost');
    this.name = 'VersionConflictError';
    this.versionConflict = true;
  }
}

// The users document does not exist (BFF users are provisioned lazily, at
// the user's first authenticated BFF request — a NAAT-only user never has
// one). Typed so the router answers 404 and the NAAT outbox dead-letters
// instead of retrying forever.
class UserMissingError extends Error {
  constructor(genieSub) {
    super(`no users document for genieSub ${genieSub}`);
    this.name = 'UserMissingError';
    this.missingUser = true;
    this.genieSub = genieSub;
  }
}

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
    // ONE query, ONE guard: the document's current profileVersion must be
    // <= the incoming one, or nothing is written (a read-then-write pair
    // would let two concurrent pushes interleave and the later save would
    // silently drop the earlier writer's tracking — the sect-exclusivity
    // bug). The FILTER feeds UPDATE, so a lost guard simply writes nothing
    // and the empty RETURN signals the conflict. A missing document
    // surfaces as Arango 1202 — typed as UserMissingError (404).
    const cursor = await db
      .query(
        aql`
      LET prior = DOCUMENT('users', ${genieSub})
      FILTER prior == null || prior.muslimPreferences == null || prior.muslimPreferences.profileVersion <= ${state.profileVersion}
      UPDATE ${genieSub} WITH { muslimPreferences: ${state} } IN users
      RETURN NEW.muslimPreferences
    `
      )
      .catch((err) => {
        if (isArangoError(err) && err.errorNum === 1202) throw new UserMissingError(genieSub);
        throw err;
      });
    const rows = await cursor.all();
    if (rows.length === 0) throw new VersionConflictError();
  }

  return { getApplied, saveApplied };
}

module.exports = { createNaatProfileStore, VersionConflictError, UserMissingError };
