'use strict';
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// The adapter call-shape pin (#2899): every VALUE placeholder a query text
// declares (`@name`, single sigil) must have a bindVars entry under `name` —
// the engine refuses the query otherwise ("no value specified for declared
// bind parameter"), and until the direct suites existed nothing read the
// binds: the through-shim mocks routed by statement text, so an unbound
// placeholder passed green and threw only in production (the concept-rename
// `@new` bug is exactly this class).
//
// The COLLECTION placeholders (`@@col` → key `@col`) have their own checker
// living in the mock (missingCollectionBindParams) — the engine refuses
// those with a different message and the mock already reproduces it.

/**
 * The VALUE placeholders a query text declares, deduplicated, in first-seen
 * order. `@@col` is skipped (the lookbehind): a collection placeholder is
 * not a value placeholder.
 * @param {string} queryText
 * @returns {string[]} placeholder names, without the sigil
 */
function valuePlaceholders(queryText) {
  return [...new Set([...String(queryText || '').matchAll(/(?<!@)@([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]))];
}

/**
 * The declared placeholders the given bindVars do NOT cover — the set the
 * engine would refuse the query over. Suites assert `toEqual([])`.
 * @param {string} queryText
 * @param {object} bindVars
 * @returns {string[]}
 */
function unboundValuePlaceholders(queryText, bindVars) {
  const vars = bindVars || {};
  return valuePlaceholders(queryText).filter((name) => !Object.prototype.hasOwnProperty.call(vars, name));
}

/**
 * Install a capturing query implementation on a mock db: every query the
 * adapter issues is recorded as { text, bindVars } and answered from the
 * OPTIONAL replies queue (a rows array per call, popped FIFO; a call past
 * the queue's end answers no rows). The capture stays the ONE owner of
 * db.query for the test; the ONE sanctioned exception is replacing it with
 * a wrapper that ALSO records raw call shapes (the two-argument vs object
 * form the dedup suite pins) — never a plain `mockImplementationOnce`.
 * @param {object} mockDb - a createMockDb() instance
 * @param {Array<Array<object>>} [replies] - per-call row batches, FIFO
 * @returns {{issued: Array<{text: string, bindVars: object}>}}
 */
function captureQueries(mockDb, replies = []) {
  const issued = [];
  mockDb.query.mockImplementation(async (q, bindVars) => {
    const text = typeof q === 'string' ? q : q && q.query ? String(q.query) : '';
    const vars = q && q.query ? q.bindVars : bindVars;
    issued.push({ text, bindVars: vars });
    return { all: async () => (replies.length ? replies.shift() : []) };
  });
  return { issued };
}

module.exports = { valuePlaceholders, unboundValuePlaceholders, captureQueries };
