// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
/**
 * lib/concept-meta-loader.js — the ONE PAGED reader of okf_concepts_meta
 * WITH THIS FILTER (repo_id, index_status != "rejected").
 *
 * Two PAGED consumers read the same collection with the same filter: the
 * validation report (#2203) and the bulk-dedup analysis (#2232). They walked
 * those rows with TWO pagination guarantees (#2579) — the validation loader
 * paged the concept_id KEYSET, the dedup loader paged OFFSET. An OFFSET
 * page shifts when the corpus moves under it (a concept written or removed
 * mid-load shifts every page: a row read twice, or missed), so the dedup
 * panel could propose or prune a group built from a duplicated (or missing)
 * concept while a repository was written. ONE pager, ONE guarantee: both
 * consumers walk the keyset now.
 *
 * THE READERS of okf_concepts_meta with this filter — the map, so the next
 * reader knows where it stands (it is exhaustive: grep the filter):
 *   - loadRows (validation) and loadDedupRows (dedup) — PAGED, through
 *     this pager.
 *   - listEligibleIds (validation) — ONE pass, one column per eligible row
 *     (the completeness conjunct: it must SEE the rows the walk cannot read).
 *   - repoVersion (dedup) — an AGGREGATE (count + max(updated_at)), one row.
 *   - countLabelledConcepts (llm-curation) — an AGGREGATE (the count of the
 *     labelled curatable rows), one row.
 *   - wireCitationHub (validation), topic-link-authoring's loadConcepts and
 *     llm-curation's curateRepoConcepts — ONE unpaged pass over the whole
 *     corpus each (filed as #2695).
 *
 * (concept-meta-service pages the collection too, but with a DIFFERENT
 * filter — the browse surface, where OFFSET paging is the contract. Readers
 * with a BROADER filter exist too — llm-curation's repo-wide frontmatter
 * proposal reads every row of the repository in one pass.)
 *
 * THE KEYSET'S INVARIANT (the validation loader's, unchanged): a meta row's
 * concept_id is a non-empty string, unique per repository — enforced by the
 * unique index on (repo_id, concept_id). That index is NOT sparse
 * (ArangoDB's default for a persistent index: a document whose indexed
 * attribute is missing is indexed as null and uniqueness-checked like any
 * other value), so at most ONE row with a missing concept_id can exist per
 * repository while the index is there. The index is provisioned by the
 * deployment's migrate tier and DEMANDED at boot (the server refuses to
 * listen without it), so a running server holds it — a row that predates it
 * is the only way one gets in. Either way, NULL never satisfies the walk's
 * `concept_id > @last` comparison, so the walk cannot read such a row at
 * all. (The validation report says the corpus is partial instead of hiding
 * the gap; the dedup analysis never sees such a row — the same guarantee,
 * one pager.)
 *
 * The ORDERING is the database's (the predicate is evaluated by the engine)
 * — nothing here re-derives it: AQL and JavaScript do not agree on how
 * strings compare (case, accents), and a walk that checks the cursor with
 * JavaScript stops on a HEALTHY corpus — it truncates the scan and still
 * calls it whole.
 */
'use strict';

const dbService = require('../shared-lib/db-connection-service');

const PAGE = 400; // rows per load pass — the page size both consumers used

/**
 * The RETURN members a column string declares — a comma OUTSIDE any
 * parenthesis separates them (a comma inside one is an expression's own
 * argument list: `SUBSTRING(m.body, 0, 24000)` is ONE member).
 */
function returnMembers(column) {
  const parts = [];
  let depth = 0;
  let current = '';
  for (const ch of String(column)) {
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    if (ch === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current.trim());
  return parts.filter(Boolean);
}

/**
 * Walk the repository's ELIGIBLE meta rows, one page at a time, in the
 * concept_id KEYSET.
 *
 * An async generator: the caller decides what a page costs it (the
 * validation report keeps a 24k body HEAD per row, the dedup analysis the
 * FULL body) and when to breathe (each consumer yields between pages).
 *
 * @param {string} repo_id
 * @param {object} opts
 * @param {string[]} opts.columns the RETURN members the caller needs, as
 *        `alias: expression` pairs — AQL written by the service, NEVER
 *        request data (the RETURN clause accepts arbitrary expressions, so
 *        a projection built from a request would be a query surface). The
 *        loader always projects `concept_id` itself: it is the walk's
 *        cursor, so a caller that left it out would break the next page —
 *        and a caller that names it again would shadow the cursor, so the
 *        loader refuses that.
 * @param {number} [opts.pageSize] rows per pass (default 400)
 * @yields {Promise<object[]>} one page of rows, in the database's order
 */
async function* conceptMetaPages(repo_id, { columns, pageSize = PAGE } = {}) {
  if (!Array.isArray(columns) || columns.length === 0) {
    throw new Error(
      'conceptMetaPages requires `columns`: a non-empty list of RETURN members, each one `alias: expression` ' +
        '(the loader builds the RETURN clause itself)'
    );
  }
  const declared = columns.flatMap(returnMembers);
  if (declared.length !== columns.length || declared.some((m) => /^concept_id\s*:/.test(m))) {
    // The loader owns concept_id: it is the walk's cursor. A second member
    // of that name would shadow it in the RETURN clause, and the walk would
    // carry a cursor the caller chose. One column string is ONE member: a
    // string that declares two (a comma outside any parenthesis) would smuggle
    // a second one in.
    throw new Error("conceptMetaPages owns the `concept_id` column — it is the walk's cursor; do not project it again");
  }
  const db = await dbService.getConnection('default');
  const projection = ['concept_id: m.concept_id', ...columns].join(', ');
  let lastId = '';
  for (;;) {
    const page = await (
      await db.query(
        'FOR m IN okf_concepts_meta FILTER m.repo_id == @r AND m.index_status != "rejected" ' +
          'AND m.concept_id > @last SORT m.concept_id LIMIT @page RETURN { ' +
          projection +
          ' }',
        { r: repo_id, last: lastId, page: pageSize }
      )
    ).all();
    yield page;
    if (page.length < pageSize) return;
    const cursor = page[page.length - 1]?.concept_id;
    if (typeof cursor !== 'string' || cursor === '') {
      // The keyset needs a comparable cursor. A row whose concept_id is
      // missing sorts FIRST (null before every string) and the FILTER
      // (`concept_id > @last`) excludes it anyway, so the database cannot
      // hand one back — but a cursor that is not an id would end the walk
      // silently, and a silent truncation is the defect this pager exists
      // to remove (#2579). Say so instead of ending the scan quietly.
      throw new Error(
        'the meta walk cursor is not a concept_id string — the database returned a row the keyset cannot order'
      );
    }
    lastId = cursor;
  }
}

module.exports = { conceptMetaPages, PAGE };
