/**
 * PORT — ragas store (wave W-A177, #3009).
 *
 * Everything the RAGAS benchmark domain reads and writes in ArangoDB: the
 * shared okf_head_test_runs collection (suite/run/explain docs, their
 * listing projections, the latest-run/latest-explain lookups, the boot
 * sweep), the corpus vector reads (graph discovery, chunk selection, top-K
 * retrieval) and the attribution probes (containment scan, candidate-rank
 * search). The collection names, the graph-collection naming and every AQL
 * text are adapter concerns; the domain passes repo ids, suite/run keys, an
 * embedding and a limit.
 *
 * CLASSIFICATION: an absent document is a RETURNED null; every other fault
 * THROWS. The domain owns the error vocabulary (SUITE_NOT_FOUND,
 * RUN_NOT_FOUND, EXPLAIN_NOT_FOUND).
 */
const PORT_MEMBERS = [
  'ensureCollection',
  'fetchDoc',
  'saveDoc',
  'replaceDoc',
  'updateDoc',
  'removeSuiteDocs',
  'removeRunAndExplains',
  'listRuns',
  'latestDoneRunKey',
  'latestExplain',
  'secondJudgeRun',
  'runningRuns',
  'runningExplains',
  'graphNames',
  'corpusChunkCount',
  'corpusChunkKeys',
  'corpusChunks',
  'corpusChunksByKeys',
  'retrieveTopK',
  'containmentChunks',
  'rankProbeRows'
];

/**
 * @callback ensureCollection — () → ensures the shared collection and its
 *   indexes exist (idempotent per process).
 * @callback fetchDoc — (key) → the doc, or null when absent.
 * @callback saveDoc — (doc) → INSERT.
 * @callback replaceDoc — (key, doc) → REPLACE.
 * @callback updateDoc — (key, patch) → UPDATE (deep merge).
 * @callback removeSuiteDocs — (repoId, suiteKey) → removes the suite and its
 *   docs.
 * @callback removeRunAndExplains — (repoId, suiteKey, runKey) → removes the
 *   run and the explains authored for it.
 * @callback listRuns — (repoId, kinds, limit) → the listing projection rows.
 * @callback latestDoneRunKey — (repoId, suiteKey) → the newest done run key,
 *   or null.
 * @callback latestExplain — (repoId, suiteKey, runKey) → the newest explain
 *   doc, or null.
 * @callback secondJudgeRun — (repoId, suiteKey, runKey, parentKey) → the
 *   lineage-linked sibling run, or null.
 * @callback runningRuns — () → [{_key, suite_key, sidecar_job_id}] of the
 *   running ragas_run docs.
 * @callback runningExplains — () → [{_key, suite_key}] of the running
 *   ragas_explain docs.
 * @callback graphNames — (repoIds) → the ingested graph names, one per repo.
 * @callback corpusChunkCount — (graph) → the text-bearing chunk count.
 * @callback corpusChunkKeys — (graph) → every text-bearing chunk key, sorted.
 * @callback corpusChunks — (graph, limit) → [{key, text}], key-sorted.
 * @callback corpusChunksByKeys — (graph, keys) → [{key, text}], key-sorted.
 * @callback retrieveTopK — (graph, emb, k) → [{key, text, score}] by cosine.
 * @callback containmentChunks — (graph, probes, max) → [{key, text, hits}]
 *   where hits are the passage ids whose needles matched.
 * @callback rankProbeRows — (graph, emb, limit) → [{key, score}] by cosine.
 */
module.exports = { PORT_MEMBERS };
