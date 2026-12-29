/**
 * PORT — conformance store (MR 4conf, #2711).
 *
 * The two read-time aggregations over the concept-meta collection. The
 * aql tagged templates ride the adapter (injected aql helper); the
 * collection name (okf_concepts_meta) and the W9 lazy index-ensure are
 * adapter concerns — the domain passes repo ids and the two injected
 * clock reads: `today` (the UTC date, legacy lexical compare) and `now`
 * (the UTC instant in ms, W2.3's instant compare for stale_after_instant).
 * `now` is OPTIONAL: a legacy 2-arg caller passes today only, and the
 * adapter derives the instant at today's UTC midnight (an undefined
 * interpolation would vanish from the rendered query text — invalid AQL).
 *
 * THE STALENESS CONTRACT over okf_concepts_meta rows (ADR okf-046 W2.3,
 * #3276 — written by concept-meta, read here, so it is stated HERE):
 * `stale_after_instant` is tri-state —
 *   - a NUMBER (ms): the row is W2.3-era; staleness compares the instant;
 *   - explicit NULL: the value is not a valid OKF timestamp — the row is
 *     NEVER stale (the concept's staleness is undefined, never guessed);
 *   - the COLUMN ABSENT: a pre-W2.3 legacy row — staleness rides the
 *     historical lexical compare of the stale_after STRING (guarded to a
 *     date-shaped prefix, which keeps the full-ISO values the live corpus
 *     carries counting while excluding unparseable garbage).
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
