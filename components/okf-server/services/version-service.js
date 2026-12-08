// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Version mint service (Story 2.9.7, gap G26 — ADR-okf-031 + design addendum
// D-V1/D-V4). Versioning is REPO-LEVEL: each mint increments the repository's
// monotonic integer `version` and snapshots an IMMUTABLE manifest into
// `okf_versions` (INSERT-only — the D-V3 integrity ledger). Minting is a
// publish/crawl side-effect, never a lifecycle state (ADR-030); callers:
// the steward API (manual), 4.3 publish (trigger 'publish'), Epic 7 producer
// on re-crawl (trigger 'crawl' — D-V4: a re-crawl mints N+1 of the SAME
// repository, never a new registry entry).
//
// Exclusivity: mint is the ONLY writer of `version` on okf_repositories (the
// field is deliberately absent from repository-service UPDATABLE_FIELDS) and
// never touches concept index_status (the 2.9.4 worker owns indexed|failed).
// Manifest concept hashes are READ from okf_concepts_meta.content_hash — the
// canonical (trimmed-body) sha256 written by the 2.9.2 writer; never recomputed.

const { DateTime } = require('luxon');
const dbService = require('../shared-lib/db-connection-service');
const { logger } = require('../shared-lib/logger');
const { withSpan } = require('../shared-lib/tracing');
const { getMeter } = require('../shared-lib/metrics');
const auditService = require('./audit-service');
const backingFileService = require('./backing-file-service');
const conceptMetaService = require('./concept-meta-service');

const VERSIONS = 'okf_versions';
const REPOS = 'okf_repositories';
const META = 'okf_concepts_meta';
const TRIGGERS = ['manual', 'publish', 'crawl'];

const meter = getMeter();
const opsCounter = meter.createCounter('okf_version_operations_total', {
  description: 'OKF version mint operations'
});
function recordOp(operation, status) {
  try {
    opsCounter.add(1, { operation, status });
  } catch {
    /* meter no-op when observability off */
  }
}

class VersionError extends Error {
  constructor(code, message, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const { isArangoNotFound, isArangoUniqueViolation } = require('./arango-errors');
const { createHash } = require('node:crypto');

/**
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
 */
const FINGERPRINT_FORMAT = 'fp:2';

function fingerprintOf(concepts) {
  const sig = (issues) =>
    (Array.isArray(issues) ? issues : [])
      .filter((i) => i && i.code)
      .map((i) => `${i.code}:${i.severity || 'warning'}`)
      .sort()
      .join(',');
  const summarySig = (summary) => {
    if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return '';
    return Object.keys(summary)
      .sort()
      .map((k) => `${k}:${summary[k]}`)
      .join(',');
  };
  const parts = (concepts || [])
    .map(
      (c) =>
        `${c.concept_id}:${c.content_hash || ''}:${c.pii_state || 'unknown'}:${sig(c.conformance_issues)}:${summarySig(c.pii_hits_summary)}`
    )
    .sort();
  return `${FINGERPRINT_FORMAT}:${createHash('sha256').update(parts.join('\n')).digest('hex')}`;
}

/** The fingerprint of the concepts as they stand RIGHT NOW (live meta rows). */
async function currentFingerprint(repoId) {
  const db = await dbService.getConnection();
  // `.all()` is AWAITED, and that matters: db.query() resolves to a Cursor and
  // Cursor.all() resolves to the array. Without the inner await `concepts` is
  // a Promise and fingerprintOf hits "concepts.map is not a function".
  //
  // This shipped broken for every publish (2026-10-12, live: repo
  // 73b0351c, "TypeError: (concepts || []).map is not a function" at
  // fingerprintOf) and no unit test caught it, because arango-mock returns
  // .all() as a plain array while the real driver returns a Promise. The mock
  // is fixed to mirror the driver, so this cannot hide again.
  const concepts = await (
    await db.query(
      `FOR m IN ${META} FILTER m.repo_id == @repo_id
         RETURN { concept_id: m.concept_id, content_hash: m.content_hash, pii_state: m.pii_state, conformance_issues: m.conformance_issues, pii_hits_summary: m.pii_hits_summary }`,
      { repo_id: repoId }
    )
  ).all();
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
  const db = await dbService.getConnection();
  try {
    const v = await db.collection(VERSIONS).document(`${repoId}_${bundleVersion}`);
    return (v && v.content_fingerprint) || null;
  } catch (err) {
    if (!isArangoNotFound(err)) throw err;
    return null; // manifest gone (or never minted) — nothing to compare against
  }
}

let _db = null;
async function getDb() {
  if (_db) return _db;
  _db = await dbService.getConnection('default');
  return _db;
}

function nowIso() {
  return DateTime.now().toUTC().toISO();
}

/** Manifest snapshot of the repo's concept set, read from okf_concepts_meta.
 * Hashes are the STORED canonical content_hash — single source of truth. Carries
 * conformance_issues + pii_state too (Story 4.8-amend) so the publish gate can be
 * enforced on the snapshot AND the manifest records per-concept conformance/PII. */
async function snapshotConcepts(db, repo_id) {
  const cursor = await db.query(
    `FOR m IN ${META} FILTER m.repo_id == @repo_id SORT m.concept_id ASC ` +
      'RETURN KEEP(m, ["concept_id", "title", "content_hash", "index_status", "conformance_issues", "pii_state", "pii_hits_summary"])',
    { repo_id }
  );
  return cursor.all();
}

/** Per-version modification ledger (David, 2026-09-09): the PII remediations
 * accumulated since the previous version — redactions, replacements, removals,
 * acceptances, whole-file redactions — plus all-time totals. Every version
 * manifest therefore carries the auditable "what was modified to produce this
 * version" record. Entries beyond the most recent 100 are summarized
 * (truncated: true); full detail lives in okf_concepts_meta (pii_resolutions)
 * and the audit log. */
const LEDGER_RECENT_CAP = 100;
const LEDGER_TEXT_CAP = 120;
const ledgerTrunc = (v) => (typeof v === 'string' && v.length > LEDGER_TEXT_CAP ? v.slice(0, LEDGER_TEXT_CAP) : v);

async function collectModificationLedger(db, repo_id, sinceIso) {
  const since = sinceIso || '1970-01-01T00:00:00.000Z';
  // NOTE: the since-cutoff is applied client-side (rows.filter) — the bind
  // vars here must declare EXACTLY what the AQL uses (@repo_id), or ArangoDB
  // rejects the query ("bind parameter 'since' was not declared") and every
  // publish 500s (live find, 2026-09-09).
  const rows = await (
    await db.query(
      `FOR m IN ${META} FILTER m.repo_id == @repo_id AND IS_ARRAY(m.pii_resolutions)
         FOR r IN m.pii_resolutions
           SORT r.at ASC
           RETURN { concept_id: m.concept_id, action: r.action, type: r.type,
                    where: r.where, before: r.before, after: r.after, at: r.at, actor: r.actor }`,
      { repo_id }
    )
  ).all();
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
    const db = await getDb();

    // Resolve the repo — unknown or soft-deleted refuses the mint.
    let repo = null;
    try {
      repo = await db.collection(REPOS).document(repo_id);
    } catch (err) {
      if (!isArangoNotFound(err)) throw err;
    }
    if (!repo || repo.deleted_at) {
      recordOp('mint', 'not_found');
      throw new VersionError('REPO_NOT_FOUND', `Repository ${repo_id} not found`, 404);
    }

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
    // A ZIP IMPORT IN FLIGHT is not that: the import stores its bundle zip
    // before it parses the concepts (issue #1709), so a Pending bundle can
    // belong to a running import. Reconciling it would report a drain that
    // never happened — the zip's conversion record ('adding' → 'done'/'failed')
    // is the in-flight signal, and it is written by the same import that
    // stores the bundle. The record is SHARED with the crawl conversion, so
    // `status === 'adding'` alone is not enough: the crawl's own 'adding'
    // windows (flush, curating) must not read as a zip import. `concepts_total`
    // is the discriminator — only the zip import pairs it with status
    // 'adding' (the producer writes it standalone at 'classifying'), and the
    // crawl's start patch clears it, so a repo zip-imported ONCE does not
    // carry the marker into a later crawl through the record's MERGE.
    //
    // The skip is AGE-BOUNDED on the record's started_at: nothing clears a
    // record whose import CRASHED mid-run (no reaper for the conversion
    // doc), and an 'adding' marker frozen forever would permanently disable
    // this reconcile — the self-heal would be dead for that repo. An import
    // runs minutes; anything still 'adding' after a day is a crashed run,
    // and its Pending bundle (if any) is exactly the stale marker the
    // reconcile exists for. No / unparsable started_at = no proof of a live
    // run = reconcile runs. The bound is TWO-SIDED (absolute distance): a
    // stamp far in the FUTURE (clock skew, a bogus writer) proves no more
    // than a stale one, so it is treated as unproven; a small forward skew
    // stays inside the window and reads as a live run.
    const ZIP_IMPORT_IN_FLIGHT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
    const startedAtMs = repo.conversion ? Date.parse(repo.conversion.started_at) : NaN;
    const zipImportInFlight = !!(
      repo.conversion &&
      repo.conversion.status === 'adding' &&
      repo.conversion.concepts_total != null &&
      !Number.isNaN(startedAtMs) &&
      Math.abs(Date.now() - startedAtMs) < ZIP_IMPORT_IN_FLIGHT_MAX_AGE_MS
    );
    const drainInFlight = async (aql) => (await (await db.query(aql, { repo_id })).all()).length > 0;
    if (
      !zipImportInFlight &&
      (await drainInFlight(
        `FOR f IN files FILTER f.repo_id == @repo_id AND f.dataprep.status == 'Pending' LIMIT 1 RETURN 1`
      ))
    ) {
      try {
        const res = await backingFileService.markIngested(repo_id);
        logger.info('Stale Pending bundle zip(s) reconciled to Ingested at mint', {
          repo_id,
          count: res.marked.length
        });
      } catch (err) {
        logger.warn('Stale Pending bundle reconcile failed (non-fatal)', { repo_id, error: err.message });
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
      const concepts = await snapshotConcepts(db, repo_id);

      // PER-CONCEPT PUBLISH GATE (Story 4.8-amend, 2026-08-19; re-scoped
      // 2026-09-04 — import ≠ RAG, David): publish certifies CONTENT — every
      // concept conformant and PII-clean. Indexing is NOT a publish concern:
      // nothing is chunked until the Ingest transition (the drain then gates
      // serving completion, not publishing).
      const gateReasons = [];
      // CONFORMANCE gate — severity is the contract (David, 2026-09-12):
      // HARD_ERROR_CODES (MISSING_TYPE, BAD_ACTOR_PREFIX → severity 'error')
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
      const modifications = await collectModificationLedger(db, repo_id, repo.version_minted_at || null);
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
        await db.collection(VERSIONS).save(manifest);
      } catch (err) {
        if (!isArangoUniqueViolation(err)) {
          recordOp('mint', 'error');
          logger.error('Version manifest insert failed', { repo_id, bundle_version: nextVersion, error: err.message });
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
        const existing = await db
          .collection(VERSIONS)
          .document(`${repo_id}_${nextVersion}`)
          .catch(() => null);
        const reconciled = Math.max(repo.version || 0, (existing && existing.bundle_version) || 0, nextVersion);
        repo = { ...repo, version: reconciled };
        continue;
      }
      // Bump the repo's counter + record the tag (mint is the sole writer of
      // `version`; repository-service.update() cannot touch it). The bump is
      // the only post-commit step — a failure here leaves the manifest + a
      // stale counter, which the SELF-HEAL path repairs on the next mint.
      await db.collection(REPOS).update(repo_id, {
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
      auditService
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
        await conceptMetaService.writeManifest(repo_id, nextVersion, repo.cloned_from || null);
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
  const db = await getDb();
  const cursor = await db.query(
    // WS3 (David, 2026-09-25): include the per-version bundle tracking fields
    // (bundle_file_id, bundle_file_name, ingest_status, concepts_indexed,
    // concepts_failed) so the Versions menu can render a download link per
    // bundle and the ingest outcome (completed / partial-failed / failed).
    // Fields are nullable for legacy manifests minted before this commit.
    `FOR v IN ${VERSIONS} FILTER v.repo_id == @repo_id SORT v.bundle_version DESC ` +
      'RETURN KEEP(v, ["bundle_version", "okf_tag", "trigger", "source_ref", "curator", "minted_at", "concept_count", "bundle_file_id", "bundle_file_name", "bundle_stored_at", "ingest_status", "concepts_indexed", "concepts_failed", "settled_at"])',
    { repo_id }
  );
  return cursor.all();
}

/** One manifest (full, including the concept list). */
async function getVersion(repo_id, bundle_version) {
  const db = await getDb();
  try {
    return await db.collection(VERSIONS).document(`${repo_id}_${bundle_version}`);
  } catch (err) {
    if (!isArangoNotFound(err)) throw err;
    throw new VersionError('VERSION_NOT_FOUND', `Version ${bundle_version} not found for ${repo_id}`, 404);
  }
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
  const db = await getDb();
  const patch = {
    bundle_file_id: bundleInfo.file_id,
    bundle_file_name: bundleInfo.file_name || null,
    bundle_stored_at: bundleInfo.stored_at || new Date().toISOString(),
    updated_at: new Date().toISOString()
  };
  await db
    .collection(VERSIONS)
    .update(`${repo_id}_${bundle_version}`, patch)
    .catch((err) => {
      if (!isArangoNotFound(err)) throw err;
      // Manifest may not exist yet if export ran before mint (shouldn't, but
      // be defensive — link is best-effort and the bundle still exists in doc-repo)
      logger.warn('linkBundleToVersion: manifest not found (best-effort)', {
        repo_id,
        bundle_version,
        file_id: bundleInfo.file_id
      });
    });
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
  const db = await getDb();
  const patch = {
    ingest_status: outcome.ingest_status,
    concepts_indexed: outcome.concepts_indexed || 0,
    concepts_failed: outcome.concepts_failed || 0,
    settled_at: new Date().toISOString(),
    updated_at: new Date().toISOString()
  };
  await db
    .collection(VERSIONS)
    .update(`${repo_id}_${bundle_version}`, patch)
    .catch((err) => {
      if (!isArangoNotFound(err)) throw err;
      logger.warn('updateVersionIngestStatus: manifest not found (best-effort)', {
        repo_id,
        bundle_version,
        ingest_status: outcome.ingest_status
      });
    });
  recordOp('update_ingest_status', 'success');
  logger.info('OKF version ingest status written', {
    repo_id,
    bundle_version,
    ingest_status: outcome.ingest_status,
    concepts_indexed: outcome.concepts_indexed,
    concepts_failed: outcome.concepts_failed
  });
}

module.exports = {
  mintVersion,
  listVersions,
  getVersion,
  linkBundleToVersion,
  updateVersionIngestStatus,
  // publish idempotency (2026-10-12)
  fingerprintOf,
  currentFingerprint,
  fingerprintOfCurrentVersion,
  VersionError,
  TRIGGERS
};
