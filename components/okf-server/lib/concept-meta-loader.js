// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
/**
 * lib/concept-meta-loader.js — the ONE pager over okf_concepts_meta.
 *
 * Two consumers read the same collection with the same filter: the
 * validation report (#2203) and the bulk-dedup analysis (#2232). They walked
 * those rows with TWO pagination guarantees (#2579) — the validation loader
 * paged the concept_id KEYSET, the dedup loader paged OFFSET. An OFFSET
 * page shifts when the corpus moves under it (a concept written or removed
 * mid-load shifts every page: a row read twice, or missed), so the dedup
 * panel could propose or prune a group built from a duplicated (or missing)
 * concept while a repository was written. ONE pager, ONE guarantee: both
 * consumers walk the keyset now.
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
const dbService = require('../shared-lib/db-connection-service');

const PAGE = 400; // rows per load pass — the page size both consumers used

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
 * @param {string} opts.projection the RETURN clause — each consumer
 *        projects its own columns over the same filtered rows
 * @param {number} [opts.pageSize] rows per pass (default 400)
 * @yields {Promise<object[]>} one page of rows, in the database's order
 */
async function* conceptMetaPages(repo_id, { projection, pageSize = PAGE } = {}) {
  if (!projection) {
    throw new Error('conceptMetaPages requires a projection');
  }
  const db = await dbService.getConnection('default');
  let lastId = '';
  for (;;) {
    const page = await (
      await db.query(
        'FOR m IN okf_concepts_meta FILTER m.repo_id == @r AND m.index_status != "rejected" ' +
          'AND m.concept_id > @last SORT m.concept_id LIMIT @page RETURN ' +
          projection,
        { r: repo_id, last: lastId, page: pageSize }
      )
    ).all();
    yield page;
    if (page.length < pageSize) return;
    lastId = page[page.length - 1].concept_id;
  }
}

module.exports = { conceptMetaPages, PAGE };
