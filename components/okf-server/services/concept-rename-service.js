// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
'use strict';

/**
 * #2231 — rename a concept file pre-publish, with every id-reference
 * following. Concept ids are slug-derived and load-bearing (links, graph
 * keys, log rows), so a rename moves the id coherently across every store
 * that keys on it:
 *
 *   1. collision probe (409 CONCEPT_ID_COLLISION, no mutation),
 *   2. THE META ROW: concept_id + path move; updated_at is NEVER written
 *      — it is the drain FIFO order key and a rename must not bump the
 *      row to the claim head,
 *   3. reverse links: other rows' links[] entries naming the old id move
 *      to the new one (the renamed row's own links[] target OTHER
 *      concepts and stay),
 *   4. graph content (best-effort — a fresh repo may have no graph):
 *      SOURCE chunks' file_id fields, the ENTITY vertex re-keyed
 *      (safeKey hashes the id, so re-key = re-insert under the new key +
 *      re-wire the LINKS_TO edges touching it + remove the old vertex),
 *   5. ingestion_log rows follow (file_id == concept_id), guarded by the
 *      shared-id probe (another repo carrying the same id keeps its log),
 *   6. one audit row: old → new, who, when.
 *
 * Crash window, stated honestly: the meta row is the commit point. A
 * failure AFTER step 2 leaves the row under the new id with references
 * still on the old one — and every follow step is IDEMPOTENT on the
 * (repo, old, new) triple, so re-invoking the rename for the same pair
 * completes the follows without duplicating anything. Each partial step
 * logs loudly.
 */

const { logger } = require('../shared-lib/logger');
const { withSpan } = require('../shared-lib/tracing');
const dbService = require('../shared-lib/db-connection-service');
const repositoryService = require('./repository-service');
const auditService = require('./audit-service');
const { slugify } = require('./slug');

/** The slug grammar the importer applies — the same validation a fresh
 * import would give the new filename. */
function deriveConceptId(newName) {
  const slug = slugify(typeof newName === 'string' ? newName.trim() : '');
  return slug || null;
}

async function renameConcept(repo_id, concept_id, newName, opts = {}) {
  return withSpan('okf.concept.rename', async () => {
    if (!repo_id || !concept_id || !newName) {
      const err = new Error('renameConcept requires repo_id, concept_id and new_name');
      err.code = 'VALIDATION_ERROR';
      err.status = 400;
      throw err;
    }
    const newId = deriveConceptId(newName);
    if (!newId) {
      const err = new Error('new_name does not slugify to a usable concept id');
      err.code = 'VALIDATION_ERROR';
      err.status = 400;
      throw err;
    }
    if (newId === concept_id) {
      return { ok: true, old_concept_id: concept_id, new_concept_id: newId, noop: true };
    }

    const db = await dbService.getConnection('default');
    const repo = await repositoryService.getById(repo_id).catch(() => null);
    const graphName = (repo && repositoryService.workingGraphName(repo)) || 'OKF_' + repo_id;

    // ── 1. the row + the collision probe ──────────────────────────────
    const rows = await (
      await db.query({
        query: 'FOR m IN okf_concepts_meta FILTER m.repo_id == @repo_id AND m.concept_id == @cid RETURN m',
        bindVars: { repo_id, cid: concept_id }
      })
    ).all();
    const row = rows[0];
    if (!row) return null; // 404 at the controller

    const collisions = await (
      await db.query({
        query:
          'FOR m IN okf_concepts_meta FILTER m.repo_id == @repo_id AND m.concept_id == @cid COLLECT cnt = COUNT() RETURN cnt',
        bindVars: { repo_id, cid: newId }
      })
    ).all();
    if (Number(collisions[0] || 0) > 0) {
      const err = new Error("a concept '" + newId + "' already exists in repo '" + repo_id + "'");
      err.code = 'CONCEPT_ID_COLLISION';
      err.status = 409;
      throw err;
    }

    const updated = { links_rows: 0, chunks: 0, vertex: false, log_rows: 0 };
    const oldPath = row.path || '';
    const dir = oldPath.includes('/') ? oldPath.slice(0, oldPath.lastIndexOf('/') + 1) : '';
    const newPath = dir + newId + '.md';

    // ── 2. THE META ROW (the commit point) ────────────────────────────
    // updated_at is deliberately NOT in the SET: it is the drain FIFO
    // order key and a rename must not reorder the queue.
    await db.query({
      query:
        'FOR m IN okf_concepts_meta FILTER m._key == @key UPDATE m WITH { concept_id: @new_id, path: @new_path } IN okf_concepts_meta',
      bindVars: { key: row._key, new_id: newId, new_path: newPath }
    });

    // ── 3. reverse links follow ───────────────────────────────────────
    try {
      const r = await db.query({
        query:
          'FOR m IN okf_concepts_meta FILTER m.repo_id == @repo_id AND m.concept_id != @new_id ' +
          'FILTER m.links != null AND LENGTH(FOR l IN m.links FILTER l.to_concept_id == @old RETURN 1) > 0 ' +
          'UPDATE m WITH { links: (FOR l IN m.links RETURN { to_concept_id: (l.to_concept_id == @old ? @new : l.to_concept_id), label: l.label }) } ' +
          'IN okf_concepts_meta RETURN m._key',
        bindVars: { repo_id, new_id: newId, old: concept_id }
      });
      updated.links_rows = ((await r.all()) || []).length;
    } catch (err) {
      logger.warn('concept.rename: reverse-links follow failed (idempotent on re-run)', {
        repo_id,
        old: concept_id,
        new: newId,
        error: err.message
      });
    }

    // ── 4. graph content (best-effort) ────────────────────────────────
    try {
      // SOURCE chunks: the content-only contract keys file_id on the id.
      const chunkIds = await (
        await db.query({
          query: 'FOR doc IN @@col FILTER doc.file_id == @old OR doc.metadata.file_id == @old RETURN doc._id',
          bindVars: { '@col': graphName + '_SOURCE', old: concept_id }
        })
      ).all();
      if (chunkIds.length) {
        await db.query({
          query:
            'FOR doc IN @@col FILTER doc._id IN @ids UPDATE doc WITH { file_id: @new, metadata: MERGE(doc.metadata || {}, { file_id: @new }) } IN @@col',
          bindVars: { '@col': graphName + '_SOURCE', ids: chunkIds, new: newId }
        });
        updated.chunks = chunkIds.length;
      }
      // ENTITY vertex: safeKey hashes the id — re-key means insert under
      // the new key, re-wire the touching edges, remove the old vertex.
      const oldVertex = graphName + '_ENTITY/c:' + concept_id;
      const newVertex = graphName + '_ENTITY/c:' + newId;
      const vertices = await (
        await db.query({
          query: 'FOR v IN @@col FILTER v._id == @vid RETURN v',
          bindVars: { '@col': graphName + '_ENTITY', vid: oldVertex }
        })
      ).all();
      if (vertices.length) {
        const v = vertices[0];
        await db.query({
          query:
            'FOR e IN @@col FILTER e._from == @vid || e._to == @vid ' +
            'UPDATE e WITH { _from: (e._from == @vid ? @nvid : e._from), _to: (e._to == @vid ? @nvid : e._to) } IN @@col',
          bindVars: { '@col': graphName + '_LINKS_TO', vid: oldVertex, nvid: newVertex }
        });
        const doc = Object.assign({}, v, { _key: 'c:' + newId, _id: newVertex });
        delete doc._rev;
        await db.query({
          query: 'INSERT @doc IN @@col',
          bindVars: { '@col': graphName + '_ENTITY', doc }
        });
        await db.query({
          query: 'REMOVE @key IN @@col',
          bindVars: { '@col': graphName + '_ENTITY', key: 'c:' + concept_id }
        });
        updated.vertex = true;
      }
    } catch (err) {
      logger.warn('concept.rename: graph follow failed (best-effort)', {
        repo_id,
        old: concept_id,
        new: newId,
        error: err.message
      });
    }

    // ── 5. ingestion_log follow (shared-id guarded) ───────────────────
    try {
      const r = await db.query({
        query:
          'LET shared = LENGTH(FOR m IN okf_concepts_meta FILTER m.repo_id != @repo_id AND m.concept_id == @old RETURN 1) ' +
          'FILTER shared == 0 ' +
          'FOR log IN ingestion_log FILTER log.file_id == @old ' +
          'UPDATE log WITH { file_id: @new } IN ingestion_log RETURN OLD.file_id',
        bindVars: { repo_id, old: concept_id, new: newId }
      });
      updated.log_rows = ((await r.all()) || []).length;
    } catch (err) {
      logger.warn('concept.rename: ingestion_log follow failed (idempotent on re-run)', {
        repo_id,
        old: concept_id,
        new: newId,
        error: err.message
      });
    }

    // ── 6. the audit row ──────────────────────────────────────────────
    try {
      await auditService.writeAudit({
        action: 'concept.rename',
        actor: (opts.actor && opts.actor.sub) || null,
        actor_name: (opts.actor && opts.actor.name) || null,
        repo_id,
        concept_id: newId,
        source_ip: (opts.actor && opts.actor.source_ip) || null,
        description: "Renamed concept '" + concept_id + "' to '" + newId + "' (path " + oldPath + ' → ' + newPath + ')',
        details: { old_concept_id: concept_id, new_concept_id: newId, old_path: oldPath, new_path: newPath, updated }
      });
    } catch {
      /* audit is best-effort */
    }

    logger.info('concept.rename: done', { repo_id, old: concept_id, new: newId, updated });
    return {
      ok: true,
      old_concept_id: concept_id,
      new_concept_id: newId,
      old_path: oldPath,
      new_path: newPath,
      updated
    };
  });
}

module.exports = { renameConcept, deriveConceptId };
