// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The refused-start + source-record refusal family, ONE identity for BOTH
// conversion writers (#3399): the crawl start and the documents import ran
// byte-identical copies of these blocks (the refusal builders, the fatal
// source-record wrapper and its rethrow guard, the D4 restriction-snapshot
// read) and the copies had already begun to drift — the crawl stamped its
// sources with an ERROR log where the documents copy still WARNed. The
// refused-start CLOSE orchestration itself stays owned by the
// crawl-conversion service (it owns isTerminal / failedConversionRecord /
// closeConversionDurably) as `refuseConversionStart`; everything here is
// pure over its injected arguments.
//
// Test strings are pinned: the thrown messages and codes ARE the writers'
// certified refusal surface — do not reword.

'use strict';

/**
 * The DUPLICATE_CONTENT refusal — the same 7 lines both writers ran: the
 * duplicate row names the OTHER live repository holding the same content.
 * @param {{name: string, dupFiles: Array<{file_id: string, file_name?: string}>}} dup
 * @returns {Error} the 409 DUPLICATE_CONTENT error (throw it at the caller)
 */
function duplicateContentRefusal(dup) {
  const names = dup.dupFiles.map((d) => d.file_name || d.file_id).join(', ');
  return Object.assign(
    new Error(
      `the same content is already imported into OKF repository "${dup.name}" (files: ${names}) — delete that repository before importing these documents`
    ),
    { code: 'DUPLICATE_CONTENT', status: 409 }
  );
}

/**
 * The SOURCE_UNVERIFIABLE refusal (fail-closed, #1791): a source whose
 * doc-repo metadata cannot be fetched cannot be checked against the other
 * live repositories. Warns (the internal reason stays in the log) and
 * throws the fixed 502 — the client gets the sentence naming the file,
 * not the upstream error text. `noun` is the writer's own subject in its
 * warn form ('Crawl source' / 'Source document'); the thrown message uses
 * its lowercase form, exactly as each writer spelled it before #3399.
 * @param {{repoId: string, fileId: string, noun: string, logger: object, cause: Error}} p
 * @returns {void} never — always throws
 */
function refuseUnverifiableSource({ repoId, fileId, noun, logger, cause }) {
  logger.warn(`${noun} could not be verified in the document repository`, {
    repo_id: repoId,
    file_id: fileId,
    error: cause.message
  });
  throw Object.assign(new Error(`${noun.toLowerCase()} ${fileId} could not be verified in the document repository`), {
    code: 'SOURCE_UNVERIFIABLE',
    status: 502
  });
}

/**
 * The FATAL source-record write, ONE shape for both writers: the durable
 * source_documents[] entry is what the DUPLICATE_CONTENT and SOURCES-BUSY
 * gates read, so a FAILED write means the repository does not own its
 * content as far as every other guard is concerned — the import must not
 * report success (the producer's SOURCE_STAMP_FAILED doctrine).
 *
 * `write` performs the store upsert and returns its truthy written flag.
 * A thrown SOURCE_STAMP_FAILED / SOURCE_REPO_VANISHED passes through raw
 * (the wrapper's own vocabulary must never wrap itself); any other failure
 * is logged with its internal reason and rethrown as the fixed 500;
 * `written: false` means the repository DOCUMENT is gone (the write matched
 * no row) — logged and rethrown as the 404, so the client can tell a
 * vanished repository apart from a write failure.
 *
 * @param {{repoId: string, logger: object, refusedWhile: string,
 *   write: () => Promise<boolean|object>}} p — `refusedWhile` completes the
 *   writer's log sentence ("…— the conversion was not started" /
 *   "…— the import was not completed").
 * @returns {Promise<void>} resolves only when the record is durably written
 */
async function guardSourceRecordWrite({ repoId, logger, refusedWhile, write }) {
  let written;
  try {
    written = await write();
  } catch (err) {
    // The vanished-repository error carries its own message — it is not a
    // write failure, and the client must be able to tell them apart.
    if (err && (err.code === 'SOURCE_STAMP_FAILED' || err.code === 'SOURCE_REPO_VANISHED')) throw err;
    // The internal reason stays in the log — the client gets a fixed sentence.
    logger.error(`source_documents record could not be written — ${refusedWhile}`, {
      repo_id: repoId,
      error: err.message
    });
    throw Object.assign(
      new Error("the repository's source documents could not be recorded — the import was not completed"),
      { code: 'SOURCE_STAMP_FAILED', status: 500 }
    );
  }
  if (!written) {
    // Nothing was recorded, and the doc-repo stamps would then point at a
    // repository that does not exist.
    logger.error('source_documents record was not written — the repository document is gone', { repo_id: repoId });
    throw Object.assign(new Error('the repository no longer exists — the import was not completed'), {
      code: 'SOURCE_REPO_VANISHED',
      status: 404
    });
  }
}

/**
 * The D4 restriction-snapshot read (W4 story 2): read the repo doc's
 * 6-1c `acl.restricted` at stamp moment so doc-repo's serve paths can
 * refuse locally (no okf-server round-trip at download time) — the
 * Access-panel toggle re-propagates on every later flip.
 *
 * ONE log level for both writers (#3399): an unreadable repo doc stamps
 * okf_restricted:false, and for a RESTRICTED repository that is a
 * security-relevant drift — the ERROR names the repair (the Access panel's
 * re-toggle re-propagates from the live repo doc). The documents copy
 * still logged a warn here; the drift is what this family extracts away.
 *
 * @param {{fetchRepoDoc: (repoId: string) => Promise<object>, repoId: string, logger: object}} p
 * @returns {Promise<boolean>} the snapshot, false when unreadable
 */
async function readRestrictionSnapshot({ fetchRepoDoc, repoId, logger }) {
  try {
    const repoDoc = await fetchRepoDoc(repoId);
    return Boolean(repoDoc && repoDoc.acl && repoDoc.acl.restricted);
  } catch (err) {
    logger.error(
      'okf_restricted stamp: repo doc unreadable — the restriction snapshot could not be read and ' +
        'okf_restricted:false is stamped; if this repository is RESTRICTED its source file is unstamped-false ' +
        'in doc-repo until the Access panel re-toggles the restriction (the toggle re-propagates from the ' +
        'live repo doc and repairs every stamped source).',
      { repo_id: repoId, error: err.message }
    );
    return false;
  }
}

module.exports = { duplicateContentRefusal, refuseUnverifiableSource, guardSourceRecordWrite, readRestrictionSnapshot };
