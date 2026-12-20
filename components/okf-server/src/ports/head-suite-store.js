/**
 * PORT — head-suite store (wave W-A177, #3009).
 *
 * Everything the head-suite Lab reads and writes in ArangoDB: the shared
 * okf_head_test_runs collection (suite/run/explain/advisor docs, the lease
 * heartbeat, the interrupted-run sweep), the sibling-context scan over
 * okf_repositories, the corpus vector probe over a repo's SOURCE graph and
 * the file-name lookup. Collection names, the graph-collection naming and
 * every AQL text are adapter concerns; the domain passes repo ids, keys,
 * an embedding, a limit and a timestamp.
 *
 * CLASSIFICATION: an absent document is a RETURNED null; every other fault
 * THROWS. The domain owns the error vocabulary (SUITE_NOT_FOUND,
 * RUN_NOT_FOUND, ...).
 */
const PORT_MEMBERS = [
  'ensureCollection',
  'fetchDoc',
  'saveDoc',
  'replaceDoc',
  'updateDoc',
  'removeDoc',
  'removeRunsOfSuite',
  'countSuites',
  'siblingContext',
  'probeTopK',
  'fileNames',
  'latestRunOfSuite',
  'suiteHasRun',
  'latestRunOfRepo',
  'recentRuns',
  'listRuns',
  'familyRun',
  'runningDocs',
  'leaseRefresh',
  'leaseRelease'
];

/**
 * @callback ensureCollection — () → ensures the collection and its indexes.
 * @callback fetchDoc — (key) → the doc, or null when absent.
 * @callback saveDoc — (doc) → INSERT.
 * @callback replaceDoc — (key, doc, opts?) → REPLACE (opts carries the
 *   driver options, e.g. { ignoreRevs: false } for the rev-preconditioned sweep).
 * @callback updateDoc — (key, patch) → UPDATE (deep merge).
 * @callback removeDoc — (key) → REMOVE.
 * @callback removeRunsOfSuite — (repoId, suiteKey) → the removed run rows.
 * @callback countSuites — (repoId) → the repo's suite count.
 * @callback siblingContext — (underTestId, {repoIds, cap}) → the sibling
 *   head-context rows ({repo_id, name, text, topics}), name-sorted; a
 *   PRESENT repoIds array narrows the scan.
 * @callback probeTopK — (graphName, emb, k, {withFileIds}) → the top-K
 *   chunks ({text, score[, file_ids]}) of the repo's ingested corpus.
 * @callback fileNames — (fileIds) → [{id, name}].
 * @callback latestRunOfSuite — (repoId, suiteKey) → the newest run doc, or
 *   null.
 * @callback suiteHasRun — (repoId, suiteKey) → true when the suite has a run.
 * @callback latestRunOfRepo — (repoId) → the newest run key of the repo, or
 *   null.
 * @callback recentRuns — (repoId, limit) → the newest run docs.
 * @callback listRuns — (repoId, kind, limit) → the listing projection rows.
 * @callback familyRun — (repoId, runKey|null, tag) → the named or latest run
 *   doc, or null.
 * @callback runningDocs — (kind) → the running docs of that kind.
 * @callback leaseRefresh — (runKey, instance, at) → renews the liveness lease.
 * @callback leaseRelease — (runKey, instance) → clears the liveness lease.
 */
module.exports = { PORT_MEMBERS };
