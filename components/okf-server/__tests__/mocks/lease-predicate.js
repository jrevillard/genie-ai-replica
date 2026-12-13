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
// is satisfied by all of them. Nor is a needle on the PAYLOAD enough: a
// lease field RENAMED (the lease under a name no reader looks at) is the
// exact defect this mechanism exists to prevent, and a needle that looks
// for 'liveness:' is satisfied by 'lease_liveness:'.
//
// What is pinned, and where:
//
//  - the CANDIDATE filter — which records the statement may touch. The
//    mock decides the same question from its own model, so the two must
//    agree.
//  - the LEASE PREDICATE — the clauses that decide which of those records
//    the lease exempts.
//  - the LEASE PAYLOAD — the key the lease is written under, and what it
//    is written as. The REST of a payload (a failure's error vocabulary)
//    is a different contract, and only the parts of it that a test pins
//    are pinned.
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
  return splitClauses(normaliseAnd(String(clauseList)), '||')
    .map((disjunct) =>
      splitClauses(disjunct.trim().replace(/^FILTER\s+/, ''), '&&')
        .map((conjunct) => conjunct.trim())
        .sort()
        .join(' && ')
    )
    .sort()
    .join(' || ');
}

/**
 * Split a clause list on an operator, OUTSIDE a quoted literal: inside one
 * the word is text, not an operator (`d.note == 'a || b'` is ONE clause).
 * A split that ignores the quotes canonicalises a clause set the production
 * statement does not state — and the contract check would then pass a
 * different statement than the one in the code.
 *
 * @param {string} text the clause list
 * @param {string} operator the operator to split on ('||' or '&&')
 * @returns {string[]} the parts
 */
function splitClauses(text, operator) {
  const parts = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (text.startsWith(operator, i)) {
      parts.push(current);
      current = '';
      i += operator.length - 1;
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

/**
 * The CANDIDATE filter a statement states: the text of its first FILTER,
 * up to the next FILTER, UPDATE or RETURN.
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
 * The AND keyword as the operator the canonical form splits on — outside
 * a quoted literal, where the word is text and not an operator.
 *
 * @param {string} text the clause list
 * @returns {string} the same text with the keyword normalised
 */
function normaliseAnd(text) {
  let out = '';
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      out += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    const rest = text.slice(i);
    const keyword = /^(\s+)AND(\s+)/.exec(rest);
    if (keyword) {
      out += `${keyword[1]}&&${keyword[2]}`;
      i += keyword[0].length - 1;
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * The canonical form of a payload VALUE: an object literal with its
 * entries sorted, any other text trimmed.
 *
 * @param {string} value the value's text
 * @returns {string} its canonical form
 */
function canonicalValue(value) {
  const text = String(value).trim();
  if (!text.startsWith('{')) return text;
  const inner = text.slice(1, text.lastIndexOf('}'));
  return `{ ${inner
    .split(',')
    .map((entry) => entry.trim().replace(/\s*:\s*/, ': '))
    .sort()
    .join(', ')} }`;
}

/**
 * The value a payload writes under a key, as one canonical form. The key
 * must be a WHOLE identifier: 'liveness' does not match 'lease_liveness'.
 *
 * @param {string} text the statement's UPDATE
 * @param {string} key the key to read
 * @returns {string|null} the canonical value, or null when the key is
 *   absent
 */
function payloadValue(text, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`(?:^|[{,])\\s*${escaped}\\s*:\\s*(\\{[^}]*\\}|[^,}]*)`).exec(text);
  return match ? canonicalValue(match[1]) : null;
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
 * Refuse to model a statement that does not write the lease it models:
 * the key (a WHOLE identifier) and what it is written as. A lease under
 * a renamed key protects nothing — no reader looks it up — and a lease
 * with a static holder protects nothing either.
 *
 * @param {string} text the AQL statement
 * @param {string} key the key the lease is written under
 * @param {string} expected what the key is written as
 * @param {string} what what the statement is (the error names it)
 */
function requireLeasePayload(text, key, expected, what) {
  const actual = payloadValue(statementUpdate(text), key);
  const wanted = canonicalValue(expected);
  if (actual === null || actual !== wanted) {
    throw new Error(
      `mock: the ${what} no longer writes the lease it models\n` +
        `  modelled: ${key}: ${wanted}\n` +
        `  stated:   ${actual === null ? `no '${key}' key at all` : `${key}: ${actual}`}`
    );
  }
}

/**
 * Refuse to model a read whose PROJECTION does not carry the fields the
 * reader needs: a projected field that is renamed is a field the reader
 * does not see.
 *
 * @param {string} text the AQL statement
 * @param {string[]} expected the projected fields, as a set
 * @param {string} what what the statement is (the error names it)
 */
function requireProjection(text, expected, what) {
  const flat = String(text).replace(/\s+/g, ' ');
  const at = /KEEP\(\s*d\s*,\s*\[/.exec(flat);
  if (!at) {
    throw new Error(`mock: the ${what} no longer projects the fields it models`);
  }
  const listAt = at.index + at[0].length;
  const close = flat.indexOf(']', listAt);
  const keys = flat
    .slice(listAt, close)
    .split(',')
    .map((key) => key.trim().replace(/^"|"$/g, ''))
    .sort();
  const wanted = [...expected].sort();
  if (keys.join(',') !== wanted.join(',')) {
    throw new Error(
      `mock: the ${what} no longer projects the fields it models\n` +
        `  modelled: ${wanted.join(', ')}\n` +
        `  stated:   ${keys.join(', ')}`
    );
  }
}

module.exports = {
  canonicalPredicate,
  canonicalValue,
  candidateFilter,
  leasePredicate,
  payloadValue,
  statementUpdate,
  requireCandidateFilter,
  requireLeasePredicate,
  requireLeasePayload,
  requireProjection
};
