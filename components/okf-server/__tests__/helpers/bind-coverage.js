'use strict';
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// The adapter call-shape pin (#2899): every VALUE placeholder a query text
// declares (`@name`, single sigil) must have a bindVars entry under `name` —
// the engine refuses the query otherwise, and until the direct suites existed
// nothing read the binds: the through-shim mocks routed by statement text, so
// an unbound placeholder passed green and threw only in production (the
// concept-rename `@new` bug is exactly this class).
//
// The EXTRACTION lives once, in the mock (`missingValueBindParams` — beside
// its `@@collection` sibling, per the mock header's own principle); the mock's
// defaultQuery refuses uncovered binds for EVERY suite that rides it, and the
// functions here keep the per-op capture+assert form for the direct suites
// (which replace db.query with the capture and bypass defaultQuery). The
// COLLECTION placeholders (`@@col` → key `@col`) have their own checker in
// the mock — a collection placeholder is not a value placeholder.

const { missingValueBindParams } = require('../mocks/arango-mock');

/**
 * The VALUE placeholders a query text declares, deduplicated, in first-seen
 * order. String literals are stripped first (the engine does not read binds
 * inside `'a@b.c'`).
 * @param {string} queryText
 * @returns {string[]} placeholder names, without the sigil
 */
function valuePlaceholders(queryText) {
  const stripped = String(queryText || '').replace(/'(?:[^'\\]|\\.)*'/g, "''");
  return [...new Set([...stripped.matchAll(/(?<!@)@([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]))];
}

/**
 * The declared placeholders the given bindVars do NOT cover — the set the
 * engine would refuse the query over. Suites assert `toEqual([])`; the same
 * check runs for every mock-ridden suite inside defaultQuery itself.
 * @param {string} queryText
 * @param {object} bindVars
 * @returns {string[]}
 */
function unboundValuePlaceholders(queryText, bindVars) {
  return missingValueBindParams(queryText, bindVars);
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
    const shape = queryShapeOf(q, bindVars);
    issued.push(shape);
    return { all: async () => (replies.length ? replies.shift() : []) };
  });
  return { issued };
}

/**
 * The ONE two-form unwrap (a raw text + binds pair vs the `{query, bindVars}`
 * object form arangojs templates carry) — the same reading defaultQuery does;
 * shared here so a suite pinning the raw call shape need not re-spell it.
 * @param {string|object} q - the first db.query argument
 * @param {object} [bindVars] - the second db.query argument (two-arg form)
 * @returns {{text: string, bindVars: object, firstArgIsString: boolean}}
 */
function queryShapeOf(q, bindVars) {
  const firstArgIsString = typeof q === 'string';
  return {
    text: firstArgIsString ? q : q && q.query ? String(q.query) : '',
    bindVars: firstArgIsString ? bindVars : q && q.bindVars,
    firstArgIsString
  };
}

module.exports = { valuePlaceholders, unboundValuePlaceholders, captureQueries, queryShapeOf };
