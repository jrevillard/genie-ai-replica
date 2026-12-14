'use strict';
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
/**
 * The bind the query's keyset predicate uses — the cursor the walk carries
 * (#2579; one helper for the suites that pin the pagination guarantee).
 *
 * The name is READ OUT of the query, so an identifier-only rename of the bind
 * does not break the assertion. A query with no keyset predicate has no such
 * bind: the helper returns null and the suite says so in an assertion (not in
 * a crash on a null match).
 */
function cursorBindOf(queryText) {
  const match = /m\.concept_id > @(\w+)/.exec(String(queryText));
  return match ? match[1] : null;
}

module.exports = { cursorBindOf };
