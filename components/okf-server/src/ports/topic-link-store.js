/**
 * PORT - topic-link store (MR 4p, #2711; the run-state/lease ops are named
 * operations since the #2901 review).
 *
 * The operations the whole-corpus topic-link authoring pass needs from
 * persistence. The run state and the lease are NAMED OPERATIONS: the AQL
 * text and the collection names are the adapter's, never the domain's. The
 * statements' invariants (the two-slot DOCUMENT bind, the DATE_ vocabulary)
 * are pinned by __tests__/adapters/topic-link-store.test.js.
 *
 * Adapters: see src/adapters/arangodb/topic-link-store.js.
 */

/** The store port members. assertPort() in the domain factory checks this
 * list against whatever the composition root injects. */
const PORT_MEMBERS = [
  'loadConcepts',
  'patchRunState',
  'readRunState',
  'readLease',
  'takeLease',
  'refreshLease',
  'releaseLease'
];
module.exports = { PORT_MEMBERS };

/**
 * @callback loadConcepts
 * Load the authoring surface for a repo: ids, titles, summaries, bodies and
 * the CURRENT links[] (the idempotency + dangling authority).
 * @param {string} repoId
 * @returns {Promise<Array<object>>}
 */

/**
 * Write the run state (topic_links patch) on the repository row.
 * @param {string} repoId
 * @param {object} patch
 * @returns {Promise<void>}
 */

/**
 * The run state the poll reads: { topic_links, heartbeat } or null.
 * @param {string} repoId
 * @returns {Promise<{topic_links: object|null, heartbeat: object|null}|null>}
 */

/**
 * The lease alone - the poll's 60-byte read, never the cursor.
 * @param {string} repoId
 * @returns {Promise<object|null>} the heartbeat, or null
 */

/**
 * Claim the lease. FALSE when it is held, live, by another instance.
 * @param {{repo_id: string, instance: string, hb: object, fresh_ms: number}} args
 * @returns {Promise<boolean>}
 */

/**
 * Refresh OUR lease. FALSE when it is no longer ours.
 * @param {{repo_id: string, instance: string, hb: object}} args
 * @returns {Promise<boolean>}
 */

/**
 * Release OUR lease (best-effort).
 * @param {{repo_id: string, instance: string}} args
 * @returns {Promise<void>}
 */
