// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// ADAPTER — the bundle concept-rows read over ArangoDB (MR 4a of the
// hexagonal carry-over, #2711). The AQL verbatim from
// services/bundle-export-service.js (the META collection, the SORT, the
// KEEP projection); getDb injected (C3: no shared-lib import).

const { assertPort } = require('../../domain/port-check');
const { PORT_MEMBERS } = require('../../ports/bundle-rows');

const META = 'okf_concepts_meta';

function createBundleRows({ getDb }) {
  async function fetchConceptRows(repoId) {
    const db = await getDb();
    return (
      await db.query(
        `FOR m IN ${META} FILTER m.repo_id == @repo_id SORT m.concept_id ASC ` +
          'RETURN KEEP(m, ["concept_id", "title", "frontmatter", "body", "is_index"])',
        { repo_id: repoId }
      )
    ).all();
  }

  const port = { fetchConceptRows };
  assertPort(port, 'bundle-rows', PORT_MEMBERS);
  return port;
}

module.exports = { createBundleRows, META };
