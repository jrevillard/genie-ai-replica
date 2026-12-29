'use strict';

// The ArangoDB adapter for the conformance store port (MR 4conf, #2711).
// { getDb, aql } injected; the aggregation queries carried VERBATIM.

const { PORT_MEMBERS } = require('../../ports/conformance-store');
const { assertPort } = require('../../domain/port-check');

const COLLECTION = 'okf_concepts_meta';

function createConformanceStore({ getDb, aql }) {
  // W2.3 staleness predicate (ADR okf-046, #3276) — the ONE definition for
  // both aggregations. Two branches:
  //   - NEW rows carry stale_after_instant (ms) → exact instant compare;
  //   - LEGACY rows (pre-W2.3, no instant column) keep the historical
  //     lexical date-only compare, GUARDED to the 10-char date-only shape
  //     so an unparseable value ("next week", "9999-…-x") can no longer
  //     skew the count (the baseline finding, fixed here).
  // Bind order per query template: repo_id, now (ms), today (UTC date).
  const STALE_EXPR = (nowBind, todayBind) => aql`
        (
          (d.stale_after_instant != null && d.stale_after_instant <= ${nowBind}) ||
          (d.stale_after_instant == null && d.stale_after != null && LENGTH(d.stale_after) == 10 && d.stale_after <= ${todayBind})
        ) ? 1 : 0`;

  const store = {
    repoMetrics: async (repo_id, today, now) => {
      const db = await getDb();
      const cursor = await db.query(aql`
        FOR d IN ${db.collection(COLLECTION)}
        FILTER d.repo_id == ${repo_id}
        COLLECT AGGREGATE
          concept_count = COUNT(),
          conformance_issue_count = SUM(LENGTH(d.conformance_issues || [])),
          stale_concept_count = SUM(${STALE_EXPR(now, today)}),
          index_docs = SUM((d.concept_id == 'index') ? 1 : 0),
          pii_hits = SUM((LENGTH(d.pii_findings.occurrences || []) > 0 && LENGTH(d.pii_resolutions || []) == 0) ? 1 : 0)
        RETURN {
          concept_count: concept_count || 0,
          conformance_issue_count: conformance_issue_count || 0,
          stale_concept_count: stale_concept_count || 0,
          has_reserved_index: index_docs > 0,
          pii_hit_count: pii_hits || 0
        }
      `);
      return await cursor.all();
    },
    debtByRepos: async (repoIds, today, now) => {
      const db = await getDb();
      const cursor = await db.query(aql`
        LET ids = ${repoIds}
        FOR d IN ${db.collection(COLLECTION)}
        FILTER d.repo_id IN ids
        COLLECT repo = d.repo_id INTO g = {
          ci: LENGTH(d.conformance_issues || []),
          stale: ${STALE_EXPR(now, today)},
          pii: (LENGTH(d.pii_findings.occurrences || []) > 0 && LENGTH(d.pii_resolutions || []) == 0) ? 1 : 0,
          isIndex: (d.concept_id == 'index') ? 1 : 0
        }
        RETURN {
          repo_id: repo,
          concept_count: LENGTH(g),
          conformance_issue_count: SUM(g[*].ci),
          stale_concept_count: SUM(g[*].stale),
          pii_hit_count: SUM(g[*].pii),
          has_reserved_index: LENGTH(g[* FILTER CURRENT.isIndex == 1]) > 0
        }
      `);
      return await cursor.all();
    }
  };
  assertPort(store, 'conformance-store', PORT_MEMBERS);
  return store;
}

module.exports = { createConformanceStore };
