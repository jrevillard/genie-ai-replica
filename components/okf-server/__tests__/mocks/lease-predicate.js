// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The CONTRACT of a lease-bearing statement, in ONE canonical form.
//
// #2482: a lease statement is a contract, and the mocks model its EFFECT —
// so a statement that states a different contract is a different statement,
// and the mock refuses to model it. A clause-set check on needles is not
// enough: a clause that is present but inert (negated), reconnected
// (|| -> &&) or added changes what the statement does, and a needle check
// is satisfied by all of them.
//
// The contract of a statement is three parts, and the mock pins all three:
//
//  - the CANDIDATE filter — which records the statement may touch. The
//    mock decides the same question from its own model, so the two must
//    agree.
//  - the LEASE PREDICATE — the clauses that decide which of those records
//    the lease exempts.
//  - the PAYLOAD — what the statement writes (the lease it stamps, or the
//    failure it records).
//
// The comparison is CANONICAL: the clauses are compared as sets, so their
// order carries no meaning (a disjunction and a conjunction are both
// commutative) while a dropped, negated, reconnected or added clause is a
// different contract.

/**
 * The canonical form of a clause list: the clauses, trimmed, the FILTER
 * keyword stripped, the conjuncts of each clause sorted, and the clauses
 * themselves sorted.
 *
 * @param {string} clauseList the normalized clause list
 * @returns {string} its canonical form
 */
function canonicalPredicate(clauseList) {
  return String(clauseList)
    .split('||')
    .map((disjunct) =>
      disjunct
        .trim()
        .replace(/^FILTER\s+/, '')
        .split('&&')
        .map((conjunct) => conjunct.trim())
        .sort()
        .join(' && ')
    )
    .sort()
    .join(' || ');
}

/**
 * The CANDIDATE filter a statement states: the text of its first FILTER,
 * up to the next FILTER or the UPDATE.
 *
 * @param {string} text the AQL statement
 * @returns {string|null} the normalized candidate filter, or null when
 *   the statement has none
 */
function candidateFilter(text) {
  const flat = String(text).replace(/\s+/g, ' ');
  const at = flat.indexOf('FILTER ');
  if (at < 0) return null;
  const next = flat.indexOf(' FILTER ', at + 1);
  const update = flat.indexOf(' UPDATE ', at);
  const ret = flat.indexOf(' RETURN ', at);
  const ends = [next, update, ret].filter((end) => end >= 0);
  const end = ends.length ? Math.min(...ends) : flat.length;
  return flat.slice(at, end).trim();
}

/**
 * The lease predicate a statement states: the text from the FILTER that
 * names the lease field to the next UPDATE, whitespace normalized.
 *
 * @param {string} text the AQL statement
 * @param {string} field the lease field the predicate names (e.g. 'd.liveness')
 * @returns {string|null} the normalized predicate, or null when the
 *   statement names no lease field at all
 */
function leasePredicate(text, field) {
  const flat = String(text).replace(/\s+/g, ' ');
  const fieldAt = flat.indexOf(field);
  if (fieldAt < 0) return null;
  const filterAt = flat.lastIndexOf('FILTER ', fieldAt);
  if (filterAt < 0) return null;
  const end = flat.indexOf(' UPDATE ', filterAt);
  return flat.slice(filterAt, end < 0 ? flat.length : end).trim();
}

/**
 * The UPDATE a statement performs, as one normalized string.
 *
 * @param {string} text the AQL statement
 * @returns {string} the normalized UPDATE clause, or '' when there is none
 */
function statementUpdate(text) {
  const flat = String(text).replace(/\s+/g, ' ');
  const at = flat.indexOf(' UPDATE ');
  return at < 0 ? '' : flat.slice(at);
}

/**
 * Refuse to model a statement whose candidate filter is not the one the
 * mock models: the filter decides which records the statement may touch,
 * and the mock decides the same question.
 *
 * @param {string} text the AQL statement
 * @param {string} expected the filter the mock models
 * @param {string} what what the statement is (the error names it)
 */
function requireCandidateFilter(text, expected, what) {
  const actual = candidateFilter(text);
  if (actual === null || canonicalPredicate(actual) !== canonicalPredicate(expected)) {
    throw new Error(
      `mock: the ${what} no longer states the candidate filter it models\n` +
        `  modelled: ${canonicalPredicate(expected)}\n` +
        `  stated:   ${actual === null ? 'no candidate filter at all' : canonicalPredicate(actual)}`
    );
  }
}

/**
 * Refuse to model a statement whose lease predicate is not the one the
 * mock models.
 *
 * @param {string} text the AQL statement
 * @param {string} field the lease field the predicate names
 * @param {string} expected the predicate the mock models
 * @param {string} what what the statement is (the error names it)
 */
function requireLeasePredicate(text, field, expected, what) {
  const actual = leasePredicate(text, field);
  if (actual === null || canonicalPredicate(actual) !== canonicalPredicate(expected)) {
    throw new Error(
      `mock: the ${what} no longer states the lease predicate it models\n` +
        `  modelled: ${canonicalPredicate(expected)}\n` +
        `  stated:   ${actual === null ? 'no lease predicate at all' : canonicalPredicate(actual)}`
    );
  }
}

/**
 * Refuse to model a statement whose PAYLOAD is not the one the mock
 * models: the payload is what the lease becomes (the holder and the
 * instant), and a lease with a static holder protects nothing.
 *
 * @param {string} text the AQL statement
 * @param {string} expected the payload the mock models
 * @param {string} what what the statement is (the error names it)
 */
function requirePayload(text, expected, what) {
  const actual = statementUpdate(text);
  if (!actual.includes(expected)) {
    throw new Error(
      `mock: the ${what} no longer writes the payload it models\n` +
        `  modelled: ${expected}\n` +
        `  stated:   ${actual || 'no update at all'}`
    );
  }
}

module.exports = {
  canonicalPredicate,
  candidateFilter,
  leasePredicate,
  statementUpdate,
  requireCandidateFilter,
  requireLeasePredicate,
  requirePayload
};
