'use strict';

const { PORT_MEMBERS } = require('../../ports/ingest-store');
const { assertPort } = require('../../domain/port-check');

// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The ArangoDB ingest-store adapter (MR 4m of the hexagonal carry-over,
// #2711) — the queries moved VERBATIM from services/ingest-service.js.
// `aql` and `getDb` are INJECTED (no arangojs import in src): the delete
// cascade and the wipe use aql TEMPLATE TAGS with interpolated collection
// handles, exactly the legacy shape. Every op answers a plain value and
// THROWS on a real fault — the domain owns the failure vocabulary.

const { isArangoCollectionNotFound } = require('./absence');

function createIngestStore({ getDb, aql }) {
  // arangojs 8 reports AQL write counts at extra.stats.writesExecuted
  // (NOT extra.deleted — the pre-hexagon read was always 0, #2660: the
  // legacy defect travels with the move). A legacy-shape cursor still
  // answers 0 rather than throwing.
  const writesExecuted = (r) => (r && r.extra && r.extra.stats && r.extra.stats.writesExecuted) || 0;
  async function countConceptMeta(repoId) {
    const db = await getDb();
    const rows = await (
      await db.query('FOR m IN okf_concepts_meta FILTER m.repo_id == @rid COLLECT WITH COUNT INTO c RETURN c', {
        rid: repoId
      })
    ).all();
    return rows[0] || 0;
  }

  async function countUnscannedConceptMeta(repoId) {
    const db = await getDb();
    const rows = await (
      await db.query(
        'FOR m IN okf_concepts_meta FILTER m.repo_id == @rid AND (m.pii_state == null OR m.pii_state == "unknown") COLLECT WITH COUNT INTO c RETURN c',
        { rid: repoId }
      )
    ).all();
    return rows[0] || 0;
  }

  async function updateRepoDoc(repoId, patch) {
    const db = await getDb();
    return db.collection('okf_repositories').update(repoId, patch);
  }

  async function mergeConversionRecord(repoId, patch) {
    const db = await getDb();
    await db.query(
      'LET doc = DOCUMENT(okf_repositories, @r) FILTER doc != null ' +
        'UPDATE doc WITH { conversion: MERGE(IS_NULL(doc.conversion) ? {} : doc.conversion, @p) } ' +
        'IN okf_repositories',
      { r: repoId, p: patch }
    );
  }

  async function updateRepoClassification(repoId, classification) {
    const db = await getDb();
    await db.query(
      'LET doc = DOCUMENT(okf_repositories, @r) FILTER doc != null ' +
        'UPDATE doc WITH {classification: @m} IN okf_repositories',
      { r: repoId, m: classification }
    );
  }

  async function updateRepoCuration(repoId, curation) {
    const db = await getDb();
    await db.query(
      'LET doc = DOCUMENT(okf_repositories, @r) FILTER doc != null ' +
        'UPDATE doc WITH { curation: @c } ' +
        'IN okf_repositories',
      { r: repoId, c: curation }
    );
  }

  async function collectRowGraphNames(repoId) {
    const db = await getDb();
    return (
      await db.query(
        'FOR m IN okf_concepts_meta FILTER m.repo_id == @rid AND m.graph_name != null COLLECT g = m.graph_name RETURN g',
        { rid: repoId }
      )
    ).all();
  }

  async function removeRepoConceptRows(repoId) {
    const db = await getDb();
    const meta = db.collection('okf_concepts_meta');
    await db.query(aql`FOR m IN ${meta} FILTER m.repo_id == ${repoId} REMOVE m IN ${meta}`);
  }

  async function truncateGraphCollections(graphNames) {
    const db = await getDb();
    for (const graphName of graphNames) {
      const collections = ['_SOURCE', '_ENTITY', '_HAS_SOURCE', '_LINKS_TO'].map((s) => `${graphName}${s}`);
      for (const collName of collections) {
        try {
          const c = db.collection(collName);
          // Truncate (faster than REMOVE each row; both are fine since the
          // collection will be re-populated by the worker).
          await c.truncate();
        } catch (err) {
          // Only a MISSING collection is expected (a fresh repo has no graph
          // collections yet — the worker re-creates them). Every other fault
          // propagates: a swallow-all here would eat connection refusals and
          // throttles mid-sweep (#2899 — absence-vs-fault, both directions).
          if (!isArangoCollectionNotFound(err)) throw err;
        }
      }
    }
  }

  async function fetchConceptChunkIds(graphName, conceptId) {
    const db = await getDb();
    return (
      await db.query(
        aql`FOR doc IN ${db.collection(graphName + '_SOURCE')}
            FILTER doc.file_id == ${conceptId} OR doc.metadata.file_id == ${conceptId}
            RETURN doc._id`
      )
    ).all();
  }

  async function removeHasSourceEdges(graphName, chunkIds) {
    const db = await getDb();
    const r1 = await db.query(
      aql`FOR edge IN ${db.collection(graphName + '_HAS_SOURCE')}
          FILTER edge._to IN ${chunkIds}
          REMOVE edge IN ${db.collection(graphName + '_HAS_SOURCE')}`
    );
    return writesExecuted(r1);
  }

  async function removeSourceChunks(graphName, chunkIds) {
    const db = await getDb();
    const r2 = await db.query(
      aql`FOR doc IN ${db.collection(graphName + '_SOURCE')}
          FILTER doc._id IN ${chunkIds}
          REMOVE doc IN ${db.collection(graphName + '_SOURCE')}`
    );
    return writesExecuted(r2);
  }

  async function removeLinksToEdges(graphName, vertexId) {
    const db = await getDb();
    const r3 = await db.query(
      aql`FOR edge IN ${db.collection(graphName + '_LINKS_TO')}
          FILTER edge._from == ${vertexId} || edge._to == ${vertexId}
          REMOVE edge IN ${db.collection(graphName + '_LINKS_TO')}`
    );
    return writesExecuted(r3);
  }

  async function removeEntityVertex(graphName, vertexId) {
    const db = await getDb();
    const r4 = await db.query(
      aql`FOR v IN ${db.collection(graphName + '_ENTITY')}
          FILTER v._id == ${vertexId}
          REMOVE v IN ${db.collection(graphName + '_ENTITY')}`
    );
    return writesExecuted(r4);
  }

  async function sweepReverseLinks(repoId, conceptId) {
    const db = await getDb();
    const linkRows = await (
      await db.query(aql`
        FOR m IN ${db.collection('okf_concepts_meta')}
          FILTER m.repo_id == ${repoId}
          FILTER m.concept_id != ${conceptId}
          FILTER m.links != null AND LENGTH(FOR l IN m.links FILTER l.to_concept_id == ${conceptId} RETURN 1) > 0
          UPDATE m WITH {
            links: (FOR l IN m.links FILTER l.to_concept_id != ${conceptId} RETURN l)
          } IN ${db.collection('okf_concepts_meta')}
          RETURN m._key
      `)
    ).all();
    return linkRows.length;
  }

  async function purgeConceptLogRows(repoId, conceptId) {
    const db = await getDb();
    const purgedLogs = await (
      await db.query(aql`
        LET shared = LENGTH(FOR m IN ${db.collection('okf_concepts_meta')}
          FILTER m.repo_id != ${repoId} AND m.concept_id == ${conceptId} RETURN 1)
        FILTER shared == 0
        FOR log IN ${db.collection('ingestion_log')}
          FILTER log.file_id == ${conceptId}
          REMOVE log IN ${db.collection('ingestion_log')}
          RETURN OLD.file_id
      `)
    ).all();
    return purgedLogs.length;
  }

  const store = {
    countConceptMeta,
    countUnscannedConceptMeta,
    updateRepoDoc,
    mergeConversionRecord,
    updateRepoClassification,
    updateRepoCuration,
    collectRowGraphNames,
    removeRepoConceptRows,
    truncateGraphCollections,
    fetchConceptChunkIds,
    removeHasSourceEdges,
    removeSourceChunks,
    removeLinksToEdges,
    removeEntityVertex,
    sweepReverseLinks,
    purgeConceptLogRows
  };
  assertPort(store, 'ingest-store', PORT_MEMBERS);
  return store;
}

module.exports = { createIngestStore };
