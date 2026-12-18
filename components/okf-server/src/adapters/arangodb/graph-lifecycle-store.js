'use strict';

// The arangodb graph-lifecycle-store adapter (MR 4h of the hexagonal
// carry-over, #2711). Every query text moved VERBATIM from
// services/graph-lifecycle-service.js — the canonical endpoint rewrite
// (PARSE_IDENTIFIER + CONCAT, binds named from/to/legacy/bareTo/toFrom/toTo),
// the meta refresh UPDATE and the drain-authority COLLECT. Absence via the
// adapter-local twin (./absence.js — the C3 rule; both spellings the legacy
// import carried now travel here).

const { assertPort } = require('../../domain/port-check');
const { isArangoNotFound, isArangoCollectionNotFound } = require('./absence');

// A missing graph definition answers errorNum 1924 (riding HTTP 404) on both
// the graph handle and the gharial route. isArangoNotFound deliberately covers
// only the document-level absence, so the graph spelling is classified here.
const isGraphGone = (err) => isArangoNotFound(err) || !!(err && err.errorNum === 1924);

function createGraphLifecycleStore({ getDb }) {
  const store = {
    async collectionExists(name) {
      const db = await getDb();
      return await db.collection(name).exists();
    },

    async dropGraphDefinition(graph) {
      const db = await getDb();
      try {
        await db.graph(graph).drop({ dropCollections: false });
        return { dropped: true };
      } catch (err) {
        if (isGraphGone(err)) return { dropped: false };
        throw err;
      }
    },

    async renameCollection(fromName, toName) {
      const db = await getDb();
      return await db.collection(fromName).rename(toName);
    },

    async dropCollection(name) {
      const db = await getDb();
      return await db.collection(name).drop();
    },

    async rewriteEdgeEndpoints(binds) {
      const db = await getDb();
      try {
        await db.query(
          'FOR e IN @@edge ' +
            'LET f = PARSE_IDENTIFIER(e._from) ' +
            'LET t = PARSE_IDENTIFIER(e._to) ' +
            'FILTER STARTS_WITH(f.collection, @from) || STARTS_WITH(t.collection, @from) ' +
            '  || STARTS_WITH(f.collection, @legacy) || STARTS_WITH(t.collection, @legacy) ' +
            '  || f.collection == @bareTo || t.collection == @bareTo ' +
            'UPDATE e WITH { ' +
            '  _from: CONCAT(@toFrom, "/", f.key), ' +
            '  _to: CONCAT(@toTo, "/", t.key) ' +
            '} IN @@edge',
          binds
        );
        return { absent: false };
      } catch (err) {
        // Absence here is EXPECTED — the fresh-graph case: a never-ingested
        // repo's edge collections do not exist yet. The query raises 1203
        // (collection-level), NOT the document-level absence isArangoNotFound
        // covers — missing that spelling threw every settle of a fully-failed
        // first drain (live 2026-11-03: 44 rows reaper-dead-lettered, promote
        // threw, the drain flag stuck true, re-ingest 409'd on the same flag —
        // the repo bricked for recovery). Both absence spellings classify;
        // anything else throws (the domain logs + re-raises).
        if (isArangoNotFound(err) || isArangoCollectionNotFound(err)) return { absent: true };
        throw err;
      }
    },

    async createGraph(graph, edgeDefinitions) {
      const db = await getDb();
      // arangojs signature: createGraph(name, edgeDefinitions[], options?).
      return await db.createGraph(graph, edgeDefinitions);
    },

    async graphDefinitionExists(graph) {
      const db = await getDb();
      return await db.graph(graph).exists();
    },

    async dropGraphCascade(graphName) {
      const db = await getDb();
      try {
        // Cascade (definition first, dropCollections=true — ArangoDB hard rule:
        // member tables cannot be dropped while a definition references them,
        // errorNum 1942), same invocation as the retract teardown.
        await db.route('_api/gharial/' + encodeURIComponent(graphName) + '?dropCollections=true').delete();
        return { dropped: true };
      } catch (err) {
        if (isGraphGone(err)) return { dropped: false };
        throw err;
      }
    },

    async drainedGraphNames(repoId) {
      const db = await getDb();
      return await (
        await db.query(
          'FOR m IN okf_concepts_meta FILTER m.repo_id == @rid AND m.graph_name != null ' +
            'COLLECT g = m.graph_name RETURN g',
          { rid: repoId }
        )
      ).all();
    },

    async refreshMetaGraphNames(repoId, graphName) {
      const db = await getDb();
      await db.query(
        'FOR m IN okf_concepts_meta FILTER m.repo_id == @rid AND m.graph_name != @g ' +
          'UPDATE m WITH { graph_name: @g } IN okf_concepts_meta',
        { rid: repoId, g: graphName }
      );
    }
  };
  assertPort(store, 'graph-lifecycle-store', [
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
  ]);
  return store;
}

module.exports = { createGraphLifecycleStore };
