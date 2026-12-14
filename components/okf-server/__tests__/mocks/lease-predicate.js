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
//    agree. It is the WHOLE non-lease FILTER conjunction: AQL conjoins
//    successive FILTER clauses, so a statement that states the same
//    clauses in another order states the same predicate, and a pin that
//    located the candidate by POSITION turned a legitimate reformat into
//    a false red.
//  - the LEASE PREDICATE — the clauses that decide which of those records
//    the lease exempts. The lease clause is identified by the field it
//    names, never by where it sits.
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
 * The AQL keywords that END a FILTER clause: the clause runs until the
 * next clause keyword. A statement that puts a LET (or a SORT, a LIMIT,
 * a COLLECT) between two FILTER clauses states the SAME predicate — the
 * intervening clause is not part of either filter — so the clause text
 * must stop there instead of carrying the neighbour's text.
 *
 * @param {string} flat the whitespace-normalised statement
 * @param {number} i the position to test
 * @returns {boolean} true when a clause keyword starts at i
 */
function endsClause(flat, i) {
  const keywords = [
    'UPDATE ',
    'UPSERT ',
    'INSERT ',
    'REMOVE ',
    'REPLACE ',
    'RETURN ',
    'LET ',
    'SORT ',
    'LIMIT ',
    'COLLECT '
  ];
  if (!keywords.some((keyword) => flat.startsWith(keyword, i))) return false;
  // A whole identifier: `MY_UPDATE ` is a field, not the UPDATE keyword.
  return i === 0 || !/[A-Za-z0-9_]/.test(flat[i - 1]);
}

/**
 * The top-level FILTER clauses a statement states, in the order it states
 * them. AQL conjoins successive FILTER clauses, so a statement that
 * states the same clauses in another order states the SAME predicate: a
 * clause is identified by what it SAYS, not by where it sits.
 *
 * A FILTER keyword inside a quoted literal is TEXT, not a keyword — the
 * same rule the clause splitter follows.
 *
 * @param {string} text the AQL statement
 * @returns {string[]} the clause texts, each including its FILTER keyword
 */
function filterClauses(text) {
  const flat = normaliseSpaces(text);
  const clauses = [];
  let quote = null;
  let start = -1;
  for (let i = 0; i < flat.length; i += 1) {
    const ch = flat[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (flat.startsWith('FILTER ', i) && (i === 0 || !/[A-Za-z0-9_]/.test(flat[i - 1]))) {
      if (start >= 0) clauses.push(flat.slice(start, i).trim());
      start = i;
      i += 'FILTER '.length - 1;
      continue;
    }
    if (endsClause(flat, i)) {
      // The clause ENDS here — and the scan continues: a LET between two
      // FILTER clauses states the same predicate, so the FILTER after it
      // is a clause of its own.
      if (start >= 0) {
        clauses.push(flat.slice(start, i).trim());
        start = -1;
      }
      continue;
    }
  }
  if (start >= 0) clauses.push(flat.slice(start).trim());
  return clauses;
}

/**
 * The locator of a sweep LEG: the statement that selects one leg's rows.
 *
 * A leg is identified by WHAT it selects — the kind it names AND the
 * running status — and by the CLAUSES it states them in. The clause
 * matters: the canonical form treats a conjunction re-split across two
 * FILTER clauses as the SAME predicate, so the locator must find that
 * statement too; and a mention that is not a clause at all (inside a
 * RETURN projection) is not a leg, whatever else the statement says.
 *
 * The locator therefore reads the same clauses the comparator compares.
 * A locator stricter than its comparator would refuse a reform the
 * comparator calls the same contract — a false red — and a locator looser
 * than it would accept a statement the comparator refuses.
 *
 * @param {string} kind the kind the leg selects (e.g. 'ragas_run')
 * @returns {{test: (text: string) => boolean}} the locator
 */
function legLocator(kind) {
  const kindClause = new RegExp(`d\\.kind\\s*==\\s*['"]${kind}['"]`);
  const runningClause = /d\.status\s*==\s*['"]running['"]/;
  return {
    test: (text) => {
      const clauses = filterClauses(text);
      return clauses.some((clause) => kindClause.test(clause)) && clauses.some((clause) => runningClause.test(clause));
    }
  };
}

/**
 * The statement with its runs of whitespace collapsed to one space —
 * OUTSIDE quoted literals only. A literal is TEXT: 'a  b' and 'a b' are
 * two different literals, and a comparison that cannot tell them apart
 * would accept a statement whose literal moved.
 *
 * @param {string} text the AQL statement
 * @returns {string} the statement with normalised whitespace
 */
function normaliseSpaces(text) {
  const source = String(text);
  let out = '';
  let quote = null;
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (quote) {
      out += ch;
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      out += ch;
      quote = ch;
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      while (i < source.length && /\s/.test(source[i])) i += 1;
      if (i < source.length) out += ' ';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * The canonical form of a clause SET — the clauses AQL conjoins.
 *
 * A clause that is a CONJUNCTION contributes its conjuncts: a conjunction
 * re-split across two FILTER clauses states the SAME predicate and must
 * not read as a different contract. A clause that is a DISJUNCTION
 * contributes one parenthesized group: a disjunction split across two
 * FILTER clauses would CONJOIN, which is a different predicate.
 *
 * A dropped, negated, reconnected or added clause changes this form; the
 * order of the clauses does not.
 *
 * @param {string|string[]} clauses the clause texts
 * @returns {string} the canonical form of the clause set
 */
function canonicalClauseSet(clauses) {
  const list = Array.isArray(clauses) ? clauses : [clauses];
  const atoms = [];
  for (const clause of list) {
    const disjuncts = splitClauses(normaliseAnd(String(clause)), '||')
      .map((part) => part.trim().replace(/^FILTER\s+/, ''))
      .filter((part) => part.length);
    if (disjuncts.length > 1) {
      atoms.push(`(${canonicalPredicate(clause)})`);
      continue;
    }
    for (const conjunct of splitClauses(disjuncts[0] || '', '&&')) {
      const atom = conjunct.trim();
      if (atom) atoms.push(atom);
    }
  }
  return atoms.sort().join(' && ');
}

/**
 * The LEASE clauses a statement states: the top-level FILTER clauses that
 * name the lease field. Every clause naming it belongs to the lease
 * predicate — an ADDED one is a different predicate, and the contract
 * check must refuse it.
 *
 * @param {string} text the AQL statement
 * @param {string} field the lease field the predicate names (e.g. 'd.liveness')
 * @returns {string[]} the lease clauses
 */
function leaseClauses(text, field) {
  return filterClauses(text).filter((clause) => namesField(clause, field));
}

/**
 * Does a clause NAME a field? The field must be a WHOLE identifier: 'liveness'
 * does not name 'lease_liveness', and 'd.liveness' does not name
 * 'd.liveness_owner'. A raw substring would route a clause that merely
 * STARTS with the field's name into the wrong bucket — and a clause routed
 * into the lease bucket is not verified as the candidate the statement
 * states.
 *
 * @param {string} clause the clause text
 * @param {string} field the field name
 * @returns {boolean} true when the clause names the field
 */
function namesField(clause, field) {
  let quote = null;
  for (let i = 0; i < clause.length; i += 1) {
    const ch = clause[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (!clause.startsWith(field, i)) continue;
    const before = i === 0 ? '' : clause[i - 1];
    const after = clause[i + field.length] || '';
    if (!/[A-Za-z0-9_]/.test(before) && !/[A-Za-z0-9_]/.test(after)) return true;
    i += field.length - 1;
  }
  return false;
}

/**
 * The WHOLE filter a statement states, as one canonical form. It is what a
 * lease-FREE statement's candidate is: the lease clause, if it had one, is
 * part of it.
 *
 * @param {string} text the AQL statement
 * @returns {string|null} the canonical filter, or null when the statement
 *   states none
 */
function wholeFilter(text) {
  const clauses = filterClauses(text);
  if (!clauses.length) return null;
  return canonicalClauseSet(clauses);
}

/**
 * The lease predicate a statement states: the canonical form of the
 * clauses that name the lease field. The clauses are identified by the
 * field they name — never by where they sit — so a statement that states
 * its clauses in another order states the same predicate.
 *
 * @param {string} text the AQL statement
 * @param {string} field the lease field the predicate names (e.g. 'd.liveness')
 * @returns {string|null} the canonical predicate, or null when the
 *   statement names no lease field at all
 */
function leasePredicate(text, field) {
  const clauses = leaseClauses(text, field);
  if (!clauses.length) return null;
  return canonicalClauseSet(clauses);
}

/**
 * The UPDATE a statement performs, as one normalized string.
 *
 * @param {string} text the AQL statement
 * @returns {string} the normalized UPDATE clause, or '' when there is none
 */
function statementUpdate(text) {
  const flat = String(text).replace(/\s+/g, ' ');
  const at = flat.startsWith('UPDATE ') ? 0 : flat.indexOf(' UPDATE ');
  return at < 0 ? '' : flat.slice(at);
}

/**
 * The collection a statement SCANS (its FOR clause) and the one it
 * UPDATES (its UPDATE ... IN clause), whitespace normalized. They read a
 * FOR-shaped statement.
 *
 * A statement that scans one collection and updates another touches
 * records nobody holds the lease on — and a pin that read the collection
 * out of the raw text would refuse a whitespace-only reformat, the false
 * red the clause comparison exists to remove.
 *
 * @param {string} text the AQL statement
 * @returns {string|null} the collection name, or null when the statement
 *   states none
 */
function scannedCollection(text) {
  const flat = String(text).replace(/\s+/g, ' ');
  const at = /FOR\s+\S+\s+IN\s+/.exec(flat);
  if (!at) return null;
  const rest = flat.slice(at.index + at[0].length);
  const end = rest.search(/ (FILTER|UPDATE|RETURN|LET|INSERT|REMOVE) /);
  const name = (end < 0 ? rest : rest.slice(0, end)).trim();
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : null;
}

/**
 * The collection a statement UPDATES (its UPDATE ... IN clause),
 * whitespace normalized.
 *
 * @param {string} text the AQL statement
 * @returns {string|null} the collection name, or null when the statement
 *   states none
 */
function updatedCollection(text) {
  const update = statementUpdate(text);
  if (!update) return null;
  // The collection is the one that follows the UPDATE payload: a quoted
  // literal may carry an ' IN ' of its own, and a clause after the
  // statement may carry another.
  let quote = null;
  let depth = 0;
  for (let i = 0; i < update.length; i += 1) {
    const ch = update[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '{' || ch === '[') {
      depth += 1;
      continue;
    }
    if (ch === '}' || ch === ']') {
      depth -= 1;
      continue;
    }
    if (depth !== 0 || !update.startsWith(' IN ', i)) continue;
    const rest = update.slice(i + ' IN '.length);
    const end = rest.search(/ (RETURN|LET|FILTER|WITH) /);
    const name = (end < 0 ? rest : rest.slice(0, end)).trim();
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : null;
  }
  return null;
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
 * The canonical form of the filter the mock MODELS: the same canonical
 * form the statement's own clauses are compared in.
 *
 * @param {string} expected the filter the mock models
 * @returns {string} the canonical form of the modelled filter
 */
function canonicalModelled(expected) {
  const stated = filterClauses(expected);
  return canonicalClauseSet(stated.length ? stated : [String(expected)]);
}

/**
 * Refuse to model a statement whose candidate filter is not the one the
 * mock models: the filter decides which records the statement may touch,
 * and the mock decides the same question.
 *
 * The clauses are compared as a SET: AQL conjoins successive FILTER
 * clauses, so their order carries no meaning, and the lease clause is
 * excluded (it is the LEASE PREDICATE, pinned by requireLeasePredicate).
 *
 * @param {string} text the AQL statement
 * @param {string} expected the filter the mock models
 * @param {string} what what the statement is (the error names it)
 * @param {string} leaseField the lease field the lease predicate names
 */
function requireCandidateFilter(text, expected, what, leaseField) {
  if (!leaseField) {
    throw new Error(
      `mock: the ${what} cannot be checked for a candidate filter without the lease field: name it, so the lease clause can be excluded`
    );
  }
  // The CANDIDATE clauses: the top-level FILTER clauses that do NOT name the
  // lease field. The lease clause is identified by the field it names, never
  // by its position — and the lease field is REQUIRED here, because without
  // it there is nothing to exclude and the candidate would BE the whole
  // filter (which wholeFilter states).
  const clauses = filterClauses(text).filter((clause) => !namesField(clause, leaseField));
  const actual = clauses.length ? canonicalClauseSet(clauses) : null;
  const wanted = canonicalModelled(expected);
  if (actual !== wanted) {
    throw new Error(
      `mock: the ${what} no longer states the candidate filter it models\n` +
        `  modelled: ${wanted}\n` +
        `  stated:   ${actual === null ? 'no candidate filter at all' : actual}`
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
  const wanted = canonicalModelled(expected);
  if (actual === null || actual !== wanted) {
    throw new Error(
      `mock: the ${what} no longer states the lease predicate it models\n` +
        `  modelled: ${wanted}\n` +
        `  stated:   ${actual === null ? 'no lease predicate at all' : actual}`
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
  canonicalClauseSet,
  canonicalValue,
  legLocator,
  leasePredicate,
  payloadValue,
  scannedCollection,
  wholeFilter,
  statementUpdate,
  updatedCollection,
  requireCandidateFilter,
  requireLeasePredicate,
  requireLeasePayload,
  requireProjection
};
