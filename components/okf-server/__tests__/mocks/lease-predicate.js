// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The lease predicate a lease-bearing statement states, in ONE canonical
// form.
//
// #2482: a lease statement is a CONTRACT, and the mocks model its EFFECT —
// so a statement that states a different predicate is a different
// statement, and the mock refuses to model it. A clause-set check on
// needles is not enough: a clause that is present but inert (negated),
// reconnected (|| -> &&) or added changes what the statement protects, and
// a needle check is satisfied by all of them.
//
// The guard's scope is the LEASE PREDICATE — the clauses that decide what
// the lease protects. The statement's other clauses are outside it: a
// filter that does not name the lease field cannot change what the lease
// protects, and a filter that DOES name it lands inside the window below.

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
 * The canonical form of a lease predicate: its disjuncts, trimmed and
 * sorted. The order of the disjuncts carries no meaning (a disjunction is
 * commutative), so the comparison does not pin it — a reordering is not a
 * different predicate, while a dropped, negated, reconnected or added
 * clause is. The leading FILTER keyword is stripped: it belongs to the
 * statement, not to the clause it opens.
 *
 * @param {string} predicate the normalized predicate
 * @returns {string} its canonical form
 */
function canonicalPredicate(predicate) {
  return String(predicate)
    .split('||')
    .map((clause) => clause.trim().replace(/^FILTER\s+/, ''))
    .sort()
    .join(' || ');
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

module.exports = { leasePredicate, canonicalPredicate, statementUpdate, requireLeasePredicate };
