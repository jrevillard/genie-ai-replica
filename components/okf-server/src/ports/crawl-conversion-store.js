'use strict';

// The crawl-conversion-store port (MR 4j of the hexagonal carry-over,
// #2711) — the storage capability the crawl-conversion domain names: the
// live progress patches on repo.conversion (the MERGE query), the
// source-document provenance stamp, the interrupted-conversion boot sweep
// and the repo-doc read the REPO-GONE guard and the curation pass make. No
// cursors and no AQL fragments cross this boundary; the collections are the
// adapter's.
//
// The query texts moved VERBATIM from services/crawl-conversion-service.js
// (the through-shim suites assert the .patch bind shapes and the sweep's
// NOT IN @terminal exclusion). EVERY op here THROWS — the non-fatal
// (keep-soft) semantics are the DOMAIN's policy, carried verbatim.

/**
 * MERGE the patch into repo.conversion (the progress/curation record) —
 * binds {repo_id, patch:{...patch, updated_at}}. Throws (the domain warns
 * and continues — a failed progress patch must never kill the conversion).
 */
// patchConversionRecord(repoId, patch)

/**
 * Stamp the source_document provenance block + updated_at on the repo doc
 * (the pre-composed field set). Throws (the domain's stamp is fail-soft).
 */
// stampSourceRow(repoId, fields)

/** The boot sweep — non-terminal conversions reaped to the ONE failed-record
 * vocabulary (status/stage/error/code/summary:null/finished_at), binds
 * {terminal}. Throws (the domain warns — the sweep is best-effort). */
// sweepInterrupted()

/** The repo doc (okf_repositories) — null when absent (strict: a real fault
 * still throws). Feeds the REPO-GONE guard and the curation read. */
// fetchRepoDoc(repoId)

const PORT_MEMBERS = ['patchConversionRecord', 'stampSourceRow', 'sweepInterrupted', 'fetchRepoDoc'];

module.exports = { PORT_MEMBERS };
