// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Lifecycle transition service (Story 4.3 pulled forward — David, 2026-08-28).
// This service is the SINGLE OWNER of FR-9 transitions. THE STATE MACHINE,
// 100% DEFINED:
//
// STATES (registry lifecycle_state; "serving" = ingested_version != null):
//   draft | register (initial, crawl) | review | approve | publish | retracted
//   RESERVED (kept for FR-9 enum compatibility, NO transitions):
//   validate, version, deprecate, retire. Terminal: deleted.
//
// EVENTS — the only writes to lifecycle_state / the serving flag:
//   CREATE (studio dialog)   -> draft
//   CRAWL-CREATE             -> register
//   submit   draft|register|validate|retracted -> review  (steward submits;
//                'retracted' IS the edit state for out-of-service content —
//                David, 2026-09-04: Retract (edit/validate/correct) -> Edit)
//   approve  review -> approve                       (reviewer signs off)
//   publish  approve|publish -> publish             GUARDS: NOT serving (a
//                serving repo is READ ONLY — retract first, 409
//                REPO_READ_ONLY), >=1 concept + mint CONTENT gates
//                (PII-complete, conformance-clean; NOT indexing — nothing is
//                chunked until ingest).
//                EFFECTS: version N+1 current; zip <name>-v(N+1).zip stored in
//                doc-repo supersedes the old zip; serving CLEARED (the new
//                version is not serving until INGEST).
//   ingest   publish -> publish+serving             GUARD: bundle artifact
//                exists. EFFECTS: ingested_at + ingested_version = N AND the
//                per-repo graph is PROMOTED to the versioned serving name
//                `OKF_<name-slug>_v<N>` (graph-lifecycle-service) — the
//                serving graph's NAME carries the repo+version it serves
//                (David, 2026-08-30); the registry records
//                ingested_graph_name.
//   retract  publish+serving -> RETRACTED (own state + lane — a pulled repo
//                must stay visible, never fold back into Published).
//                EFFECTS: the graph is DEMOTED back to the working name
//                `OKF_{repo_id}` — the repo becomes editable again.
//   delete   any state EXCEPT serving (409 INGESTED_DELETE_BLOCKED otherwise);
//            EFFECTS: full cascade (graph + meta + bundle + manifests).
//
// EDITING (David, 2026-08-30): a SERVING repo (ingested_at set) is READ ONLY
// — concept mutations (ingest/patch/delete/resplit/autocorrect), registry
// updates and publish all refuse with 409 REPO_READ_ONLY. Retract demotes the
// graph and re-opens editing; changes then go live via publish (vN+1) +
// ingest. Concepts stay editable in every non-serving state.

//
// Giant wave L16 (#2711): the lifecycle state machine leaves services/ as a
// pure domain factory. Everything the world owns injects at first touch
// (#2901): the DB connection (per-op getDb), the logger, withSpan, the
// absence pair (the L13 factory view), both clocks (nowIso for luxon R1,
// now for the Date.now sites — the ONE new Date().toISOString() in the
// auto-approve frontmatter approval stays verbatim, the MR4f asymmetry
// rule), the env-int policy, and every sibling service shim. The three
// module-lazy deps stay LAZY call-time thunks exactly as the legacy lazy
// requires were (crawl-conversion isTerminal, doc-repo fetchDocMeta,
// frontmatter — a top-level require drags service-token/config chains into
// partial-mock test contexts; the shims pass () => require(path)). The
// keyed gate is a DOMAIN-INTERNAL import (the one-home rule). The env
// injects as a LIVE view; the per-repo transition-gate Map is closure
// state — ONE composed instance per process via the shim, exactly as the
// module-level Map behaved.
//
'use strict';

// DOMAIN-INTERNAL import (C1-legal): the ONE keyed promise-chain gate
// (src/domain/import/keyed-gate.js — the mechanism’s single home).
const { withKeyedGate } = require('../import/keyed-gate');
// DOMAIN-INTERNAL import (C1-legal): the ONE routing-floor policy lives with
// the frontmatter domain that owns the tag vocabulary (#3032) — the publish
// gate here and the migration script share it instead of counting twice.
const { routingFloorVerdict } = require('../frontmatter/service');

// The Kong okf-server service cuts the request at 60 s. The synchronous
// publish auto-tag path (suggestTags + validateFrontmatter) bounds itself by
// the remaining request budget and leaves room for the post-validation write
// and response.
const PUBLISH_REQUEST_BUDGET_MS = 55000;
const PUBLISH_POST_VALIDATION_RESERVE_MS = 10000;

// Count validation tags without a verdict: each real unvalidated entry is one
// tag, while budget exhaustion is one aggregate entry carrying skipped_tags.
function countUnvalidatedTags(entries) {
  return (Array.isArray(entries) ? entries : []).reduce(
    (sum, entry) => sum + (entry && entry.tag ? 1 : Number(entry && entry.skipped_tags) || 0),
    0
  );
}

const REPOS = 'okf_repositories';
const META = 'okf_concepts_meta';

class LifecycleError extends Error {
  constructor(code, message, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

// The routing floors a published frontmatter must clear: ≥3 topic (the routing
// surface) and ≥1 forbidden (the veto surface). ONE policy for every source of
// the set (#3014) — a curator-supplied one and an LLM-suggested one answer the
// same floor.
function assertRoutingFloors(fm, remedy) {
  const { ok, topicCount, forbiddenCount } = routingFloorVerdict(fm);
  if (!ok) {
    throw new LifecycleError(
      'FRONTMATTER_REQUIRED',
      'Frontmatter gate failed: need ≥3 topic, ≥1 forbidden ' +
        `(have topic=${topicCount}, forbidden=${forbiddenCount}). ` +
        remedy,
      409
    );
  }
  return { topicCount, forbiddenCount };
}

const TRANSITIONS = {
  // David, 2026-09-04: Import -> Edit (validate/correct) -> Review (edit/
  // validate/correct) -> Publish -> Ingest -> Retract (edit/validate/correct)
  // -> Edit ... — a RETRACTED repo is the EDIT state for out-of-service
  // content: it stays visible in its own lane, is editable (retract demoted
  // the graph), and re-enters the loop via submit.
  // David, 2026-09-11: a RETRACTED repo's ONLY exit is submit -> review.
  // publish-from-retracted and ingest-from-retracted are INVALID — the
  // pre-2026-09-11 escape hatches let a re-ingest skip review AND reuse the
  // retired version (Kenya live incident: retract -> PII edits -> Ingest
  // re-promoted the SAME v11 graph name, mutating retired content under
  // citations pinned to it). Post-retract changes now always re-enter the
  // loop: submit -> review -> approve -> publish (mints v{N+1}) -> ingest.
  // 2026-09-25: Add reverse transition from Published to In Review for unbundling
  // and rework scenarios. The bundle zip remains published but the repo
  // reverts to reviewable state for corrections.
  submit: { from: ['draft', 'register', 'validate', 'retracted'], to: 'review' },
  approve: { from: ['review'], to: 'approve' },
  publish: { from: ['approve', 'publish'], to: 'publish' },
  ingest: { from: ['publish'], to: 'publish' },
  retract: { from: ['publish'], to: 'retracted' },
  unpublish: { from: ['publish'], to: 'review' }
};

const ACTIONS = Object.keys(TRANSITIONS);

function createLifecycle({
  getDb,
  logger,
  withSpan,
  isArangoNotFound,
  isArangoLockTimeout,
  nowIso,
  now,
  parsePositiveInt,
  auditService,
  versionService,
  ackCurrency,
  bundleExportService,
  graphLifecycle,
  graphRetract,
  backingFileService,
  conceptMetaService,
  effectiveCeiling,
  crawlConversion,
  docRepoClient,
  frontmatter,
  env
}) {
  // Terminal conversion statuses — SINGLE-SOURCED from the owner service
  // (contract agreed with the crawl-conversion session 2026-09-02: terminal is
  // 'done' | 'failed'; 'completed'/'interrupted' never occur — a hard-coded
  // list here drifted and would have permanently locked successful crawl
  // repos). Lazy require: keeps this module load-order independent of the
  // conversion service.
  function conversionTerminal(conv) {
    return crawlConversion().isTerminal(conv);
  }

  /**
   * BUILDING GATE (David, 2026-09-02; import/RAG boundary 2026-09-04): a repo
   * whose source file is still being IMPORTED is not reviewable content yet —
   * the workflow pins it to "In progress" and refuses transitions until the
   * import completes. Returns the blocking error or null when the repo may
   * transition.
   *   - BUILD_IN_PROGRESS: conversion record present and not terminal
   *     ('done'|'failed' — via isTerminal; missing conversion = not building).
   *
   * IMPORT ≠ RAG INGESTION (David, 2026-09-04, 6-step workflow): NOTHING is
   * chunked before the Ingest transition. Imported concepts sit as parsed rows
   * with ZERO dataprep activity through import/edit/review/publish; the mint
   * gates CONTENT only (conformance + PII — re-scoped same day). The ingest
   * transition arms the drain; serving starts when it completes.
   */
  async function buildingBlocker(repo) {
    const conv = repo.conversion;
    if (conv && !conversionTerminal(conv)) {
      const stage = conv.stage || conv.status || 'processing';
      return new LifecycleError(
        'BUILD_IN_PROGRESS',
        'The source file is still being processed (stage: ' +
          stage +
          ', ' +
          (conv.pages_done || 0) +
          ' pages, ' +
          (conv.batches_done || 0) +
          ' batches done). The repository stays In progress until the full file is processed.',
        409
      );
    }
    // DRAIN FREEZE (David, 2026-09-12): while the RAG drain is in flight the
    // lifecycle is frozen too — no submit/approve/publish/ingest can touch a
    // repo whose content is mid-snapshot. Retract is exempt (the transition()
    // gate skips this blocker for it — the wedge-recovery escape hatch).
    if (repo && repo.rag_drain_active === true) {
      return new LifecycleError(
        'DRAIN_IN_PROGRESS',
        'repository is being ingested (RAG drain active) — lifecycle transitions are frozen until the drain settles',
        409
      );
    }
    return null;
  }

  /**
   * SOURCES-BUSY GATE (Story 7.7, David, 2026-09-14): an OKF repository built
   * from document-repository files cannot be INGESTED while any of its source
   * documents still serve the free-form RAG corpus — the same content must
   * never be retrievable through two channels. Documents that are still
   * ingested were ALLOWED at import time by design; this gate is the
   * prevention. Fail-closed LIVE re-check of each source doc's dataprep.status
   * in doc-repo (import-time snapshots go stale). Returns the blocking error
   * or null.
   *   - SOURCES_NOT_RETRACTED: ≥1 source doc's status ∈ {Ingesting, Ingested,
   *     Ingested with Warnings}. Pass states: Retracted / Pending / Ingestion
   *     Error / doc gone.
   * GATE SCOPE (the trap): the repo's OWN bundle zip is itself a doc-repo file
   * reporting 'Ingested' + is_bundle=true — the gate reads the repo's
   * source_documents[] list EXCLUSIVELY (never okf_repo_id scans), so crawl
   * repos (no source_documents) are structurally unaffected.
   */
  async function sourcesBusyBlocker(repo) {
    const sources = (repo && Array.isArray(repo.source_documents) && repo.source_documents) || [];
    if (sources.length === 0) return null;
    // Shared doc-repo metadata fetch + envelope unwrap — the leaf client module
    // (one implementation for the importer, the crawl stamper and this gate,
    // issue #1686). Lazy like every HTTP dep here: a top-level require drags
    // the service-token/config chain into partial-mock test contexts that do
    // not carry its config. The 5 s timeout is this gate's own (it is the
    // latency-critical fail-closed re-check).
    const { fetchDocMeta } = docRepoClient();
    const serving = [];
    for (const s of sources) {
      if (!s || !s.file_id) continue;
      try {
        // doc-repo envelopes vary ({file}, {data: {file}}, {data}) — unwrap all
        // shapes so the gate sees the REAL dataprep.status (a misread would
        // silently fail-open the SOURCES_NOT_RETRACTED gate).
        const f = await fetchDocMeta(s.file_id, 5000);
        if (f.is_bundle === true) continue; // defensive: a bundle is never a source doc
        const status = String((f.dataprep && f.dataprep.status) || '')
          .toLowerCase()
          .trim();
        if (status === 'ingesting' || status === 'ingested' || status === 'ingested with warnings') {
          serving.push(f.file_name || s.file_name || s.file_id);
          if (serving.length > 0) break; // one serving source blocks — don't pay N×timeout on the rest
        }
      } catch (err) {
        // W8 GATE DOWNGRADE (EPIC-8 slice 2): a 404 means the source doc no
        // longer EXISTS — a steward hand-deleted it in doc-repo, and Story 7.7's
        // "retract it first" can never be satisfied on a file that is gone. A
        // missing file cannot serve anything, so skip it with a visible warn
        // (a permanent block was turning the re-drive into a deadlock). Only a
        // real outage (non-404) still fails closed: "doc-repo can't tell us" is
        // not evidence the content is gone.
        const notFound = err && err.response && err.response.status === 404;
        if (notFound) {
          logger.warn(
            'SOURCES-BUSY gate: source doc no longer exists in doc-repo (hand-deleted) — skipping it. ' +
              'If this is unexpected, audit the doc-repo delete history.',
            { file_id: s.file_id, file_name: s.file_name || null }
          );
          continue;
        }
        // FAIL-CLOSED: if doc-repo cannot tell us the status, treat the source
        // as still serving (a transient outage must not double-serve content).
        logger.warn('SOURCES-BUSY re-check failed (fail-closed)', { file_id: s.file_id, error: err.message });
        serving.push(s.file_name || s.file_id);
        break; // fail-closed already decided the outcome — cap the transition latency
      }
    }
    if (serving.length === 0) return null;
    return new LifecycleError(
      'SOURCES_NOT_RETRACTED',
      'source documents still serve the free-form corpus — retract them to enable ingest: ' + serving.join(', '),
      409
    );
  }

  async function loadRepo(db, repoId) {
    let repo = null;
    try {
      repo = await db.collection(REPOS).document(repoId);
    } catch (err) {
      if (!isArangoNotFound(err)) throw err;
    }
    if (!repo || repo.deleted_at) {
      throw new LifecycleError('REPO_NOT_FOUND', `Repository ${repoId} not found`, 404);
    }
    return repo;
  }

  function audit(action, repoId, actor, extra = {}) {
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
   * SETTLE AN INGEST (import ≠ RAG, David, 2026-09-04): promote the published
   * version's graph to the versioned serving name and flip the serving flags.
   * Called by the ingest transition (nothing left to drain) and by the worker
   * when the armed drain completes. Idempotent per version.
   */
  // Settle-lease window (spec #1020 §5.8): how long a crashed settler's claim
  // blocks a retry. Inert in the single-worker deployment (the lease is
  // acquired and released within one settle).
  function settleLeaseMs() {
    const v = parseInt(env.OKF_SETTLE_LEASE_MS || '', 10);
    return Number.isFinite(v) && v > 0 ? v : 600000;
  }

  async function _settleIngest(db, repo, actor) {
    // SETTLE CAS (spec #1020 §5.4 race 2): claim the settle with a conditional
    // single-statement lease. Concurrent settlers (worker reconcile + finishing
    // job; future multi-worker) previously raced past the read-then-act checks
    // and converged only by value-idempotency — while the from≠to rename path
    // (drop + renames) ran unserialized. The lease serializes them: the loser
    // sees a fresh settle_claimed_at and skips; a crashed settler's lease
    // expires after OKF_SETTLE_LEASE_MS. Single-worker behavior is identical
    // (acquire → settle → the flip below releases).
    // GRAPH GC target (2026-09-26): the repo doc as loaded here still carries
    // the PREVIOUS version's ingested_graph_name — snapshot it before the flip
    // overwrites it, so the drop below knows exactly what became superseded.
    const previousGraph = (repo && repo.ingested_graph_name) || null;
    const leaseMs = settleLeaseMs();
    const claim = await (
      await db.query(
        'FOR r IN okf_repositories ' +
          'FILTER r._key == @rid AND r.rag_drain_active == true ' +
          'AND (r.settle_claimed_at == null OR DATE_TIMESTAMP(r.settle_claimed_at) < DATE_NOW() - @leaseMs) ' +
          // REVIEW FIX #1 (2026-09-26): an AQL UPDATE without RETURN yields NO
          // result rows — .all() is always [] and the check below always read
          // "busy" on real ArangoDB (no drain would ever settle). The jest mock
          // fabricated a matched row for this exact shape and masked it — the
          // same stub-masked-production class as the G-2 graphExists bug.
          // RETURN 1 per matched doc → .all().length IS the matched-row count.
          'UPDATE r WITH { settle_claimed_at: DATE_ISO8601(DATE_NOW()) } IN okf_repositories RETURN 1',
        { rid: repo.repo_id, leaseMs }
      )
    ).all();
    if (claim.length !== 1) {
      logger.warn('Settle: lease not acquired (disarmed, or another settler holds it) — skipping', {
        repo_id: repo.repo_id,
        version: repo.version || null
      });
      return { ok: false, busy: true };
    }
    // VERSIONED GRAPH (David, 2026-08-30): physically rename the working graph
    // to `OKF_<name-slug>_v<N>` BEFORE the serving flags flip — a failed rename
    // leaves the repo un-serving and simply retryable.
    const ts = nowIso();
    let graphName;
    try {
      try {
        graphName = await graphLifecycle.promoteGraph(repo, actor);
      } catch (e) {
        // RELEASE the lease — a failed rename must stay immediately retryable
        // (the pre-CAS behavior), not blocked for the lease window.
        await db
          .collection(REPOS)
          .update(repo.repo_id, { settle_claimed_at: null })
          .catch(() => {});
        throw e;
      }
      await db.collection(REPOS).update(repo.repo_id, {
        lifecycle_state: 'publish', // (re-ingest from 'retracted' returns to publish)
        ingested_at: ts,
        ingested_version: repo.version || null,
        ingested_graph_name: graphName,
        rag_drain_active: false,
        settle_claimed_at: null, // THE FLIP RELEASES THE LEASE (its normal exit)
        updated_at: ts
      });
      // The drain is DONE — this is the only honest moment to grant a bundle
      // its 'Ingested' badge. Export writes 'Pending' unless the repo was
      // already drained, so without this flip a genuinely ingested repo would
      // stay 'Pending' forever (David, 2026-10-12). Best-effort, non-fatal: the
      // flags above are the durable fact, the doc-repo badge is cosmetic.
      try {
        await backingFileService.markIngested(repo.repo_id, { actor });
      } catch (badgeErr) {
        logger.warn('[OKF-SETTLE] bundle Ingested flip failed (non-fatal)', {
          repo_id: repo.repo_id,
          err: badgeErr && badgeErr.message
        });
      }
    } catch (e) {
      // REVIEW FIX #13: promoteGraph succeeded but the flags flip threw — the
      // lease must not outlive this attempt (a retry within the window would
      // read "busy" for the full lease). Release + rethrow; the flip is
      // retryable and promote is idempotent (born-right from==to no-op).
      await db
        .collection(REPOS)
        .update(repo.repo_id, { settle_claimed_at: null })
        .catch(() => {});
      throw e;
    }
    // GRAPH GC (David, 2026-09-26 — the v2-orphan decision): the previous
    // version's serving graph is dead the moment the successor's graph is
    // promoted — unpublish keeps its graph by design, but once a SUCCESSOR is
    // live the predecessor is unreachable weight (the manual drop of the
    // orphaned OKF_www-gov-uk-full-crawl_v2 motivated this). Best-effort and
    // strictly AFTER the serving flip: a GC failure never fails a settle.
    // Skipped when null (first serve — nothing to supersede) or equal to the
    // promoted name (born-right re-settle — the recorded graph IS the live one).
    if (previousGraph && previousGraph !== graphName) {
      try {
        const gc = await graphLifecycle.dropServingGraph(previousGraph);
        logger.info('OKF graph GC: previous serving graph dropped at settle', {
          repo_id: repo.repo_id,
          previous_graph: previousGraph,
          serving_graph: graphName,
          dropped: gc.dropped
        });
      } catch (gcErr) {
        logger.warn('OKF graph GC: previous serving graph drop failed (non-fatal)', {
          repo_id: repo.repo_id,
          previous_graph: previousGraph,
          serving_graph: graphName,
          error: gcErr && gcErr.message
        });
      }
    }
    // P0 (David's re-test, 2026-09-08): _settleIngest OWNS the final
    // rag_ingestion record — it is the single authority for "serving now".
    // The worker's refresh normally completes the record, but a settle that
    // bypasses it (the immediate-settle branch, or a drain whose per-concept
    // callbacks died before the refresh — Kenya v5: edge-materialization
    // errors) left status 'draining' forever, and the dashboard's
    // isBuilding() then pinned a SERVING repo to the Import lane as
    // "Building…". Write the terminal record here, always, from live counts.
    try {
      const [doneCount, failedCount, parsedCount] = await Promise.all([
        conceptMetaService.countByIndexStatus(repo.repo_id, 'indexed'),
        conceptMetaService.countByIndexStatus(repo.repo_id, 'failed'),
        conceptMetaService.countByIndexStatus(repo.repo_id, 'parsed')
      ]);
      // failed_concepts written UNCONDITIONALLY (David's card-lies catch,
      // 2026-09-09): the live list on failures, [] on success — a completed
      // record must never carry a previous drain's stale list (ArangoDB's
      // deep-merge on update() would otherwise preserve it).
      const failedRows =
        failedCount > 0
          ? await (
              await db.query(
                "FOR m IN okf_concepts_meta FILTER m.repo_id == @rid AND m.index_status == 'failed' " +
                  "RETURN {concept_id: m.concept_id, error: LEFT(m.last_error || '', 300)}",
                { rid: repo.repo_id }
              )
            ).all()
          : [];
      const total = doneCount + failedCount + parsedCount;
      // WS3 (David, 2026-09-25): classify the settle outcome per version:
      //   completed      — all concepts indexed (parsed=0, failed=0)
      //   partial-failed — some indexed, some dead-lettered (parsed=0, failed>0)
      //   failed         — concepts still pending or partial drain (parsed>0)
      // The Versions menu surfaces this per row alongside the bundle download
      // link; failed/partial-failed zips are RETAINED (live-forever policy)
      // so the operator can re-import or diagnose.
      const ingestStatus = parsedCount > 0 ? 'failed' : failedCount > 0 ? 'partial-failed' : 'completed';
      await db.collection(REPOS).update(repo.repo_id, {
        rag_ingestion: {
          status: parsedCount > 0 ? 'failed' : failedCount > 0 ? 'failed' : 'completed',
          requested_at: (repo.rag_ingestion && repo.rag_ingestion.requested_at) || ts,
          finished_at: ts,
          concepts_total: total,
          concepts_done: doneCount,
          error: failedCount > 0 ? failedCount + ' concept(s) failed to index — re-ingest them' : null,
          failed_concepts: failedRows,
          // COMPLETE FRESH RECORD (review fix #12): deep-merge would preserve a
          // previous drain's queue context — null it like every other key.
          queue: null
        }
      });
      // Write the per-version ingest outcome to the version manifest so the
      // Versions menu can show status alongside the bundle download link.
      try {
        await versionService.updateVersionIngestStatus(repo.repo_id, repo.version || 0, {
          ingest_status: ingestStatus,
          concepts_indexed: doneCount,
          concepts_failed: failedCount
        });
      } catch (verErr) {
        logger.warn('Settle: version manifest ingest_status update failed (non-fatal)', {
          repo_id: repo.repo_id,
          version: repo.version,
          error: verErr && verErr.message
        });
      }
    } catch (err) {
      logger.warn('Settle: rag_ingestion finalize failed (non-fatal — serving flags are set)', {
        repo_id: repo.repo_id,
        error: err.message
      });
    }
    await audit('repo.ingest', repo.repo_id, actor, {
      ingested_version: repo.version || null,
      graph_name: graphName,
      description: 'Ingested version ' + (repo.version || '?') + ' — graph "' + graphName + '" is now serving'
    });
    logger.info('OKF repository ingested (version serving)', {
      repo_id: repo.repo_id,
      version: repo.version,
      graph_name: graphName
    });
    return {
      ok: true,
      action: 'ingest',
      lifecycle_state: 'publish',
      ingested_version: repo.version || null,
      graph_name: graphName
    };
  }

  /**
   * ARM THE RAG DRAIN — the single implementation of "let the worker start".
   *
   * Extracted 2026-10-14 from the `ingest` transition so that re-ingest can reach
   * the same state. The reason it must be shared, not reimplemented: on a
   * PUBLISHED repo `rag_drain_active` is false (publish clears it, and only this
   * function ever sets it true — verified: the ingest transition is the single
   * writer). The worker's claim query filters on `rag_drain_active == true`, so
   * a requeue without an arm leaves the rows invisible FOREVER. Two copies of this
   * block would drift; one is the point.
   *
   * @param {object} db arango handle
   * @param {string} repoId
   * @param {object} repo the loaded registry doc
   * @param {object} [actor]
   * @param {object} [opts]
   * @param {string} [opts.reason] 'ingest' | 're-ingest' — audit wording only
   * @returns {Promise<{pending:number, done:number}>} pending drives the caller's
   *   immediate-settle decision, so it MUST come back.
   */
  async function armRagDrain(db, repoId, repo, actor, opts = {}) {
    const reason = opts.reason || 'ingest';
    const pending = await conceptMetaService.countByIndexStatus(repoId, 'parsed');
    const done = await conceptMetaService.countByIndexStatus(repoId, 'indexed');
    // NAME AUTHORITY (David's v9 wedge, 2026-09-08): the drain must write the name
    // that WILL serve — stale row stamps made dataprep resurrect the dropped v8
    // graph (ensure-graph re-created it at 08:18:41). Stamp every row to this
    // drain's serving name right before arming.
    const drainGraphName = graphLifecycle.versionedGraphName(repo);
    // CAP-1: bind every row to the version being drained (the retrieval
    // enrichment join reads it — citations carry repo_id + bundle_version as
    // first-class data).
    await conceptMetaService.stampRepoGraphName(repoId, drainGraphName, repo.version != null ? repo.version : null);
    const ts = nowIso();
    await db.collection(REPOS).update(repoId, {
      rag_drain_active: true,
      // COMPLETE FRESH RECORD (David's card-lies catch, 2026-09-09): ArangoDB
      // update() DEEP-MERGES nested objects, so any key this write omits leaks
      // from the previous record — a stale failed_concepts from a prior failed
      // drain survived into a healthy completed card. Every key is written, every
      // time. Re-ingest depends on this too: the dialog reads the LIVE count from
      // /metrics rather than this snapshot, precisely because this wipes it.
      rag_ingestion: {
        status: pending > 0 ? 'draining' : 'completed',
        requested_at: ts,
        finished_at: pending > 0 ? null : ts,
        concepts_total: pending + done,
        concepts_done: done,
        error: null,
        failed_concepts: [],
        // COMPLETE FRESH RECORD (review fix #12): the previous drain's queue
        // context must not survive the deep-merge into this arm.
        queue: null
      },
      updated_at: ts
    });
    await audit('repo.rag_drain_armed', repoId, actor, {
      ingested_version: repo.version || null,
      description:
        (reason === 're-ingest'
          ? 'Re-ingest started — retrying failed concept(s) of version '
          : 'Ingest started — RAG ingestion of version ') +
        (repo.version || '?') +
        ' (' +
        pending +
        ' concept(s) to prepare)'
    });
    logger.info('OKF RAG drain armed', { repo_id: repoId, pending, version: repo.version, reason });
    return { pending, done };
  }

  // ── #2536 — PER-REPO TRANSITION SERIALIZATION ──
  // The 2026-12-11 double-publish (one repo, one steward, two POSTs a second
  // apart): both flows passed the from-state gate (read-then-act — both read
  // 'approve'), BOTH minted (the mint's self-heal absorbed the unique-index
  // collision as a second version), and the loser died on the winner's
  // requeue document locks — an unhandled ArangoError, HTTP 500 (#2536).
  // Serialization happens HERE, at the transition boundary, before any state
  // is read: a keyed promise-chain mutex makes the whole sequence per-repo
  // atomic. The loser WAITS, then re-reads the registry inside the lock and
  // answers through the EXISTING gates — a completed first publish refuses
  // the second with 409 PUBLISH_NO_CHANGES (the fingerprint guard, built
  // for the 2026-10-12 Bali triple-click), and a first publish that failed
  // mid-flow leaves the interrupted-publish retry path intact.
  // Single-process by design: okf-server is one container (compose + chart
  // single replica). A multi-replica deployment would additionally need a
  // DB-level claim (the issue's CAS sketch) — deliberately not built for a
  // topology that does not exist.
  // The gate SET lives here (one per concern); the MECHANISM is the ONE
  // keyed promise-chain gate (src/domain/import/keyed-gate.js — the one-home rule;
  // this was the idiom's fourth private copy). Entries persist one settled
  // promise per repository ever transitioned — bounded by repo count.
  //
  // #2537 — the direct version-mint endpoint (POST /:repo_id/versions, trigger
  // manual|crawl) runs under this SAME gate: the repository controller wraps
  // its mint call in withRepoTransition (exported below), so a mint racing a
  // publish serializes behind it instead of double-versioning through the
  // self-heal. The wrap lives at the CONTROLLER, never inside mintVersion:
  // the publish transition calls mintVersion while HOLDING this gate, and an
  // inner wrap would self-deadlock.
  //
  // #2537 — the structural hold bound (the #2536 review's altitude F2): a
  // transition that wedges must not leave its caller hanging forever. Past
  // OKF_TRANSITION_HOLD_BOUND_MS (default 600000; 0 disables) the CALLER is
  // answered 503 TRANSITION_HOLD_BOUND while the in-flight work continues and
  // the gate stays held until the work actually settles — the keyed gate
  // tracks the work, never the caller's bounded view, so a timed-out hold
  // can never let a second transition overlap a running one. A work that
  // settles after its bound fired is logged (late completion), not silently
  // dropped.
  const repoTransitionGates = new Map();
  // (#2537 reuse round) shared-lib parsePositiveInt — one env-int policy in
  // the repo, not another private spelling. min:0 preserves the 0-disables
  // contract; garbage AND whitespace-only values fall back to the 600000
  // default (a whitespace value silently disables nothing).
  const parseHoldBoundMs = () => parsePositiveInt(env.OKF_TRANSITION_HOLD_BOUND_MS, 600000, { min: 0 });
  const withRepoTransition = (repoId, fn) => {
    // (#2537 simplify round) the disable predicate lives ONCE — in
    // keyed-gate (its `!(boundMs > 0)` early return runs before any timer or
    // observer is wired), so these opts are fully inert when the bound is off
    // (0) and the ternary + `undefined` branch carried nothing. The per-call
    // parse stays — the lifecycle test mutates the env per test.
    const holdBoundMs = parseHoldBoundMs();
    return withKeyedGate(repoTransitionGates, repoId, fn, {
      holdBoundMs,
      boundError: () =>
        new LifecycleError(
          'TRANSITION_HOLD_BOUND',
          `the transition held the repo gate past ${holdBoundMs}ms — the underlying work continues in the background and the gate stays held until it settles; retry shortly (a half-done publish is completed by the interrupted-publish retry)`,
          503
        ),
      onBound: (key, ms) =>
        logger.error('[OKF-LIFECYCLE] transition exceeded the repo-gate hold bound — caller answered 503', {
          repo_id: key,
          hold_bound_ms: ms
        }),
      onLateSettle: (key, heldMs) =>
        logger.warn('[OKF-LIFECYCLE] transition settled after exceeding the hold bound (late completion)', {
          repo_id: key,
          held_ms: heldMs
        })
    });
  };

  /**
   * Apply ONE lifecycle transition.
   * @param {string} repoId
   * @param {string} action one of ACTIONS
   * @param {object} [actor] { sub, source_ip? }
   * @returns {Promise<{ok:true, action, lifecycle_state, ...transition-specific}>}
   */
  async function transition(repoId, action, actor, opts = {}) {
    const requestDeadline = Date.now() + PUBLISH_REQUEST_BUDGET_MS;
    const spec = TRANSITIONS[action];
    if (!spec) {
      throw new LifecycleError('VALIDATION_ERROR', `action must be one of ${ACTIONS.join('|')}`, 400);
    }
    // [DIAG 2026-09-15] Lifecycle 502 — verbose entry/exit per branch + try/finally
    // so the next failed publish leaves a trace in okf-server.log. Without this
    // we cannot see WHICH step (mint, export, requeue, audit) throws.
    logger.info('[OKF-LIFECYCLE] entry', { repo_id: repoId, action, actor_sub: actor && actor.sub });
    // #2536 — the whole transition serializes per repo (the keyed mutex
    // above): the loser WAITS, then re-reads the registry inside the lock
    // and answers through the existing gates. The .catch BELOW maps the
    // lock-timeout class to 409; it wraps the whole transition on purpose
    // (a lock timeout can surface from any branch's DB calls) but sits one
    // wrapper OUT — the body keeps its original shape and blame history.
    const gateHeldSince = now();
    const queuedBehind = repoTransitionGates.get(repoId) ? now() : 0; // a predecessor exists
    return withRepoTransition(repoId, () => {
      if (queuedBehind) {
        // (altitude): the wait is the mechanism's whole story — make it
        // visible in the log (the span starts inside the lock, so traces
        // never see the queue time).
        logger.info('[OKF-LIFECYCLE] transition gate acquired after waiting', {
          repo_id: repoId,
          action,
          waited_ms: now() - queuedBehind
        });
      }
      return withSpan('okf.lifecycle.transition', async (span) => {
        span.setAttribute('okf.repo_id', repoId);
        span.setAttribute('okf.lifecycle.action', action);
        const db = await getDb();
        const repo = await loadRepo(db, repoId);
        logger.info('[OKF-LIFECYCLE] loaded repo', {
          repo_id: repoId,
          state: repo.lifecycle_state,
          version: repo.version,
          ingested_version: repo.ingested_version
        });

        // BUILDING GATE — before the transition table so a building repo hears
        // "still building", never "invalid transition". Retract is exempt (a
        // serving repo can never be building: publish already required all-indexed).
        if (action !== 'retract') {
          const blocker = await buildingBlocker(repo);
          if (blocker) {
            span.setAttribute('okf.lifecycle.blocked', blocker.code);
            throw blocker;
          }
        }

        // SOURCES-BUSY GATE (Story 7.7, David 2026-09-14) — ingest-only: a repo
        // built from document-repository files cannot drain while its source
        // documents still serve the free-form corpus. Before the transition
        // table so the caller hears "retract your sources", never "invalid
        // transition". (Structurally inert for crawl repos: no source_documents[].)
        if (action === 'ingest') {
          const sourcesBlocker = await sourcesBusyBlocker(repo);
          if (sourcesBlocker) {
            span.setAttribute('okf.lifecycle.blocked', sourcesBlocker.code);
            throw sourcesBlocker;
          }
        }

        if (!spec.from.includes(repo.lifecycle_state)) {
          // VALID NEXT ACTIONS (#1630): `details.allowed` is the list of ACTIONS
          // valid from the CURRENT state — not the from-states of the refused
          // action. The old shape carried state names under an action-shaped key
          // and the message printed them the same way, so a consumer (or a human)
          // reading publish-from-retracted saw "allows: approve, publish" and
          // reasonably concluded the transition was allowed — it is not, by the
          // 2026-09-11 Kenya ruling (a retracted repo's ONLY exit is submit).
          // The error handler passes client-error `details` through verbatim;
          // STRUCTURED BODY (David's wizard-idempotency directive, 2026-09-04).
          const allowedActions = ACTIONS.filter((a) => TRANSITIONS[a].from.includes(repo.lifecycle_state));
          const e = new LifecycleError(
            'INVALID_TRANSITION',
            `'${action}' is not allowed from lifecycle state '${repo.lifecycle_state}' (valid next actions: ${
              allowedActions.join(', ') || 'none'
            })`,
            409
          );
          e.details = { current_state: repo.lifecycle_state, allowed: allowedActions };
          throw e;
        }

        if (action === 'submit' || action === 'approve') {
          await db.collection(REPOS).update(repoId, { lifecycle_state: spec.to, updated_at: nowIso() });
          await audit(`repo.${action}`, repoId, actor, {
            from: repo.lifecycle_state,
            to: spec.to,
            description: action === 'submit' ? 'Submitted for review' : 'Approved (review sign-off)'
          });
          logger.info('OKF lifecycle transition', { repo_id: repoId, action, to: spec.to });
          return { ok: true, action, lifecycle_state: spec.to };
        }

        if (action === 'publish') {
          // [DIAG 2026-09-15] Mark every step so we can see exactly where the
          // publish dies (entry / conceptCount / mint / fresh / export / requeue).
          logger.info('[OKF-PUBLISH] step=entry', { repo_id: repoId, current_state: repo.lifecycle_state });
          // A SERVING repo is READ ONLY (David, 2026-08-30): publishing a new
          // version requires retracting first — content cannot change while the
          // graph serves, so a publish-while-serving would mint an identical
          // version and desync the versioned graph name.
          if (repo.ingested_at) {
            throw new LifecycleError(
              'REPO_READ_ONLY',
              'repository is serving (ingested) — retract it before publishing a new version',
              409
            );
          }
          // PUBLISH IDEMPOTENCY (live 2026-10-12: Bali minted v18/v19/v20 in
          // eight seconds from three clicks, each requeuing all 1001 meta rows
          // for a full re-drain, while an ingest was running). Nothing changed
          // between those clicks, so the extra versions were pure churn: a new
          // bundle, a new graph name, a whole corpus re-drained.
          //
          // Compare the concepts as they stand NOW against the fingerprint the
          // current version recorded. Equal means "this exact content is already
          // published as v{N}" — refuse with a 409 naming that version instead of
          // minting an identical one. Bypassed when the repo has never published
          // (no fingerprint to compare) so the FIRST publish always proceeds.
          const [liveFingerprint, currentFingerprint] = await Promise.all([
            versionService.currentFingerprint(repoId),
            // Round 11: the repo's CURRENT version keys the manifest lookup —
            // see fingerprintOfCurrentVersion (the bare-id lookup was dead).
            versionService.fingerprintOfCurrentVersion(repoId, repo.version)
          ]);
          // Round 20, #80801: set when the bypass below fires — the publish then
          // COMPLETES repo.version instead of minting the next one (see the mint
          // guard below). A boolean, not the version number (review !622, #80935):
          // the VALUE was never read — the export version comes from `fresh`, the
          // re-read registry — so the variable only ever answered one question
          // ("must the mint be skipped?"). Keeping the number invited the next
          // edit to feed it to the export and silently publish the wrong version.
          let isCompletingInterruptedPublish = false;
          if (currentFingerprint && currentFingerprint === liveFingerprint) {
            // Review !622 wave 2 (#78657): a publish that died BETWEEN mint and
            // export leaves the fingerprint recorded on the minted version with
            // no bundle artifact in the doc-repo. Treating that state as "no
            // changes" deadlocked the retry — every re-publish answered 409 and
            // the version never got its zip. The refusal is only true when the
            // current version actually HAS its bundle; otherwise this call IS
            // the retry — fall through and let the export run.
            const currentHasBundle = (repo.bundles || []).some(
              (b) => b && b.bundle_version === repo.version && b.file_id
            );
            if (currentHasBundle) {
              logger.info('[OKF-PUBLISH] step=noop (content unchanged)', {
                repo_id: repoId,
                version: repo.version
              });
              throw new LifecycleError(
                'PUBLISH_NO_CHANGES',
                `nothing has changed since version ${repo.version} — edit or annotate a concept first ` +
                  '(correcting PII via scan-and-accept also counts). Retracting and re-publishing does NOT force a new version.',
                409
              );
            }
            logger.warn('[OKF-PUBLISH] step=noop-guard bypassed (interrupted publish)', {
              repo_id: repoId,
              version: repo.version,
              reason: 'fingerprint matches but the version has no bundle artifact — completing the interrupted publish'
            });
            isCompletingInterruptedPublish = true;
          }
          // An empty repo must not publish — the mint would snapshot zero concepts.
          logger.info('[OKF-PUBLISH] step=counting concepts', { repo_id: repoId });
          const conceptCount = (
            await (
              await db.query(`FOR m IN ${META} FILTER m.repo_id == @repo_id COLLECT WITH COUNT INTO c RETURN c`, {
                repo_id: repoId
              })
            ).all()
          )[0];
          logger.info('[OKF-PUBLISH] step=concepts-counted', { repo_id: repoId, count: conceptCount });
          if (!conceptCount) {
            throw new LifecycleError(
              'PUBLISH_EMPTY',
              'repository has no concepts — add content before publishing',
              409
            );
          }
          // THE CONCEPT-DOCUMENT CEILING — the publish gate (the plan's §7:
          // "defence in depth, placed correctly … before mintVersion, alongside the
          // existing count check — not after the frontmatter gate, which runs after
          // the version is minted and the bundle stored and so rejects having
          // already created state").
          //
          // WHY IT IS HERE AND NOT LATER: everything after this point creates
          // state. `mintVersion` bumps repo.version; the export stores the bundle.
          // A refusal AFTER the mint rejects having already burned a version
          // number and stored a half-published artifact — the exact defect the
          // plan names. A refusal HERE burns nothing.
          //
          // WHY IT EXISTS AT ALL when the editor already refuses an over-ceiling
          // save: the editor is one write path. A concept can also reach the
          // corpus by an import that predates the ceiling, by a re-ingest of a
          // legacy document, or by a future path that bypasses the writer. This
          // gate is the backstop that makes "no oversized concept may persist by
          // any path" true of the PUBLISH boundary too.
          // One ladder run answers both the number and the lever that moved it
          // (#1205) — two reads two lines apart were two derivations.
          const { ceiling, source: ceilingSource } = effectiveCeiling();
          // The READ lives in concept-meta-service (the owner of the
          // `okf_concepts_meta` collection). It is called from HERE, next to the
          // concept-count check and before the mint.
          const { count: oversized, offenders } = await conceptMetaService.listOverCeiling(repoId, ceiling, 10);
          if (oversized) {
            // Name the offenders — a bare count leaves the curator with nothing to
            // act on. The list is capped so a pathological corpus cannot produce a
            // 10 kB error body; the count in the message carries the full total.
            const named = offenders.map((o) => `"${o.concept_id}" (${o.chars} characters)`).join(', ');
            logger.info('[OKF-PUBLISH] step=ceiling gate refused the publish', {
              repo_id: repoId,
              oversized_count: oversized,
              ceiling,
              offenders: offenders.map((o) => o.concept_id)
            });
            throw new LifecycleError(
              'CONCEPT_TOO_LARGE',
              `${oversized} concept(s) in this repository are over the ${ceiling}-character ceiling (${ceilingSource}): ${named}` +
                (oversized > offenders.length ? `, and ${oversized - offenders.length} more` : '') +
                '. Their context is truncated at ingestion, so their deep chunks are embedded against a ' +
                'description of the start of the document. Split them into smaller concepts, or raise ' +
                "OKF_MAX_CONCEPT_DOC_CHARS if the served model's context window allows a larger document.",
              409
            );
          }
          logger.info('[OKF-PUBLISH] step=ceiling gate passed', { repo_id: repoId, ceiling });
          // The mint is the REAL publish gate (PII-complete, all-indexed,
          // conformance-clean; 409 PUBLISH_GATE_BLOCKED / DRAIN_IN_PROGRESS pass
          // through untouched). It bumps repo.version to N.
          // A recorded steward acknowledgement (pii_ack) waives the PII 'hit'
          // gate (reviewed public entities); a scanner 'error' still blocks.
          //
          // Round 20, #80801: an interrupted publish ALREADY minted this version
          // — the manifest exists and carries the fingerprint the bypass matched.
          // Minting again would bump the counter to N+1 and strand version N as
          // an orphan manifest with no bundle, one publish burning TWO version
          // numbers. Skip the mint and let the export below re-export the SAME
          // version (exportBundle is idempotent per version). The mint gates
          // passed when the manifest was first written and the fingerprint match
          // proves the content unchanged, so re-running them would only re-assert
          // the same snapshot.
          // #2431 — the currency decision, made ONCE and used everywhere: the
          // interrupted-publish completion bypass (whose fingerprint cannot see
          // the ack/scan-time dimension), the mint, and the audit. A stale or
          // revoked ack with hits remaining never completes into serving.
          let ackCurrent = false;
          if (isCompletingInterruptedPublish) {
            const remainingHits = await ackCurrency.countRepoPiiHits(repoId);
            ackCurrent = repo.pii_ack ? await ackCurrency.isRepoPiiAckCurrentForRepo(repo) : false;
            if (remainingHits > 0 && !ackCurrent) {
              throw new LifecycleError(
                'PII_GATE_BLOCKED',
                'the interrupted publish can only complete with a current PII acknowledgement or zero flagged concepts — the acknowledgement predates the last scan or was revoked (#2431)',
                409
              );
            }
          }
          if (!isCompletingInterruptedPublish) {
            // #2431: the acknowledgement rides the currency rule, never a bare
            // truthiness — a stale ack (a rescan re-bucketed rows after it) keeps
            // blocking, and the gate can NAME the stale ack it was handed. No ack,
            // no count query (the common path keeps its query shape).
            ackCurrent = repo.pii_ack ? await ackCurrency.isRepoPiiAckCurrentForRepo(repo) : false;
            logger.info('[OKF-PUBLISH] step=minting', {
              repo_id: repoId,
              pii_acknowledged: ackCurrent,
              pii_ack_current: ackCurrent
            });
            await versionService.mintVersion(
              repoId,
              { trigger: 'publish', acknowledgePii: ackCurrent, piiAck: repo.pii_ack || null },
              actor
            );
            logger.info('[OKF-PUBLISH] step=minted', { repo_id: repoId });
          }
          // Re-read the registry (post-mint version bump — or unchanged when
          // completing an interrupted publish: the export then re-uses version N).
          const fresh = await loadRepo(db, repoId);
          // Export the bundle zip — THE repo+version artifact in the doc-repo.
          // A failure here fails the publish (lifecycle unchanged; retryable).
          logger.info('[OKF-PUBLISH] step=exporting bundle', { repo_id: repoId, new_version: fresh.version });
          let bundle;
          try {
            bundle = await bundleExportService.exportBundle(fresh, actor);
          } catch (exportErr) {
            logger.error('[OKF-PUBLISH] step=export FAILED', {
              repo_id: repoId,
              new_version: fresh.version,
              error_code: exportErr && exportErr.code,
              error_message: exportErr && exportErr.message,
              error_status: exportErr && exportErr.status,
              stack: exportErr && exportErr.stack
            });
            throw exportErr;
          }
          logger.info('[OKF-PUBLISH] step=exported', { repo_id: repoId, file_id: bundle.file_id });
          // WS3 (David, 2026-09-25): bundles live forever per the live-forever
          // policy — replace the single-slot `bundle` with an append-only
          // `bundles` array. Existing entries are preserved. The worker's
          // bundle cache (repo_id → file_id) is re-pointed at the most-recent
          // zip; older zips remain queryable via the Versions menu.
          // Read existing bundles first (publish is a single-writer path —
          // route's requireRepoScope + publish gate), then write the merge.
          // AWAIT-BUGFIX (2026-10-08, live smoke): missing outer await made
          // existingBundles a Promise → prevBundles was ALWAYS [] and every
          // publish's bundle merge silently dropped all prior version entries.
          const existingBundles = await (
            await db.query('FOR r IN okf_repositories FILTER r._key == @rid RETURN r.bundles', { rid: repoId })
          ).all();
          const prevBundles = (existingBundles && existingBundles[0]) || [];
          // Story 1.7 (2026-10-08, supersedes the Story 1.6 dedicated collection):
          // frontmatter is REQUIRED at publish time (independent of OKF_SEARCH_STYLE:
          // tagging+vectorization must run regardless so an operator can flip the
          // runtime search style without re-ingesting). The canonical store is now
          // `okf_repositories.frontmatter` (a doc field, additive) — the index.md
          // YAML is the curator-facing projection that writes through to this
          // field. Hook fires AFTER mintVersion + bundleExport succeed and BEFORE
          // the lifecycle_state=publish write. A failure here leaves the repo at
          // 'approve': 409 FRONTMATTER_REQUIRED (missing/invalid frontmatter),
          // 409 FRONTMATTER_INCONSISTENT or FRONTMATTER_VALIDATION_INCOMPLETE
          // (auto-tag validation), 503 FRONTMATTER_VALIDATION_FAILED or
          // FRONTMATTER_SUGGEST_FAILED (upstream/store faults). The operator can
          // retry once the frontmatter is set (via the wizard's Refresh
          // suggestions + save flow in the index.md YAML, or via direct PATCH
          // on the repo's frontmatter field).
          logger.info('[OKF-PUBLISH] step=frontmatter gate', { repo_id: repoId });
          try {
            const frontmatterService = frontmatter();
            const db = await getDb();
            const suppliedFm = (opts && opts.payload && opts.payload.frontmatter) || null;
            // 1. The repo doc is the source of truth — read what's already there
            //    (the curator may have authored via the editor's center pane in
            //    a previous edit) and use it as the publish-time tag set.
            const repoRow = await // LIFECYCLE-FRONT-BUGFIX (2026-10-08): the previous query was
            // 'RETURN r.frontmatter, r.name' — AQL doesn't allow returning
            // multiple comma-separated expressions (the parser barks at
            // "unexpected ','"). The publish path crashed with 400 on
            // every publish. Return a single document; we only need
            // r.frontmatter downstream.
            // AWAIT-BUGFIX (2026-10-08, live smoke): the outer await was
            // ALSO missing — repoRow was a Promise, existingFm always null,
            // and the publish gate silently PASSED (fell to the auto-suggest
            // branch) while the stored frontmatter was ignored.
            (
              await db.query('FOR r IN okf_repositories FILTER r._key == @rid RETURN r.frontmatter', {
                rid: repoId
              })
            ).all();
            const existingFm = (repoRow && repoRow[0]) || null;
            const supplied = suppliedFm || existingFm;
            // 2. Gate: ≥3 topic + ≥1 forbidden. Story 1.7 simplified
            //    (2026-10-08, per David): every value in the frontmatter
            //    counts — there is no per-row approved stamp. The curator
            //    edits the tags either via the chip UI or directly in the
            //    index.md YAML center pane; both routes persist to
            //    okf_repositories.frontmatter via the same write-through.
            //    ONE policy for both sources: a curator-supplied set and an
            //    LLM-suggested one answer the same floor (#3014).
            if (supplied) {
              const { topicCount, forbiddenCount } = assertRoutingFloors(
                supplied,
                'Open the repo in the editor and add frontmatter to the index.md YAML before publish.'
              );
              // 3. Write-through to okf_repositories.frontmatter (canonical
              //    store) — sets updated_at + updated_by. The retriever reads
              //    this on the next query; the index.md YAML is the curator's
              //    view, not the canonical store.
              await frontmatterService.writeFrontmatterToRepoDoc(repoId, supplied, {
                actor,
                version: bundle.bundle_version
              });
              logger.info('[OKF-PUBLISH] frontmatter write-through OK', {
                repo_id: repoId,
                topic: topicCount,
                forbidden: forbiddenCount
              });
              // 3a. Story 1.7a — build the vectorized head from the
              //     just-written frontmatter. Embeds each tag via the
              //     shared TEI service, averages per-field combined
              //     vectors into a single bundle-level vector, stores
              //     it on okf_repositories.head. The retriever reads
              //     this for query routing (additive — doesn't replace
              //     the existing query-affinity routing from Story 1.3).
              //     Best-effort: a TEI outage must not block the
              //     publish — the frontmatter is already on the doc;
              //     a curator can re-run the head build later.
              try {
                await frontmatterService.buildVectorizedHead(repoId, supplied, {
                  actor,
                  version: bundle.bundle_version,
                  budgetMs: Math.max(0, requestDeadline - Date.now())
                });
                logger.info('[OKF-PUBLISH] vectorized head built', { repo_id: repoId });
              } catch (headErr) {
                logger.warn('[OKF-PUBLISH] vectorized head build FAILED (continuing)', {
                  repo_id: repoId,
                  error: headErr && headErr.message
                });
              }
            } else {
              // 4. No frontmatter in the repo doc and none supplied — run the
              //    LLM auto-suggest path (the same as Story 1.6, but the
              //    write target is the repo doc, not the old collection).
              const autoTagBudgetMs = Math.max(1, requestDeadline - Date.now() - PUBLISH_POST_VALIDATION_RESERVE_MS);
              let suggested;
              try {
                suggested = await frontmatterService.suggestTags(repoId, { llmTimeoutMs: autoTagBudgetMs });
              } catch (suggestErr) {
                const message = suggestErr && suggestErr.message ? suggestErr.message : String(suggestErr);
                logger.warn('[OKF-PUBLISH] frontmatter suggestion failed', {
                  repo_id: repoId,
                  error: message,
                  status: suggestErr && suggestErr.status
                });
                const deterministicSuggestCodes = new Set(['NO_CONCEPTS', 'REPO_NOT_FOUND']);
                if (
                  frontmatterService.FrontmatterError &&
                  suggestErr instanceof frontmatterService.FrontmatterError &&
                  deterministicSuggestCodes.has(suggestErr.code) &&
                  Number.isInteger(suggestErr.status)
                ) {
                  throw new LifecycleError(suggestErr.code, message, suggestErr.status);
                }
                throw new LifecycleError(
                  'FRONTMATTER_SUGGEST_FAILED',
                  'Auto-tag frontmatter suggestion failed: ' + message,
                  503
                );
              }
              // The floors are checked BEFORE validation spends LLM/TEI
              // budget: an under-filled set is knowable from the counts, and
              // validating it first let a validation verdict mask the floor.
              assertRoutingFloors(
                suggested,
                'Open the repo in the editor and complete the index.md YAML before publish.'
              );
              let validation;
              try {
                const validationBudgetMs = Math.max(
                  0,
                  requestDeadline - Date.now() - PUBLISH_POST_VALIDATION_RESERVE_MS
                );
                validation = await frontmatterService.validateFrontmatter(repoId, suggested, {
                  maxDurationMs: validationBudgetMs
                });
              } catch (validationErr) {
                validation = {
                  validated: false,
                  inconsistencies: [],
                  validation_error:
                    validationErr && validationErr.message ? validationErr.message : String(validationErr)
                };
              }
              if (!validation.validated) {
                if (validation.validation_error) {
                  logger.warn('[OKF-PUBLISH] frontmatter validation failed', {
                    repo_id: repoId,
                    error: validation.validation_error
                  });
                  throw new LifecycleError(
                    'FRONTMATTER_VALIDATION_FAILED',
                    'Auto-tagged frontmatter validation failed: ' + validation.validation_error,
                    503
                  );
                }
                const flagged = Array.isArray(validation.inconsistencies) ? validation.inconsistencies : [];
                if (!flagged.length) {
                  const entries = Array.isArray(validation.unvalidated) ? validation.unvalidated : [];
                  const unvalidated = countUnvalidatedTags(entries);
                  const reasonCounts = new Map();
                  for (const entry of entries) {
                    const reason = (entry && entry.reason) || 'unknown';
                    const count = entry && entry.tag ? 1 : Number(entry && entry.skipped_tags) || 1;
                    reasonCounts.set(reason, (reasonCounts.get(reason) || 0) + count);
                  }
                  const reasons = Object.fromEntries(reasonCounts);
                  const reasonText = [...reasonCounts].map(([reason, count]) => `${reason}: ${count}`).join(', ');
                  const affected = entries
                    .map(
                      (entry) =>
                        `${(entry && entry.tag) || 'unknown'}:${(entry && entry.reason) || 'unknown'}` +
                        (entry && entry.error ? ` (${entry.error})` : '')
                    )
                    .join(', ');
                  let windowHint = '';
                  if (reasonCounts.has('window_unknown')) {
                    windowHint =
                      ' Without an active model override, set DATAPREP_MAX_MODEL_LEN to the served model window.';
                  } else if (reasonCounts.has('window_too_small')) {
                    windowHint = ' Use a model with a larger context window or a smaller validation sample.';
                  }
                  logger.warn('[OKF-PUBLISH] frontmatter validation incomplete', {
                    repo_id: repoId,
                    unvalidated,
                    reasons
                  });
                  throw new LifecycleError(
                    'FRONTMATTER_VALIDATION_INCOMPLETE',
                    'Auto-tagged frontmatter validation incomplete — ' +
                      unvalidated +
                      ' unvalidated tag(s)' +
                      (reasonText ? ` (${reasonText})` : '') +
                      (affected ? `: ${affected}` : '') +
                      '.' +
                      windowHint +
                      ' Retry publish or review the suggested frontmatter in the index.md YAML.',
                    409
                  );
                }
                logger.warn('[OKF-PUBLISH] frontmatter validation flagged inconsistencies', {
                  repo_id: repoId,
                  inconsistencies: flagged.length
                });
                throw new LifecycleError(
                  'FRONTMATTER_INCONSISTENT',
                  'Auto-tagged frontmatter failed consistency check (' +
                    flagged.length +
                    ' inconsistencies) — curator must review before publish. ' +
                    'Open the repo in the editor and approve the LLM-suggested ' +
                    'frontmatter in the index.md YAML.',
                  409
                );
              }
              // Pre-approve the LLM output (the operator is opting in to
              // auto-suggest by going through the publish flow without
              // supplying frontmatter) and write to the repo doc.
              const approved = [];
              const now = new Date().toISOString();
              for (const field of ['topic', 'entity', 'forbidden', 'keyword']) {
                const arr = Array.isArray(suggested[field]) ? suggested[field] : [];
                for (const value of arr) {
                  if (value)
                    approved.push({
                      field,
                      value,
                      approved_at: now,
                      approved_by: actor && actor.user_id ? actor.user_id : 'auto-publish'
                    });
                }
              }
              for (const field of ['scope', 'summary']) {
                const v = suggested[field];
                if (v)
                  approved.push({
                    field,
                    value: v,
                    approved_at: now,
                    approved_by: actor && actor.user_id ? actor.user_id : 'auto-publish'
                  });
              }
              await frontmatterService.writeFrontmatterToRepoDoc(
                repoId,
                { ...suggested, _approved: approved },
                { actor, version: bundle.bundle_version }
              );
              // The counts come from the SAME verdict the gate above used, so
              // the log can never disagree with what was enforced (#3032).
              const approvedFloor = routingFloorVerdict(suggested);
              logger.info('[OKF-PUBLISH] auto-suggested + auto-approved frontmatter', {
                repo_id: repoId,
                topic: approvedFloor.topicCount,
                forbidden: approvedFloor.forbiddenCount
              });
              // 4a. Story 1.7a — same head build as the supplied path
              //     (see comment block above). Best-effort.
              try {
                await frontmatterService.buildVectorizedHead(repoId, suggested, {
                  actor,
                  version: bundle.bundle_version,
                  budgetMs: Math.max(0, requestDeadline - Date.now())
                });
                logger.info('[OKF-PUBLISH] vectorized head built (auto-suggest)', { repo_id: repoId });
              } catch (headErr) {
                logger.warn('[OKF-PUBLISH] vectorized head build FAILED (continuing, auto-suggest)', {
                  repo_id: repoId,
                  error: headErr && headErr.message
                });
              }
            }
          } catch (fmErr) {
            if (fmErr instanceof LifecycleError) throw fmErr;
            logger.error('[OKF-PUBLISH] step=frontmatter gate FAILED', {
              repo_id: repoId,
              error_code: fmErr && fmErr.code,
              error_message: fmErr && fmErr.message,
              stack: fmErr && fmErr.stack
            });
            throw new LifecycleError(
              'FRONTMATTER_REQUIRED',
              'Frontmatter publish failed: ' +
                (fmErr && fmErr.message ? fmErr.message : 'unknown error') +
                '. Open the repo in the editor and add frontmatter to the index.md YAML before publish.',
              409
            );
          }
          logger.info('[OKF-PUBLISH] step=frontmatter gate OK', { repo_id: repoId });
          // Round 21c (#80943): a retry of an INTERRUPTED publish reuses the
          // already-stored zip (the doc-repo answers with the existing file for
          // the same (repo_id, bundle_version)). ROUND 23 (review 81254): the
          // double-append guard here was UNREACHABLE — the PUBLISH_NO_CHANGES
          // gate refuses a publish whose current version is already listed with
          // a file_id, and the interrupted-publish retry this path serves
          // guarantees NO listing exists — so the guard's "already listed" arm
          // was dead (and encoded a different predicate than the gate's).
          // Deletion kills the dead-arm mutant with it; the single-listing
          // property is owned by the state machine + the doc-repo's reuse.
          // ROUND 25 (review 83373): the 4 identity fields were inlined TWICE
          // (the bundles[] entry and the legacy single slot) — one literal, so
          // a future field rename cannot drift between the two representations
          // of one publish identity.
          const bundleIdentity = {
            file_id: bundle.file_id || null,
            file_name: bundle.file_name,
            bundle_version: bundle.bundle_version,
            stored_at: bundle.stored_at
          };
          await db.collection(REPOS).update(repoId, {
            lifecycle_state: spec.to,
            bundles: [
              ...prevBundles,
              {
                ...bundleIdentity,
                ingest_status: null,
                concepts_indexed: 0,
                concepts_failed: 0,
                settled_at: null
              }
            ],
            // Keep the legacy single-slot field populated too — the worker's
            // getBundleFileId + the ingest guard at :532 read repo.bundle.file_id.
            bundle: bundleIdentity,
            ingested_at: null, // the NEW version is not serving until ingested
            ingested_version: null,
            rag_drain_active: false, // the drain served its purpose — the mint guaranteed all-indexed
            updated_at: nowIso()
          });
          // P0 hot-fix (David's re-test, 2026-09-08): the mint's all-indexed gate
          // read the OLD drain's state — requeue every row so the NEXT ingest
          // actually drains the NEW version's content (fm/label edits included).
          // Without this, a publish→ingest after edits promoted an empty graph
          // (population was always a side effect of INDEXING, never of promote).
          // Fatal on failure: without the requeue the re-drain silently no-ops.
          const requeuedPublish = await conceptMetaService.requeueRepoForRedrain(repoId, {
            graphName: graphLifecycle.versionedGraphName({ name: repo.name, version: bundle.bundle_version })
          });
          logger.info('OKF publish requeued meta rows for re-drain', {
            repo_id: repoId,
            requeued: requeuedPublish,
            graph_name: bundle.bundle_version
              ? graphLifecycle.versionedGraphName({ name: repo.name, version: bundle.bundle_version })
              : undefined
          });
          await audit('repo.publish', repoId, actor, {
            bundle_version: bundle.bundle_version,
            bundle_file_name: bundle.file_name,
            pii_acknowledged: ackCurrent || undefined,
            description:
              'Published version ' +
              bundle.bundle_version +
              ' — bundle "' +
              bundle.file_name +
              '" stored in the document repository'
          });
          logger.info('OKF repository published', {
            repo_id: repoId,
            bundle_version: bundle.bundle_version,
            bundle_file_name: bundle.file_name
          });
          return {
            ok: true,
            action,
            lifecycle_state: spec.to,
            bundle_version: bundle.bundle_version,
            bundle
          };
        }

        if (action === 'unpublish') {
          // 2026-09-25: Reverse transition from Published to In Review for unbundling
          // and rework scenarios. The bundle zip remains published but the repo
          // reverts to reviewable state for corrections.
          logger.info('[OKF-UNPUBLISH] unpublishing repository', {
            repo_id: repoId,
            current_state: repo.lifecycle_state
          });

          // Update repository state to 'review'
          await db.collection(REPOS).update(repoId, {
            lifecycle_state: spec.to,
            ingested_at: null, // Clear serving status
            ingested_version: null,
            updated_at: nowIso()
          });

          // Audit the unpublish action
          await audit('repo.unpublish', repoId, actor, {
            from: repo.lifecycle_state,
            to: spec.to,
            description: 'Unpublished — reverted to In Review status for unbundling and rework'
          });

          logger.info('OKF repository unpublished', { repo_id: repoId });
          return {
            ok: true,
            action,
            lifecycle_state: spec.to
          };
        }

        if (action === 'ingest') {
          if (!repo.bundle || !repo.bundle.file_id) {
            throw new LifecycleError('NO_BUNDLE', 'no published bundle artifact — publish the repository first', 409);
          }
          if (repo.ingested_at && repo.ingested_version === repo.version) {
            return { ok: true, action, lifecycle_state: repo.lifecycle_state, already: true }; // idempotent
          }
          // INGEST = THE RAG BOUNDARY (David, 2026-09-04, 6-step workflow): this
          // transition starts the RAG ingestion of the published version —
          // chunking, vectorization, knowledge-graph construction. NOTHING is
          // chunked before this point: import/edit/review/publish are
          // dataprep-free. The version starts serving when the drain completes
          // (the worker settles via _settleIngest; immediate here when there is
          // nothing left to drain).
          const { pending, done } = await armRagDrain(db, repoId, repo, actor, { reason: 'ingest' });
          if (pending === 0) {
            // Everything already drained (re-ingest) — settle immediately.
            const fresh = await loadRepo(db, repoId);
            const settled = await _settleIngest(db, fresh, actor);
            if (settled && settled.busy) {
              // REVIEW FIX #10: busy conflates "a concurrent settler holds the
              // lease" with "the repo was disarmed mid-window" — only the first
              // is a success being achieved by someone else. Verify: a real
              // delegated settle leaves ingested_at SET; anything else is an
              // honest 409 (the steward retries, no fabricated success).
              const cur = await loadRepo(db, repoId);
              if (cur && cur.ingested_at) {
                logger.info('OKF ingest: settle delegated to the concurrent settler holding the lease', {
                  repo_id: repoId,
                  version: repo.version
                });
                return { ok: true, action, lifecycle_state: 'publish', settle_delegated: true };
              }
              throw new LifecycleError(
                'SETTLE_BUSY',
                'the repository is not armed for a settle and no concurrent settler completed it — retry ingest',
                409
              );
            }
            return settled;
          }
          // Async: the worker drains, then settles (promotes the serving graph).
          return {
            ok: true,
            action,
            lifecycle_state: repo.lifecycle_state, // stays 'publish' until drained
            ingesting: true,
            rag_ingestion: {
              status: 'draining',
              concepts_total: pending + done,
              concepts_done: done
            }
          };
        }

        // action === 'retract'
        // NOT_INGESTED only when there is genuinely nothing to tear down: no
        // settled ingest AND no drain in flight. A MID-DRAIN repo (rag_drain_active,
        // the wedge-recovery escape — see the drain-freeze amendment below) MUST be
        // retractable: the graph drop below is idempotent and the requeue resets
        // the partial index stamps. Live 2026-09-15 (Bali-wikipedia-LLM): the drain
        // died at 6/1001 concepts and this guard refused the teardown with
        // NOT_INGESTED while 6 concepts sat indexed and the drain stayed armed.
        if (!repo.ingested_at && repo.rag_drain_active !== true) {
          throw new LifecycleError('NOT_INGESTED', 'repository is not ingested — nothing to retract', 409);
        }
        // D-C (#981, David's Stage-1 ruling): retract DROPS the serving graph with
        // ALL underlying collections — a retracted repository stays visible and
        // editable (its meta rows are KEPT; this is deliberately NOT the delete
        // cascade) but nothing serves, and re-ingest rebuilds the graph born-right
        // from the meta rows. The former rename-demote left the graph in place —
        // the Stage-1 defect David caught on Kenya. D-C amendment (David,
        // 2026-09-08: "retract MUST just drop the graph" + "fail and stall
        // silently is NOT acceptable"): a teardown failure now FAILS the retract
        // loudly — the state never flips on a half-drop. The drop is idempotent
        // (404-class = already gone), so a refused retract is safely re-runnable;
        // the flip happens only after the teardown AND the requeue both succeed.
        let dropped;
        try {
          dropped = await graphRetract.dropRepoGraphsForRepo(repoId);
        } catch (err) {
          logger.error('OKF retract graph teardown FAILED — retract refused', {
            repo_id: repoId,
            error: err.message
          });
          throw new LifecycleError(
            'GRAPH_TEARDOWN_FAILED',
            'the serving graph could not be dropped (' +
              err.message +
              ') — nothing was retracted; retry once the database is healthy',
            500
          );
        }
        logger.info('OKF retract graph teardown done', { repo_id: repoId, dropped: dropped.length });
        // P0 hot-fix (David's re-test, 2026-09-08): the meta rows ARE the drain
        // queue — with the graph gone, 'indexed' stamps are meaningless and the
        // re-ingest would promote an EMPTY graph (the exact defect David hit).
        // Requeue every row so retract→ingest rebuilds, and fail the retract (not
        // fail-soft) if the reset fails — a half-retracted repo would strand the
        // empty-graph bug. (The graph drop above is idempotent, so a retry heals.)
        const requeued = await conceptMetaService.requeueRepoForRedrain(repoId, {
          graphName: graphLifecycle.draftGraphName(repo)
        });
        logger.info('OKF retract requeued meta rows for re-drain', { repo_id: repoId, requeued });
        await db.collection(REPOS).update(repoId, {
          lifecycle_state: spec.to, // 'retracted' — a pulled repo must stay VISIBLE
          ingested_at: null,
          ingested_version: null,
          ingested_graph_name: null,
          // DRAIN FREEZE completion (David, 2026-09-12): retract is the ONE
          // mutation allowed mid-drain (the wedge-recovery escape) — so it must
          // also DISARM the freeze, or a retracted repo stays frozen forever.
          // The drain record is cancelled honestly (the card-lies rule: write
          // the COMPLETE shape, never a partial merge).
          rag_drain_active: false,
          rag_ingestion: {
            status: 'cancelled',
            error: 'drain cancelled — the repository was retracted mid-ingest',
            concepts_total: 0,
            concepts_done: 0,
            failed_concepts: []
          },
          updated_at: nowIso()
        });
        // MARK EVERY BACKING FILE AS RETRACTED (2026-09-25, David's directive —
        // generalised 2026-10-12): when the repo goes out of service, the files it
        // owns in doc-repo MUST be marked Retracted too — otherwise they stay at
        // dataprep.status='Ingested' and remain queryable / downloadable /
        // re-importable for a repository that serves nothing.
        //
        // This used to mark EXACTLY ONE bundle: it fetched `is_bundle=true&limit=1`
        // and patched items[0]. But supersedeOldBundles was removed by the WS3
        // directive (bundles live forever — one zip per publish version), so a repo
        // with N published versions has N zips and retract left N-1 badged
        // 'Ingested'. Live-caught on Bali-wikipedia-LLM: v17/v18/v19/v20 zips all
        // existed while ingested_at was null, and only v17 — the zip that existed
        // at retract time — carried 'Retracted'. The admin list then showed three
        // INGESTED entries for a repository with nothing ingested.
        //
        // Retract marks rather than deletes: a RETRACTED repo is the EDIT state and
        // its only exit is submit -> review (lifecycle-service.js:75), so the hard
        // delete belongs to the delete cascade (repository-service.remove ->
        // backingFileService.hardDelete), not here.
        //
        // Best-effort and non-fatal, as before: the retract itself has already
        // succeeded (graph dropped, state flipped) and a doc-repo hiccup must never
        // undo that.
        try {
          await backingFileService.retractBackingFiles(repoId, { actor, reason: 'repository retracted' });
        } catch (bundleErr) {
          logger.warn('[OKF-LIFECYCLE] backing-file mark-Retracted failed (non-fatal)', {
            repo_id: repoId,
            err: bundleErr && bundleErr.message
          });
        }
        await audit('repo.retract', repoId, actor, {
          retracted_version: repo.ingested_version || null,
          graph_name: repo.ingested_graph_name || null,
          description:
            'Retracted version ' +
            (repo.ingested_version || '?') +
            ' — taken out of service, serving graph dropped; the repository is editable again'
        });
        logger.info('OKF repository retracted (version out of service)', {
          repo_id: repoId,
          version: repo.ingested_version,
          graph_name: repo.ingested_graph_name || null
        });
        return { ok: true, action, lifecycle_state: spec.to, retracted_version: repo.ingested_version || null };
      });
    })
      .catch((err) => {
        // #2536 defense in depth (the mutex cannot see every writer): a lock
        // timeout means a CONCURRENT WRITER — another transition, or the
        // ingest drain's long transactions — held the document keys. The
        // request is a conflict, not a server fault: 409 with a retry hint,
        // never the raw 500 (the 2026-12-11 live incident shape). Typed
        // errors (LifecycleError / VersionError carry .status) pass untouched —
        // this arm only catches unclassified DB errors.
        if (!err.status && isArangoLockTimeout(err)) {
          logger.error('[OKF-LIFECYCLE] document lock timeout — mapped to 409 TRANSITION_CONFLICT', {
            repo_id: repoId,
            action,
            error: err.message,
            stack: err.stack
          });
          throw new LifecycleError(
            'TRANSITION_CONFLICT',
            'the transition lost a document lock to a concurrent writer (database busy) — retry shortly',
            409
          );
        }
        throw err;
      })
      .finally(() => {
        // (altitude): the hold bound is currently EMERGENT — every await in
        // the flow carries its own timeout, nothing enforces the total. A
        // slow hold wedges the repo gate; warn past 30s so the next live
        // investigation sees it in the log without reading traces.
        const heldMs = now() - gateHeldSince;
        if (heldMs > 30000) {
          logger.warn('[OKF-LIFECYCLE] transition held the repo gate longer than 30s', {
            repo_id: repoId,
            action,
            held_ms: heldMs
          });
        }
      });
  }

  /**
   * RE-INGEST guard (David, 2026-10-14: "the Re-Ingest menu must only be
   * available after a repo is ingested"). Deliberately NOT assertWritable — that
   * one 409s REPO_READ_ONLY on ingested_at, which is precisely the state this
   * action exists to serve. The two guards are complements, not alternatives.
   *
   * Two refusals, both honest:
   *  - not ingested → nothing has ever been indexed, so nothing can have failed
   *  - drain in flight → a second arm would race the running drain
   * @param {object} repo the registry doc
   */
  function assertReingestable(repo) {
    if (!repo || !repo.ingested_at) {
      throw new LifecycleError(
        'NOT_INGESTED',
        'the repository has not been ingested yet — there is nothing to re-ingest',
        409
      );
    }
    if (repo.rag_drain_active === true) {
      throw new LifecycleError(
        'DRAIN_IN_PROGRESS',
        'a RAG drain is already running for this repository — wait for it to settle',
        409
      );
    }
  }

  /**
   * RE-INGEST FAILED CONCEPTS (David, 2026-10-14). The recovery path the product
   * already promised and never built.
   *
   * WHY NOT JUST CALL transition('ingest'): it short-circuits with `already: true`
   * when ingested_version === version, which is true for every currently-ingested
   * repo (verified live: Solar System 1/1, NCD 6/6). It would be a silent no-op.
   *
   * WHY IT MUST ALSO ARM: on a published repo rag_drain_active is false (publish
   * clears it and armRagDrain is the only writer). The worker's claim query filters
   * on it, so requeue-without-arm strands the rows invisibly.
   *
   * WHY NOTHING-TO-DO DOES NOT ARM: arming with zero pending would pin
   * rag_drain_active true against a 'completed' record, and assertWritable's drain
   * branch then freezes every write on the repo with no drain in flight to settle
   * it. Refusing to arm on an empty requeue is the difference between a no-op and
   * a wedge.
   *
   * @param {string} repoId
   * @param {object} [opts]
   * @param {string} [opts.conceptId] retry ONE concept; omitted = all failed
   * @param {object} [actor] { sub, name }
   */
  async function reingestFailed(repoId, opts = {}, actor = {}) {
    if (!repoId) return { ok: false, code: 'REPO_ID_REQUIRED', requeued: 0 };
    // #2536 review: the re-ingest WRITES the repo doc (armRagDrain sets
    // rag_drain_active) — it goes through the SAME serialized gate every
    // transition does. Without it, a retract completing mid-window could
    // leave this flow arming a drain onto retracted content under the
    // RETIRED version's graph name (the Kenya-class defect the state
    // machine forbids).
    return withRepoTransition(repoId, () => reingestFailedUnlocked(repoId, opts, actor));
  }

  // The unlocked body — runs only under the repo's transition gate.
  async function reingestFailedUnlocked(repoId, opts = {}, actor = {}) {
    const db = await getDb();
    const repo = await loadRepo(db, repoId);
    if (!repo || repo.deleted_at) {
      throw new LifecycleError('NOT_FOUND', 'repository not found', 404);
    }
    assertReingestable(repo);

    const { requeued, conceptIds } = await conceptMetaService.requeueFailedForReingest(repoId, {
      conceptId: opts.conceptId || null
    });

    if (requeued === 0) {
      logger.info('OKF re-ingest: nothing failed to retry', {
        repo_id: repoId,
        concept_id: opts.conceptId || null
      });
      await audit('repo.reingest', repoId, actor, {
        description: 'Re-ingest requested but no failed concept(s) to retry',
        details: { requeued: 0, concept_id: opts.conceptId || null }
      });
      return { ok: true, requeued: 0, conceptIds: [] };
    }

    const { pending } = await armRagDrain(db, repoId, repo, actor, { reason: 're-ingest' });
    await audit('repo.reingest', repoId, actor, {
      description:
        'Re-ingest — retried ' + requeued + ' failed concept(s)' + (opts.conceptId ? ' (' + opts.conceptId + ')' : ''),
      details: { requeued, pending, concept_ids: conceptIds, concept_id: opts.conceptId || null }
    });
    logger.info('OKF re-ingest armed', {
      repo_id: repoId,
      requeued,
      pending,
      concept_id: opts.conceptId || null
    });
    return { ok: true, requeued, pending, conceptIds };
  }

  /**
   * READ-ONLY guard (David, 2026-08-30): a SERVING repo (ingested_at set) must
   * refuse every content mutation. Call after the getById pre-gate in every
   * mutating handler (concepts, repo update, publish). 409 REPO_READ_ONLY.
   * @param {object} repo the registry doc
   */
  function assertWritable(repo) {
    if (repo && repo.ingested_at) {
      throw new LifecycleError(
        'REPO_READ_ONLY',
        'repository is serving (ingested) and is READ ONLY — retract it to make changes',
        409
      );
    }
    // DRAIN FREEZE (David, 2026-09-12): a published repo whose RAG drain is in
    // flight is FROZEN — no PII scan, no bulk actions, no concept edits, no
    // nothing. The drain is indexing a snapshot of this content; a concurrent
    // mutation would race it and desync the version. Retract stays available
    // (the transition building gate exempts it — the wedge-recovery escape).
    if (repo && repo.rag_drain_active === true) {
      throw new LifecycleError(
        'DRAIN_IN_PROGRESS',
        'repository is being ingested (RAG drain active) — content is frozen until the drain settles',
        409
      );
    }
  }
  return {
    transition,
    withRepoTransition,
    _settleIngest,
    assertWritable,
    reingestFailed,
    assertReingestable,
    armRagDrain,
    buildingBlocker, // unit-tested directly (gate contract)
    sourcesBusyBlocker, // Story 7.7 — unit-tested directly (gate contract)
    TRANSITIONS,
    ACTIONS,
    LifecycleError
  };
}

module.exports = { createLifecycle, TRANSITIONS, ACTIONS, LifecycleError };
