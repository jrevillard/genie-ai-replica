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

module.exports = { ELIGIBLE_ROW };
