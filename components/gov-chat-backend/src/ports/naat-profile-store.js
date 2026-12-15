'use strict';

// src/ports/naat-profile-store.js — the store capability the NAAT profile
// reconciler names: where the last-applied Muslim profile state lives per
// user. The connector decides the physical placement (today: the user's
// document in the users collection, a dedicated muslimPreferences field —
// NOT the customSettings bag, which retires).

/**
 * @typedef {Object} AppliedProfileState
 * @property {Object} profile - the profile as applied (verbatim payload body)
 * @property {number} profileVersion - the version applied
 * @property {string[]} appliedGroups - the Keycloak groups the reconcile added
 * @property {string[]} removedGroups - the Keycloak groups the reconcile removed
 * @property {string} replicationId - the caller's replication id
 * @property {string} iss - the issuer that owns the profile
 * @property {string} appliedAt - ISO timestamp of the apply
 */

/**
 * @typedef {Object} NaatProfileStore
 * @property {(genieSub: string) => Promise<AppliedProfileState|null>} getApplied
 *   The last-applied state for the user, or null when nothing was applied yet.
 * @property {(genieSub: string, state: AppliedProfileState) => Promise<void>} saveApplied
 *   Overwrite the last-applied state (versioned; the reconciler owns ordering).
 */

module.exports = {};
