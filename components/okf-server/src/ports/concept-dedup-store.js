'use strict';

<<<<<<< HEAD
=======
// The store port members. assertPort() checks this in the domain factory
// and the adapter, so the single contract cannot drift per consumer.
const PORT_MEMBERS = ['repoVersionStamp', 'loadDedupPage'];

>>>>>>> origin/main
// The concept-dedup-store port (MR 4d of the hexagonal carry-over, #2711) —
// the two reads the dedup flow needs over okf_concepts_meta: the version
// stamp (the cache key: count + max updated_at over the non-rejected rows)
// and the paged row load (the full-body projection, paged so a 10k-concept
// repo never holds every body in memory at once). No cursors and no query
// text cross this boundary; the paging POLICY (page size, the yield between
// pages, the short-page terminator) is the domain's. Implementations live
// under src/adapters/ (the arangodb adapter is the only one today); the
// domain receives the store through createConceptDedup(deps) and asserts its
// shape with assertPort at construction.
//
// The query texts moved VERBATIM from services/concept-dedup-service.js —
// the version stamp's 'LET n' prefix is text-matched by the through-shim
// suite, and the projection shape ({concept_id, title, links, body,
// updated_at}) is what groupDuplicates composes over.

/**
 * The repo's cache-key stamp over the NON-REJECTED rows:
 * @returns {Promise<{count: number, stamp: string} | Record<string, never>>}
 * ({count, stamp} from the carried query; an empty object when the repo has
 * no rows — the domain composes 'count:stamp' with the same fallbacks).
 */
// repoVersionStamp(repoId)

/**
<<<<<<< HEAD
 * One page of the dedup projection in the concept_id KEYSET (#2579): the rows
 * after `lastId` ('' for the first page), SORT m.concept_id, LIMIT page.
 * @returns {Promise<Array<{concept_id, title, links, body, updated_at}>>}
 */
// loadDedupPage(repoId, lastId, page)

// #2903 — the port-member convention: ONE home (this file) for the member list
// assertPort checks; the domain and the adapter both import it.
const PORT_MEMBERS = ['repoVersionStamp', 'loadDedupPage'];
=======
 * One page of the dedup projection, SORT m.concept_id, LIMIT offset,page.
 * @returns {Promise<Array<{concept_id, title, links, body, updated_at}>>}
 */
// loadDedupPage(repoId, offset, page)
>>>>>>> origin/main

module.exports = { PORT_MEMBERS };
