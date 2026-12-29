// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
/**
 * eligible-row.js - the eligible-row predicate of okf_concepts_meta, as a
 * LEAF constant (#2698).
 *
 * It lives in domain/ so every layer imports it statically: the pager
 * (src/host/http/lib/concept-meta-loader.js, re-exported through
 * src/host/http/lib/eligible-row.js), the domain readers
 * (src/domain/validation/service.js, src/domain/llm-curation/service.js),
 * the adapter (src/adapters/arangodb/topic-link-store.js) and the legacy
 * shims. The predicate was written out at several sites; a filter copied
 * several times drifts the moment one copy changes.
 *
 * `@r` is the repository bind every caller already passes. Composed into a
 * query as `${ELIGIBLE_ROW}`, with the rest of the FILTER appended.
 * The readers are PINNED by __tests__/eligible-row-readers.test.js: a new
 * reader of the collection must route through it (or state why not).
 */
'use strict';

const ELIGIBLE_ROW = 'm.repo_id == @r AND m.index_status != "rejected"';

/**
 * The ONE skip-exclusion clause (W3.2 #3288): a SKIPPED row (a typeless .md)
 * is not a concept. ELIGIBLE_ROW_STRICT composes it, and the redrain reset
 * (concept-meta-store requeueRepoForRedrain) interpolates it beside its own
 * repo filter — the two spellings drift the moment one copy changes, so the
 * clause is spelled here once.
 */
const NOT_SKIPPED_ROW = 'm.index_status != "skipped"';

/**
 * W3.2 (#3288): the STRICT variant — a SKIPPED row (a typeless .md) is not a
 * concept. The PROCESSING readers compose this one (the LLM-curation pass,
 * the whole-corpus topic-link pass, the frontmatter sample): lanes and
 * author-graph edges must not be spent on non-concepts. The curator-facing
 * pager stays on the BASE predicate — a skipped row stays visible for repair.
 */
const ELIGIBLE_ROW_STRICT = ELIGIBLE_ROW + ' AND ' + NOT_SKIPPED_ROW;

module.exports = { ELIGIBLE_ROW, NOT_SKIPPED_ROW, ELIGIBLE_ROW_STRICT };
