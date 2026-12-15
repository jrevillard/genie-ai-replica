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
//
// The canonical form is a form of the PREDICATE a clause states, not of the
// TEXT it spells it with: the parentheses are read as the structure they
// express, and the parentheses that carry no meaning are dropped. A
// statement that states the same predicate in another shape states the
// same contract.

/**
 * The delimiters that make a run of text a VALUE rather than an expression:
 * the string-literal quotes and the backtick of a quoted identifier. Inside
 * one, a character is part of the literal or the name — not an operator, a
 * parenthesis or a run of whitespace.
 *
 * @param {string} ch the character
 * @returns {boolean} true when the character opens or closes a value
 */
function isQuote(ch) {
  return ch === "'" || ch === '"' || ch === '`';
}

/**
 * Does a `/` open a regex literal? An AQL regular expression is written
 * `/.../` and stands as the right-hand operand of the match operators `=~`
 * and `!~`; a `/` anywhere else is division. The literal's text is a VALUE:
 * an operator, a parenthesis or a run of whitespace inside it is text.
 *
 * @param {string} text the scanned text
 * @param {number} i the position of the `/`
 * @returns {boolean} true when a regex literal opens at i
 */
function opensRegex(text, i) {
  let j = i - 1;
  while (j >= 0 && /\s/.test(text[j])) j -= 1;
  if (j < 1 || text[j] !== '~') return false;
  return text[j - 1] === '=' || text[j - 1] === '!';
}

/**
 * The text with every regular-expression metacharacter escaped: the value
 * interpolated into a pattern matches itself only. ONE spelling of the
 * escape, so a metacharacter added to one caller cannot go stale in another.
 *
 * @param {string} value the value
 * @returns {string} the escaped value
 */
function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The first position at or after `from` that is not whitespace and not an
 * AQL comment (`//` to the end of the line, `/* ... *\/`).
 *
 * @param {string} text the scanned text
 * @param {number} from the position to read from
 * @returns {number} the first meaningful position
 */
function skipTrivia(text, from) {
  let i = from;
  for (;;) {
    while (i < text.length && /\s/.test(text[i])) i += 1;
    if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
      continue;
    }
    if (text.startsWith('//', i)) {
      const end = text.indexOf('\n', i + 2);
      i = end < 0 ? text.length : end + 1;
      continue;
    }
    return i;
  }
}

/**
 * Does the region opened at `from` have a scope of its own? A region is a
 * nested delimiter pair. A parenthesised region has its own scope when it
 * opens a STATEMENT (a subquery: `(FOR m IN y FILTER ...)` or
 * `(WITH y FOR m IN y ...)`), not when it is a mere group; a bracketed
 * region has one when it opens a subquery (`[FOR m IN y ...]`) or an AQL
 * inline filter (`[* FILTER ...]`, `[** FILTER ...]`, `[? FILTER ...]`,
 * `[FILTER ...]`); a brace region is an object literal and never has one.
 * A mere group states the same scope as the text around it, and a leading
 * comment states nothing. The keywords are case-insensitive like the rest
 * of AQL, and a keyword must be a whole word: `FOR_each` is a field.
 *
 * @param {string} text the scanned text
 * @param {string} opener the opening delimiter ('(', '[' or '{')
 * @param {number} from the position just after the opener
 * @returns {boolean} true when the region has a scope of its own
 */
function opensOwnScope(text, opener, from) {
  const rest = text.slice(skipTrivia(text, from));
  if (opener === '(') return /^(FOR|LET|RETURN|COLLECT|WITH)\b/i.test(rest);
  if (opener === '[') return /^[?*]{0,2}\s*(FILTER|FOR|LET|RETURN|COLLECT|WITH)\b/i.test(rest);
  return false;
}

/**
 * Does an expression state an AQL ternary (`a ? b : c`)? The ternary binds
 * looser than the boolean operators, so its operands are neither conjuncts
 * nor disjuncts: splitting the text at `&&` or `||` would reorder terms
 * across the condition and its branches, and two different predicates would
 * state one canonical form. An expression that states a ternary is compared
 * as the expression it spells, as one parenthesised term.
 *
 * @param {string} text the expression
 * @returns {boolean} true when a ternary operator stands at the top level
 */
function statesTernary(text) {
  let quote = null;
  let regex = false;
  let depth = 0;
  let question = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (regex) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '/') regex = false;
      continue;
    }
    if (ch === '/' && opensRegex(text, i)) {
      regex = true;
      continue;
    }
    if (isQuote(ch)) {
      quote = ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      if (depth > 0) depth -= 1;
      continue;
    }
    if (ch === '?' && depth === 0) {
      question = true;
      continue;
    }
    if (ch === ':' && depth === 0 && question) return true;
  }
  return false;
}

/**
 * The canonical form of a boolean expression: the OR of its ANDs, each AND
 * the sorted conjuncts it holds.
 *
 * The expression is read as the tree the two boolean operators describe, so
 * the parentheses are read as what they express: `a && (b || c)` states a
 * conjunction whose second conjunct is a disjunction, while `a && b || c`
 * states a disjunction of a conjunction and a term. `&&` binds tighter
 * than `||`, so the parentheses around a conjunction are redundant wherever
 * they stand, and the parentheses around a disjunction carry meaning only
 * where the disjunction is a conjunct.
 *
 * @param {string} text the expression, without its FILTER keyword
 * @returns {string} its canonical form
 */
function canonicalPredicate(text) {
  return canonicalDisjuncts(text).sort().join(' || ');
}

/**
 * The canonical CONJUNCTS of a conjunction: each conjunct canonical, with a
 * nested group flattened when the parentheses it carries are redundant.
 *
 * A group whose own operator is a disjunction keeps its parentheses — they
 * are what makes `a && (b || c)` a different predicate from `a && b || c`.
 *
 * @param {string} text the conjunction
 * @returns {string[]} the canonical conjuncts
 */
function canonicalConjuncts(text) {
  const conjuncts = [];
  for (const part of splitClauses(text, '&&')) {
    const body = groupBody(part);
    const term = body === null ? part : body;
    if (statesTernary(term)) {
      conjuncts.push(`(${term.trim()})`);
      continue;
    }
    if (body === null) {
      const atom = part.trim();
      if (atom) conjuncts.push(atom);
      continue;
    }
    if (topOperator(body) === '||') {
      conjuncts.push(`(${canonicalPredicate(body)})`);
      continue;
    }
    conjuncts.push(...canonicalConjuncts(body));
  }
  return conjuncts;
}

/**
 * The canonical DISJUNCTS of a disjunction: each disjunct the canonical
 * form of the conjunction it holds.
 *
 * @param {string} text the disjunction
 * @returns {string[]} the canonical disjuncts
 */
function canonicalDisjuncts(text) {
  const disjuncts = [];
  for (const part of splitClauses(text, '||')) {
    const body = groupBody(part);
    if (body === null) {
      disjuncts.push(canonicalConjuncts(part).sort().join(' && '));
      continue;
    }
    if (topOperator(body) === '||') {
      disjuncts.push(...canonicalDisjuncts(body));
      continue;
    }
    disjuncts.push(canonicalConjuncts(body).sort().join(' && '));
  }
  return disjuncts;
}

/**
 * The BODY of a parenthesised group: the text its parentheses enclose, or
 * null when the text is not a group.
 *
 * The parentheses must span the WHOLE text — `(a) && b` states a group and
 * a conjunct, not a group of `a) && b`. The layers are peeled: `((a))` and
 * `(a)` state the same thing, so the body is what both enclose.
 *
 * @param {string} text the text
 * @returns {string|null} the body of the group, or null
 */
function groupBody(text) {
  const trimmed = text.trim();
  let body = trimmed;
  while (body.startsWith('(') && body.endsWith(')')) {
    const inner = enclosed(body);
    if (inner === null) break;
    body = inner.trim();
  }
  return body === trimmed ? null : body;
}

/**
 * The text a parenthesised group encloses, or null when the parentheses do
 * not span the whole text.
 *
 * @param {string} text the text
 * @returns {string|null} the enclosed text, or null
 */
function enclosed(text) {
  let quote = null;
  let regex = false;
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (regex) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '/') regex = false;
      continue;
    }
    if (ch === '/' && opensRegex(text, i)) {
      regex = true;
      continue;
    }
    if (isQuote(ch)) {
      quote = ch;
      continue;
    }
    if (ch === '(') depth += 1;
    if (ch === ')') {
      depth -= 1;
      if (depth !== 0) continue;
      return i === text.length - 1 ? text.slice(1, -1) : null;
    }
  }
  return null;
}

/**
 * The operator a boolean expression is built on: '||' when it holds a
 * top-level disjunction, '&&' when it holds a top-level conjunction, null
 * when it is a single term.
 *
 * @param {string} text the expression
 * @returns {string|null} the operator
 */
function topOperator(text) {
  if (splitClauses(text, '||').length > 1) return '||';
  if (splitClauses(text, '&&').length > 1) return '&&';
  return null;
}

/**
 * Split a clause list on an operator, OUTSIDE a quoted literal and OUTSIDE
 * a nested region: inside a literal the word is text, not an operator
 * (`d.note == 'a || b'` is ONE clause), and inside a region the operator
 * belongs to the region, not to the clause list (`a && (b || c)` is ONE
 * conjunction, and so is `a && b[c || d]`). A split that ignores the
 * quotes or the nesting canonicalises a clause set the production
 * statement does not state — and the contract check would then pass a
 * different statement than the one in the code.
 *
 * The regions are every delimiter an AQL expression nests with: the
 * parentheses of a group or a subquery, and the brackets and braces of an
 * array or an object literal. The input is assumed WELL-FORMED (the server
 * validates a statement before it reaches a test), so a crossed delimiter
 * pair is not tracked: any closer closes the innermost region.
 *
 * @param {string} text the clause list
 * @param {string} operator the operator to split on ('||' or '&&')
 * @returns {string[]} the parts
 */
function splitClauses(text, operator) {
  if (statesTernary(text)) return [text];
  const parts = [];
  let current = '';
  let quote = null;
  let regex = false;
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      current += ch;
      if (ch === '\\' && i + 1 < text.length) {
        i += 1;
        current += text[i];
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (regex) {
      current += ch;
      if (ch === '\\' && i + 1 < text.length) {
        i += 1;
        current += text[i];
        continue;
      }
      if (ch === '/') regex = false;
      continue;
    }
    if (ch === '/' && opensRegex(text, i)) {
      regex = true;
      current += ch;
      continue;
    }
    if (isQuote(ch)) {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    if ((ch === ')' || ch === ']' || ch === '}') && depth > 0) depth -= 1;
    if (depth === 0 && text.startsWith(operator, i)) {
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
 * same rule the clause splitter follows. A FILTER keyword inside a
 * SUBQUERY is a clause of that subquery: it belongs to another scope,
 * and a clause the statement does not state at its own level is a clause
 * the contract check must not compare.
 *
 * @param {string} text the AQL statement
 * @returns {string[]} the clause texts, each including its FILTER keyword
 */
function filterClauses(text) {
  const flat = normaliseSpaces(text);
  const clauses = [];
  let quote = null;
  let regex = false;
  let start = -1;
  let depth = 0;
  for (let i = 0; i < flat.length; i += 1) {
    const ch = flat[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (regex) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '/') regex = false;
      continue;
    }
    if (ch === '/' && opensRegex(flat, i)) {
      regex = true;
      continue;
    }
    if (isQuote(ch)) {
      quote = ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      if (depth > 0) depth -= 1;
      continue;
    }
    if (depth === 0 && flat.startsWith('FILTER ', i) && (i === 0 || !/[A-Za-z0-9_]/.test(flat[i - 1]))) {
      if (start >= 0) clauses.push(flat.slice(start, i).trim());
      start = i;
      i += 'FILTER '.length - 1;
      continue;
    }
    if (depth === 0 && endsClause(flat, i)) {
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
  // The kind is a VALUE: escaped, so a metacharacter in it matches itself
  // only. Unescaped, the locator is looser than the comparator it must
  // agree with, and it points the read at another leg's statement.
  const escapedKind = escapeRegExp(kind);
  const kindClause = new RegExp(`d\\.kind\\s*==\\s*['"]${escapedKind}['"]`);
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
  let regex = false;
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < source.length) {
        out += source[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (regex) {
      out += ch;
      if (ch === '\\' && i + 1 < source.length) {
        out += source[i + 1];
        i += 2;
        continue;
      }
      if (ch === '/') regex = false;
      i += 1;
      continue;
    }
    if (ch === '/' && opensRegex(source, i)) {
      regex = true;
      out += ch;
      i += 1;
      continue;
    }
    if (isQuote(ch)) {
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
 * order of the clauses does not, and neither do the parentheses that carry
 * no meaning.
 *
 * @param {string|string[]} clauses the clause texts
 * @returns {string} the canonical form of the clause set
 */
function canonicalClauseSet(clauses) {
  const list = Array.isArray(clauses) ? clauses : [clauses];
  const atoms = [];
  for (const clause of list) {
    const text = clauseBody(clause);
    const disjuncts = canonicalDisjuncts(text);
    if (disjuncts.length > 1) {
      atoms.push(`(${disjuncts.sort().join(' || ')})`);
      continue;
    }
    atoms.push(...canonicalConjuncts(text));
  }
  return atoms.sort().join(' && ');
}

/**
 * The GUARD CONJUNCTS of a statement: each top-level FILTER clause read as
 * its conjunction guards, the FILTER keyword dropped. A clause states a
 * conjunction, and each conjunct is one guard: a clause stating the
 * candidate guard AND the lease guard holds BOTH, and routing the clause as
 * a whole would attribute each guard to the other's bucket.
 *
 * The guards are read from the boolean TREE, the same one the canonical form
 * reads: a group holding no disjunction is a conjunction like any other, so
 * `(A && B)` yields A and B, while a group holding a DISJUNCTION stays one
 * guard. `&&` binds tighter than `||`, so the conjunctions of a disjunction
 * are operands of disjuncts, not independent guards (`A && B || C` does not
 * state A on the C branch). The AND/OR keywords are read as the operators
 * they spell.
 *
 * @param {string} text the AQL statement
 * @returns {string[]} the guard texts
 */
function guardConjuncts(text) {
  return filterClauses(text)
    .flatMap((clause) => conjunctGuards(clauseBody(clause)))
    .filter(Boolean);
}

/**
 * The guards of one clause body: its conjuncts, descending into a group.
 * A group holding a disjunction descends too: the recursion reads it as the
 * disjunction it is and returns it whole, and the canonical form re-groups
 * it, so the parentheses carry no meaning there. A group that opens a
 * SUBQUERY keeps its parentheses: its scope is the subquery's, and a guard
 * read from its body would attribute the subquery's mentions to the clause.
 *
 * @param {string} text the clause body
 * @returns {string[]} the guard texts
 */
function conjunctGuards(text) {
  const body = text.trim();
  if (!body || topOperator(body) === '||') return [body];
  return splitClauses(body, '&&').flatMap((part) => {
    const current = part.trim();
    // A group is a whole parenthesised text; `enclosed` reads one layer of one.
    if (!current.startsWith('(')) return [current];
    const inner = enclosed(current);
    if (inner === null) return [current];
    // ONE group layer per frame: a subquery keeps its own layer, however
    // many redundant ones wrap it.
    if (opensOwnScope(current, '(', 1)) return [current];
    return conjunctGuards(inner.trim());
  });
}

/**
 * The body of a clause: the FILTER keyword dropped, the AND/OR keywords read
 * as the operators they spell, trimmed. ONE spelling of the rule, so the
 * guard router and the canonical form cannot drift.
 *
 * @param {string} clause the clause text
 * @returns {string} its body
 */
function clauseBody(clause) {
  return normaliseOperators(String(clause))
    .trim()
    .replace(/^FILTER\s+/, '');
}

/**
 * The LEASE clauses a statement states: the guard conjuncts that name the
 * lease field. Every one naming it belongs to the lease predicate — an
 * ADDED one is a different predicate, and the contract check must refuse
 * it.
 *
 * @param {string} text the AQL statement
 * @param {string} field the lease field the predicate names (e.g. 'd.liveness')
 * @returns {string[]} the lease clauses
 */
function leaseClauses(text, field) {
  return guardConjuncts(text).filter((guard) => namesField(guard, field));
}

/**
 * Does a clause NAME a field at its own scope? The field must be a WHOLE
 * identifier: 'liveness' does not name 'lease_liveness', and 'd.liveness'
 * does not name 'd.liveness_owner'. A raw substring would route a clause
 * that merely STARTS with the field's name into the wrong bucket.
 *
 * A mention inside a SUBQUERY belongs to the subquery's scope: the clause
 * carries the subquery, it does not name the field itself. A mere GROUP
 * states the same scope as the text around it, so a mention inside one
 * still counts.
 *
 * @param {string} clause the clause text
 * @param {string} field the field name
 * @returns {boolean} true when the clause names the field at its own scope
 */
function namesField(clause, field) {
  let quote = null;
  let regex = false;
  let backtick = false;
  let backtickStart = -1;
  const scopes = [];
  const inOwnScope = () => !scopes.some(Boolean);
  for (let i = 0; i < clause.length; i += 1) {
    const ch = clause[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (regex) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '/') regex = false;
      continue;
    }
    if (backtick) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '`') {
        backtick = false;
        if (clause.slice(backtickStart, i).trim() === field && inOwnScope()) return true;
      }
      continue;
    }
    if (ch === '`') {
      backtick = true;
      backtickStart = i + 1;
      continue;
    }
    if (ch === '/' && opensRegex(clause, i)) {
      regex = true;
      continue;
    }
    // A string literal is a VALUE; a backtick-quoted identifier IS a name.
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      scopes.push(opensOwnScope(clause, ch, i + 1));
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      if (scopes.length) scopes.pop();
      continue;
    }
    if (!clause.startsWith(field, i)) continue;
    const before = i === 0 ? '' : clause[i - 1];
    const after = clause[i + field.length] || '';
    if (inOwnScope() && !/[A-Za-z0-9_]/.test(before) && !/[A-Za-z0-9_]/.test(after)) return true;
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
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (isQuote(ch)) {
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
 * The AQL operator KEYWORDS as the operators the canonical form splits on:
 * the AND keyword as `&&`, the OR keyword as `||` — outside a quoted
 * literal, where the word is text and not an operator.
 *
 * The two spellings of one operator state one predicate, so the canonical
 * form reads one of them: a group spelled with the OR keyword is a group,
 * not an atom.
 *
 * @param {string} text the clause list
 * @returns {string} the same text with the keywords normalised
 */
function normaliseOperators(text) {
  let out = '';
  let quote = null;
  let regex = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < text.length) {
        i += 1;
        out += text[i];
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (regex) {
      out += ch;
      if (ch === '\\' && i + 1 < text.length) {
        i += 1;
        out += text[i];
        continue;
      }
      if (ch === '/') regex = false;
      continue;
    }
    if (ch === '/' && opensRegex(text, i)) {
      regex = true;
      out += ch;
      continue;
    }
    if (isQuote(ch)) {
      out += ch;
      quote = ch;
      continue;
    }
    // The keywords are case-insensitive like the rest of AQL, and each must
    // be a whole word: `d.ANDroid` and `d.ORder` are fields.
    const keyword = /\s/.test(ch) ? /^(\s+)(AND|OR)\b/i.exec(text.slice(i)) : null;
    if (keyword) {
      out += `${keyword[1]}${keyword[2].toUpperCase() === 'AND' ? '&&' : '||'}`;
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
  const escaped = escapeRegExp(key);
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
  // The CANDIDATE guards: the guard conjuncts that do NOT name the lease
  // field. A guard is identified by the field it names, never by its
  // position, and a clause that states both guards contributes only its
  // candidate guard here — the lease guard is the lease predicate's. The
  // lease field is REQUIRED, because without it there is nothing to exclude
  // and the candidate would BE the whole filter (which wholeFilter states).
  const clauses = guardConjuncts(text).filter((guard) => !namesField(guard, leaseField));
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
