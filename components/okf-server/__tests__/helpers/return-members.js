'use strict';
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
/**
 * The member names of a query's RETURN clause — one helper for the three
 * suites that pin the pager's projection (#2579; hoisted from three pasted
 * copies, so a fix to the parse lands in one place).
 *
 * The capture runs to the LAST brace of the query: a member's expression may
 * carry braces of its own, and a member set read up to the first brace would
 * be a partial set — a dropped column could hide behind it.
 */
function returnMembers(queryText) {
  const clause = /RETURN \{([\s\S]*)\}/.exec(String(queryText));
  if (!clause) return [];
  return [...clause[1].matchAll(/(\w+):/g)].map((m) => m[1]);
}

module.exports = { returnMembers };
