'use strict';

// The ArangoDB adapter for the validation store port (wave W-A177, #3009).
// { getDb } injected; the two meta projections carried VERBATIM from
// src/domain/validation/service.js.

const { PORT_MEMBERS } = require('../../ports/validation-store');
const { assertPort } = require('../../domain/port-check');

function createValidationStore({ getDb }) {
  const store = {
    /** One meta query feeds every check. Body is bounded to a 24K head — enough
     * for the shingle fingerprint, cheap even on big bundles. */
    metaRowsForValidation: async (repo_id) => {
      const db = await getDb('default');
      return (
        await db.query(
          'FOR m IN okf_concepts_meta FILTER m.repo_id == @r AND m.index_status != "rejected" SORT m.concept_id ' +
            'RETURN { concept_id: m.concept_id, title: m.title, is_index: m.is_index == true, links: m.links, ' +
            'issues: m.conformance_issues, sources: m.frontmatter.sources, body_head: SUBSTRING(m.body, 0, 24000), ' +
            'body_len: LENGTH(m.body) }',
          { r: repo_id }
        )
      ).all();
    },
    metaRowsForCitationWiring: async (repo_id) => {
      const db = await getDb('default');
      return (
        await db.query(
          'FOR m IN okf_concepts_meta FILTER m.repo_id == @r AND m.index_status != "rejected" SORT m.concept_id ' +
            'RETURN { concept_id: m.concept_id, title: m.title, is_index: m.is_index, links: m.links, ' +
            'sources: m.frontmatter.sources, fm_links: m.frontmatter.links }',
          { r: repo_id }
        )
      ).all();
    }
  };
  assertPort(store, 'validation-store', PORT_MEMBERS);
  return store;
}

module.exports = { createValidationStore };
