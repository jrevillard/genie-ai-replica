/**
 * PORT — conformance store (MR 4conf, #2711).
 *
 * The two read-time aggregations over the concept-meta collection. The
 * aql tagged templates ride the adapter (injected aql helper); the
 * collection name (okf_concepts_meta) and the W9 lazy index-ensure are
 * adapter concerns — the domain passes repo ids and the UTC date only.
 */
const PORT_MEMBERS = ['repoMetrics', 'debtByRepos'];

/**
 * @callback repoMetrics — the per-repo COLLECT AGGREGATE projection
 *   (#1648 shape). today: the UTC date injected by the caller.
 * @callback debtByRepos — the cross-repo COLLECT-INTO aggregation (#948);
 *   mirrors repoMetrics' field names exactly.
 */
module.exports = { PORT_MEMBERS };
