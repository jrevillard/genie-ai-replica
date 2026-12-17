// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Graph lifecycle — BORN-RIGHT versioned graph naming (David, 2026-08-30:
// "graphs ... must be named according to the OKF repo name and version",
// refined 2026-08-31: "when graphs are created, they are created with the
// correct naming convention" — NO rename hack).
//
// ONE graph name per content version, computed by workingGraphName(repo):
//   being edited  -> `OKF_<name-slug>_v{version+1}`  (the draft the next mint
//                     will publish) — dataprep CREATES the graph under this
//                     name on the repo's FIRST concept ingest, so it is born
//                     right. Registry keeps `graph_name = OKF_{repo_id}` only
//                     as an immutable technical anchor (legacy), never used
//                     for new writes.
//   serving       -> `OKF_<name-slug>_v{version}`    (the live version).
// Transitions that change the content's version identity rename surgically
// (drop FROM definition -> rename 4 collections -> rewrite edge _from/_to ->
// recreate TO definition) and re-point okf_concepts_meta.graph_name:
//   ingest  (promote): usually a NO-OP — the draft graph is already v{N};
//           only a retracted-then-re-ingested repo (v{N+1} draft, content
//           still v{N}) or a legacy OKF_{repo_id} graph needs the move.
//   demote:            v{N} -> v{N+1} (opens the next draft) — NO production
//                      caller today (retract tears the graph down instead).
// The edge-endpoint rewrite exists because a collection rename does NOT touch
// the STORED _from/_to strings inside edge documents — without it every edge
// dangles (live-caught 2026-08-31: single vertex, zero edges in the ArangoDB
// console graph view). It also migrates legacy OKF_{repo_id}-prefixed
// endpoints.
//
// Idempotency (a crash mid-rename must heal on retry, never brick the repo):
//   source exists, target missing -> rename
//   source exists, target exists  -> our own leftover (registry
//                                    ingested_graph_name === target for
//                                    promote; the working name is repo-private
//                                    for demote) -> drop target, rename.
//                                    A FOREIGN target throws GRAPH_NAME_CONFLICT
//                                    (two repos must never share a serving
//                                    name — e.g. duplicate repo names).
//   source missing, target exists -> skip (completes a partial rename)
//   both missing                  -> skip
//
// CONSUMERS (transitions): promoteGraph is called by lifecycle-service
// (ingest) and renameForRepoNameChange by repository-service (repo rename) —
// one owner per transition. Retract does NOT demote: it tears
// the serving graph down via graph-retract-service, so demoteGraph carries no
// production caller today. The editing path keeps using registry.graph_name
// (unchanged, immutable), and the registry's ingested_graph_name is the
// authoritative serving name (shown in the editor, available to any
// serving-side retrieval fan-out).

const dbService = require('../shared-lib/db-connection-service');
const { logger } = require('../shared-lib/logger');
const { isArangoNotFound, isArangoCollectionNotFound } = require('./arango-errors');
const { withSpan } = require('../shared-lib/tracing');
const auditService = require('./audit-service');
// The slug SSOT (#1190) — a leaf module, so the cycle with bundle-export
// (which imports this module's helpers) never re-forms.
const { slugFor } = require('./slug');

const GRAPH_SUFFIXES = ['_SOURCE', '_ENTITY', '_HAS_SOURCE', '_LINKS_TO'];

class GraphLifecycleError extends Error {
  constructor(code, message, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** The versioned serving-graph name for a repo doc (`OKF_<slug>_v<N>`). */
function versionedGraphName(repo) {
  return `OKF_${slugFor(repo && repo.name)}_v${(repo && repo.version) || 1}`;
}

/**
 * THE graph name for a repo's CURRENT content (David, 2026-08-31: "graphs are
 * created with the correct naming convention" — the working graph is BORN
 * `OKF_<slug>_v<N>`, never OKF_{repo_id}):
 *   serving / published content -> `v{version}`     (the live version)
 *   being edited (draft|register|review|approve|retracted) -> `v{version+1}`
 *   (the version the next publish will mint — monotonic, so deterministic).
 * Every graph-name consumer (dataprep payloads, meta rows, edge writer,
 * surgery) derives the name HERE — no site invents `OKF_${repo_id}` any more.
 */
function workingGraphName(repo) {
  const servingLike = !!(repo && (repo.ingested_at || repo.lifecycle_state === 'publish'));
  const n = servingLike ? (repo && repo.version) || 1 : ((repo && repo.version) || 0) + 1;
  return `OKF_${slugFor(repo && repo.name)}_v${n}`;
}

/**
 * The OPEN DRAFT name — always `v{version+1}` regardless of the repo's current
 * serving flags. demoteGraph must use this (not workingGraphName): at demote
 * time the repo doc still carries the serving state, but the rename TARGET is
 * the next draft. Deterministic because the version counter is monotonic —
 * the next publish mints exactly version+1.
 */
function draftGraphName(repo) {
  return `OKF_${slugFor(repo && repo.name)}_v${((repo && repo.version) || 0) + 1}`;
}

function edgeDefinitions(graph) {
  return [
    { collection: `${graph}_HAS_SOURCE`, from: [`${graph}_ENTITY`], to: [`${graph}_SOURCE`] },
    { collection: `${graph}_LINKS_TO`, from: [`${graph}_ENTITY`], to: [`${graph}_ENTITY`] }
  ];
}

// The per-edge endpoint shapes dataprep registers — the rewrite writes these
// CANONICAL endpoints directly (deriving a suffix from the old collection name
// via AQL SLICE is wrong: SLICE is an ARRAY function, null on strings — the
// live-caught mangled-endpoint bug of 2026-08-31).
const EDGE_SHAPES = {
  _HAS_SOURCE: { from: '_ENTITY', to: '_SOURCE' },
  _LINKS_TO: { from: '_ENTITY', to: '_ENTITY' }
};

async function getDb() {
  return dbService.getConnection('default');
}

async function audit(action, repoId, actor, extra = {}) {
  return auditService
    .writeAudit({
      actor: (actor && actor.sub) || 'system',
      actor_name: (actor && actor.name) || null,
      action,
      repo_id: repoId,
      ...extra
    })
    .catch(() => {
      /* best-effort */
    });
}

/**
 * The name the repo's data ACTUALLY lives under — the first candidate whose
 * member collections exist. A transition retry after a mid-rename crash finds
 * the collections at the TARGET name while the registry still names the
 * source; resolving from reality (never from the registry alone) is what
 * makes the retry heal instead of no-op.
 */
async function resolveGraphName(db, candidates) {
  for (const name of candidates) {
    if (!name) continue;
    const col = db.collection(`${name}_SOURCE`);
    if (await col.exists()) return name;
    const ent = db.collection(`${name}_ENTITY`);
    if (await ent.exists()) return name;
  }
  return candidates.find(Boolean); // nothing exists — use the primary candidate
}

/** True when the graph's member collections exist (same test as resolveGraphName). */
async function graphExists(db, name) {
  if (!name) return false;
  if (await db.collection(`${name}_SOURCE`).exists()) return true;
  return db.collection(`${name}_ENTITY`).exists();
}

/**
 * Move the per-repo graph from `fromGraph` to `toGraph`: definition drop ->
 * 4 collection renames -> endpoint rewrite -> definition recreate. Idempotent
 * per the table above; `allowDropTarget` clears a leftover TARGET only when it
 * provably belongs to this repo's own lifecycle (our prior partial rename),
 * never another repo's. The edge-endpoint rewrite runs EVERY pass (also when
 * from==to): it is the step that carries stored `_from`/`_to` strings across
 * a rename and migrates legacy OKF_{repo_id}-prefixed endpoints.
 * @returns {Promise<{renamed: string[], skipped: string[], dropped_target: string[]}>}
 */
async function renameGraph(repo, fromGraph, toGraph, { allowDropTarget = false } = {}) {
  const db = await getDb();
  const renamed = [];
  const skipped = [];
  const droppedTarget = [];

  // BORN AT INGEST ONLY (David, 2026-09-09): does the repo actually HAVE graph
  // content? A rename of a never-ingested (or retracted) repo must NOT spawn
  // an empty shell graph — live: three bare OKF_*_v1 shells leaked from Studio
  // renames, polluting the graph namespace (and the fan-out retriever). The
  // real graph is born at drain time (dataprep ensure-graph) under the
  // CURRENT working name; step 3 recreates the definition only when content
  // actually moved.
  const hadContent = await graphExists(db, fromGraph);

  // Born-right path: a graph already named for its content version needs NO
  // rename — the COMMON promote, because the working graph is created as
  // `OKF_<slug>_v{N}` while the draft is built. The endpoint rewrite below
  // still runs (it is a no-op once endpoints name the current world).
  if (fromGraph !== toGraph) {
    // 1. Drop the FROM definition first (ArangoDB hard rule — members cannot be
    //    manipulated while a definition references them; verified errorNum 1942
    //    in graph-retract-service). dropCollections=false keeps the data.
    try {
      await db.graph(fromGraph).drop({ dropCollections: false });
    } catch (err) {
      if (!isArangoNotFound(err))
        logger.warn('Graph rename: FROM definition drop failed (continuing)', {
          repo_id: repo.repo_id,
          fromGraph,
          error: err.message
        });
    }

    // 2. Rename the 4 member collections.
    for (const suffix of GRAPH_SUFFIXES) {
      const src = db.collection(`${fromGraph}${suffix}`);
      const dst = db.collection(`${toGraph}${suffix}`);
      const srcExists = await src.exists();
      const dstExists = await dst.exists();
      if (srcExists && dstExists) {
        // A leftover target is only OURS when the registry points at it (promote)
        // — or it is the repo-private working name (demote). Otherwise refuse:
        // two repos must never silently share a serving graph name.
        if (!allowDropTarget) {
          throw new GraphLifecycleError(
            'GRAPH_NAME_CONFLICT',
            `graph '${toGraph}${suffix}' already exists and does not belong to this repository's lifecycle — ` +
              'rename one of the colliding repositories and retry',
            409
          );
        }
        await dst.drop();
        droppedTarget.push(`${toGraph}${suffix}`);
      }
      if (srcExists) {
        await src.rename(`${toGraph}${suffix}`);
        renamed.push(`${fromGraph}${suffix} -> ${toGraph}${suffix}`);
      } else if (dstExists) {
        skipped.push(`${toGraph}${suffix}`); // completes a prior partial rename
      }
    }
  }

  // 2b. REWRITE EDGE ENDPOINTS (live-caught 2026-08-31): a collection rename
  //     does NOT touch the STORED _from/_to strings inside edge documents —
  //     after the rename they name collections that no longer exist, so every
  //     edge dangles (the ArangoDB console graph rendered ONE vertex, zero
  //     edges). The endpoints are written CANONICALLY from the fixed edge
  //     shapes above — never derived from the old name (an AQL SLICE on a
  //     string is null). Matches: legacy OKF_{repo_id}-prefixed endpoints
  //     (pre-convention repos), endpoints naming the from-world after a
  //     rename, and the bare graph name without a collection part (the
  //     mangled output of the SLICE bug this rewrite replaced). Idempotent by
  //     VALUE: already-correct endpoints are rewritten to the same string.
  for (const [edgeSuffix, shape] of Object.entries(EDGE_SHAPES)) {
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
        {
          '@edge': `${toGraph}${edgeSuffix}`,
          from: fromGraph,
          legacy: `OKF_${repo.repo_id}`, // pre-born-right repos named their graph OKF_{repo_id}
          bareTo: toGraph, // suffix-less (mangled) endpoints
          toFrom: `${toGraph}${shape.from}`,
          toTo: `${toGraph}${shape.to}`
        }
      );
    } catch (err) {
      // Absence here is EXPECTED — the fresh-graph case this continue was
      // written for: a never-ingested repo's edge collections do not exist
      // yet. The query raises 1203 (collection-level twin), NOT the
      // document-level absence isArangoNotFound covers — missing that
      // spelling threw every settle of a fully-failed first drain (live
      // 2026-11-03: 44 rows reaper-dead-lettered, promote threw, the drain
      // flag stuck true, re-ingest 409'd on the same flag — the repo bricked
      // for recovery). Both absence spellings continue; anything else throws.
      if (isArangoNotFound(err) || isArangoCollectionNotFound(err)) continue;
      logger.error('Graph rename: edge endpoint rewrite failed', {
        repo_id: repo.repo_id,
        edge: `${toGraph}${edgeSuffix}`,
        error: err.message
      });
      throw err;
    }
  }

  // 3. Recreate the TO definition (same edge shapes dataprep registers) —
  //    ONLY when the repo actually has graph content (born at ingest;
  //    never-ingested / retracted repos stay graph-less through a rename).
  if (hadContent && !(await db.graph(toGraph).exists())) {
    // arangojs signature: createGraph(name, edgeDefinitions[], options?).
    await db.createGraph(toGraph, edgeDefinitions(toGraph));
  }

  return { renamed, skipped, dropped_target: droppedTarget };
}

/**
 * GRAPH GC (David, 2026-09-26 — the v2-orphan decision): drop a SUPERSEDED
 * serving graph with its member collections. The settle is the point where a
 * successor graph goes live, so the PREVIOUS version's graph is dead weight
 * from then on (unpublish retains its graph by design; only a live successor
 * makes the predecessor unreachable). Idempotent: an absent graph is already
 * gone (returns dropped=false, never throws). Footgun guard: only OKF_
 * per-repo graphs are droppable here — the free-form default GRAPH can never
 * be reached, same as the retract teardown. The caller decides fatality.
 * @param {string} graphName e.g. 'OKF_demo_v1'
 * @returns {Promise<{dropped: boolean}>} dropped=true when the definition +
 *   member collections were removed now; false when already absent.
 */
async function dropServingGraph(graphName) {
  if (!graphName || !String(graphName).startsWith('OKF_')) {
    throw new GraphLifecycleError('INVALID_GRAPH_NAME', 'refusing to drop a non-OKF graph: ' + graphName, 400);
  }
  const db = await getDb();
  try {
    // Cascade (definition first, dropCollections=true — ArangoDB hard rule:
    // member tables cannot be dropped while a definition references them,
    // errorNum 1942), same invocation as the retract teardown.
    await db.route(`_api/gharial/${encodeURIComponent(graphName)}?dropCollections=true`).delete();
    return { dropped: true };
  } catch (err) {
    if (isArangoNotFound(err)) return { dropped: false };
    throw err;
  }
}

/**
 * Keep okf_concepts_meta.graph_name aligned after a transition — the worker
 * drains rows by the graph_name stamped on them, so a version transition must
 * re-point every row of the repo. (Enqueue is blocked while serving and no
 * drains cross a publish gate, so this never races an in-flight drain.)
 */
async function refreshMetaGraphNames(repoId, graphName) {
  const db = await getDb();
  await db.query(
    'FOR m IN okf_concepts_meta FILTER m.repo_id == @rid AND m.graph_name != @g ' +
      'UPDATE m WITH { graph_name: @g } IN okf_concepts_meta',
    { rid: repoId, g: graphName }
  );
}

/**
 * The graphs the repo's concepts ACTUALLY drained into — DISTINCT
 * okf_concepts_meta.graph_name. The meta rows are the DRAIN AUTHORITY: the
 * worker drains rows stamped with graph_name, so after a version skew (a
 * failed publish consumed a version number — live-caught 2026-09-01) the
 * drained graph (`v1`) is NOT derivable from the registry (`v2`), while the
 * meta rows still name it. Best-effort: a read failure degrades to the
 * registry-derived candidates.
 */
async function drainedGraphNames(db, repoId) {
  try {
    return await (
      await db.query(
        'FOR m IN okf_concepts_meta FILTER m.repo_id == @rid AND m.graph_name != null ' +
          'COLLECT g = m.graph_name RETURN g',
        { rid: repoId }
      )
    ).all();
  } catch (err) {
    logger.warn('Graph lifecycle: meta graph-name read failed (continuing)', { repo_id: repoId, error: err.message });
    return [];
  }
}

/**
 * The ONE transition body behind the three graph moves (DW-444, #1173):
 * open the span, stamp the repo/graph attributes, resolve where the data
 * ACTUALLY lives from `candidates` (drain authority) plus the legacy
 * `OKF_{repo_id}` anchor appended last, then the rename -> meta re-point ->
 * log -> audit tail. `noOpWhenSame` aborts the whole transition (no rename,
 * meta re-point, log or audit) when the resolved source already IS the
 * target — the unchanged-slug no-op. `beforeRename` is a validate-only
 * guard (async, after resolution, before the rename) that refuses the
 * transition by throwing — the fail-closed foreign-target guard.
 * @returns {Promise<string>} toGraph
 */
async function transitionGraph(
  spanName,
  repo,
  toGraph,
  { actor, candidates, allowDropTarget, action, description, logMessage, noOpWhenSame, beforeRename } = {}
) {
  return withSpan(spanName, async (span) => {
    span.setAttribute('okf.repo_id', repo.repo_id);
    span.setAttribute('okf.graph.to', toGraph);
    const db = await getDb();
    const fromGraph = await resolveGraphName(db, [...(await candidates(db)), `OKF_${repo.repo_id}`]);
    if (noOpWhenSame && fromGraph === toGraph) return toGraph; // nothing to move
    if (beforeRename) await beforeRename(db, fromGraph, toGraph);
    // Build the audit copy BEFORE the first write: a malformed option must not
    // leave a half-applied transition (collections renamed, no audit row).
    const auditDescription = description(fromGraph, toGraph);
    const result = await renameGraph(repo, fromGraph, toGraph, { allowDropTarget });
    await refreshMetaGraphNames(repo.repo_id, toGraph);
    span.setAttribute('okf.graph.renamed', result.renamed.length);
    logger.info(logMessage, {
      repo_id: repo.repo_id,
      from: fromGraph,
      to: toGraph,
      renamed: result.renamed.length,
      skipped: result.skipped.length
    });
    await audit(action, repo.repo_id, actor, {
      from: fromGraph,
      to: toGraph,
      description: auditDescription
    });
    return toGraph;
  });
}

/**
 * INGEST side: the content becomes version N — the serving graph MUST be
 * `OKF_<slug>_v<N>`. With born-right naming the working graph is usually
 * ALREADY `v<N>` (renameGraph no-ops); only a draft built at `v<N+1>` (the
 * non-serving working name), a version-skewed drain, or a legacy
 * pre-convention graph needs the transition rename.
 * Called by lifecycle-service BEFORE the serving flags flip — a failed
 * rename leaves the repo un-serving and retryable.
 * @param {object} repo the registry doc (name, version, repo_id, ingested_graph_name?)
 * @returns {Promise<string>} the serving graph name
 */
async function promoteGraph(repo, actor) {
  const toGraph = versionedGraphName(repo);
  return transitionGraph('okf.graph.promote', repo, toGraph, {
    actor,
    // Resolve where the data ACTUALLY lives (a mid-rename crash leaves the
    // collections at the target while the registry still names the source;
    // the meta rows name whatever the drains actually wrote).
    candidates: async (db) => [
      ...(await drainedGraphNames(db, repo.repo_id)),
      repo.ingested_graph_name,
      workingGraphName(repo),
      versionedGraphName(repo)
    ],
    // Our own leftover from a crashed promote is drop-safe; anything else is a
    // foreign graph (e.g. another repo with the same name) — refuse loudly.
    allowDropTarget: (repo.ingested_graph_name || null) === toGraph,
    action: 'repo.graph_promote',
    logMessage: 'OKF graph promoted to versioned serving name',
    description: (from, to) => 'Serving graph name promoted: ' + from + ' -> ' + to
  });
}

/**
 * DRAFT side (the demote arm): serving `v<N>` -> the OPEN DRAFT `v<N+1>` —
 * the repo becomes editable again and every further write (dataprep drains,
 * edges) lands in a graph BORN named for the version it is building. The
 * draft name is repo-private, so a leftover is always our own and drop-safe.
 * NO production caller today — retract tears the serving graph down via
 * graph-retract-service; kept as the demote arm of the shared transitionGraph
 * body (tests cover it).
 * @returns {Promise<string>} the draft graph name
 */
async function demoteGraph(repo, actor) {
  const toGraph = draftGraphName(repo); // the open draft v{version+1}
  return transitionGraph('okf.graph.demote', repo, toGraph, {
    actor,
    // Resolve where the data ACTUALLY lives — a crashed prior demote leaves
    // the collections at this very draft name while the registry still names
    // the served version; the retry must no-op the rename, not fail. The meta
    // rows name whatever the drains actually wrote (drain authority).
    candidates: async (db) => [
      ...(await drainedGraphNames(db, repo.repo_id)),
      repo.ingested_graph_name,
      versionedGraphName(repo),
      toGraph
    ],
    allowDropTarget: true, // the draft name is repo-private — a leftover is always our own
    action: 'repo.graph_demote',
    logMessage: 'OKF graph demoted to the open draft version',
    description: (from, to) => 'Graph demoted to the open draft: ' + from + ' -> ' + to
  });
}

/**
 * REPO RENAME (David, 2026-09-02): the repo's human NAME changed — and the
 * born-right graph name DERIVES from it (`OKF_<slug>_v{N}`). The graph must
 * MOVE with the name (same version numbers, new slug), or the next drain
 * would create a differently-named graph and orphan everything drained so
 * far. Called by repository-service.update AFTER the registry write; resolves
 * the source from the OLD-name candidates + the meta rows (drain authority),
 * so a crashed rename heals on any later rename/retry.
 * @param {object} repo the UPDATED registry doc (new name already written)
 * @param {string} oldName the name the repo had before the update
 * @returns {Promise<string>} the (possibly unchanged) graph name
 */
async function renameForRepoNameChange(repo, oldName, actor) {
  const toGraph = workingGraphName(repo); // derived from the NEW name
  return transitionGraph('okf.graph.repoRename', repo, toGraph, {
    actor,
    candidates: async (db) => [
      workingGraphName({ ...repo, name: oldName }),
      versionedGraphName({ ...repo, name: oldName }),
      ...(await drainedGraphNames(db, repo.repo_id))
    ],
    // A colliding target with BOTH graphs present is refused inside
    // renameGraph (GRAPH_NAME_CONFLICT); our own leftover is impossible for a
    // repo-rename target (a fresh slug).
    allowDropTarget: false,
    noOpWhenSame: true, // slug unchanged — nothing to move
    action: 'repo.graph_rename',
    logMessage: 'OKF graph renamed with its repository',
    description: (from, to) => 'Repository renamed — graph "' + from + '" -> "' + to + '"',
    beforeRename: async (db, fromGraph, targetGraph) => {
      // NO SOURCE GRAPH (pure metadata rename): the target slug must still be
      // FREE — a foreign graph at the new slug would swallow this repo's future
      // drains into the wrong workspace (fail closed, live-caught in tests).
      if (!(await graphExists(db, fromGraph)) && (await graphExists(db, targetGraph))) {
        throw new GraphLifecycleError(
          'GRAPH_NAME_CONFLICT',
          `graph '${targetGraph}' already belongs to another repository — pick a name whose workspace is free`,
          409
        );
      }
    }
  });
}

module.exports = {
  promoteGraph,
  demoteGraph,
  renameForRepoNameChange,
  versionedGraphName,
  workingGraphName,
  draftGraphName,
  graphExists,
  dropServingGraph,
  GraphLifecycleError
};
