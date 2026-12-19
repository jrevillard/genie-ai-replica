'use strict';

// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The graph-lifecycle domain (MR 4h of the hexagonal carry-over, #2711 —
// carried verbatim from services/graph-lifecycle-service.js).
//
// THE NAME GRAMMAR (versionedGraphName / workingGraphName / draftGraphName)
// arrives INJECTED — services/slug.js stays the slug SSOT (#1190, the leaf
// that keeps the bundle-export cycle from re-forming) and the shim wires the
// three pure functions; they are the SAME module-scope functions the shim
// exports as statics. GraphLifecycleError and the edge shapes are pure and
// live HERE.
//
// MR 4h: the orchestration over the graph-lifecycle-store port, with every
// I/O hand (the shared driver through the store, the audit sink, logger,
// tracing) arriving by INJECTION — the domain imports nothing beyond the
// port check. The adapter classifies driver shapes into small verdicts
// ({dropped}/{absent}); the policy (warn-and-continue on a FROM-definition
// drop fault, the both-absence-spellings continue on the rewrite, the
// best-effort drain-authority read) is carried HERE verbatim. The legacy
// module is replaced by the wiring shim at the same path (require paths
// stable; graphExists keeps its LEGACY (db, name) signature through the
<<<<<<< HEAD
// shim bridge — workers/ingestWorker.js:963 passes the db handle first).

const { assertPort } = require('../port-check');
const { PORT_MEMBERS } = require('../../ports/graph-lifecycle-store');
=======
// shim bridge — src/host/workers/ingestWorker.js:963 passes the db handle first).

const { assertPort } = require('../port-check');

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
>>>>>>> origin/main

const GRAPH_SUFFIXES = ['_SOURCE', '_ENTITY', '_HAS_SOURCE', '_LINKS_TO'];

class GraphLifecycleError extends Error {
  constructor(code, message, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function edgeDefinitions(graph) {
  return [
    { collection: graph + '_HAS_SOURCE', from: [graph + '_ENTITY'], to: [graph + '_SOURCE'] },
    { collection: graph + '_LINKS_TO', from: [graph + '_ENTITY'], to: [graph + '_ENTITY'] }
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

/**
 * @param {{store: object, logger: object, withSpan: Function, audit: object,
 *   versionedGraphName: Function, workingGraphName: Function,
 *   draftGraphName: Function}} deps — the name grammar injected from the
 *   slug SSOT through the shim (C3: sibling services may not enter src/).
 */
function createGraphLifecycleService(deps) {
  const { store, logger, withSpan, audit: auditService, versionedGraphName, workingGraphName, draftGraphName } = deps;
  assertPort(store, 'graph-lifecycle-store', PORT_MEMBERS);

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
  async function resolveGraphName(candidates) {
    for (const name of candidates) {
      if (!name) continue;
      if (await store.collectionExists(name + '_SOURCE')) return name;
      if (await store.collectionExists(name + '_ENTITY')) return name;
    }
    return candidates.find(Boolean); // nothing exists — use the primary candidate
  }

  /** True when the graph's member collections exist (same test as resolveGraphName). */
  async function graphExists(name) {
    if (!name) return false;
    if (await store.collectionExists(name + '_SOURCE')) return true;
    return store.collectionExists(name + '_ENTITY');
  }

  /**
   * Move the per-repo graph from `fromGraph` to `toGraph`: definition drop ->
   * 4 collection renames -> endpoint rewrite -> definition recreate. Idempotent
   * per the module-header table; `allowDropTarget` clears a leftover TARGET only when it
   * provably belongs to this repo's own lifecycle (our prior partial rename),
   * never another repo's. The edge-endpoint rewrite runs EVERY pass (also when
   * from==to): it is the step that carries stored `_from`/`_to` strings across
   * a rename and migrates legacy OKF_{repo_id}-prefixed endpoints.
   * @returns {Promise<{renamed: string[], skipped: string[], dropped_target: string[]}>}
   */
  async function renameGraph(repo, fromGraph, toGraph, { allowDropTarget = false } = {}) {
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
    const hadContent = await graphExists(fromGraph);

    // Born-right path: a graph already named for its content version needs NO
    // rename — the COMMON promote, because the working graph is created as
    // `OKF_<slug>_v{N}` while the draft is built. The endpoint rewrite below
    // still runs (it is a no-op once endpoints name the current world).
    if (fromGraph !== toGraph) {
      // 1. Drop the FROM definition first (ArangoDB hard rule — members cannot be
      //    manipulated while a definition references them; verified errorNum 1942
      //    in graph-retract-service). dropCollections=false keeps the data.
      try {
        await store.dropGraphDefinition(fromGraph);
      } catch (err) {
        logger.warn('Graph rename: FROM definition drop failed (continuing)', {
          repo_id: repo.repo_id,
          fromGraph,
          error: err.message
        });
      }

      // 2. Rename the 4 member collections.
      for (const suffix of GRAPH_SUFFIXES) {
        const srcName = fromGraph + suffix;
        const dstName = toGraph + suffix;
        const srcExists = await store.collectionExists(srcName);
        const dstExists = await store.collectionExists(dstName);
        if (srcExists && dstExists) {
          // A leftover target is only OURS when the registry points at it (promote)
          // — or it is the repo-private working name (demote). Otherwise refuse:
          // two repos must never silently share a serving graph name.
          if (!allowDropTarget) {
            throw new GraphLifecycleError(
              'GRAPH_NAME_CONFLICT',
              "graph '" +
                dstName +
                "' already exists and does not belong to this repository's lifecycle — " +
                'rename one of the colliding repositories and retry',
              409
            );
          }
          await store.dropCollection(dstName);
          droppedTarget.push(dstName);
        }
        if (srcExists) {
          await store.renameCollection(srcName, dstName);
          renamed.push(srcName + ' -> ' + dstName);
        } else if (dstExists) {
          skipped.push(dstName); // completes a prior partial rename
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
        const verdict = await store.rewriteEdgeEndpoints({
          '@edge': toGraph + edgeSuffix,
          from: fromGraph,
          legacy: 'OKF_' + repo.repo_id, // pre-born-right repos named their graph OKF_{repo_id}
          bareTo: toGraph, // suffix-less (mangled) endpoints
          toFrom: toGraph + shape.from,
          toTo: toGraph + shape.to
        });
        if (verdict && verdict.absent) continue;
      } catch (err) {
        // The rewrite's absence spellings are the adapter's {absent:true}; a
        // real fault is logged and re-raised (the legacy contract).
        logger.error('Graph rename: edge endpoint rewrite failed', {
          repo_id: repo.repo_id,
          edge: toGraph + edgeSuffix,
          error: err.message
        });
        throw err;
      }
    }

    // 3. Recreate the TO definition (same edge shapes dataprep registers) —
    //    ONLY when the repo actually has graph content (born at ingest;
    //    never-ingested / retracted repos stay graph-less through a rename).
    if (hadContent && !(await store.graphDefinitionExists(toGraph))) {
      await store.createGraph(toGraph, edgeDefinitions(toGraph));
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
    return store.dropGraphCascade(graphName);
  }

  /**
   * Keep okf_concepts_meta.graph_name aligned after a transition — the worker
   * drains rows by the graph_name stamped on them, so a version transition must
   * re-point every row of the repo. (Enqueue is blocked while serving and no
   * drains cross a publish gate, so this never races an in-flight drain.)
   */
  async function refreshMetaGraphNames(repoId, graphName) {
    await store.refreshMetaGraphNames(repoId, graphName);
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
  async function drainedGraphNames(repoId) {
    try {
      return await store.drainedGraphNames(repoId);
    } catch (err) {
      logger.warn('Graph lifecycle: meta graph-name read failed (continuing)', { repo_id: repoId, error: err.message });
      return [];
    }
  }

  /**
   * INGEST side: the content becomes version N — the serving graph MUST be
   * `OKF_<slug>_v<N>`. With born-right naming the working graph is usually
   * ALREADY `v<N>` (renameGraph no-ops); only a draft opened at retract
   * (`v<N+1>`), a version-skewed drain, or a legacy pre-convention graph needs
   * the transition rename.
   * Called by lifecycle-service BEFORE the serving flags flip — a failed
   * rename leaves the repo un-serving and retryable.
   * @param {object} repo the registry doc (name, version, repo_id, ingested_graph_name?)
   * @returns {Promise<string>} the serving graph name
   */
  async function promoteGraph(repo, actor) {
    return withSpan('okf.graph.promote', async (span) => {
      const toGraph = versionedGraphName(repo);
      span.setAttribute('okf.repo_id', repo.repo_id);
      span.setAttribute('okf.graph.to', toGraph);
      // Resolve where the data ACTUALLY lives (a mid-rename crash leaves the
      // collections at the target while the registry still names the source;
      // the meta rows name whatever the drains actually wrote).
      const fromGraph = await resolveGraphName([
        ...(await drainedGraphNames(repo.repo_id)),
        repo.ingested_graph_name,
        workingGraphName(repo),
        versionedGraphName(repo),
        'OKF_' + repo.repo_id // the legacy pre-convention anchor
      ]);
      // Our own leftover from a crashed promote is drop-safe; anything else is a
      // foreign graph (e.g. another repo with the same name) — refuse loudly.
      const allowDropTarget = (repo.ingested_graph_name || null) === toGraph;
      const result = await renameGraph(repo, fromGraph, toGraph, { allowDropTarget });
      await refreshMetaGraphNames(repo.repo_id, toGraph);
      span.setAttribute('okf.graph.renamed', result.renamed.length);
      logger.info('OKF graph promoted to versioned serving name', {
        repo_id: repo.repo_id,
        from: fromGraph,
        to: toGraph,
        renamed: result.renamed.length,
        skipped: result.skipped.length
      });
      await audit('repo.graph_promote', repo.repo_id, actor, {
        from: fromGraph,
        to: toGraph,
        description: 'Serving graph name promoted: ' + fromGraph + ' -> ' + toGraph
      });
      return toGraph;
    });
  }

  /**
   * RETRACT side: serving `v<N>` -> the OPEN DRAFT `v<N+1>` — the repo becomes
   * editable again and every further write (dataprep drains, edges) lands in a
   * graph BORN named for the version it is building. The draft name is
   * repo-private, so a leftover is always our own and drop-safe.
   * @returns {Promise<string>} the draft graph name
   */
  async function demoteGraph(repo, actor) {
    return withSpan('okf.graph.demote', async (span) => {
      const toGraph = draftGraphName(repo); // the open draft v{version+1}
      span.setAttribute('okf.repo_id', repo.repo_id);
      span.setAttribute('okf.graph.to', toGraph);
      // Resolve where the data ACTUALLY lives — a crashed prior demote leaves
      // the collections at this very draft name while the registry still names
      // the served version; the retry must no-op the rename, not fail. The meta
      // rows name whatever the drains actually wrote (drain authority).
      const fromGraph = await resolveGraphName([
        ...(await drainedGraphNames(repo.repo_id)),
        repo.ingested_graph_name,
        versionedGraphName(repo),
        toGraph,
        'OKF_' + repo.repo_id // the legacy pre-convention anchor
      ]);
      const result = await renameGraph(repo, fromGraph, toGraph, { allowDropTarget: true });
      await refreshMetaGraphNames(repo.repo_id, toGraph);
      span.setAttribute('okf.graph.renamed', result.renamed.length);
      logger.info('OKF graph demoted to the open draft version', {
        repo_id: repo.repo_id,
        from: fromGraph,
        to: toGraph,
        renamed: result.renamed.length,
        skipped: result.skipped.length
      });
      await audit('repo.graph_demote', repo.repo_id, actor, {
        from: fromGraph,
        to: toGraph,
        description: 'Graph demoted to the open draft: ' + fromGraph + ' -> ' + toGraph
      });
      return toGraph;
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
    return withSpan('okf.graph.repoRename', async (span) => {
      const toGraph = workingGraphName(repo); // derived from the NEW name
      span.setAttribute('okf.repo_id', repo.repo_id);
      span.setAttribute('okf.graph.to', toGraph);
      const fromGraph = await resolveGraphName([
        workingGraphName({ ...repo, name: oldName }),
        versionedGraphName({ ...repo, name: oldName }),
        ...(await drainedGraphNames(repo.repo_id)),
        'OKF_' + repo.repo_id // the legacy pre-convention anchor
      ]);
      if (fromGraph === toGraph) return toGraph; // slug unchanged — nothing to move
      // NO SOURCE GRAPH (pure metadata rename): the target slug must still be
      // FREE — a foreign graph at the new slug would swallow this repo's future
      // drains into the wrong workspace (fail closed, live-caught in tests).
      if (!(await graphExists(fromGraph)) && (await graphExists(toGraph))) {
        throw new GraphLifecycleError(
          'GRAPH_NAME_CONFLICT',
          "graph '" + toGraph + "' already belongs to another repository — pick a name whose workspace is free",
          409
        );
      }
      // A colliding target with BOTH graphs present is refused inside
      // renameGraph (GRAPH_NAME_CONFLICT); our own leftover is impossible for a
      // repo-rename target (a fresh slug).
      const result = await renameGraph(repo, fromGraph, toGraph, { allowDropTarget: false });
      await refreshMetaGraphNames(repo.repo_id, toGraph);
      span.setAttribute('okf.graph.renamed', result.renamed.length);
      logger.info('OKF graph renamed with its repository', {
        repo_id: repo.repo_id,
        from: fromGraph,
        to: toGraph,
        renamed: result.renamed.length
      });
      await audit('repo.graph_rename', repo.repo_id, actor, {
        from: fromGraph,
        to: toGraph,
        description: 'Repository renamed — graph "' + fromGraph + '" -> "' + toGraph + '"'
      });
      return toGraph;
    });
  }

  return {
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
}

module.exports = { createGraphLifecycleService, GraphLifecycleError };
