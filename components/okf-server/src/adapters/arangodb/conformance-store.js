'use strict';

// The ArangoDB adapter for the conformance store port (MR 4conf, #2711).
// { getDb, aql } injected; the aggregation queries carried VERBATIM.

const { PORT_MEMBERS } = require('../../ports/conformance-store');
const { assertPort } = require('../../domain/port-check');

const COLLECTION = 'okf_concepts_meta';
// The legacy-branch date-prefix pattern, bound from JS (no AQL string-escape
// traps). Module-level: built once, closes over nothing.
const DATE_PREFIX_RE = '^\\d{4}-\\d{2}-\\d{2}$';

function createConformanceStore({ getDb, aql }) {
  // W2.3 staleness predicate (ADR okf-046, #3276) — the ONE definition for
  // both aggregations. Two branches:
  //   - W2.3-written rows carry stale_after_instant (ms) → exact instant
  //     compare (HAS() distinguishes an explicit null instant — never fresh,
  //     the W2.3 contract — from a LEGACY row that lacks the column);
  //   - LEGACY rows (pre-W2.3) keep the historical lexical compare over ANY
  //     value whose 10-char prefix is a date shape — that restores the old
  //     count for the full-ISO timestamps #1037 documented in the live
  //     corpus (a regression the review caught: a 10-char-only guard would
  //     have silently flipped them from stale to not-stale), while the
  //     prefix pattern still excludes unparseable garbage ("next week",
  //     "1000-01-01x") that the old unguarded compare miscounted.
  // Param order matches the ops (today, now) — one order everywhere, the
  // two adjacent clock values can never silently swap.
  // `now` is OPTIONAL and derivable: a legacy 2-arg caller (today only)
  // must keep working, and an undefined interpolation would VANISH from
  // the rendered query text (arangojs drops undefined binds) leaving
  // invalid AQL — the CI failure the review round caught. The derivation
  // anchors at the injected today's UTC midnight: deterministic, and no
  // ambient clock is read.
  const nowMsOf = (today, now) => now ?? Date.parse(`${today}T00:00:00Z`);
  const STALE_EXPR = (todayBind, nowBind) => aql`
        (
          (d.stale_after_instant != null && d.stale_after_instant <= ${nowBind}) ||
          (!HAS(d, 'stale_after_instant') && d.stale_after != null && SUBSTRING(d.stale_after, 0, 10) =~ ${DATE_PREFIX_RE} && d.stale_after <= ${todayBind})
        ) ? 1 : 0`;

  const store = {
    repoMetrics: async (repo_id, today, now) => {
      const nowMs = nowMsOf(today, now);
      const db = await getDb();
      const cursor = await db.query(aql`
        FOR d IN ${db.collection(COLLECTION)}
        FILTER d.repo_id == ${repo_id}
        COLLECT AGGREGATE
          concept_count = COUNT(),
          conformance_issue_count = SUM(LENGTH(d.conformance_issues || [])),
          stale_concept_count = SUM(${STALE_EXPR(today, nowMs)}),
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
      const nowMs = nowMsOf(today, now);
      const db = await getDb();
      const cursor = await db.query(aql`
        LET ids = ${repoIds}
        FOR d IN ${db.collection(COLLECTION)}
        FILTER d.repo_id IN ids
        COLLECT repo = d.repo_id INTO g = {
          ci: LENGTH(d.conformance_issues || []),
          stale: ${STALE_EXPR(today, nowMs)},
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
