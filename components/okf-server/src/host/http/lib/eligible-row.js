// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
/**
 * lib/eligible-row.js — the eligible-row predicate of okf_concepts_meta, as a
 * LEAF constant (#2698).
 *
 * It lives in lib/ so both layers import it statically: the pager
 * (lib/concept-meta-loader.js) is a leaf that must not require the services
 * layer, and concept-meta-service (the predicate's public owner) re-exports
 * this same string. Eight readers used to write the filter out by hand
 * (`m.repo_id == @r AND m.index_status != "rejected"`), and a filter copied
 * eight times drifts the moment one copy changes.
 *
 * `@r` is the repository bind every caller already passes. Composed into a
 * query as `${ELIGIBLE_ROW}`, with the rest of the FILTER appended.
 * The readers are PINNED by __tests__/eligible-row-readers.test.js: a new
 * reader of the collection must route through it (or state why not).
 */
'use strict';

// The constant's ONE home is the domain (src/domain/eligible-row.js): the
// domain readers and the adapter import it there, and this path stays for
// the host-side importers (the pager, composition).
const { ELIGIBLE_ROW } = require('../../../domain/eligible-row');

module.exports = { ELIGIBLE_ROW };
