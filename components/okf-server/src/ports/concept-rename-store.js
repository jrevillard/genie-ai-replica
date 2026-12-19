'use strict';

// The concept-rename-store port (MR 4b of the hexagonal carry-over, #2711) —
// the storage capability the rename domain names, shaped from ITS need: the
// row fetch + the collision probe (the no-mutation guard), the commit-point
// meta move, and the reference follows (reverse links, SOURCE chunks, the
// ENTITY re-key, the shared-id-guarded ingestion_log). No cursors and no AQL
// fragments cross this boundary; the vertex coordinates the domain passes
// are opaque strings minted from the safeKey scheme
// (graphName + '_ENTITY/c:' + id). Implementations live under src/adapters/
// (the arangodb adapter is the only one today); the domain receives the
// store through createConceptRename(deps) and asserts its shape with
// assertPort at construction.
//
// The AQL text each op carries moved VERBATIM from
// services/concept-rename-service.js (a "cleaned up" query is a behavior
// change — the FIFO-order omission and the shared-id guard are the fragile
// ones). Step numbering below is the #2231 module header's.

/**
 * Step 1 — the renamed row (absence is a RETURNED null, never a thrown 404).
 * @param {string} repoId
 * @param {string} conceptId
 * @returns {Promise<object|null>} the okf_concepts_meta row (with _key)
 */
// fetchRow(repoId, conceptId)

/**
 * Step 1 — the collision probe: 0 = free, >0 = 409 CONCEPT_ID_COLLISION
 * before ANY mutation.
 * @returns {Promise<number>}
 */
// countCollisions(repoId, candidateId)

/**
 * Step 2 — THE META ROW, the commit point. updated_at is deliberately not
 * in the SET (the drain FIFO order key — a rename must not reorder the
 * queue); the adapter enforces that by carrying the legacy SET verbatim.
 * @param {string} key the row's storage key (from fetchRow)
 * @param {string} newId
 * @param {string} newPath
 */
// moveRow(key, newId, newPath)

/**
 * Step 3 — reverse links: other rows' links[] entries naming oldId move to
 * newId (the renamed row's own links[] target OTHER concepts and stay).
 * @returns {Promise<number>} moved-row count
 */
// followReverseLinks(repoId, oldId, newId)

/** Step 4a — SOURCE chunks keyed on the id. @returns {Promise<string[]>} doc _ids */
// findChunkIds(graphName, oldId)

/** Step 4a — rewrite the chunks' file_id (+ metadata.file_id) to newId. */
// moveChunks(graphName, chunkIds, newId)

/** Step 4b — the ENTITY vertex under the old safeKey. @returns {Promise<object[]>} */
// findVertex(graphName, vertexId)

/** Step 4b — re-wire the LINKS_TO edges touching the old vertex. */
// rewireLinksToEdges(graphName, oldVertexId, newVertexId)

/** Step 4b — insert the re-keyed vertex doc (_rev stripped by the domain). */
// insertEntity(graphName, doc)

/** Step 4b — remove the old vertex by its 'c:<id>' safeKey. */
// removeEntity(graphName, vertexKey)

/**
 * Step 5 — ingestion_log rows follow (file_id == concept_id), guarded by
 * the shared-id probe (another repo carrying the same id keeps its log) —
 * the guard lives in the carried AQL.
 * @returns {Promise<number>} moved-row count
 */
// followIngestionLog(repoId, oldId, newId)

<<<<<<< HEAD
// #2903 — the port-member convention: ONE home (this file) for the member list
// assertPort checks; the domain and the adapter both import it.
const PORT_MEMBERS = [
  'fetchRow',
  'countCollisions',
  'moveRow',
  'followReverseLinks',
  'findChunkIds',
  'moveChunks',
  'findVertex',
  'rewireLinksToEdges',
  'insertEntity',
  'removeEntity',
  'followIngestionLog'
];

module.exports = { PORT_MEMBERS };
=======
module.exports = {};
>>>>>>> origin/main
