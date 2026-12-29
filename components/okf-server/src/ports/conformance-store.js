/**
 * PORT — conformance store (MR 4conf, #2711).
 *
 * The two read-time aggregations over the concept-meta collection. The
 * aql tagged templates ride the adapter (injected aql helper); the
 * collection name (okf_concepts_meta) and the W9 lazy index-ensure are
 * adapter concerns — the domain passes repo ids and the two injected
 * clock reads: `today` (the UTC date, legacy lexical compare) and `now`
 * (the UTC instant in ms, W2.3's instant compare for stale_after_instant).
 */
const PORT_MEMBERS = ['repoMetrics', 'debtByRepos'];

/**
 * @callback repoMetrics — the per-repo COLLECT AGGREGATE projection
 *   (#1648 shape). today: the UTC date; now: the UTC instant in ms — both
 *   injected by the caller (ADR okf-046 W2.3).
 * @callback debtByRepos — the cross-repo COLLECT-INTO aggregation (#948);
 *   mirrors repoMetrics' field names exactly.
 */
module.exports = { PORT_MEMBERS };
