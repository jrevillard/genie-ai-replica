'use strict';
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
/**
 * The member names of a query's RETURN clause — one helper for the three
 * suites that pin the pager's projection (#2579; hoisted from three pasted
 * copies, so a fix to the parse lands in one place).
 *
 * The members are read at the TOP level of the clause: a member's own
 * expression may carry braces and commas of its own (an object literal, an
 * argument list), and a name picked up from inside one would be a member the
 * caller never asked for.
 */
function returnMembers(queryText) {
  const clause = /RETURN \{([\s\S]*)\}/.exec(String(queryText));
  if (!clause) return [];
  const members = [];
  let depth = 0;
  let current = '';
  const flush = () => {
    const name = current.trim().split(':')[0].trim();
    if (name) members.push(name);
    current = '';
  };
  for (const ch of clause[1]) {
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    if (ch === ',' && depth === 0) {
      flush();
      continue;
    }
    current += ch;
  }
  flush();
  return members;
}

module.exports = { returnMembers };
