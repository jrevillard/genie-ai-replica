'use strict';

// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The version-mint domain (MR 4i of the hexagonal carry-over, #2711 —
// carried verbatim from services/version-service.js; Story 2.9.7, gap G26 —
// ADR-okf-031 + design addendum D-V1/D-V4). Versioning is REPO-LEVEL: each
// mint increments the repository's monotonic integer `version` and
// snapshots an IMMUTABLE manifest into `okf_versions` (INSERT-only — the
// D-V3 integrity ledger). Minting is a publish/crawl side-effect, never a
// lifecycle state (ADR-030); callers: the steward API (manual), 4.3 publish
// (trigger 'publish'), Epic 7 producer on re-crawl (trigger 'crawl' — D-V4:
// a re-crawl mints N+1 of the SAME repository, never a new registry entry).
//
// Exclusivity: mint is the ONLY writer of `version` on okf_repositories (the
// field is deliberately absent from repository-service UPDATABLE_FIELDS) and
// never touches concept index_status (the 2.9.4 worker owns indexed|failed).
// Manifest concept hashes are READ from okf_concepts_meta.content_hash — the
// canonical (trimmed-body) sha256 written by the 2.9.2 writer; never recomputed.
//
// MR 4i: the orchestration over the version-store port, with every I/O hand
// arriving by INJECTION — the shared driver through the store, the audit
// sink, the concept-meta manifest refresher and the backing-file settle flip
// (both sibling hexagon shims), the metrics recorder, the luxon clock and
// the fp:2 fingerprint hasher (node:crypto stays out of src/). The adapter
// classifies driver shapes: absence is a returned null / {absent:true}, and
// the manifest save's unique-index violation travels as
// Error{code:'STORE_CONFLICT'} — the self-heal key. The clocks stay verbatim
// inline (Date.now/Date.parse for the zip-import age bound,
// new Date().toISOString() on the WS3 patches — the MR 4f carried-clock
// ruling). The legacy module is replaced by the wiring shim at the same
// path (require paths stable).

const { assertPort } = require('../port-check');

const { PORT_MEMBERS } = require('../../ports/version-store');

// The ONE conversion-record terminal vocabulary (the failed-record
// vocabulary and TERMINAL_STATES live in the crawl-conversion domain — the
// writers and this reader cannot drift on what "closed" means).
const { TERMINAL_STATES } = require('../crawl-conversion/service');

const TRIGGERS = ['manual', 'publish', 'crawl'];

class VersionError extends Error {
  constructor(code, message, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/*
 * Fingerprint a concept set for publish idempotency (#1650, the fp:2 format):
 * one sha256 over the SORTED per-concept lines, each carrying what PUBLISH
 * CERTIFIES — the canonical `content_hash` (the body) PLUS the state the
 * mint's gates read: `pii_state`, a code:severity signature of
 * `conformance_issues`, and a sorted `type:count` signature of
 * `pii_hits_summary`. The v1 format hashed only `concept_id:content_hash`,
 * which made the no-op publish guard blind to resolution-only changes:
 * accepting PII findings (resolutions + pii_state) moved nothing, and a
 * retracted repo's re-entry publish — the ONLY path back to serving — was
 * refused as a no-op (measured live, El Salvador 2026-11-09). Order-
 * independent (the sampler does not return rows in a stable order) and
 * derived from the STORED canonical values, never recomputed ones.
 *
 * The summary is flattened to `type:count` pairs, NOT stringified: a partial
 * whole-file accept leaves pii_state 'hit' while SHRINKING the summary
 * (pii-service's partial path), and a raw `${obj}` would collapse every
 * object to "[object Object]" — the residual blindness the security review
 * caught before this shipped.
  *
/** Per-version modification ledger (David, 2026-09-09) caps. */
const LEDGER_RECENT_CAP = 100;
const LEDGER_TEXT_CAP = 120;
const ledgerTrunc = (v) => (typeof v === 'string' && v.length > LEDGER_TEXT_CAP ? v.slice(0, LEDGER_TEXT_CAP) : v);

/**
 * @param {{store: object, logger: object, withSpan: Function, audit: object,
 *   conceptMeta: object, backingFiles: object, recordOp: Function,
 *   nowIso: Function, fingerprintOf: Function,
 *   runLease: object}} deps — fingerprintOf is the
 *   fp:2 hasher (the shim's pure static, node:crypto); nowIso the luxon UTC
 *   ISO clock; recordOp the per-process metrics counter; runLease the
 *   shared lease vocabulary (a HOST module — injected, the domain may not
 *   import it, #2482), read here for the conversion lease's freshness
 *   window (the mint's in-flight signal, issue #1731).
 */
function createVersionService(deps) {
  const { store, logger, withSpan, audit, conceptMeta, backingFiles, recordOp, nowIso, fingerprintOf, runLease } =
    deps;
  assertPort(store, 'version-store', PORT_MEMBERS);

  /** The fingerprint of the concepts as they stand RIGHT NOW (live meta rows). */
  async function currentFingerprint(repoId) {
    // `.all()` is AWAITED, and that matters: db.query() resolves to a Cursor and
    // Cursor.all() resolves to the array. Without the inner await `concepts` is
    // a Promise and fingerprintOf hits "concepts.map is not a function".
    //
    // This shipped broken for every publish (2026-10-12, live: repo
    // 73b0351c, "TypeError: (concepts || []).map is not a function" at
    // fingerprintOf) and no unit test caught it, because arango-mock returns
    // .all() as a plain array while the real driver returns a Promise. The mock
    // is fixed to mirror the driver, so this cannot hide again.
    const concepts = await store.fetchCurrentFingerprintRows(repoId);
    return fingerprintOf(concepts);
  }

  /** The fingerprint recorded on the repo's CURRENT version, or null.
   *
   * Review !622 round 11: manifests are keyed `${repo_id}_${bundle_version}`
   * (see mintVersion), so a bare `.document(repoId)` never finds one — the
   * lookup 404'd into the catch, returned null FOREVER, and the publish
   * no-op guard built to stop the 2026-10-12 triple-publish incident was
   * dead on every deployment (the lifecycle tests mock this function, so
   * no suite saw it). The caller passes the repo's CURRENT version; a null
   * bundleVersion (never published) or a missing manifest key degrades to
   * null — the guard bypasses and the publish proceeds. */
  async function fingerprintOfCurrentVersion(repoId, bundleVersion = null) {
    if (bundleVersion == null) return null; // never versioned yet
    const v = await store.fetchManifest(repoId + '_' + bundleVersion);
    return (v && v.content_fingerprint) || null; // manifest gone (or never minted) — nothing to compare against
  }

  /** Per-version modification ledger (David, 2026-09-09): the PII remediations
   * accumulated since the previous version — redactions, replacements, removals,
   * acceptances, whole-file redactions — plus all-time totals. Every version
   * manifest therefore carries the auditable "what was modified to produce this
   * version" record. Entries beyond the most recent 100 are summarized
   * (truncated: true); full detail lives in okf_concepts_meta (pii_resolutions)
   * and the audit log. */
  async function collectModificationLedger(repo_id, sinceIso) {
    const since = sinceIso || '1970-01-01T00:00:00.000Z';
    // NOTE: the since-cutoff is applied client-side (rows.filter) — the bind
    // vars here must declare EXACTLY what the AQL uses (@repo_id), or ArangoDB
    // rejects the query ("bind parameter 'since' was not declared") and every
    // publish 500s (live find, 2026-09-09).
    const rows = await store.collectLedgerRows(repo_id);
    const deltas = rows.filter((r) => r.at && r.at > since);
    const byAction = {};
    const byConceptMap = {};
    for (const r of rows) {
      byAction[r.action] = (byAction[r.action] || 0) + 1;
      byConceptMap[r.concept_id] = (byConceptMap[r.concept_id] || 0) + 1;
    }
    return {
      since: sinceIso || null,
      total_delta: deltas.length,
      by_action: byAction,
      by_concept: Object.entries(byConceptMap)
        .map(([concept_id, n]) => ({ concept_id, n }))
        .sort((a, b) => b.n - a.n)
        .slice(0, 50),
      total_all_time: rows.length,
      recent: deltas.slice(-LEDGER_RECENT_CAP).map((r) => ({
        concept_id: r.concept_id,
        action: r.action,
        type: r.type,
        where: r.where,
        before: ledgerTrunc(r.before),
        after: ledgerTrunc(r.after),
        at: r.at,
        actor: r.actor
      })),
      truncated: deltas.length > LEDGER_RECENT_CAP
    };
  }

  /**
   * Mint the repository's NEXT version (N → N+1; first mint null → 1).
   * @param {string} repo_id
   * @param {object} [opts] { trigger: 'manual'|'publish'|'crawl', source_ref?, curator? }
   * @param {object} [actor] { sub, source_ip? } — audit
   * @returns {Promise<{repo_id, bundle_version, okf_tag, concept_count, manifest_key, minted_at}>}
   * @throws VersionError REPO_NOT_FOUND (404) | VALIDATION_ERROR (400)
   */
  async function mintVersion(repo_id, opts = {}, actor) {
    const trigger = opts.trigger || 'manual';
    if (!TRIGGERS.includes(trigger)) {
      throw new VersionError('VALIDATION_ERROR', `trigger must be one of ${TRIGGERS.join('|')}`, 400);
    }
    return withSpan('okf.versions.mint', async (span) => {
      span.setAttribute('okf.repo_id', repo_id);
      span.setAttribute('okf.versions.trigger', trigger);

      // Resolve the repo — unknown or soft-deleted refuses the mint.
      const repo0 = await store.fetchRepoDoc(repo_id);
      if (!repo0 || repo0.deleted_at) {
        recordOp('mint', 'not_found');
        throw new VersionError('REPO_NOT_FOUND', `Repository ${repo_id} not found`, 404);
      }
      let repo = repo0;

      // D1 (review, 2026-08-17) — RE-SCOPED 2026-09-04 (import ≠ RAG, David):
      // parsed concept rows are the NORMAL state pre-ingest (imports do not
      // drain — the pipeline arms only at the Ingest transition), so the old
      // blanket parsed-rows refusal would brick every publish. The only
      // in-flight signal that matters now is an ACTIVE rag drain (armed by
      // ingest): snapshotting a version mid-drain would freeze it on chunks
      // that carry the NEW manifest's hashes (citation integrity).
      if (repo.rag_drain_active === true) {
        recordOp('mint', 'busy');
        throw new VersionError(
          'DRAIN_IN_PROGRESS',
          `repository ${repo_id} has a RAG ingestion in progress — retry after it completes`,
          409
        );
      }
      // Stale-Pending bundle reconcile (legacy single-file repos): a Pending zip
      // with an empty queue is a stale marker — reconcile best-effort and
      // proceed. (Pre-ingest repos have no Pending zips by construction.)
      // Delegated to backingFileService.markIngested — the same flip the settle
      // path uses (same condition, same endpoint, non-fatal); one definition.
      //
      // A LIVE IMPORT is not that: the import stores its bundle zip before it
      // parses the concepts (issue #1709), so a Pending bundle can belong to a
      // running import. Reconciling it would report a drain that never
      // happened.
      //
      // THE IN-FLIGHT SIGNAL IS THE CONVERSION LEASE (issue #1731). The
      // conversion record is MERGE-patched by THREE writers (the crawl, the
      // documents import, the zip import), so no field-presence heuristic can
      // name the live one — a concurrent crawl's start patch erases the zip's
      // `concepts_total` marker while a dead record keeps a marker alive
      // through the MERGE, and every heuristic wins for one overlap and loses
      // the other. The lease (`conversion_liveness`, #2482) is stamped by
      // EVERY writer — the zip path included, which now holds the shared
      // conversion reservation — and renewed by a heartbeat, so "a live run"
      // is ONE predicate: the record is non-terminal AND its lease names a
      // holder whose stamp is inside the shared freshness window. The bound
      // is TWO-SIDED (absolute distance): a stamp far in the FUTURE (clock
      // skew, a bogus writer) proves no more than a stale one. The mint holds
      // no conversion lease of its own, so an OWN-instance stamp is as live
      // as a foreign one — it names a run in this process.
      //
      // The decision is read from a FRESH record fetched AFTER the Pending
      // probe — the snapshot at the top of this run predates the probe, so a
      // run that starts inside that window would be invisible to it (issue
      // #1731, defect 2). Deferral trade-off: the lease cannot tell WHICH
      // writer holds it, so any live conversion on the repository defers the
      // reconcile — a bundle left Pending by an EARLIER import flips at the
      // next mint after the live conversion closes (a conversion runs
      // minutes; the deferral is bounded), while flipping a LIVE import's
      // bundle — the defect the signal exists to prevent — is not
      // recoverable. A record with no lease, a terminal record, and a
      // non-terminal record whose holder stopped renewing are all NOT live:
      // the strand sweep closes the crashed holder's record separately.
      if ((await store.hasPendingBundles(repo_id)).length > 0) {
        const freshRepo = await store.fetchRepoDoc(repo_id);
        const record = freshRepo && freshRepo.conversion;
        const lease = freshRepo && freshRepo.conversion_liveness;
        const leaseAtMs = lease ? Date.parse(lease.at) : NaN;
        const recordLive = !!(
          record &&
          record.status != null &&
          !TERMINAL_STATES.includes(record.status) &&
          lease &&
          lease.instance &&
          Number.isFinite(leaseAtMs) &&
          Math.abs(Date.parse(nowIso()) - leaseAtMs) < runLease.leaseFreshMs()
        );
        if (!recordLive) {
          try {
            const res = await backingFiles.markIngested(repo_id);
            logger.info('Stale Pending bundle zip(s) reconciled to Ingested at mint', {
              repo_id,
              count: res.marked.length
            });
          } catch (err) {
            logger.warn('Stale Pending bundle reconcile failed (non-fatal)', { repo_id, error: err.message });
          }
        }
      }

      // PUBLISH GATE — repo-level PII scan completeness (Story 4.8-amend, 2026-08-19).
      // The per-concept gate (index_status/conformance/pii) is enforced on the
      // snapshot result inside the loop below (no separate query).
      if (repo.pii_scan_status !== 'complete') {
        recordOp('mint', 'blocked');
        throw new VersionError(
          'PUBLISH_GATE_BLOCKED',
          'repository has not completed a PII scan (pii_scan_status != complete)',
          409
        );
      }

      // Race-guarded, SELF-HEALING mint (P2/P3, review 2026-08-17): compute N+1,
      // INSERT the manifest first (the unique [repo_id, bundle_version] index
      // catches concurrent mints AND a previously committed-but-unbumped manifest
      // — the crashed-mint wedge), then bump the counter. On a unique violation,
      // RECONCILE from the existing manifest (the ledger is the source of truth
      // for the counter) and retry — never brick the repo on a crash.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const nextVersion = (repo.version || 0) + 1;
        const okfTag = `okf:v${nextVersion}`;
        const concepts = await store.snapshotConcepts(repo_id);

        // PER-CONCEPT PUBLISH GATE (Story 4.8-amend, 2026-08-19; re-scoped
        // 2026-09-04 — import ≠ RAG, David): publish certifies CONTENT — every
        // concept conformant and PII-clean. Indexing is NOT a publish concern:
        // nothing is chunked until the Ingest transition (the drain then gates
        // serving completion, not publishing).
        const gateReasons = [];
        // CONFORMANCE gate — severity is the contract (David, 2026-09-12):
        // severity-'error' issues (MISSING_TYPE, the W2.2 MALFORMED_ACTOR
        // integrity case; the MALFORMED_ACTOR vocabulary residual warns)
        // BLOCK publishing; warnings are advisory — recorded on the meta row
        // and fixable via Autocorrect, never a silent blocker. The previous
        // any-issue gate bricked crawl-imported repos on trivial warnings like
        // SOURCE_MISSING_RESOURCE (a machine-generated sources entry) that the
        // steward cannot meaningfully author by hand. Each blocking entry names
        // the concept AND its issues in clear terms.
        const nonConformant = concepts.filter(
          (c) => Array.isArray(c.conformance_issues) && c.conformance_issues.some((i) => i && i.severity === 'error')
        );
        if (nonConformant.length > 0) {
          const detail = nonConformant
            .map((c) => {
              const errs = (c.conformance_issues || [])
                .filter((i) => i && i.severity === 'error')
                .map((i) => `${i.code}${i.message ? ' — ' + i.message : ''}`)
                .join('; ');
              return `${c.concept_id}: ${errs}`;
            })
            .join(' | ');
          gateReasons.push(`${nonConformant.length} concept(s) with conformance errors: ${detail}`);
        }
        // PII gate (split from the generic reasons — David, 2026-08-30): a
        // scanner 'error' hard-blocks; a reviewed 'hit' can be waived by the
        // steward's explicit acknowledgement (public-sector contact data is
        // PII-SHAPED but publishable — the acknowledgement is audited and
        // recorded on the manifest). The other gates (indexed, conformance)
        // remain unconditional.
        const piiErrors = concepts.filter((c) => c.pii_state === 'error');
        if (piiErrors.length > 0) {
          recordOp('mint', 'blocked');
          throw new VersionError(
            'PII_GATE_BLOCKED',
            `${piiErrors.length} concept(s) with PII scan errors (fail-closed): ${piiErrors.map((c) => c.concept_id).join(', ')}`,
            409
          );
        }
        const piiHits = concepts.filter((c) => c.pii_state === 'hit');
        if (piiHits.length > 0 && !opts.acknowledgePii) {
          recordOp('mint', 'blocked');
          // ACTIONABLE GATE (David, 2026-09-09: "the specifics of what to do to
          // remove the flags must be determinable by the user"): each entry names
          // its flagged entity TYPES + counts, and the message states BOTH
          // remedies — edit the concept (the save re-scans and clears the flag
          // automatically) or acknowledge legitimate entities and continue.
          const detail = piiHits
            .map((c) => {
              const s = c.pii_hits_summary && typeof c.pii_hits_summary === 'object' ? c.pii_hits_summary : null;
              const kinds = s
                ? Object.entries(s)
                    .map(([t, n]) => `${t}×${n}`)
                    .join(', ')
                : 'counts unavailable';
              return `${c.concept_id} (${kinds})`;
            })
            .join('; ');
          // #2431: an acknowledgement the repo carries but that no longer
          // covers the current rows is NAMED — the curator reads why the gate
          // stayed shut instead of a bare review-required wall.
          const staleAckNote =
            opts.piiAck && opts.piiAck.by
              ? ' Your existing acknowledgement (by ' +
                opts.piiAck.by +
                ' at ' +
                (opts.piiAck.at || 'unknown time') +
                ') predates the last scan or no longer covers the current rows — re-scan and re-acknowledge.'
              : '';
          throw new VersionError(
            'PII_GATE_BLOCKED',
            `${piiHits.length} concept(s) contain flagged entities (review required): ${detail}. ` +
              'To clear a flag: open the concept in the editor and remove or alter the flagged entity — ' +
              'saving re-scans it automatically and the flag clears. ' +
              'If the entities are legitimate for publication (e.g. official contact details), acknowledge and continue.' +
              staleAckNote,
            409
          );
        }
        const piiAcknowledged = piiHits.length > 0 && opts.acknowledgePii === true;
        if (gateReasons.length > 0) {
          recordOp('mint', 'blocked');
          throw new VersionError('PUBLISH_GATE_BLOCKED', gateReasons.join('; '), 409);
        }

        // PER-VERSION MODIFICATION LEDGER (David, 2026-09-09): each version
        // records the PII modifications that produced it — read fresh inside
        // the mint loop so a self-heal retry snapshots the current ledger.
        const modifications = await collectModificationLedger(repo_id, repo.version_minted_at || null);
        const manifest = {
          _key: `${repo_id}_${nextVersion}`, // deterministic + tamper-evident
          repo_id,
          bundle_version: nextVersion,
          okf_tag: okfTag,
          // Content fingerprint of the concepts this version snapshotted. Lets
          // the publish path refuse a no-op republish: live 2026-10-12 a steward
          // clicking Publish three times minted v18/v19/v20 in eight seconds,
          // each requeuing Bali's 1001 meta rows for a full re-drain.
          content_fingerprint: fingerprintOf(concepts),
          trigger,
          source_ref: typeof opts.source_ref === 'string' ? opts.source_ref.slice(0, 500) : null,
          curator: opts.curator || (actor && actor.sub) || null,
          pii_acknowledged: piiAcknowledged || undefined,
          pii_modifications: modifications,
          minted_at: nowIso(),
          concept_count: concepts.length,
          concepts
        };
        try {
          await store.saveManifest(manifest);
        } catch (err) {
          if (!err || err.code !== 'STORE_CONFLICT') {
            recordOp('mint', 'error');
            logger.error('Version manifest insert failed', {
              repo_id,
              bundle_version: nextVersion,
              error: err.message
            });
            throw err;
          }
          if (attempt === 1) {
            // Two racers + self-heal still collided — the ledger is being
            // written concurrently; surface the designed 409 (never raw).
            recordOp('mint', 'race');
            throw new VersionError('MINT_RACE', 'concurrent mint could not be resolved', 409);
          }
          // SELF-HEAL: the manifest for THIS version already exists — either a
          // concurrent winner (counter ahead) or a crashed mint that committed
          // the manifest but died before the counter bump (counter behind). The
          // existing manifest's bundle_version IS the truth; reconcile the repo
          // counter to max(repo.version, existing) and retry with N+2.
          logger.warn('Version mint reconciled from the ledger', { repo_id, collidedVersion: nextVersion });
          const existing = await store.fetchManifest(`${repo_id}_${nextVersion}`).catch(() => null);
          const reconciled = Math.max(repo.version || 0, (existing && existing.bundle_version) || 0, nextVersion);
          repo = { ...repo, version: reconciled };
          continue;
        }
        // Bump the repo's counter + record the tag (mint is the sole writer of
        // `version`; repository-service.update() cannot touch it). The bump is
        // the only post-commit step — a failure here leaves the manifest + a
        // stale counter, which the SELF-HEAL path repairs on the next mint.
        await store.bumpRepoCounter(repo_id, {
          version: nextVersion,
          okf_tag: okfTag,
          version_minted_at: manifest.minted_at,
          updated_at: manifest.minted_at
        });
        span.setAttribute('okf.versions.bundle_version', nextVersion);
        span.setAttribute('okf.versions.concept_count', concepts.length);
        recordOp('mint', 'success');
        logger.info('OKF version minted', {
          repo_id,
          bundle_version: nextVersion,
          okf_tag: okfTag,
          trigger,
          concepts: concepts.length
        });
        audit
          .writeAudit({
            actor: (actor && actor.sub) || 'system',
            actor_name: (actor && actor.name) || null,
            action: 'repo.version_mint',
            repo_id,
            version: nextVersion, // review fix P7: attribute the exact manifest
            okf_tag: okfTag,
            source_ip: (actor && actor.source_ip) || null,
            description:
              'Minted version ' +
              nextVersion +
              ' (okf:v' +
              nextVersion +
              ') — immutable manifest snapshot of ' +
              concepts.length +
              ' concept(s)'
          })
          .catch(() => {
            /* best-effort */
          });
        // B+C+E follow-up (2026-08-24): refresh okf_bundle_manifest at mint time.
        // The manifest is otherwise only rewritten at SETTLE (last concept
        // terminal), so version + summary_stats go stale after a post-settle
        // re-index until the next full settle. writeManifest is idempotent
        // (same _key, cached summary preserved unless stale-flagged) and
        // isolated — a manifest refresh failure never bricks the mint itself.
        try {
          await conceptMeta.writeManifest(repo_id, nextVersion, repo.cloned_from || null);
        } catch (err) {
          logger.warn('Bundle manifest refresh at mint failed (non-fatal)', {
            repo_id,
            bundle_version: nextVersion,
            error: err.message
          });
        }
        return {
          repo_id,
          bundle_version: nextVersion,
          okf_tag: okfTag,
          concept_count: concepts.length,
          manifest_key: manifest._key,
          minted_at: manifest.minted_at
        };
      }
      throw new VersionError('MINT_RACE', 'concurrent mint could not be resolved', 409);
    });
  }

  /** List a repo's manifests, newest first (Story 4.5's diff/list backing). */
  async function listVersions(repo_id) {
    return store.listManifests(repo_id);
  }

  /** One manifest (full, including the concept list). */
  async function getVersion(repo_id, bundle_version) {
    const v = await store.fetchManifest(`${repo_id}_${bundle_version}`);
    if (v == null) {
      throw new VersionError('VERSION_NOT_FOUND', `Version ${bundle_version} not found for ${repo_id}`, 404);
    }
    return v;
  }

  /**
   * WS3: link a freshly-uploaded bundle zip to the version manifest it backs.
   * Called by exportBundle AFTER the doc-repo upload completes. Idempotent —
   * a re-link overwrites prior fields without changing bundle_version.
   *
   * Bundle zips live forever (live-forever policy, see plan §WS3). The version
   * manifest is the durable record of which file_id backs which version; the
   * UI's Versions menu uses this to render a download link.
   *
   * @param {string} repo_id
   * @param {number} bundle_version
   * @param {{file_id: string, file_name: string, stored_at: string}} bundleInfo
   */
  async function linkBundleToVersion(repo_id, bundle_version, bundleInfo) {
    if (!repo_id || !bundle_version || !bundleInfo || !bundleInfo.file_id) {
      throw new VersionError(
        'LINK_INVALID_INPUT',
        'linkBundleToVersion requires repo_id, bundle_version, and bundleInfo.file_id',
        500
      );
    }
    const patch = {
      bundle_file_id: bundleInfo.file_id,
      bundle_file_name: bundleInfo.file_name || null,
      bundle_stored_at: bundleInfo.stored_at || nowIso(),
      updated_at: nowIso()
    };
    const verdict = await store.updateManifest(`${repo_id}_${bundle_version}`, patch);
    if (verdict && verdict.absent) {
      // Manifest may not exist yet if export ran before mint (shouldn't, but
      // be defensive — link is best-effort and the bundle still exists in doc-repo)
      logger.warn('linkBundleToVersion: manifest not found (best-effort)', {
        repo_id,
        bundle_version,
        file_id: bundleInfo.file_id
      });
    }
    recordOp('link_bundle', 'success');
    logger.info('OKF bundle linked to version', {
      repo_id,
      bundle_version,
      file_id: bundleInfo.file_id
    });
  }

  /**
   * WS3: write the per-version ingest outcome into the manifest at settle time.
   * Called by lifecycle._settleIngest AFTER the serving-flags flip.
   *
   * @param {string} repo_id
   * @param {number} bundle_version
   * @param {{ingest_status: 'completed'|'partial-failed'|'failed', concepts_indexed: number, concepts_failed: number}} outcome
   */
  async function updateVersionIngestStatus(repo_id, bundle_version, outcome) {
    if (!repo_id || !bundle_version || !outcome || !outcome.ingest_status) {
      return; // best-effort; no throw
    }
    const patch = {
      ingest_status: outcome.ingest_status,
      concepts_indexed: outcome.concepts_indexed || 0,
      concepts_failed: outcome.concepts_failed || 0,
      settled_at: nowIso(),
      updated_at: nowIso()
    };
    const verdict = await store.updateManifest(`${repo_id}_${bundle_version}`, patch);
    if (verdict && verdict.absent) {
      logger.warn('updateVersionIngestStatus: manifest not found (best-effort)', {
        repo_id,
        bundle_version,
        ingest_status: outcome.ingest_status
      });
    }
    recordOp('update_ingest_status', 'success');
    logger.info('OKF version ingest status written', {
      repo_id,
      bundle_version,
      ingest_status: outcome.ingest_status,
      concepts_indexed: outcome.concepts_indexed,
      concepts_failed: outcome.concepts_failed
    });
  }

  return {
    mintVersion,
    listVersions,
    getVersion,
    linkBundleToVersion,
    updateVersionIngestStatus,
    currentFingerprint,
    fingerprintOfCurrentVersion,
    fingerprintOf,
    VersionError,
    TRIGGERS
  };
}

module.exports = { createVersionService, VersionError, TRIGGERS };
