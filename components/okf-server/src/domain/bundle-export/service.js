// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// DOMAIN — the bundle-zip EXPORT service (MR 4a of the hexagonal carry-over,
// #2711; Story #978 lifecycle — David, 2026-08-28): a PUBLISHED repository
// must have a tangible bundle artifact in the document-repository, VISIBLY
// linked to its repo + version — the zip's file name carries both
// (`<repo-name>-v<N>.zip`), and the files doc carries repo_id +
// bundle_version + is_bundle (metadataService). Crawler-intake bundles reach
// doc-repo via ingest-service [4g]; editor-built repos had NO artifact at
// all — this service closes that gap at publish time.
//
// Supersede policy: LIVE FOREVER (WS3, David, 2026-09-25). There is exactly
// ONE bundle PER PUBLISH VERSION and none are ever superseded — publishing
// version N appends <repo>-v<N>.zip and leaves every earlier zip in place.
// The superseded-bundle DELETE that this file used to perform is gone
// (supersedeOldBundles removed; see the note at exportBundle and the
// "live-forever contract" suite in __tests__/bundle-export-service.test.js,
// which asserts no DELETE is issued against prior bundle docs).
//
// CONSEQUENCE: a repo at v20 has TWENTY zips in the document repository.
// Anything that reasons about "the repo's bundle" must scope by
// bundle_version, never by "the latest one" or by a bare limit — a bare
// limit=1 against this collection silently picks ONE of twenty.
//
// The remove() cascade deletes a repo's bundles on RETRACT (see
// backing-file-service.retractBackingFiles), so the accumulation is bounded
// by repo lifetime, not unbounded. Backfill of pre-WS3 zips is NOT required:
// the live-forever policy has held since 2026-09-25.
//
// Status note: a bundle's 'Ingested' badge is EARNED, not assumed. Export
// writes 'Pending' unless the repo already carries ingested_at; the settle
// flip (lifecycle-service -> backingFileService.markIngested, at the moment
// ingested_at is set) upgrades it once the drain actually completes. The
// previous unconditional 'Ingested' was wrong: the mint gate proves concepts
// are INDEXED, which is not the same as the repo being DRAINED — Bali-
// wikipedia-LLM sat at lifecycle_state=publish with ingested_at=null while
// all twenty of its zips displayed as ingested. Do not reintroduce the
// shortcut. The crawler intake path keeps its own Pending → Ingesting →
// Ingested progression.

const { assertPort } = require('../port-check');
const { PORT_MEMBERS } = require('../../ports/bundle-rows');

class ExportError extends Error {
  constructor(code, message, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/**
 * @param {{
 *   rows: {fetchConceptRows: Function},
 *   docRepoClient: object,
 *   config: object,
 *   logger: {info: Function, error: Function, warn: Function, debug: Function},
 *   withSpan: Function,
 *   zipFactory: () => object,
 *   stringify: (body: string, frontmatter: object) => string,
 *   versionedGraphName: (repo: object) => string,
 *   slugFor: (name: string) => string,
 *   linkBundle: Function,
 *   clockNow?: () => number
 * }} deps — every effect injected (R1/C1: the domain imports nothing but the
 *   port check); stringify and the zip stay outside because they carry
 *   package deps; linkBundle is wired late-bound by the shim (the version
 *   service carries load cycles — the historical lazy require).
 */
function createBundleExport(deps) {
  const {
    rows,
    docRepoClient,
    config,
    logger,
    withSpan,
    zipFactory,
    stringify: stringifyFn,
    versionedGraphName,
    slugFor,
    linkBundle,
    clockNow = Date.now
  } = deps;
  assertPort(rows, 'bundle-rows', PORT_MEMBERS);

  /** The exported zip's file name — THE visible repo+version link (David:
   * "even if it is the name of the file, it can be established by association"). */
  function bundleFileName(repo, bundleVersion) {
    return `${slugFor(repo.name)}-v${bundleVersion}.zip`;
  }

  /** Build the zip in memory: index.md at the root + concepts/<id>.md per
   * concept. Returns { buffer, concept_count }. Throws EXPORT_FAILED when the
   * repo has no concept rows (a published repo with an empty bundle is a bug —
   * the lifecycle publish gate refuses this earlier).
   * opts.okf_version — the repo's DECLARED version to stamp onto the bundle
   * root index when its authorial frontmatter lacks one (W5.1, §8.1 MUST);
   * omitting it yields an unstamped index (fail-soft, pre-W5.1 shape). */
  async function buildBundleZip(repoId, opts = {}) {
    const allRows = await rows.fetchConceptRows(repoId);
    if (!allRows.length) {
      throw new ExportError('EXPORT_EMPTY', `repository ${repoId} has no concepts to bundle`, 409);
    }
    const indexRow = allRows.find((r) => r.is_index) || allRows[0];
    // W5.1 (SPEC §8.1, ADR okf-046 D3): the export stamps the repo's DECLARED
    // okf_version onto the bundle-root index WHEN the authorial frontmatter
    // lacks one — a producer regenerating index.md MUST keep the existing
    // frontmatter, so an authorial value (any string) wins verbatim and the
    // stamp only fills the absence. No declaration → byte-identical index.
    let indexFm = indexRow.frontmatter || {};
    if (opts.okf_version && indexFm.okf_version == null) {
      // Declared LAST: an authorial `okf_version: null` (an empty save under
      // the 1.2 core engine) is an ABSENCE, not a value — it must not
      // re-nullify the stamp the guard just decided to add.
      indexFm = { ...indexFm, okf_version: opts.okf_version };
    }
    const zip = zipFactory();
    zip.addFile('index.md', Buffer.from(stringifyFn(indexRow.body || '', indexFm), 'utf8'));
    for (const row of allRows) {
      if (row.concept_id === indexRow.concept_id) continue;
      zip.addFile(
        `concepts/${row.concept_id}.md`,
        Buffer.from(stringifyFn(row.body || '', row.frontmatter || {}), 'utf8')
      );
    }
    return { buffer: zip.toBuffer(), concept_count: allRows.length };
  }

  /** WS3 (David, 2026-09-25): supersedeOldBundles was REMOVED — bundles live
   * forever. Prior zips remain alongside new ones for version history.
   * The per-version trace is now the durable record, not the
   * doc-repository's "current" bundle. See exportBundle's supersede-removal
   * comment for the full rationale.
   *
   * (listBundleDocs helper removed in WS3 — superseded by
   * versionService.linkBundleToVersion. If a future UI endpoint needs the
   * raw doc-repo bundle list, see git history for the prior implementation.)
   */

  /**
   * Export the repo's CURRENT version as a bundle zip into the doc-repo.
   * Callers invoke this AFTER versionService.mintVersion — repo.version is the
   * version being exported. Idempotent per version: a re-export of the SAME
   * version (e.g. a retried publish) replaces the artifact.
   * @param {object} repo the registry doc (post-mint: version, graph_name, name)
   * @param {object} actor { sub }
   * @returns {Promise<{file_id, file_name, bundle_version, stored_at, concept_count}>}
   */
  async function exportBundle(repo, actor) {
    const repoId = repo.repo_id;
    const bundleVersion = repo.version;
    return withSpan('okf.bundle.export', async (span) => {
      span.setAttribute('okf.repo_id', repoId);
      span.setAttribute('okf.bundle_version', bundleVersion);

      const { buffer, concept_count } = await buildBundleZip(repoId, { okf_version: repo.okf_version });
      const bundleBytes = buffer.length;
      const fileName = bundleFileName(repo, bundleVersion);
      // The bundle represents version N — its graph_name metadata records the
      // SERVING graph the bundle's content becomes at ingest (born-right vN).
      const graphName = versionedGraphName(repo) || `OKF_${repoId}`;

      // WS3 (David, 2026-09-25): bundles LIVE FOREVER. We do NOT delete prior
      // version zips — the Versions menu needs them for per-version history,
      // re-import, and audit (ingestion logs are tied to the bundle doc).
      // Each new publish APPENDS a new bundle alongside the old. The
      // worker's bundle cache points at the most-recent zip per repo
      // (the "current" bundle for ingestion logs); we refresh it here.

      let fileId;
      try {
        const res = await docRepoClient.ingestBundle(
          {
            bundle: buffer.toString('base64'),
            graph_name: graphName,
            repo_id: repoId,
            originalFileName: fileName,
            labels: repo.labels || [],
            bundle_version: bundleVersion,
            is_bundle: true,
            // ROUND 28 (review — ingest-bundle collision): declare the caller
            // class — the doc-repo (repo_id, bundle_version) reuse guard is
            // scoped to publish-export callers (the interrupted-publish retry
            // is who it was built for).
            source: 'publish-export'
          },
          { timeout: config.documentRepository.bundleStoreTimeoutMs }
        );
        fileId = res && res.data && res.data.file_id;
      } catch (err) {
        const status = err && err.response && err.response.status;
        logger.error('Bundle export store failed', {
          repo_id: repoId,
          bundle_version: bundleVersion,
          bundle_bytes: bundleBytes,
          status
        });
        throw new ExportError(
          'EXPORT_FAILED',
          `bundle store failed (doc-repo status ${status || 'n/a'}): ${err.message}`,
          502
        );
      }

      // The concepts are indexed (mint gate), but "indexed" is NOT "this repo is
      // drained" — the bundle badge used to say 'Ingested' unconditionally, so
      // a published-but-never-ingested repo showed every version as ingested
      // (David, 2026-10-12: "Right now there is no bali data ingested at all.
      // Having multiple versions of this file displaying in the document
      // repository as ingested should never happen.").
      //
      // So the badge is earned, not assumed: 'Ingested' only when the repo
      // already carries ingested_at; otherwise 'Pending', which the settle flip
      // (lifecycle-service -> backingFileService.markIngested) upgrades the
      // moment the drain actually completes.
      const drained = Boolean(repo.ingested_at);
      const bundleStatus = drained ? 'Ingested' : 'Pending';
      const storedAt = new Date(clockNow()).toISOString();
      if (fileId) {
        try {
          await docRepoClient.patchFileStatus(fileId, { dataprep: { status: bundleStatus } }, { timeout: 10000 });
          logger.info('Bundle status set at export', {
            repo_id: repoId,
            file_id: fileId,
            bundle_version: bundleVersion,
            status: bundleStatus,
            repo_drained: drained
          });
        } catch {
          logger.warn('Bundle status set failed (non-fatal)', { repo_id: repoId, file_id: fileId });
        }
        // WS3: link this bundle to the version manifest (Versions menu shows
        // it as a download link per row). Best-effort — the bundle itself
        // already exists in doc-repo; a failed link just hides the row's link.
        try {
          await linkBundle(repoId, bundleVersion, {
            file_id: fileId,
            file_name: fileName,
            stored_at: storedAt
          });
        } catch (linkErr) {
          logger.warn('Bundle → version manifest link failed (non-fatal)', {
            repo_id: repoId,
            bundle_version: bundleVersion,
            file_id: fileId,
            error: linkErr && linkErr.message
          });
        }
      }

      span.setAttribute('okf.bundle.file_id', fileId || 'none');
      span.setAttribute('okf.bundle.bytes', bundleBytes);
      logger.info('OKF bundle zip exported (live-forever, no supersede)', {
        repo_id: repoId,
        bundle_version: bundleVersion,
        bundle_bytes: bundleBytes,
        file_name: fileName,
        file_id: fileId,
        concepts: concept_count,
        actor: (actor && actor.sub) || 'system'
      });
      return {
        file_id: fileId,
        file_name: fileName,
        bundle_version: bundleVersion,
        stored_at: storedAt,
        concept_count
      };
    });
  }

  return { exportBundle, buildBundleZip, bundleFileName };
}

module.exports = { createBundleExport, ExportError };
