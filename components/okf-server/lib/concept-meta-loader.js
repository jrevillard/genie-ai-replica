// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
/**
 * lib/concept-meta-loader.js — the ONE paged reader of okf_concepts_meta
 * for the ELIGIBLE rows (the predicate is concept-meta-service's
 * ELIGIBLE_ROW, #2698: repo_id, index_status != "rejected").
 *
 * Its consumers: the validation report (#2203), the bulk-dedup analysis
 * (#2232), and the whole-corpus readers that used to take every row in one
 * pass (#2695) — the citation-hub wire, the topic-link authoring load and
 * the curation pass. (concept-meta-service also pages the collection for the
 * editor's concept list, but with a DIFFERENT filter and its own OFFSET
 * browse query: the browse surface, not this pager.) Two of them walked the rows
 * with TWO pagination guarantees (#2579) — the validation loader paged the
 * concept_id KEYSET, the dedup loader paged OFFSET — and an OFFSET page
 * shifts when the corpus moves under it (a concept written or removed
 * mid-load shifts every page: a row read twice, or missed). ONE pager, ONE
 * guarantee.
 *
 * THE KEYSET'S INVARIANT: a meta row's concept_id is a non-empty string,
 * unique per repository — enforced by the unique index on (repo_id,
 * concept_id). That index is NOT sparse (ArangoDB's default for a persistent
 * index: a document whose indexed attribute is missing is indexed as null and
 * uniqueness-checked like any other value), so at most ONE row with a missing
 * concept_id can exist per repository while the index is there. The index is
 * provisioned by the deployment's migrate tier and DEMANDED at boot (the
 * server refuses to listen without it), so a running server holds it — a row
 * that predates it is the only way one gets in. Either way, NULL never
 * satisfies the walk's `concept_id > @last` comparison, so the walk cannot
 * read such a row at all.
 *
 * The ORDERING is the database's (the predicate is evaluated by the engine)
 * — nothing here re-derives it: AQL and JavaScript do not agree on how
 * strings compare (case, accents), and a walk that checks the cursor with
 * JavaScript stops on a HEALTHY corpus — it truncates the scan and still
 * calls it whole.
 *
 * The consumers that do NOT walk the eligible rows whole, and why:
 *   - listEligibleIds (validation) — one pass, one column per eligible row.
 *     It is DELIBERATELY unpaged: it must SEE the rows the walk cannot read
 *     (that is the report's completeness conjunct).
 *   - repoVersion (dedup) — one AGGREGATE row (count + max(updated_at)).
 *   - countLabelledConcepts (llm-curation) — one AGGREGATE row, over a
 *     STRICTER set than this predicate (the curatable rows that carry labels).
 *
 * The census above is ENFORCED, not narrated: __tests__/eligible-row-readers
 * .test.js walks the source tree and fails when a file reads the collection
 * with this predicate outside the pinned list (#2698).
 */
'use strict';

const dbService = require('../shared-lib/db-connection-service');

// The eligible-row predicate lives in the services layer (#2698's owner),
// and this file is a lib leaf: the require is taken INSIDE the walk, at
// call time — the house style for the lib->services edge (a top-level
// require here would drag concept-meta-service's whole graph into every
// loader consumer and make the cycle structurally possible the day that
// hub reaches back for a shared read helper).
// The memo is assumed immutable for the process lifetime: ELIGIBLE_ROW is a
// frozen literal in concept-meta-service, not configuration, so a later swap
// of the export (a test mocking after a first walk) is not observed here.
let eligibleRow = null;
const ELIGIBLE_ROW = () => {
  if (eligibleRow === null) {
    const seen = require('../services/concept-meta-service').ELIGIBLE_ROW;
    if (typeof seen !== 'string' || seen.length === 0) {
      // Nothing is memoized on the failure path: a later call re-derives
      // (and re-throws) instead of composing `FILTER undefined` forever.
      throw new Error('concept-meta-service exported no ELIGIBLE_ROW — the pager cannot compose its filter');
    }
    eligibleRow = seen;
  }
  return eligibleRow;
};

const PAGE = 400; // rows per load pass
// The body prefix the near-dup scan reads — the CONSUMERS' bound (the loader
// projects what the caller asks for; it never truncates a body itself).
const BODY_HEAD_CHARS = 24000;

/**
 * The event-loop turn. The pager breathes on it between pages; the CPU-bound
 * passes (the near-dup scan, the prune loop) breathe on the same turn.
 */
const yieldNow = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Read the repository's ELIGIBLE meta rows, one page at a time, in the
 * concept_id KEYSET.
 *
 * @param {string} repo_id
 * @param {Object<string,string>} columns the RETURN members the caller needs,
 *        as alias -> AQL expression — AQL written by the service, NEVER
 *        request data (the RETURN clause accepts arbitrary expressions, so a
 *        projection built from a request would be a query surface). The loader
 *        projects `concept_id` itself: it is the walk's cursor.
 * @param {Object} [opts]
 * @param {(total:number)=>void} [opts.onPage] called after each page with the
 *        number of rows read so far
 * @returns {Promise<object[]>} the rows, in the database's order
 */
async function loadConceptMeta(repo_id, columns, { onPage } = {}) {
  if (Array.isArray(columns)) {
    // The list form is the shape this pager replaced: it would build
    // `0: title: m.title` and fail in the database, not here.
    throw new Error('loadConceptMeta requires `columns` to be a MAP of alias -> AQL expression, not a list');
  }
  if (!columns || typeof columns !== 'object') {
    throw new Error('loadConceptMeta requires `columns`: the RETURN members to project, as alias -> AQL expression');
  }
  const aliases = Object.keys(columns);
  if (aliases.length === 0) {
    throw new Error('loadConceptMeta requires `columns` to hold at least one member to project');
  }
  const malformed = aliases.filter((a) => !/^[A-Za-z_]\w*$/.test(a));
  if (malformed.length) {
    // The alias IS the member's name in the RETURN clause: a member whose
    // name is not an identifier would smuggle a second one in.
    throw new Error(
      `loadConceptMeta: every column alias must be an identifier (alias -> AQL expression): ${malformed.join(', ')}`
    );
  }
  if (aliases.includes('concept_id')) {
    // The loader owns concept_id: it is the walk's cursor. A second member
    // of that name would shadow it in the RETURN clause, and the walk would
    // carry a cursor the caller chose.
    throw new Error("loadConceptMeta owns the `concept_id` column — it is the walk's cursor; do not project it again");
  }
  const db = await dbService.getConnection('default');
  const projection = [
    'concept_id: m.concept_id',
    ...Object.entries(columns).map(([alias, expr]) => `${alias}: ${expr}`)
  ].join(', ');
  const out = [];
  let lastId = '';
  for (;;) {
    const page = await (
      await db.query(
        `FOR m IN okf_concepts_meta FILTER ${ELIGIBLE_ROW()} ` +
          'AND m.concept_id > @last SORT m.concept_id LIMIT @page RETURN { ' +
          projection +
          ' }',
        { r: repo_id, last: lastId, page: PAGE }
      )
    ).all();
    for (const row of page) {
      if (typeof row.concept_id !== 'string' || row.concept_id === '') {
        // The FILTER cannot return such a row (NULL never satisfies
        // `concept_id > @last`), but a row whose id is not a string has no
        // place in a walk keyed by that id — the callers key their groups by
        // it. Say so instead of carrying it.
        throw new Error(
          'the meta walk read a row whose concept_id is not a string — the corpus holds a row the keyset cannot order'
        );
      }
    }
    out.push(...page);
    if (onPage) onPage(out.length);
    if (page.length < PAGE) return out;
    lastId = page[page.length - 1].concept_id;
    await yieldNow(); // the event loop breathes between pages
  }
}

module.exports = { loadConceptMeta, yieldNow, BODY_HEAD_CHARS, PAGE };
