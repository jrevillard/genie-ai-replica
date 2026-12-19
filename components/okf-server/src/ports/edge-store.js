'use strict';

// The edge-store port (MR 4f of the hexagonal carry-over, #2711) — the
// storage capability the edge-writer domain names: the registry doc read,
// the author-links and meta projections, the within-repo boundary probe,
// the ENTITY partial-merge upserts, the edge saves ({overwrite: true}), the
// stale-parser-key listing and the per-key removes, and the existing-edge
// provenance read. No cursors and no AQL fragments cross this boundary; the
// graph name is the DOMAIN's (it composes OKF_<slug>_v<N> via the injected
// authority, or the OKF_<repo_id> fallback), the collections are the
// adapter's. Absence is a RETURNED null (never a thrown 404).
//
// The query texts and save shapes moved VERBATIM from
// services/edge-service.js (a "cleaned up" query is a behavior change — the
// 2026-11-22 orphan-sweep and the #1667 single-form lessons are the fragile
// ones).

/**
 * The registry doc (okf_repositories) for repoId — null when absent.
 */
// fetchRepoDoc(repoId)

/** The author-links projection (KEEP concept_id/links/bundle_version). */
// fetchAuthorRows(repoId)

/** The repo's whole concept-id list (the author-links boundary set). */
// fetchConceptIds(repoId)

/**
 * The ONE meta row for (repoId, cid) — the #1667 single-form read.
 * @returns {Promise<Array>} the .all() rows (the domain takes [0] || null)
 */
// fetchMetaRow(repoId, cid)

/**
 * The within-repo boundary probe (G22): a nested FOR over the candidate
 * list, each candidate a seek on the unique index — never a whole-set read.
 */
// probeRepoConceptIds(repoId, candidates)

/**
 * The concept's existing outgoing PARSER edge keys (source != 'author' —
 * P11: the settle path owns author edges; a re-index must not delete them).
 */
// fetchParserEdgeKeys(graph, sourceEntity)

/** Remove one stale edge by key. The legacy swallow (removal races) carried. */
// removeEdgeByKey(graph, key)

/** The ENTITY partial-merge upsert ({overwriteMode: 'update'}). Throws. */
// saveEntity(graph, doc)

/** The author-edge save ({overwrite: true}). Throws — the domain counts skips. */
// saveAuthorEdge(graph, doc)

/**
 * The existing edge's provenance read — null when absent (the legacy
 * first-write swallow). P8's feed.
 */
// fetchEdgeCreatedAt(graph, edgeKey)

/** The parser-edge save ({overwrite: true}). Throws — the domain warns. */
// saveEdge(graph, doc)

<<<<<<< HEAD
// #2903 — the port-member convention: ONE home (this file) for the member list
// assertPort checks; the domain and the adapter both import it.
const PORT_MEMBERS = [
  'fetchRepoDoc',
  'fetchAuthorRows',
  'fetchConceptIds',
  'fetchMetaRow',
  'probeRepoConceptIds',
  'fetchParserEdgeKeys',
  'removeEdgeByKey',
  'saveEntity',
  'saveAuthorEdge',
  'fetchEdgeCreatedAt',
  'saveEdge'
];

module.exports = { PORT_MEMBERS };
=======
module.exports = {};
>>>>>>> origin/main
