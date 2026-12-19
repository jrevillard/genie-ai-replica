'use strict';

// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The ArangoDB concept-meta-store adapter (MR 4o of the hexagonal carry-
// over, #2711) — the queries moved VERBATIM from
// services/concept-meta-service.js. `getDb` (and `aql` for the ONE tagged
// template) are INJECTED per op (the 13-slice convention — no memoized
// connection). findConceptDoc swallows ONLY the canonical not-found
// classifier (src/domain/absence.js); a transient fault surfaces. The
// conditional bind in requeueFailedForReingest is LOAD-BEARING: ArangoDB
// rejects any bind the query does not reference (the live-500 comment the
// domain carries).

const { assertPort } = require('../../domain/port-check');
const { isArangoNotFound } = require('./absence');

function createConceptMetaStore({ getDb, aql }) {
  async function findConceptDoc(repoId, conceptId) {
    try {
      return await (
        await getDb()
      )
        .collection('okf_concepts_meta')
        .firstExample({ repo_id: repoId, concept_id: conceptId });
    } catch (err) {
      if (!isArangoNotFound(err)) throw err; // transient — surface, don't mask
      return null;
    }
  }

  async function updateRow(key, patch) {
    return (await getDb()).collection('okf_concepts_meta').update(key, patch);
  }

  async function saveRow(doc) {
    return (await getDb()).collection('okf_concepts_meta').save(doc);
  }

  async function removeRow(key) {
    return (await getDb()).collection('okf_concepts_meta').remove(key);
  }

  async function getRepoDoc(repoId) {
    return (await getDb()).collection('okf_repositories').document(repoId);
  }

  async function requeueRepoForRedrain(repoId, graphName) {
    const db = await getDb();
    const rows = await (
      await db.query(
        `FOR m IN okf_concepts_meta FILTER m.repo_id == @rid
         UPDATE m WITH {
           index_status: 'parsed',
           graph_name: @gname != null ? @gname : m.graph_name,
           worker_claimed_at: null,
           ingest_attempts: 0,
           reindex_retry: 0,
           last_good_index_at: null,
           last_error: null,
           next_attempt_after: null,
           updated_at: DATE_ISO8601(DATE_NOW())
         } IN okf_concepts_meta
         RETURN NEW.index_status`,
        { rid: repoId, gname: graphName || null }
      )
    ).all();
    return rows.length;
  }

  async function requeueFailedForReingest(repoId, conceptId) {
    const db = await getDb();
    const rows = await (
      await db.query(
        `FOR m IN okf_concepts_meta FILTER m.repo_id == @rid AND m.index_status == 'failed'
         ${conceptId ? 'FILTER m.concept_id == @cid' : ''}
         UPDATE m WITH {
           index_status: 'parsed',
           worker_claimed_at: null,
           ingest_attempts: 0,
           reindex_retry: 0,
           last_good_index_at: null,
           last_error: null,
           next_attempt_after: null,
           updated_at: DATE_ISO8601(DATE_NOW())
         } IN okf_concepts_meta
         RETURN NEW.concept_id`,
        // BIND PARAMS MUST MATCH THE QUERY EXACTLY (the live-500 note the
        // domain carries): passing `cid` unconditionally 500s the repo-wide call.
        conceptId ? { rid: repoId, cid: conceptId } : { rid: repoId }
      )
    ).all();
    return rows;
  }

  async function stampRepoGraphName(repoId, graphName, bundleVersion) {
    const db = await getDb();
    const rows = await (
      await db.query(
        `FOR m IN okf_concepts_meta FILTER m.repo_id == @rid AND (m.graph_name != @gn OR m.bundle_version != @bv)
         UPDATE m WITH { graph_name: @gn, bundle_version: @bv, updated_at: DATE_ISO8601(DATE_NOW()) }
         IN okf_concepts_meta
         RETURN NEW.graph_name`,
        { rid: repoId, gn: graphName, bv: bundleVersion === undefined ? null : bundleVersion }
      )
    ).all();
    return rows.length;
  }

  const SORT = `SORT (m.index_status == 'failed' ? 0 : (m.index_status == 'parsed' ? 1 : 2)), m.title`;
  const KEEP = `RETURN KEEP(m, ["repo_id", "concept_id", "path", "title", "type", "labels", "tags", "summary",
         "is_index", "index_status", "content_hash", "trust_tier", "sources", "chunk_count",
         "lifecycle_status", "pii_state", "pii_hits_summary", "pii_scanned_at",
         "conformance_issues", "created_at", "updated_at",
         "last_error", "last_worker_error", "ingest_attempts"])`;

  async function listConceptsMetaAll(repoId) {
    const db = await getDb();
    return await (
      await db.query(`FOR m IN okf_concepts_meta FILTER m.repo_id == @rid ${SORT} ${KEEP}`, { rid: repoId })
    ).all();
  }

  async function countRepoConcepts(repoId) {
    const db = await getDb();
    return await (
      await db.query('FOR m IN okf_concepts_meta FILTER m.repo_id == @rid COLLECT WITH COUNT INTO n RETURN n', {
        rid: repoId
      })
    ).all();
  }

  async function listConceptsMetaPage(repoId, offset, limit) {
    const db = await getDb();
    return await (
      await db.query(`FOR m IN okf_concepts_meta FILTER m.repo_id == @rid ${SORT} LIMIT @offset, @limit ${KEEP}`, {
        rid: repoId,
        offset,
        limit
      })
    ).all();
  }

  async function ensureTreeIndex(collection, fields) {
    try {
      const col = (await getDb()).collection(collection);
      const existing = await col.indexes();
      if (!existing.some((i) => i.type === 'persistent' && (i.fields || []).join(',') === fields.join(','))) {
        await col.ensureIndex({ type: 'persistent', fields });
      }
      return true;
    } catch (err) {
      // Non-fatal by design (the batched IN-join full scan still serves); the
      // ERROR MESSAGE rides the answer so the domain warn keeps the legacy
      // diagnosability. false-ish answer = NOT cached — the next call retries.
      return err.message;
    }
  }

  async function collectionExists(name) {
    return (await getDb()).collection(name).exists();
  }

  async function conceptTreePage(repoId, offset, limit, edgeName) {
    const db = await getDb();
    const PAGEQ =
      'FOR m IN okf_concepts_meta FILTER m.repo_id == @rid SORT m.title, m.concept_id LIMIT @offset, @limit';
    if (edgeName) {
      return await (
        await db.query(
          `LET ids = (${PAGEQ} RETURN m.concept_id)
           LET grouped = (FOR e IN \`${edgeName}\` FILTER e.source == 'author' AND e.from_concept_id IN ids COLLECT from = e.from_concept_id INTO hits RETURN { from, tos: hits[*].e.to_concept_id })
           ${PAGEQ} LET g = FIRST(FOR x IN grouped FILTER x.from == m.concept_id RETURN x)
           RETURN { concept_id: m.concept_id, title: m.title, is_index: m.is_index, index_status: m.index_status, links: g ? g.tos : [] }`,
          { rid: repoId, offset, limit }
        )
      ).all();
    }
    return await (
      await db.query(
        `${PAGEQ} RETURN { concept_id: m.concept_id, title: m.title, is_index: m.is_index, index_status: m.index_status, links: [] }`,
        {
          rid: repoId,
          offset,
          limit
        }
      )
    ).all();
  }

  async function getConceptMetaFromAnyRepo(conceptId) {
    const db = await getDb();
    return await (
      await db.query(
        'FOR m IN okf_concepts_meta FILTER m.concept_id == @cid LIMIT 2 RETURN KEEP(m, ["repo_id", "concept_id", "bundle_version", "index_status"])',
        {
          cid: conceptId
        }
      )
    ).all();
  }

  async function listReposForConcept(conceptId) {
    const db = await getDb();
    return await (
      await db.query(
        'FOR m IN okf_concepts_meta FILTER m.concept_id == @cid COLLECT repo_id = m.repo_id RETURN repo_id',
        { cid: conceptId }
      )
    ).all();
  }

  async function purgeConceptIngestionLogs(repoId) {
    const db = await getDb();
    return await (
      await db.query(
        'LET mine = (FOR m IN okf_concepts_meta FILTER m.repo_id == @repo_id AND m.concept_id != null RETURN DISTINCT m.concept_id) ' +
          'LET shared = (FOR m IN okf_concepts_meta FILTER m.repo_id != @repo_id AND m.concept_id IN mine RETURN DISTINCT m.concept_id) ' +
          'LET sole = (FOR cid IN mine FILTER cid NOT IN shared RETURN cid) ' +
          'FOR log IN ingestion_log FILTER log.file_id IN sole REMOVE log IN ingestion_log RETURN OLD.file_id',
        { repo_id: repoId }
      )
    ).all();
  }

  async function conceptIdsExist(repoId, conceptIds) {
    const db = await getDb();
    return await (
      await db.query(
        `FOR m IN okf_concepts_meta
         FILTER m.repo_id == @rid AND m.concept_id IN @ids
         RETURN m.concept_id`,
        { rid: repoId, ids: conceptIds }
      )
    ).all();
  }

  async function listOverCeilingCount(repoId, ceiling) {
    const db = await getDb();
    return await (
      await db.query(
        'FOR m IN okf_concepts_meta FILTER m.repo_id == @rid AND m.body != null ' +
          'FILTER LENGTH(m.body) > @ceiling COLLECT WITH COUNT INTO n RETURN n',
        { rid: repoId, ceiling }
      )
    ).all();
  }

  async function listOverCeilingOffenders(repoId, ceiling, limit) {
    const db = await getDb();
    return await (
      await db.query(
        'FOR m IN okf_concepts_meta FILTER m.repo_id == @rid AND m.body != null ' +
          'FILTER LENGTH(m.body) > @ceiling LIMIT @limit ' +
          'RETURN { concept_id: m.concept_id, chars: LENGTH(m.body) }',
        { rid: repoId, ceiling, limit }
      )
    ).all();
  }

  async function countByIndexStatus(repoId, status) {
    const db = await getDb();
    return await (
      await db.query(
        'FOR m IN okf_concepts_meta FILTER m.repo_id == @rid AND m.index_status == @st COLLECT WITH COUNT INTO n RETURN n',
        { rid: repoId, st: status }
      )
    ).all();
  }

  async function repoLinkSummary(repoId) {
    const db = await getDb();
    return await (
      await db.query(
        'LET rows = (FOR m IN okf_concepts_meta FILTER m.repo_id == @rid RETURN LENGTH(m.links || [])) ' +
          'RETURN { concept_count: LENGTH(rows), link_count: SUM(rows) }',
        { rid: repoId }
      )
    ).all();
  }

  async function repoLinkRows(repoId) {
    const db = await getDb();
    return await (
      await db.query(
        'FOR m IN okf_concepts_meta FILTER m.repo_id == @rid SORT m.concept_id RETURN KEEP(m, ["concept_id","links"])',
        { rid: repoId }
      )
    ).all();
  }

  async function metaRowsForManifest(repoId) {
    const db = await getDb();
    return await (
      await db.query(
        'FOR m IN okf_concepts_meta FILTER m.repo_id == @rid RETURN KEEP(m, ["_key","concept_id","title","type","labels","links","is_index","index_status","chunk_count"])',
        { rid: repoId }
      )
    ).all();
  }

  async function repoIdentFields(repoId) {
    const db = await getDb();
    return await (
      await db.query(
        'FOR r IN okf_repositories FILTER r.repo_id == @rid RETURN KEEP(r, ["_key","name","domain","okf_tag","cloned_from","summary_override"])',
        { rid: repoId }
      )
    ).all();
  }

  async function readManifestRow(repoId) {
    const db = await getDb();
    return await (await db.query('FOR d IN okf_bundle_manifest FILTER d._key == @rid RETURN d', { rid: repoId })).all();
  }

  async function updateManifestSummary(repoId, patch) {
    const db = await getDb();
    return db.collection('okf_bundle_manifest').update(repoId, patch, { keepNull: false });
  }

  async function saveManifest(doc) {
    return (await getDb()).collection('okf_bundle_manifest').save(doc, { overwrite: true });
  }

  async function listManifests() {
    const db = await getDb();
    return await (await db.query('FOR d IN okf_bundle_manifest RETURN d')).all();
  }

  async function listRepoMetaRows(repoId) {
    const db = await getDb();
    const col = db.collection('okf_concepts_meta');
    const cursor = await db.query(aql`FOR m IN ${col} FILTER m.repo_id == ${repoId} RETURN m`);
    return cursor.all();
  }

  const port = {
    findConceptDoc,
    updateRow,
    saveRow,
    removeRow,
    getRepoDoc,
    requeueRepoForRedrain,
    requeueFailedForReingest,
    stampRepoGraphName,
    listConceptsMetaAll,
    countRepoConcepts,
    listConceptsMetaPage,
    ensureTreeIndex,
    collectionExists,
    conceptTreePage,
    getConceptMetaFromAnyRepo,
    listReposForConcept,
    purgeConceptIngestionLogs,
    conceptIdsExist,
    listOverCeilingCount,
    listOverCeilingOffenders,
    countByIndexStatus,
    repoLinkSummary,
    repoLinkRows,
    metaRowsForManifest,
    repoIdentFields,
    readManifestRow,
    updateManifestSummary,
    saveManifest,
    listManifests,
    listRepoMetaRows
  };
  assertPort(port, 'concept-meta-store', [
    'findConceptDoc',
    'updateRow',
    'saveRow',
    'removeRow',
    'getRepoDoc',
    'requeueRepoForRedrain',
    'requeueFailedForReingest',
    'stampRepoGraphName',
    'listConceptsMetaAll',
    'countRepoConcepts',
    'listConceptsMetaPage',
    'ensureTreeIndex',
    'collectionExists',
    'conceptTreePage',
    'getConceptMetaFromAnyRepo',
    'listReposForConcept',
    'purgeConceptIngestionLogs',
    'conceptIdsExist',
    'listOverCeilingCount',
    'listOverCeilingOffenders',
    'countByIndexStatus',
    'repoLinkSummary',
    'repoLinkRows',
    'metaRowsForManifest',
    'repoIdentFields',
    'readManifestRow',
    'updateManifestSummary',
    'saveManifest',
    'listManifests',
    'listRepoMetaRows'
  ]);
  return port;
}

module.exports = { createConceptMetaStore };
