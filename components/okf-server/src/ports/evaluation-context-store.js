'use strict';

// The evaluation-context-store port (MR 4k of the hexagonal carry-over,
// #2711) — the storage capabilities the evaluation-context domain names:
// the context-document CRUD (the optimistic `ignoreRevs: false` replace
// is part of the contract), the list, the head-version read, the
// declared-repo rows and the bound-suites guard query. No cursors and no
// AQL cross this boundary; the collections are the adapter's.
//
// CLASSIFICATION RULE: absence is a RETURNED null (the canonical
// isArangoNotFound verdict); the guarded replace classifies the revision conflict as a thrown
// Error{code:'STORE_CONFLICT'} with the cause attached — the domain maps
// it to 409 CONTEXT_MODIFIED; everything else THROWS.

/** Save a new context document (the create; the adapter ensures the
 * collection). Throws on a real fault. */
// saveDoc(doc)

/** The context document by id — null when absent (the canonical
 * isArangoNotFound verdict; a real fault still throws). */
// getDoc(id)

/** The optimistic-concurrency replace (`ignoreRevs: false` — a carried
 * `_rev` is a PRECONDITION). A revision conflict throws
 * Error{code:'STORE_CONFLICT'} (cause attached); any other fault
 * rethrows untouched. */
// replaceDoc(id, doc)

/** Remove the context document (the delete; the bind-guard has already
 * run in the domain). Throws. */
// removeDoc(id)

/** All context documents, newest first (the `@@collection` bind-param
 * query, verbatim). */
// listDocs()

/** The head versions of the given repositories, from okf_repositories —
 * a Map repo_id to version|null; a repository with no row contributes
 * nothing (the domain reads it as null). */
// headVersions(repoIds)

/** The DECLARED-repo rows (okf_repositories, not deleted, sorted by
 * name, the KEEP projection, verbatim). */
// fetchRepoDocs()

/** The test suites bound to a context (okf_head_test_runs, the
 * LIMIT-50 KEEP query, verbatim) — the delete guard's input. */
// fetchBoundSuites(id, kinds)

<<<<<<< HEAD
// #2903 — the port-member convention: ONE home (this file) for the member list
// assertPort checks; the domain and the adapter both import it.
const PORT_MEMBERS = [
  'saveDoc',
  'getDoc',
  'replaceDoc',
  'removeDoc',
  'listDocs',
  'headVersions',
  'fetchRepoDocs',
  'fetchBoundSuites'
];

module.exports = { PORT_MEMBERS };
=======
module.exports = {};
>>>>>>> origin/main
