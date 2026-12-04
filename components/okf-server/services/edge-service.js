// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Structural concept→concept edge writer (Story 2.9.3, gaps G7/G22 — ADR-021,
// ADR-022 D4, ADR-028). The parser extracts `links: [{ to_concept_id, label }]`
// (parser-service extractLinks); the orchestrator persists them on the meta doc
// at 4b (Story 2.9.3 AC2); this service writes the concept's OUTGOING edges
// into the per-repo graph POST-INDEX (the 2.9.4 worker's hook).
//
// G22 (within-repo): a link target that is NOT a concept of the same repo is
// DROPPED + logged — a cross-repo edge can never be materialized. The graph's
// `_LINKS_TO` is ENTITY→ENTITY, so BOTH the source and every target concept get
// an ENTITY vertex (idempotent upsert) — otherwise the edges would dangle (the
// collections are edge-typed but NOT graph-bound, so ArangoDB enforces no
// referential integrity).
//
// Replace semantics: re-indexing a changed concept replaces its outgoing edges
// (delete-then-insert) — INCLUDING the N→0 case where the last link is removed.
// Unchanged concepts are dedup-skipped by 4e and keep their edges. Deterministic
// keys make the write idempotent. Never throws into the ingest path (the caller
// isolates).

const { createHash } = require('node:crypto');
const { DateTime } = require('luxon');
const dbService = require('../shared-lib/db-connection-service');
const { logger } = require('../shared-lib/logger');
const { isArangoNotFound } = require('./arango-errors');
const { withSpan } = require('../shared-lib/tracing');
const { getMeter } = require('../shared-lib/metrics');
const auditService = require('./audit-service');
const { workingGraphName } = require('./graph-lifecycle-service');

/**
 * The repo's CURRENT graph name (born-right `OKF_<slug>_v<N>`). Edges land in
 * the same graph dataprep drains into — derived from the registry, never
 * invented from repo_id. A missing repo doc falls back to the legacy anchor
 * (pre-convention repos whose graph predates the versioned naming).
 */
async function graphNameForRepo(db, repo_id) {
  let repo = null;
  try {
    repo = await db.collection('okf_repositories').document(repo_id);
  } catch (err) {
    if (!isArangoNotFound(err)) throw err;
  }
  return repo ? workingGraphName(repo) : `OKF_${repo_id}`;
}

const meter = getMeter();
const edgesCounter = meter.createCounter('okf_edges_written_total', {
  description: 'OKF concept->concept edges written'
});
function recordEdges(n) {
  try {
    edgesCounter.add(n || 0, {});
  } catch {
    /* meter no-op when observability off */
  }
}

let _db = null;
async function getDb() {
  if (_db) return _db;
  _db = await dbService.getConnection('default');
  return _db;
}

/** REVIEW FIX (P1, 2026-08-17): canonical concept_id — a `concepts/` prefix is
 * a LEGACY artifact (pre-2026-08-30 subdirectory bundles; the writers have
 * produced bare ids since). Kept as the cheap strip on LINK TARGETS read out
 * of stored meta docs — old bundles' persisted links may still carry it —
 * but NOT as a query shape: the stored-id dual-form query arms were removed
 * (#1667, measured 0 prefixed rows in 9,515); a legacy prefixed ROW is the
 * operator migration's job — that one-shot migration ran when #1667 landed
 * (the script lives in git history). */
function normalizeConceptId(id) {
  const s = String(id || '');
  return s.replace(/^concepts\//, '');
}

/** ArangoDB-safe deterministic key: `/` is illegal in _key, so we hash. */
function safeKey(prefix, value) {
  return `${prefix}_${createHash('sha256').update(String(value)).digest('hex').slice(0, 24)}`;
}

/**
 * Persist a bundle's AUTHOR-STATED links (the parser's structural links —
 * markdown-body hyperlinks targeting `*.md`, FR-7 — persisted per concept on
 * the meta doc's `links` array) as additional _LINKS_TO edges with
 * source='author'. Idempotent: same _key, fresh payload (overwrite). Runs at
 * bundle-settle alongside writeManifest — the manifest links and the graph
 * edges carry the same author-stated structure; tier-3 graph-walk reads them
 * transparently.
 * @param {string} repo_id
 * @returns {Promise<{repo_id, written: number, skipped: number}>}
 */
async function writeRepoAuthorLinks(repo_id) {
  return withSpan('okf.edges.authorLinks', async (span) => {
    span.setAttribute('okf.repo_id', repo_id);
    const db = await getDb();
    const graph = await graphNameForRepo(db, repo_id);
    const edgeCol = db.collection(`${graph}_LINKS_TO`);
    const entityCol = db.collection(`${graph}_ENTITY`);
    const rows = await (
      await db.query(
        'FOR m IN okf_concepts_meta FILTER m.repo_id == @rid AND IS_ARRAY(m.links) RETURN KEEP(m, ["concept_id", "links", "bundle_version"])',
        { rid: repo_id }
      )
    ).all();
    // The repo's concept-id set — the within-repo boundary (G22, mirrors
    // writeRepoConceptEdges): an author link to a concept NOT in this repo is
    // dropped, never materialized as a dangling cross-repo edge.
    const conceptIds = new Set(
      (
        await (
          await db.query('FOR m IN okf_concepts_meta FILTER m.repo_id == @rid RETURN m.concept_id', { rid: repo_id })
        ).all()
      ).map(normalizeConceptId)
    );
    // INTEGRITY (live-caught in the v11 graph audit): the _LINKS_TO edges are
    // NOT graph-bound, so ArangoDB enforces NO referential integrity — BOTH
    // endpoints must exist as ENTITY vertices or the edge dangles (all 12 of
    // the first run's author edges pointed at hash keys that matched no
    // vertex: a different key scheme than ensureEntity's). Keys MUST use the
    // SAME safeKey('c', concept_id) scheme, and BOTH vertices are ensured
    // (partial-merge upsert — an existing vertex keeps its fields).
    const ensureVertex = (conceptId) =>
      entityCol
        .save(
          {
            _key: safeKey('c', conceptId),
            concept_id: conceptId,
            repo_id
          },
          { overwriteMode: 'update' }
        )
        .catch(() => {
          /* vertex exists or cannot be ensured — the edge write surfaces it */
        });
    const seen = new Set();
    let written = 0;
    let skipped = 0;
    for (const m of rows) {
      const cid = normalizeConceptId(m.concept_id);
      const links = Array.isArray(m.links) ? m.links : [];
      for (const l of links) {
        if (!l || !l.to_concept_id) continue;
        const target = normalizeConceptId(l.to_concept_id);
        if (target === cid || !conceptIds.has(target)) {
          skipped++; // self-loop or cross-repo/missing target (G22)
          continue;
        }
        const key = `${cid}->${target}`;
        if (seen.has(key)) continue;
        seen.add(key);
        try {
          await ensureVertex(cid);
          await ensureVertex(target);
          await edgeCol.save(
            {
              // Deterministic edge key (same scheme family as writeRepoConceptEdges).
              _key: safeKey('e', `${cid}->${target}->author`),
              _from: `${graph}_ENTITY/${safeKey('c', cid)}`,
              _to: `${graph}_ENTITY/${safeKey('c', target)}`,
              from_concept_id: cid,
              to_concept_id: target,
              repo_id,
              weight: typeof l.weight === 'number' ? l.weight : 1.0,
              source: 'author',
              bundle_version: typeof m.bundle_version === 'number' ? m.bundle_version : null,
              created_at: new Date().toISOString()
            },
            { overwrite: true }
          );
          written++;
        } catch {
          skipped++;
        }
      }
    }
    span.setAttribute('okf.edges.written', written);
    span.setAttribute('okf.edges.skipped', skipped);
    logger.info(`Repo author-links written (${written} new, ${skipped} skipped)`, { repo_id, graph });
    return { repo_id, written, skipped };
  });
}

/**
 * Write (or replace) ONE concept's outgoing edges into its per-repo graph.
 * @param {string} repo_id
 * @param {string} concept_id
 * @param {object} [ctx] { file_id?, bundle_version? }
 * @returns {Promise<{repo_id, concept_id, written: number, dropped: string[]}>}
 */
async function writeRepoConceptEdges(repo_id, concept_id, ctx = {}) {
  return withSpan('okf.edges.write', async (span) => {
    span.setAttribute('okf.repo_id', repo_id);
    span.setAttribute('okf.concept_id', concept_id);
    const db = await getDb();
    const graph = await graphNameForRepo(db, repo_id);
    const entityCol = db.collection(`${graph}_ENTITY`);
    const edgeCol = db.collection(`${graph}_LINKS_TO`);
    const dropped = [];
    const cid = normalizeConceptId(concept_id);

    // 1. The concept's persisted links (from the 4b meta doc). ONE form:
    // #1667 measured the live corpus (9,515 rows, zero prefixed; the
    // 2026-08-30 zip-intake basename rule killed the prefix at the source),
    // so the read is the normalized id alone — a legacy prefixed row is the
    // operator migration's job (that one-shot migration ran with #1667; the
    // script lives in git history), not a query arm every reader must remember.
    let meta;
    try {
      const rows = await (
        await db.query(
          'FOR m IN okf_concepts_meta FILTER m.repo_id == @repo_id AND m.concept_id == @cid LIMIT 1 ' +
            'RETURN KEEP(m, ["concept_id", "title", "labels", "links", "bundle_version", "is_index"])',
          { repo_id, cid }
        )
      ).all();
      meta = rows[0] || null;
    } catch (err) {
      logger.warn('Edge write: meta read failed', { repo_id, concept_id: cid, error: err.message });
      return { repo_id, concept_id: cid, written: 0, dropped };
    }
    const links = Array.isArray(meta && meta.links) ? meta.links.filter((l) => l && l.to_concept_id) : [];

    // 2. The repo's concept-id set — the within-repo boundary (G22). PROBED on
    // the (repo_id, concept_id) unique index, for the link targets ONLY: the
    // whole-set read made an N-concept drain pay N x N row reads.
    // One query for all the targets — a nested FOR over the candidate list,
    // each candidate a seek on the unique index. Measured on this collection
    // (ArangoDB 3.12.4, production index set): past ~200 candidates the
    // planner switches an equivalent IN-list filter to the single-attribute
    // repo_id index and pays one full-document lookup per repo row, while the
    // per-candidate seek stays covering at every size measured. Row reads
    // scale with the links and the round trips stay at one per concept.
    // ONE candidate per target (#1667): the doubled bare+prefixed list
    // defended a stored form the writers stopped producing on 2026-08-30
    // (zip intake basenames) and the live corpus no longer carries; a
    // legacy prefixed ROW is the operator migration's job.
    const targetIds = [...new Set(links.map((l) => normalizeConceptId(l.to_concept_id)))];
    let repoConceptIds = new Set();
    try {
      if (targetIds.length > 0) {
        const rows = await (
          await db.query(
            'FOR c IN @candidates FOR m IN okf_concepts_meta FILTER m.repo_id == @repo_id AND m.concept_id == c RETURN m.concept_id',
            { repo_id, candidates: targetIds }
          )
        ).all();
        // RETURN m.concept_id yields the stored (bare) strings.
        repoConceptIds = new Set(rows.map(normalizeConceptId));
      }
    } catch (err) {
      logger.warn('Edge write: repo concept-set read failed — dropping all links', {
        repo_id,
        concept_id: cid,
        error: err.message
      });
      return { repo_id, concept_id: cid, written: 0, dropped: links.map((l) => l.to_concept_id) };
    }

    const sourceEntity = `${graph}_ENTITY/${safeKey('c', cid)}`;

    // 3. Replace: remove this concept's existing outgoing PARSER edges (by key).
    // Runs for EVERY transition — including N→0 (REVIEW FIX P2: the old code
    // skipped cleanup when the new link set was empty, leaking stale edges).
    // Review P11: the filter now excludes source='author' edges — the settle
    // path's writeRepoAuthorLinks owns those; a re-index must not delete the
    // bundle's author-stated structure (they are re-written at the NEXT settle,
    // leaving a window where the graph silently loses author edges).
    try {
      const existing = await (
        await db.query(
          'FOR e IN `' + graph + "_LINKS_TO` FILTER e._from == @src AND e.source != 'author' RETURN e._key",
          { src: sourceEntity }
        )
      ).all();
      for (const key of existing) {
        await edgeCol.remove(key).catch(() => {});
      }
    } catch (err) {
      logger.warn('Edge write: outgoing-edge cleanup failed', { repo_id, concept_id: cid, error: err.message });
    }

    // 4. Ensure BOTH the source and every valid target ENTITY vertex exist
    // (REVIEW FIX P3: the old code only ensured the source — a link to a
    // not-yet-drained / failed concept dangled on a missing `_to`).
    const ensureEntity = (id, title, labels, bundleVersion, isIndex) =>
      entityCol
        .save(
          {
            _key: safeKey('c', normalizeConceptId(id)),
            concept_id: normalizeConceptId(id),
            repo_id,
            // Minimal target upserts pass null title/labels — OMIT them there
            // so the merge never nulls the concept's own full write.
            ...(title != null ? { title } : {}),
            ...(labels != null ? { labels } : {}),
            bundle_version: bundleVersion ?? ctx.bundle_version ?? null,
            // Story 4.8-amend (2026-08-19): the bundle ROOT (index.md, type: index)
            // is persisted on its ENTITY vertex so graph-native traversal has a seed
            // without a meta join. Only set for the concept's OWN write (target
            // upserts below are minimal and are corrected when that concept drains).
            ...(isIndex === true ? { is_index: true } : {})
          },
          // PARTIAL-MERGE upsert (live-caught 2026-08-23): {overwrite: true}
          // REPLACES the whole doc, so a minimal target upsert from another
          // concept's drain WIPED is_index off the index root. 'update' merges —
          // the vertex is created when absent, existing fields survive.
          { overwriteMode: 'update' }
        )
        .catch((err) =>
          logger.warn('Edge write: ENTITY upsert failed', { repo_id, concept_id: id, error: err.message })
        );
    await ensureEntity(
      cid,
      (meta && meta.title) || null,
      (meta && meta.labels) || [],
      (meta && meta.bundle_version) ?? null,
      (meta && meta.is_index) === true
    );

    // 5. Write edges — dedup by target so a target listed twice is ONE edge and
    // `written`/the counter are accurate (REVIEW FIX P5).
    const seen = new Set();
    let written = 0;
    for (const link of links) {
      const target = normalizeConceptId(link.to_concept_id);
      // #1666: a self-target (a link to the concept's own id) is skipped like
      // writeRepoAuthorLinks skips it — a self-loop in _LINKS_TO is a
      // meaningless edge that pollutes traversal and degree counts. Both
      // writers must agree.
      if (target === cid) {
        dropped.push(link.to_concept_id);
        logger.info('Edge write: self-target dropped', { repo_id, from: cid, to: link.to_concept_id });
        continue;
      }
      if (!repoConceptIds.has(target)) {
        dropped.push(link.to_concept_id);
        logger.info('Edge write: cross-repo/missing target dropped (G22)', {
          repo_id,
          from: cid,
          to: link.to_concept_id
        });
        continue;
      }
      if (seen.has(target)) continue; // duplicate link to the same target
      seen.add(target);
      // Ensure the target ENTITY vertex exists (REVIEW FIX P3) — a link to a
      // not-yet-drained / failed concept must never dangle. Title/labels are
      // filled in by that concept's own write when it drains; this minimal
      // upsert guarantees the vertex.
      await ensureEntity(target, null, null, (meta && meta.bundle_version) ?? null);
      const targetEntity = `${graph}_ENTITY/${safeKey('c', target)}`;
      const edgeKey = safeKey('e', `${cid}->${target}`);
      try {
        // Preserve the original created_at on overwrite (REVIEW FIX P8): read
        // the existing edge first so re-indexing doesn't churn provenance.
        let created_at = DateTime.now().toUTC().toISO();
        try {
          const existingEdge = await edgeCol.document(edgeKey);
          if (existingEdge && existingEdge.created_at) created_at = existingEdge.created_at;
        } catch {
          /* first write */
        }
        await edgeCol.save(
          {
            _key: edgeKey,
            _from: sourceEntity,
            _to: targetEntity,
            label: link.label || '',
            file_id: ctx.file_id || null,
            repo_id,
            bundle_version: (meta && meta.bundle_version) ?? ctx.bundle_version ?? null,
            created_at
          },
          { overwrite: true }
        );
        written += 1;
      } catch (err) {
        logger.warn('Edge write: edge insert failed', { repo_id, concept_id: cid, to: target, error: err.message });
      }
    }

    span.setAttribute('okf.edges.written', written);
    span.setAttribute('okf.edges.dropped', dropped.length);
    recordEdges(written);
    logger.info('OKF concept edges written', { repo_id, concept_id: cid, written, dropped: dropped.length });
    // REVIEW FIX P4: the MELT audit row (AC1).
    auditService
      .writeAudit({
        actor: 'okf-worker',
        action: 'repo.edges_written',
        repo_id,
        source_ip: null,
        edges_written: written
      })
      .catch(() => {
        /* best-effort */
      });
    return { repo_id, concept_id: cid, written, dropped };
  });
}

// W9 (concept tree browse): graphNameForRepo joins the exports — the tree
// index derives the repo's CURRENT graph the same way the edge WRITER does,
// so the reader and the writer can never disagree about which _LINKS_TO
// holds the author edges (never invent OKF_${repo_id}).
module.exports = { writeRepoConceptEdges, writeRepoAuthorLinks, normalizeConceptId, graphNameForRepo };
