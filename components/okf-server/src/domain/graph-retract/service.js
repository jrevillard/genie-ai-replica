'use strict';

// The graph-retract domain (MR 4c of the hexagonal carry-over, #2711) — the
// orchestration halves of services/graph-retract-service.js over the
// graph-retract-store port. The safety rails are DOMAIN POLICY and travel
// verbatim with their citations: the graph names are read from the REGISTRY
// (okf_repositories.graph_name — an IMMUTABLE field), never caller-supplied;
// the footgun guard refuses anything that is not an OKF_ per-repo graph (the
// free-form default GRAPH can never be dropped through this path); every
// step is idempotent. All I/O hands (the driver through the store, the audit
// sink, logger, tracing, the graph-name facility, the slug grammar) arrive
// by INJECTION — the domain imports nothing beyond the port check.

const { assertPort } = require('../port-check');
<<<<<<< HEAD
const { PORT_MEMBERS } = require('../../ports/graph-retract-store');

const GRAPH_SUFFIXES = ['_SOURCE', '_ENTITY', '_HAS_SOURCE', '_LINKS_TO'];

=======

const GRAPH_SUFFIXES = ['_SOURCE', '_ENTITY', '_HAS_SOURCE', '_LINKS_TO'];

const PORT_MEMBERS = [
  'fetchRepoDoc',
  'listGraphs',
  'dropGraphCascade',
  'dropCollection',
  'removeMetaByRepo',
  'removeFilesByRepo',
  'removeVersionsByRepo',
  'removeBundleManifestByKey'
];

>>>>>>> origin/main
/**
 * D-C (#981, David's Stage-1 ruling): drop the repo's per-repo GRAPHS ONLY —
 * the graph definitions + their member collections (+ any orphaned tables).
 * This is NOT the delete cascade: meta rows, files docs, versions and bundle
 * manifests are untouched (a retracted repository stays visible and editable;
 * re-ingest rebuilds the graph born-right from the meta rows).
 * @param {string} repo_id
 * @returns {Promise<string[]>} the dropped entity names (graph defs + collections)
 */
function createGraphRetract(deps) {
  const { store, audit, logger, withSpan, workingGraphName, slugFor } = deps;
  assertPort(store, 'graph-retract-store', PORT_MEMBERS);

  // The registry doc is the ONLY trusted source for graph names. A repo's
  // content may span several graph names across its history: the immutable
  // legacy anchor (OKF_{repo_id}), the born-right working/serving names, and
  // the recorded ingested_graph_name. The footgun guard still excludes
  // anything that is not an OKF_ per-repo graph.
  function seedCandidates(repo) {
    const candidates = new Set();
    if (repo && repo.graph_name && String(repo.graph_name).startsWith('OKF_')) {
      candidates.add(repo.graph_name);
    }
    if (repo && repo.ingested_graph_name && String(repo.ingested_graph_name).startsWith('OKF_')) {
      candidates.add(repo.ingested_graph_name);
    }
    if (repo) {
      try {
        const computed = workingGraphName(repo);
        if (String(computed).startsWith('OKF_')) candidates.add(computed);
      } catch {
        /* best-effort — the anchor + ingested names above still apply */
      }
    }
    return candidates;
  }

  // The shared drop loop. label distinguishes the two paths' log texts
  // ('teardown' for the D-C graphs-only sweep, 'retract' for the full
  // teardown) — carried verbatim from the legacy module.
  async function dropAll(repo_id, candidates, label) {
    const dropped = [];
    for (const graph of candidates) {
      // 1. CASCADE DROP: deleting the graph with dropCollections=true removes the
      //    definition AND all its member tables in one server-side call. (Why the
      //    definition must go first either way — ArangoDB hard rule, live-verified
      //    errorNum 1942: "must not drop collection while part of graph"; member
      //    tables cannot be dropped while a definition references them.)
      try {
        if (await store.dropGraphCascade(graph)) {
          dropped.push(graph + ' (graph definition + member collections, cascade)');
        }
      } catch (err) {
        logger.warn('Graph ' + label + ': graph cascade drop failed', { repo_id, graph, error: err.message });
      }
      // 2. Sweep ORPHANED tables (no definition — e.g. a prior partial retract):
      //    droppable now that nothing references them. No-op after a clean cascade.
      for (const suffix of GRAPH_SUFFIXES) {
        const name = graph + suffix;
        try {
          if (await store.dropCollection(name)) {
            dropped.push(name);
          }
        } catch (err) {
          logger.warn('Graph ' + label + ': collection drop failed', { repo_id, name, error: err.message });
        }
      }
    }
    return dropped;
  }

  async function dropRepoGraphsForRepo(repo_id) {
    const repo = await store.fetchRepoDoc(repo_id);
    const candidates = seedCandidates(repo);
    if (candidates.size === 0) {
      logger.info('Graph teardown skipped (no OKF per-repo graph)', { repo_id });
      return [];
    }
    // ORPHAN SWEEP (2026-09-25, David's directive): retract must delete the
    // serving graph for THIS repo. The candidates above only cover graph_name /
    // ingested_graph_name / computed workingGraphName — but a mid-drain retract
    // can leave behind draft graphs (e.g. OKF_<slug>_v{N+1} from the requeue path)
    // that aren't stamped on the repo doc yet. Sweep ALL OKF_<slug>_* graphs to
    // catch them. Footgun guard (OKF_ prefix) preserved.
    if (repo && repo.name) {
      let slug = '';
      try {
        slug = slugFor(repo.name);
      } catch {
        /* best-effort */
      }
      if (slug) {
        const prefix = 'OKF_' + slug + '_';
        try {
          // The GRAPHS, by name — through the driver's own listing. The old
          // AQL (`FOR c IN @@collections ...` with an `aql` template) was
          // refused by ArangoDB: an `aql` template takes its bind variables
          // from the template, NOT from the second argument, so `@@collections`
          // was never bound and the engine answered "no value specified for
          // declared bind parameter '@collections'" (measured live, 2026-11-22).
          // The error was swallowed, so the orphan sweep silently never ran.
          // `listGraphs` is the same route the teardown drops through
          // (`_api/gharial`), so the names it returns ARE droppable here.
          const graphs = await store.listGraphs();
          for (const graph of graphs) {
            const name = typeof graph === 'string' ? graph : graph && graph.name;
            if (name && String(name).startsWith(prefix)) candidates.add(name);
          }
        } catch (err) {
          logger.warn('Graph teardown: orphan sweep listing failed', {
            repo_id,
            prefix,
            error: err.message
          });
        }
      }
    }
    const dropped = await dropAll(repo_id, candidates, 'teardown');
    logger.info('OKF repo graphs dropped (retract teardown)', {
      repo_id,
      graphs: Array.from(candidates),
      dropped: dropped.length
    });
    return dropped;
  }

  /**
   * Retract the entire per-repo graph: drop the named graph definition, the 4
   * OKF_{repo_id}_* collections, the repo's okf_concepts_meta rows, and its
   * dangling files docs. Called from repository delete (non-fatal there).
   * @param {string} repo_id
   * @param {object} [actor] {sub, source_ip} — audit
   * @returns {Promise<{repo_id, retracted, dropped: string[], meta_removed, files_removed, reason?}>}
   */
  async function retractRepoGraph(repo_id, actor) {
    return withSpan('okf.graph.retract', async (span) => {
      span.setAttribute('okf.repo_id', repo_id);
      span.setAttribute('okf.operation', 'graph_retract');

      // Resolve the graph names from the registry — the ONLY trusted source. A
      // repo's content may span several graph names across its history: the
      // immutable legacy anchor (OKF_{repo_id}), the born-right working/serving
      // names, and the recorded ingested_graph_name. All are dropped; the
      // footgun guard still excludes anything that is not an OKF_ per-repo
      // graph (the default free-form GRAPH can never be dropped here).
      const repo = await store.fetchRepoDoc(repo_id);
      const candidates = seedCandidates(repo);
      if (candidates.size === 0) {
        // No repo, no graph, or not an OKF per-repo graph (footgun guard: the
        // default free-form GRAPH must never be droppable through this path).
        logger.info('Graph retract skipped (no OKF per-repo graph)', { repo_id });
        span.setAttribute('okf.graph.retracted', false);
        return { repo_id, retracted: false, reason: 'no-okf-graph', dropped: [] };
      }

      const dropped = await dropAll(repo_id, candidates, 'retract');
      // 3. The repo's concept meta rows died with the graph — remove them.
      let metaRemoved = 0;
      try {
        metaRemoved = await store.removeMetaByRepo(repo_id);
      } catch (err) {
        logger.warn('Graph retract: meta removal failed', { repo_id, error: err.message });
      }
      // 4. Dangling files docs (they point at the dropped graph) — remove them.
      let filesRemoved = 0;
      try {
        filesRemoved = await store.removeFilesByRepo(repo_id);
      } catch (err) {
        logger.warn('Graph retract: files-doc removal failed', { repo_id, error: err.message });
      }
      // 5. The repo's version manifests (Story 2.9.7): a deleted repository's
      // manifests are repo-scoped data — they go with the teardown (retention of
      // LIVE repos' superseded versions is 4.6's concern, not this path).
      let versionsRemoved = 0;
      try {
        versionsRemoved = await store.removeVersionsByRepo(repo_id);
      } catch (err) {
        logger.warn('Graph retract: version-manifest removal failed', { repo_id, error: err.message });
      }
      // 6. The repo's bundle manifest (B+C+E, 2026-08-24): the okf_bundle_manifest
      // doc is repo-scoped (_key = repo_id) — it goes with the teardown. Without
      // this purge a deleted repo's manifest lingers in discoverRepos and crowds
      // the k-clamped candidate slice (live-caught 2026-08-25: stale manifests
      // from crashed smoke runs displaced the live repos).
      let manifestRemoved = 0;
      try {
        manifestRemoved = await store.removeBundleManifestByKey(repo_id);
      } catch (err) {
        logger.warn('Graph retract: bundle-manifest removal failed', { repo_id, error: err.message });
      }

      span.setAttribute('okf.graph.retracted', true);
      span.setAttribute('okf.graph.dropped', dropped.length);
      logger.info('OKF repo graph retracted (dropped)', {
        repo_id,
        graphs: Array.from(candidates),
        dropped: dropped.length,
        metaRemoved,
        filesRemoved
      });
      audit
        .writeAudit({
          actor: (actor && actor.sub) || 'system',
          actor_name: (actor && actor.name) || null,
          action: 'repo.graph_retract',
          repo_id,
          source_ip: (actor && actor.source_ip) || null,
          description: 'Repository deleted — per-repo graph collections and definition dropped (repo teardown)'
        })
        .catch(() => {
          /* best-effort */
        });
      return {
        repo_id,
        graph_name: Array.from(candidates),
        retracted: true,
        dropped,
        meta_removed: metaRemoved,
        files_removed: filesRemoved,
        versions_removed: versionsRemoved,
        manifest_removed: manifestRemoved
      };
    });
  }

  return { retractRepoGraph, dropRepoGraphsForRepo };
}

module.exports = { createGraphRetract };
