'use strict';

// The retrieval-config-store port (MR 4e of the hexagonal carry-over,
// #2711) — the storage capability the governance domain names: the config
// doc read (okf_system_config/_key 'retrieval' — the key is the DOMAIN's,
// the collection is the adapter's vocabulary), the first-ever save, the
// _rev-preconditioned update, and the serving projection. No cursors, no
// aql fragments and no driver error shapes cross this boundary.
//
// ERROR CONVENTION (the repository-store string convention): the adapter
// CLASSIFIES the driver's shapes — absence (isArangoNotFound) becomes a
// RETURNED null, and an optimistic-concurrency conflict (errorNum 1200 /
// HTTP 409) becomes a THROWN Error with code 'STORE_CONFLICT'. The domain's
// retry-once loop keys on that code; transient errors rethrow untouched.
//
// The query texts moved VERBATIM from services/retrieval-config-service.js.

/**
 * The stored config doc — null when absent (the DESIGNED default path:
 * env defaults; a genuine storage failure surfaces).
 */
// fetchConfigDoc(key)

/** First-ever PUT: save the composed doc under the given key. */
// saveConfigDoc(key, doc)

/**
 * The _rev-preconditioned update ({ignoreRevs: false}). Throws
 * code 'STORE_CONFLICT' on a lost race — the domain retries once.
 */
// updateConfigDoc(key, next, rev)

/**
 * The serving projection — lifecycle truth (publish + ingested_at + not
 * tombstoned), sorted by name. PROJECTION CONTRACT: the KEEP must carry
 * lifecycle_state + ingested_at — workingGraphName branches on them (the
 * module header's code-review fix 2026-09-20: once they were stripped,
 * production resolved every repo to the not-yet-built v{N+1} draft name).
 * @returns {Promise<Array>}
 */
// fetchServingRows()

<<<<<<< HEAD
// #2903 — the port-member convention: ONE home (this file) for the member list
// assertPort checks; the domain and the adapter both import it.
const PORT_MEMBERS = ['fetchConfigDoc', 'saveConfigDoc', 'updateConfigDoc', 'fetchServingRows'];

module.exports = { PORT_MEMBERS };
=======
module.exports = {};
>>>>>>> origin/main
