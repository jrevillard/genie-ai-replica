/**
 * PORT — head-test store (wave W-A177, #3009).
 *
 * The reads the head-test domain needs from ArangoDB: the per-graph vector
 * top-K scores of a routing probe, the sibling universe (optionally narrowed
 * to a carrier), the sibling head documents (one batch read), and the latest
 * run of a repository (the veto's positive-query input). The collection names
 * and every AQL text are adapter concerns; the domain passes ids, a graph
 * name, an embedding and a limit.
 */
const PORT_MEMBERS = ['probeGraphScores', 'siblingRows', 'siblingHeads', 'latestRun'];

/**
 * @callback probeGraphScores — (graphName, queryVec, k) → the top-K cosine
 *   scores, descending.
 * @callback siblingRows — (underTestId, repoIds|null) → the sibling rows
 *   ({_key, name, lifecycle_state, ingested_at, ingested_graph_name,
 *   version}), name-sorted; a PRESENT repoIds array narrows the universe
 *   (an empty one means the principal traverses nothing).
 * @callback siblingHeads — (ids) → [{_key, head}] for the batch head lookup.
 * @callback latestRun — (repoId) → the latest kind:"run" doc, or null.
 */
module.exports = { PORT_MEMBERS };
