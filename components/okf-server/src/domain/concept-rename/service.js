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
 *
 * MR 4b of the hexagonal carry-over (#2711): the orchestration halves of
 * services/concept-rename-service.js over the concept-rename-store port,
 * with every I/O hand (the shared driver, the repository facet, the audit
 * sink, logger, tracing, the slug grammar) arriving by INJECTION. The AQL
 * lives in adapters/arangodb/concept-rename-store.js; the business rules
 * and their issue citations travel verbatim. The legacy module is replaced
 * by the wiring shim at the same path (require paths stable).
 */

const { assertPort } = require('../port-check');
<<<<<<< HEAD
const { PORT_MEMBERS } = require('../../ports/concept-rename-store');
=======
>>>>>>> origin/main

/**
 * The slug grammar the importer applies — the same validation a fresh
 * import would give the new filename. The grammar itself arrives injected
 * (the domain imports nothing beyond the port check).
 */
function deriveConceptId(slugify, newName) {
  const slug = slugify(typeof newName === 'string' ? newName.trim() : '');
  return slug || null;
}

<<<<<<< HEAD
=======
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

>>>>>>> origin/main
function createConceptRename(deps) {
  const { store, repoFacet, audit, logger, withSpan, slugify, workingGraphName } = deps;
  assertPort(store, 'concept-rename-store', PORT_MEMBERS);

  async function renameConcept(repo_id, concept_id, newName, opts = {}) {
    return withSpan('okf.concept.rename', async () => {
      if (!repo_id || !concept_id || !newName) {
        const err = new Error('renameConcept requires repo_id, concept_id and new_name');
        err.code = 'VALIDATION_ERROR';
        err.status = 400;
        throw err;
      }
      const newId = deriveConceptId(slugify, newName);
      if (!newId) {
        const err = new Error('new_name does not slugify to a usable concept id');
        err.code = 'VALIDATION_ERROR';
        err.status = 400;
        throw err;
      }
      if (newId === concept_id) {
        return { ok: true, old_concept_id: concept_id, new_concept_id: newId, noop: true };
      }

      const repo = await repoFacet.getById(repo_id).catch(() => null);
      // The working graph name comes from the graph-lifecycle facility —
      // the ONLY real workingGraphName (repository-service never exported
      // one; the pre-hexagon call was dead since df64e4858 and every
      // rename of an existing repo threw before any mutation. Caught by
      // the MR4b review round, 2026-12-15). The OKF_<repo_id> fallback
      // stays for the null-repo leg (best-effort on a repo doc the
      // catalogue has already forgotten).
      const graphName = (repo && workingGraphName(repo)) || 'OKF_' + repo_id;

      // ── 1. the row + the collision probe ──────────────────────────────
      const row = await store.fetchRow(repo_id, concept_id);
      if (!row) return null; // 404 at the controller

      if ((await store.countCollisions(repo_id, newId)) > 0) {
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
      await store.moveRow(row._key, newId, newPath);

      // ── 3. reverse links follow ───────────────────────────────────────
      try {
        updated.links_rows = await store.followReverseLinks(repo_id, concept_id, newId);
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
        const chunkIds = await store.findChunkIds(graphName, concept_id);
        if (chunkIds.length) {
          await store.moveChunks(graphName, chunkIds, newId);
          updated.chunks = chunkIds.length;
        }
        // ENTITY vertex: safeKey hashes the id — re-key means insert under
        // the new key, re-wire the touching edges, remove the old vertex.
        const oldVertex = graphName + '_ENTITY/c:' + concept_id;
        const newVertex = graphName + '_ENTITY/c:' + newId;
        const vertices = await store.findVertex(graphName, oldVertex);
        if (vertices.length) {
          const v = vertices[0];
          await store.rewireLinksToEdges(graphName, oldVertex, newVertex);
          const doc = Object.assign({}, v, { _key: 'c:' + newId, _id: newVertex });
          delete doc._rev;
          await store.insertEntity(graphName, doc);
          await store.removeEntity(graphName, 'c:' + concept_id);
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
        updated.log_rows = await store.followIngestionLog(repo_id, concept_id, newId);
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
        await audit.writeAudit({
          action: 'concept.rename',
          actor: (opts.actor && opts.actor.sub) || null,
          actor_name: (opts.actor && opts.actor.name) || null,
          repo_id,
          concept_id: newId,
          source_ip: (opts.actor && opts.actor.source_ip) || null,
          description:
            "Renamed concept '" + concept_id + "' to '" + newId + "' (path " + oldPath + ' → ' + newPath + ')',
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

  return { renameConcept, deriveConceptId: (newName) => deriveConceptId(slugify, newName) };
}

module.exports = { createConceptRename, deriveConceptId };
