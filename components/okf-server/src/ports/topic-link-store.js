/**
 * PORT — topic-link store (MR 4p, #2711).
 *
 * The two operations the whole-corpus topic-link authoring pass needs from
 * persistence. Deliberately MINIMAL: the run-state/lease AQL statements are
 * EXPORTED TEST CONTRACTS of the domain (the suite pins the date function
 * and the two-slot DOCUMENT bind invariants), so they stay domain statics
 * and cross the port as bound statements — the store executes them
 * verbatim (the legacy leaseWrite(aql, binds) shape).
 *
 * Adapters: see src/adapters/arangodb/topic-link-store.js.
 */

/** The store port members. assertPort() in the domain factory checks this
 * list against whatever the composition root injects. */
const PORT_MEMBERS = ['loadConcepts', 'queryRows'];
module.exports = { PORT_MEMBERS };

/**
 * @callback loadConcepts
 * Load the authoring surface for a repo: ids, titles, summaries, bodies and
 * the CURRENT links[] (the idempotency + dangling authority).
 * @param {string} repoId
 * @returns {Promise<Array<object>>}
 */

/**
 * @callback queryRows
 * Execute a bound AQL statement and return every row. The awaited-cursor
 * shape (\`.all()\` on the AWAITED cursor, never on the promise) is owned
 * HERE, once — the legacy live 500 of 2026-11-28 re-typed it per call site.
 * @param {string} aql
 * @param {object} binds
 * @returns {Promise<Array<object>>}
 */

