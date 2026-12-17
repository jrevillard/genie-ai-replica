'use strict';

// The ArangoDB adapter for the conformance store port (MR 4conf, #2711).
// { getDb, aql } injected; the aggregation queries carried VERBATIM.

const { PORT_MEMBERS } = require('../../ports/conformance-store');
const { assertPort } = require('../../domain/port-check');

const COLLECTION = 'okf_concepts_meta';

function createConformanceStore({ getDb, aql }) {
  const store = {
    repoMetrics: async (repo_id, today) => {
      const db = await getDb();
      const cursor = await db.query(aql`
        FOR d IN ${db.collection(COLLECTION)}
        FILTER d.repo_id == ${repo_id}
        COLLECT AGGREGATE
          concept_count = COUNT(),
          conformance_issue_count = SUM(LENGTH(d.conformance_issues || [])),
          stale_concept_count = SUM((d.stale_after != null && d.stale_after <= ${today}) ? 1 : 0),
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
    debtByRepos: async (repoIds, today) => {
      const db = await getDb();
      const cursor = await db.query(aql`
        LET ids = ${repoIds}
        FOR d IN ${db.collection(COLLECTION)}
        FILTER d.repo_id IN ids
        COLLECT repo = d.repo_id INTO g = {
          ci: LENGTH(d.conformance_issues || []),
          stale: (d.stale_after != null && d.stale_after <= ${today}) ? 1 : 0,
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
