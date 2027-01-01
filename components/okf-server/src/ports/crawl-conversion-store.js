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

/** The boot sweep and the read-path self-heal — non-terminal conversions
 * reaped to the ONE failed-record vocabulary (status/stage/error/code/
 * summary:null/finished_at), binds {terminal} plus the caller's lease rule.
 * `opts.leaseClauses`: the FILTER lines stating the lease rule (the sweep's
 * reaper rule, or the read path's present-and-aged rule); `opts.bindVars`
 * its bind values; `opts.failure` the record payload (absent ⇒ the generic
 * interrupted vocabulary). Throws (the domain warns — best-effort). */
// sweepInterrupted(terminalStates, {leaseClauses, bindVars, failure})

/** OWNERSHIP-scoped close: writes `patch` only while the record still carries
 * the run token `started_at` (merge unless `replace`). Resolves true when a
 * row was written. Throws. */
// closeConversionOwned(repoId, startedAt, patch, replace)

/** The cross-replica lease on the conversion slot (#2482): claim (never over
 * a fresh foreign lease), release (own instance only), renew (own instance,
 * a set of repos). The statement text is the shared run-lease vocabulary's;
 * the adapter only binds it. Fire-and-forget callers catch. */
// leaseClaim(repoId, leaseField, {aql, instance, at, staleBefore})
// leaseRelease(repoId, leaseField, {aql, instance})
// leaseRenew(repos, leaseField, {aql, instance, at, staleBefore})

/** The durable arm registry (#2525): persist one arm (best-effort, the
 * domain keeps an unpersisted arm in-process), read every replica's arms,
 * drop a consumed one. */
// saveArm(key, arm)
// readArms()
// removeArm(key)

/** The repo doc (okf_repositories) — null when absent (strict: a real fault
 * still throws). Feeds the REPO-GONE guard and the curation read. */
// fetchRepoDoc(repoId)

/** The THREE okf_repositories ops the crawl import shares with the
 * documents path since issue #1791 entered the same source model — ONE
 * implementation (the adapter's ./repo-conversion-ops.js), the documents
 * store's own statements verbatim:
 *
 * patchConversionReturningOld(repoId, patch, now) — write the conversion
 *   record and hand back the record it REPLACED (RETURN OLD): the snapshot
 *   a refused start restores. Null when there was no previous record.
 * upsertSourceDocuments(repoId, fileIds, docs, now) — the durable
 *   source_documents[] upsert the DUPLICATE_CONTENT gate and the
 *   SOURCES-BUSY lifecycle gate read; true when a row was written.
 * fetchDuplicateContentRow(repoId, hashes) — the gate query: the OLDEST
 *   other live repository whose source_documents[] already carries one of
 *   the hashes. Undefined when none does.
 * All three throw on a real fault (the domain owns the vocabulary). */
// patchConversionReturningOld(repoId, patch, now)
// upsertSourceDocuments(repoId, fileIds, docs, now)
// fetchDuplicateContentRow(repoId, hashes)

// #2903 — the port-member convention: ONE home (this file) for the member list
// assertPort checks; the domain and the adapter both import it.
const PORT_MEMBERS = [
  'patchConversionRecord',
  'stampSourceRow',
  'sweepInterrupted',
  'fetchRepoDoc',
  'closeConversionOwned',
  'patchConversionReturningOld',
  'upsertSourceDocuments',
  'fetchDuplicateContentRow',
  'leaseClaim',
  'leaseRelease',
  'leaseRenew',
  'saveArm',
  'readArms',
  'removeArm'
];

module.exports = { PORT_MEMBERS };
