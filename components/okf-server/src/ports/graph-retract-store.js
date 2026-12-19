'use strict';

// The graph-retract-store port (MR 4c of the hexagonal carry-over, #2711) —
// the storage capability the retract domain names: the registry doc read,
// the named-graph listing (the orphan sweep), the cascade drop, the
// orphaned-collection drops, and the four repo-scoped REMOVEs (meta rows,
// dangling files docs, version manifests, the bundle manifest). No driver
// vocabulary (routes, gharial paths, aql templates, cursors) crosses this
// boundary. Absence is a RETURNED null / a tolerated no-op, never a thrown
// arango 404 — the adapter classifies absence shapes and rethrows
// everything else untouched (transient errors surface, never masked).
//
// Every AQL text and route shape moved VERBATIM from
// services/graph-retract-service.js (a "cleaned up" query is a behavior
// change — the 2026-11-22 orphan-sweep lesson is the fragile one).

/**
 * The registry doc (okf_repositories) for repoId — null when absent.
 */
// fetchRepoDoc(repoId)

/**
 * The named graphs the database knows (the same route the teardown drops
 * through). Items are the driver's shapes ({name} or string).
 * @returns {Promise<Array<{name: string} | string>>}
 */
// listGraphs()

/**
 * Drop the named graph WITH its member collections (dropCollections=true).
 * Tolerates absence (idempotent); returns whether the definition existed.
 */
// dropGraphCascade(graphName)

/**
 * Drop a (possibly orphaned) member collection by name. Tolerates absence.
 */
// dropCollection(name)

/** Step 3 — remove the repo's okf_concepts_meta rows. @returns {Promise<number>} count */
// removeMetaByRepo(repoId)

/** Step 4 — remove the repo's dangling files docs. @returns {Promise<number>} count */
// removeFilesByRepo(repoId)

/** Step 5 — remove the repo's version manifests (Story 2.9.7). @returns {Promise<number>} count */
// removeVersionsByRepo(repoId)

/** Step 6 — remove the repo's bundle manifest doc (_key = repo_id). @returns {Promise<number>} count */
// removeBundleManifestByKey(repoId)

<<<<<<< HEAD
// #2903 — the port-member convention: ONE home (this file) for the member list
// assertPort checks; the domain and the adapter both import it.
const PORT_MEMBERS = [
  'fetchRepoDoc',
  'listGraphs',
  'dropGraphCascade',
  'dropCollection',
  'removeMetaByRepo',
  'removeFilesByRepo',
  'removeVersionsByRepo',
  'removeBundleManifestByKey'
];

module.exports = { PORT_MEMBERS };
=======
module.exports = {};
>>>>>>> origin/main
