'use strict';

// The producer-documents-store port (MR 4l of the hexagonal carry-over,
// #2711) — the storage capabilities the documents-import domain names:
// the shared conversion-record writes (the AQL RETURN OLD snapshot, the
// compare-and-set close, the plain progress patch), the strict repo-doc
// read, the repo existence probe, the durable source_documents upsert
// and the duplicate-content gate query. No cursors and no AQL cross this
// boundary; the collections are the adapter's. The `now` stamp of every
// write is composed at the DOMAIN call site and handed in as a bind —
// the clock stays explicit where the write is decided.
//
// CLASSIFICATION RULE: absence is a RETURNED null / false (the canonical
// isArangoNotFound verdict for the repo-doc read); every write answers a
// plain boolean or row value and the DOMAIN owns the failure vocabulary
// (SOURCE_REPO_VANISHED, SOURCE_STAMP_FAILED); everything else THROWS.

/** Take the DB connection up front, so a CONNECTION failure propagates RAW
 * from the start (the legacy shape) instead of being wrapped by a caller.
 * Throws on a real fault. */
// probeConnection()

/** Write the conversion record and hand back the record it REPLACED (the
 * AQL RETURN OLD snapshot a refused start restores). Null when there was
 * no previous record. Throws on a real fault. */
// patchConversionReturningOld(repoId, patch, now)

/** The compare-and-set close: the record is written ONLY while it still
 * carries 'queued' with THIS run's started_at. `restore=false` MERGES the
 * patch, `restore=true` replaces the conversion object (mergeObjects).
 * True when the record was written, false when another writer owns it.
 * Throws on a real fault. */
// closeConversionIfOwned(repoId, startedAt, patch, restore, now)

/** The plain progress patch (the MERGE-write of the shared conversion
 * slot). Throws on a real fault. */
// patchConversion(repoId, patch, now)

/** The repository document — null when absent (the canonical
 * isArangoNotFound verdict; a real fault still throws). */
// fetchRepoDoc(repoId)

/** Does a repository document with this key exist? A read for the
 * stamped-repository existence check: ANY read failure answers false
 * (tombstoned/gone → stale stamp, import proceeds). */
// repoDocExists(key)

/** The durable source_documents UPSERT (keep the other files, replace
 * this import's). True when the repository document was updated; FALSE
 * when it matched no row (the repository is gone) — the domain maps that
 * to SOURCE_REPO_VANISHED. A real fault THROWS (the domain wraps it as
 * SOURCE_STAMP_FAILED). */
// upsertSourceDocuments(repoId, fileIds, docs, now)

/** The duplicate-content gate row (the LIVE-serving filter, SORT +
 * LIMIT 1, verbatim) — null when no live repository holds the content. */
// fetchDuplicateContentRow(repoId, hashes)

const PORT_MEMBERS = [
  'probeConnection',
  'patchConversionReturningOld',
  'closeConversionIfOwned',
  'patchConversion',
  'fetchRepoDoc',
  'repoDocExists',
  'upsertSourceDocuments',
  'fetchDuplicateContentRow'
];

module.exports = { PORT_MEMBERS };
