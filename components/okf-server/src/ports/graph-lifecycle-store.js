'use strict';

// The graph-lifecycle-store port (MR 4h of the hexagonal carry-over, #2711) —
// the storage capability the graph-lifecycle domain names: the collection
// probes the candidate resolution composes, the graph-definition drop/recreate,
// the 4-suffix rename primitives, the edge-endpoint rewrite (the query that
// carries stored _from/_to strings across a rename), the gharial cascade
// delete, the meta graph-name refresh and the drain-authority read. No AQL
// fragments cross this boundary; the collections are the adapter's.
//
// The query texts moved VERBATIM from services/graph-lifecycle-service.js
// (the through-shim suite routes the arango mock by statement shape).
//
// CLASSIFICATION RULE: the adapter classifies driver shapes and returns a
// small verdict ({dropped}/{absent}); everything else THROWS — the domain
// owns the policy (warn-and-continue, best-effort, or propagate).

/**
 * Does the named collection exist? The resolve/graphExists probe primitive
 * (the SOURCE-then-ENTITY order is the DOMAIN's).
 */
// collectionExists(name)

/**
 * Drop the FROM graph definition (dropCollections=false — the data stays).
 * Absence (the graph is already gone) returns {dropped:false}; a REAL fault
 * THROWS (the domain warns and continues — the legacy contract).
 */
// dropGraphDefinition(graph)

/** Rename one member collection (the 4-suffix loop is the DOMAIN's). Throws. */
// renameCollection(fromName, toName)

/** Drop one member collection (a leftover OUR-own target). Throws. */
// dropCollection(name)

/**
 * The canonical edge-endpoint rewrite — VERBATIM query + binds (the
 * '@edge' bind names the collection, exactly as legacy did). Returns {absent:true} on EITHER absence spelling
 * (document-level isArangoNotFound OR the collection-level 1203 — the fresh/
 * never-ingested repo case, the settle wedge of 2026-11-03); a real fault
 * THROWS (the domain logs and re-raises).
 */
// rewriteEdgeEndpoints(binds)

/** Create the TO graph definition from the domain's edge shapes. Throws. */
// createGraph(graph, edgeDefinitions)

/** Does the graph DEFINITION exist (the recreate precondition)? */
// graphDefinitionExists(graph)

/**
 * The gharial cascade delete (definition + member collections,
 * ?dropCollections=true). Absence reads {dropped:false} (idempotent); a real
 * fault THROWS. The INVALID_GRAPH_NAME guard is the DOMAIN's.
 */
// dropGraphCascade(graphName)

/**
 * The DRAIN AUTHORITY read — DISTINCT okf_concepts_meta.graph_name for the
 * repo. THROWS on failure; the domain degrades to [] best-effort.
 */
// drainedGraphNames(repoId)

/** Re-point every meta row's graph_name after a transition. Throws. */
// refreshMetaGraphNames(repoId, graphName)

<<<<<<< HEAD
// #2903 — the port-member convention: ONE home (this file) for the member list
// assertPort checks; the domain and the adapter both import it.
const PORT_MEMBERS = [
  'collectionExists',
  'dropGraphDefinition',
  'renameCollection',
  'dropCollection',
  'rewriteEdgeEndpoints',
  'createGraph',
  'graphDefinitionExists',
  'dropGraphCascade',
  'drainedGraphNames',
  'refreshMetaGraphNames'
];

module.exports = { PORT_MEMBERS };
=======
module.exports = {};
>>>>>>> origin/main
