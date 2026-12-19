'use strict';

// The backing-file-store port (MR 4g of the hexagonal carry-over, #2711) —
// the storage capability the backing-file domain names: the two-stamp file
// enumeration (bundles by repo_id, source documents by okf_repo_id), the
// repo-doc read the source_documents[] mirror cross-checks against, the
// mirror-entry confirmation read, the other-live-repo data-loss probe and
// the guarded okf_repo_id stamp clear. No cursors and no AQL fragments cross
// this boundary; the collections are the adapter's.
//
// The query texts moved VERBATIM from services/backing-file-service.js —
// the through-shim suites route the arango mock by their statement shape,
// and the guarded clear (FILTER f.okf_repo_id == @repo_id) is the
// multi-repo data-loss guard itself (David, 2026-10-14).

/**
 * Bundle artifacts — files stamped repo_id by bundle-export-service
 * (enumeration (a)). Rows carry file_id/file_name/is_bundle/dataprep.
 */
// listFilesByRepoId(repoId)

/**
 * Source documents — files stamped okf_repo_id by producer-service
 * (enumeration (b)). Same row shape as listFilesByRepoId.
 */
// listFilesByOkfRepoId(repoId)

/** The repo doc (okf_repositories) — null when absent (strict classification:
 * a real driver fault still throws). */
// fetchRepoDoc(repoId)

/**
 * The files doc behind a source_documents[] entry (enumeration (c), LIMIT 1)
 * — the .all() rows; the domain takes [0].
 */
// findFileById(fileId)

/**
 * Another LIVE repository still backing this file — its repo_id string, or
 * null when none (deleted_at == null, source_documents[] cross-check).
 * DRIVER ERRORS THROW: the domain owns the fail-closed decision (the legacy
 * catch sat around exactly this query).
 */
// otherLiveRepo(repoId, fileId)

/**
 * The guarded okf_repo_id clear — the UPDATE carries the repo filter so a
 * file stamped by two repos only ever loses THIS repo's claim. Returns the
 * number of matched rows (0 = already gone, or the stamp names another repo
 * — both correct outcomes).
 */
// clearOkfRepoStamp(repoId, fileId)

<<<<<<< HEAD
// #2903 — the port-member convention: ONE home (this file) for the member list
// assertPort checks; the domain and the adapter both import it.
const PORT_MEMBERS = [
  'listFilesByRepoId',
  'listFilesByOkfRepoId',
  'fetchRepoDoc',
  'findFileById',
  'otherLiveRepo',
  'clearOkfRepoStamp'
];

module.exports = { PORT_MEMBERS };
=======
module.exports = {};
>>>>>>> origin/main
