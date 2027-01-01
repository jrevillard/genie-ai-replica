// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// The canonical form of a lease-bearing clause set, on its own.
//
// The helper is the ONE place the mock decides that a statement states the
// contract it models: the statement's clauses and the modelled clauses are
// compared in its canonical form. A form that is a function of the TEXT a
// clause spells its predicate with refuses a statement that states the same
// predicate in another shape — a false red; a form that conflates two
// different predicates accepts a statement that states another contract —
// a false green, the worse of the two.
//
// These tests pin both directions: the forms that must agree, and the forms
// that must differ.

const {
  canonicalClauseSet,
  legLocator,
  leasePredicate,
  nameEndAt,
  requireCandidateFilter,
  runningLeaseLocator,
  scannedCollection,
  statementUpdate,
  updatedCollection,
  wholeFilter
} = require('./lease-predicate');

describe('the canonical form of a lease-bearing clause set', () => {
  test('a parenthesised disjunction states the same form as a bare one', () => {
    expect(canonicalClauseSet('FILTER d.a == 1 || d.b == 2')).toBe(canonicalClauseSet('FILTER (d.a == 1 || d.b == 2)'));
    expect(canonicalClauseSet('FILTER d.a == 1 || d.b == 2')).toBe('(d.a == 1 || d.b == 2)');
  });

  test('a parenthesised conjunction states the same form as a bare one', () => {
    expect(canonicalClauseSet('FILTER d.a == 1 && d.b == 2')).toBe(canonicalClauseSet('FILTER (d.a == 1 && d.b == 2)'));
    expect(canonicalClauseSet('FILTER (d.a == 1 && d.b == 2)')).toBe('d.a == 1 && d.b == 2');
  });

  test('a conjunction inside a disjunction keeps no parentheses of its own', () => {
    expect(canonicalClauseSet('FILTER (d.a == 1 && d.b == 2) || d.c == 3')).toBe(
      canonicalClauseSet('FILTER d.a == 1 && d.b == 2 || d.c == 3')
    );
    expect(canonicalClauseSet('FILTER (d.a == 1 && d.b == 2) || d.c == 3')).toBe('(d.a == 1 && d.b == 2 || d.c == 3)');
  });

  test('a nested disjunction stays a group — it is not the outer disjunction', () => {
    expect(canonicalClauseSet('FILTER d.a == 1 && (d.b == 2 || d.c == 3)')).toBe('(d.b == 2 || d.c == 3) && d.a == 1');
    expect(canonicalClauseSet('FILTER d.a == 1 && (d.b == 2 || d.c == 3)')).not.toBe(
      canonicalClauseSet('FILTER d.a == 1 && d.b == 2 || d.c == 3')
    );
  });

  test('a disjunction and a conjunction are different contracts', () => {
    expect(canonicalClauseSet('FILTER d.a == 1 && (d.b == 2 || d.c == 3)')).not.toBe(
      canonicalClauseSet('FILTER (d.a == 1 && d.b == 2) || d.c == 3')
    );
  });

  test('an operator inside a quoted literal is text — it is not an operator', () => {
    expect(canonicalClauseSet("FILTER d.note == 'a (b) || c'")).toBe("d.note == 'a (b) || c'");
    expect(canonicalClauseSet("FILTER d.note == 'a (' || d.x == 1")).toBe("(d.note == 'a (' || d.x == 1)");
  });

  test('a conjunction split across two FILTER clauses states the same predicate', () => {
    expect(canonicalClauseSet(['FILTER d.a == 1', 'FILTER d.b == 2'])).toBe(
      canonicalClauseSet('FILTER d.a == 1 && d.b == 2')
    );
    expect(canonicalClauseSet(['FILTER d.a == 1', 'FILTER d.b == 2'])).toBe('d.a == 1 && d.b == 2');
  });

  test('a disjunction split across two FILTER clauses conjoins — a different predicate', () => {
    expect(canonicalClauseSet('FILTER d.a == 1 || d.b == 2')).not.toBe(
      canonicalClauseSet(['FILTER d.a == 1', 'FILTER d.b == 2'])
    );
  });
  test('the AND and OR keywords state the same predicate as their symbols', () => {
    expect(canonicalClauseSet('FILTER d.a == 1 AND d.b == 2')).toBe(canonicalClauseSet('FILTER d.a == 1 && d.b == 2'));
    expect(canonicalClauseSet('FILTER d.a == 1 OR d.b == 2')).toBe(canonicalClauseSet('FILTER d.a == 1 || d.b == 2'));
  });

  test('a group spelled with the OR keyword stays a group', () => {
    expect(canonicalClauseSet('FILTER (d.a == 1 OR d.b == 2) && d.c == 3')).not.toBe(
      canonicalClauseSet('FILTER d.a == 1 OR d.b == 2 && d.c == 3')
    );
  });

  test('nested parentheses state the same predicate as one layer', () => {
    expect(canonicalClauseSet('FILTER d.x == 0 || ((d.a == 1 || d.b == 2))')).toBe(
      canonicalClauseSet('FILTER d.x == 0 || (d.a == 1 || d.b == 2)')
    );
    expect(canonicalClauseSet('FILTER d.x == 0 || ((d.a == 1 || d.b == 2))')).toBe(
      '(d.a == 1 || d.b == 2 || d.x == 0)'
    );
  });

  test("a subquery's FILTER is a clause of that subquery, not of the statement", () => {
    expect(wholeFilter("LET live = (FOR x IN other FILTER x.ok RETURN x) FILTER d.status == 'running'")).toBe(
      "d.status == 'running'"
    );
  });

  test('a statement that moves a guard into a subquery states another contract', () => {
    expect(wholeFilter('FILTER (f.a == 1) FILTER LENGTH(FOR m IN y FILTER m.b == 2) == 0')).not.toBe(
      wholeFilter('FILTER LENGTH(FOR m IN y FILTER f.a == 1 && m.b == 2) == 0')
    );
  });
  test('an operator keyword is a word — a word that contains it is an atom', () => {
    expect(canonicalClauseSet('FILTER d.a ORDER BY d.b')).toBe('d.a ORDER BY d.b');
    expect(canonicalClauseSet('FILTER d.ORDER == 1')).toBe('d.ORDER == 1');
    expect(canonicalClauseSet('FILTER d.a NOT IN (1, 2)')).toBe('d.a NOT IN (1, 2)');
  });

  test('a clause keyword inside a subquery does not end the outer clause', () => {
    expect(wholeFilter('FILTER LENGTH(FOR m IN y RETURN m) == 0 FILTER d.a == 1')).toBe(
      'LENGTH(FOR m IN y RETURN m) == 0 && d.a == 1'
    );
  });
  test('an operator inside a backtick-quoted identifier or an escaped literal is text', () => {
    expect(wholeFilter('FILTER d.`a OR b` == 1')).not.toBe(wholeFilter('FILTER d.`a || b` == 1'));
    expect(wholeFilter('FILTER d.`a OR b` == 1')).toBe('d.`a OR b` == 1');
    expect(wholeFilter("FILTER d.note == 'it\\'s OR there'")).not.toBe(
      wholeFilter("FILTER d.note == 'it\\'s || there'")
    );
    expect(wholeFilter("FILTER d.note == 'it\\'s OR there'")).toBe("d.note == 'it\\'s OR there'");
  });

  test('a parenthesis inside a backtick-quoted identifier is a name, not a group', () => {
    expect(wholeFilter('FILTER d.`a (b` == 1 FILTER d.x == 2')).toBe(wholeFilter('FILTER d.`a (b` == 1 && d.x == 2'));
    expect(wholeFilter('FILTER d.`a (b` == 1 && d.x == 2')).toBe('d.`a (b` == 1 && d.x == 2');
  });
  test('an escaped quote and a backtick name hold their delimiters in every scan', () => {
    expect(wholeFilter("FILTER (d.note == 'it\\'s' || d.x == 1)")).toBe("(d.note == 'it\\'s' || d.x == 1)");
    expect(wholeFilter('FILTER d.`a  b` == 1')).toBe('d.`a  b` == 1');
    expect(wholeFilter('FILTER (d.`a (b` == 1)')).toBe('d.`a (b` == 1');
  });
  test('an escaped quote keeps the literal closed to every scan', () => {
    expect(wholeFilter("FILTER d.note == 'it\\'s FILTER x' && d.x == 1")).toBe(
      "d.note == 'it\\'s FILTER x' && d.x == 1"
    );
    expect(wholeFilter("FILTER d.note == 'it\\'s  two'")).toBe("d.note == 'it\\'s  two'");
    expect(wholeFilter("FILTER (d.x == 1 || d.note == 'it\\'s')")).toBe("(d.note == 'it\\'s' || d.x == 1)");
    expect(leasePredicate("FILTER d.note == 'it\\'s d.liveness' && d.x == 1", 'd.liveness')).toBe(null);
  });
  test('a ternary is one term — its condition and branches are not reordered', () => {
    expect(canonicalClauseSet('FILTER (d.a == 1 || d.b == 2 ? d.c == 3 : d.d == 4)')).not.toBe(
      canonicalClauseSet('FILTER (d.b == 2 ? d.c == 3 : d.d == 4 || d.a == 1)')
    );
    expect(canonicalClauseSet('FILTER d.a == 1 || d.b == 2 ? d.c == 3 : d.d == 4')).toBe(
      canonicalClauseSet('FILTER (d.a == 1 || d.b == 2 ? d.c == 3 : d.d == 4)')
    );
    expect(canonicalClauseSet('FILTER d.x == 1 && (d.a ? d.b : d.c)')).not.toBe(
      canonicalClauseSet('FILTER d.a ? d.b : d.c && d.x == 1')
    );
  });

  test('a FILTER after a ternary clause starts a clause of its own', () => {
    expect(wholeFilter('FOR d IN c FILTER d.a == 1 ? true : false FILTER d.x == 1 RETURN d')).toBe(
      '(d.a == 1 ? true : false) && d.x == 1'
    );
  });
  test('a ternary operand in redundant parentheses states the same form (#2785)', () => {
    // The ternary binds looser than `&&`, so the parentheses around its
    // condition carry no meaning: both spellings state one predicate.
    expect(canonicalClauseSet('FILTER (d.a && d.b) ? d.c : d.d')).toBe(
      canonicalClauseSet('FILTER d.a && d.b ? d.c : d.d')
    );
    expect(canonicalClauseSet('FILTER (d.a && d.b) ? d.c : d.d')).toBe('(d.a && d.b ? d.c : d.d)');
    expect(canonicalClauseSet('FILTER d.a ? (d.b) : d.c')).toBe(canonicalClauseSet('FILTER d.a ? d.b : d.c'));
  });

  test('a ? inside a regex literal is not a ternary', () => {
    expect(wholeFilter('FILTER d.name =~ /a?b/ && d.x == 1')).toBe(wholeFilter('FILTER d.x == 1 && d.name =~ /a?b/'));
    expect(wholeFilter('FILTER d.name =~ /a?b/ || d.x == 1')).toBe(wholeFilter('FILTER d.x == 1 || d.name =~ /a?b/'));
  });
  test('a regex literal is text — its operators and parentheses are not the clause', () => {
    expect(wholeFilter('FILTER d.name =~ /a OR b/')).toBe('d.name =~ /a OR b/');
    expect(wholeFilter('FILTER d.name =~ /a OR b/')).not.toBe(wholeFilter('FILTER d.name =~ /a || b/'));
    expect(wholeFilter('FILTER d.name =~ /a\\(b/ FILTER d.x == 1')).toBe('d.name =~ /a\\(b/ && d.x == 1');
    expect(wholeFilter('FILTER d.name =~ /https?:\\/\\// && d.x == 1')).toBe(
      wholeFilter('FILTER d.x == 1 && d.name =~ /https?:\\/\\//')
    );
  });

  test('a field written as a backtick-quoted identifier names the field', () => {
    expect(leasePredicate('FILTER r.`d.liveness` == null', 'd.liveness')).not.toBe(null);
    expect(leasePredicate("FILTER d.note == 'd.liveness'", 'd.liveness')).toBe(null);
    expect(leasePredicate('FILTER d.name =~ /d.liveness/', 'd.liveness')).toBe(null);
    expect(leasePredicate("FILTER r.`a'b` == 1 && d.liveness == null", 'd.liveness')).not.toBe(null);
    expect(leasePredicate('FILTER r.`foo-d.liveness` == null', 'd.liveness')).toBe(null);
    expect(leasePredicate('FILTER r.`x\\`y` == 1 && d.liveness == null', 'd.liveness')).not.toBe(null);
    // A name with an escaped backtick does not swallow the literal after it.
    expect(canonicalClauseSet('FILTER d.`x\\`y` == "q"')).toBe(canonicalClauseSet("FILTER d.`x\\`y` == 'q'"));
  });

  test('a same-named attribute of another path does not name a qualified field (#2788)', () => {
    // `x.d.liveness` reads the attribute `d.liveness` of `x` — not the
    // variable `d`'s field. The token before the field's first dot is not
    // the field's own variable, so the clause does not name the field.
    expect(leasePredicate('FILTER x.d.liveness == null', 'd.liveness')).toBe(null);
    expect(leasePredicate('FILTER x.d.liveness == null && d.liveness == null', 'd.liveness')).toBe(
      'd.liveness == null'
    );
    // A bare field is attribute-relative: any variable's attribute of that
    // name still names it.
    expect(leasePredicate('FILTER x.liveness == null', 'liveness')).not.toBe(null);
  });

  test('a backtick name is compared as the identifier it spells (#2788)', () => {
    // The quoted name is literal: ` d.liveness ` (with spaces) is a
    // DIFFERENT identifier from `d.liveness`, not a spelling of it.
    expect(leasePredicate('FILTER r.` d.liveness ` == null', 'd.liveness')).toBe(null);
    expect(leasePredicate('FILTER r.`d.liveness` == null', 'd.liveness')).not.toBe(null);
    // A name whose content ends with an escaped backslash, closing at the
    // text's end, is still a closed name — the closer is the last character.
    expect(leasePredicate('FILTER r.`x\\\\`', 'x\\\\')).not.toBe(null);
  });

  test('a literal compares by its value, not by the quote style it is spelled with', () => {
    expect(canonicalClauseSet('FILTER d.kind == "ragas_run"')).toBe(canonicalClauseSet("FILTER d.kind == 'ragas_run'"));
    expect(canonicalClauseSet('FILTER d.kind == "ragas_run"')).toBe("d.kind == 'ragas_run'");
    // A double-quoted literal holding a single quote re-emits escaped.
    expect(canonicalClauseSet(`FILTER d.note == "it's"`)).toBe(canonicalClauseSet("FILTER d.note == 'it\\'s'"));
    // The value is still the value: different text stays different.
    expect(canonicalClauseSet('FILTER d.kind == "ragas_run"')).not.toBe(
      canonicalClauseSet("FILTER d.kind == 'ragas_run '")
    );
    expect(canonicalClauseSet("FILTER d.note == 'a  b'")).not.toBe(canonicalClauseSet("FILTER d.note == 'a b'"));
  });

  test('the AQL keywords are read as words, case-insensitively', () => {
    expect(wholeFilter('filter d.a == 1')).toBe('d.a == 1');
    expect(wholeFilter('Filter d.a == 1')).toBe('d.a == 1');
    expect(canonicalClauseSet('FILTER d.a == 1 and d.b == 2')).toBe(canonicalClauseSet('FILTER d.a == 1 && d.b == 2'));
    expect(canonicalClauseSet('FILTER d.a == 1 or d.b == 2')).toBe(canonicalClauseSet('FILTER d.a == 1 || d.b == 2'));
  });

  test('a clause ends on every clause keyword, in any case', () => {
    expect(wholeFilter('FOR d IN c FILTER d.a == 1 FOR x IN y RETURN x')).toBe('d.a == 1');
    expect(wholeFilter('FOR d IN c FILTER d.a == 1 window { t: 1 } RETURN x')).toBe('d.a == 1');
    expect(wholeFilter('FOR d IN c FILTER d.a == 1 OPTIONS { waitForSync: true }')).toBe('d.a == 1');
    expect(wholeFilter('FOR d IN c FILTER d.a == 1 limit 10 RETURN d')).toBe('d.a == 1');
  });

  test('the UPDATE clause is found outside a literal, as the clause scanner finds it', () => {
    const text = "FOR d IN c FILTER d.note == ' UPDATE x' UPDATE d WITH { at: 1 } IN c";
    expect(statementUpdate(text)).toBe('UPDATE d WITH { at: 1 } IN c');
    expect(updatedCollection(text)).toBe('c');
    expect(statementUpdate("FOR d IN c FILTER d.note == 'update x' UPDATE d WITH { at: 1 } IN c")).toBe(
      'UPDATE d WITH { at: 1 } IN c'
    );
    // A regex literal holding UPDATE is text too.
    expect(statementUpdate('FOR d IN c FILTER d.name =~ / UPDATE / UPDATE d WITH { x: 1 } IN c')).toBe(
      'UPDATE d WITH { x: 1 } IN c'
    );
    // The UPDATE ... IN clause reads its keywords in any case.
    const lower = 'for d in c filter d.a == 1 update d with { at: 1 } in c';
    expect(statementUpdate(lower)).toBe('update d with { at: 1 } in c');
    expect(updatedCollection(lower)).toBe('c');
  });

  test('a field named like a clause keyword is a field, not a keyword', () => {
    for (const field of ['options', 'window', 'search', 'for', 'limit', 'sort', 'update']) {
      expect(wholeFilter(`FILTER d.${field} == 1 && d.x == 2`)).toBe(`d.${field} == 1 && d.x == 2`);
    }
    // The conflation the truncation caused: two different filters, one form.
    expect(wholeFilter('FILTER d.options == 1 && d.x == 2')).not.toBe(wholeFilter('FILTER d.options == 1 && d.y == 3'));
  });

  test('a bind parameter or object key named like a keyword is a name, not a keyword', () => {
    // A key named like the AND/OR operator stays a key (the operator regex
    // needs whitespace around the word, so the key is written with it).
    expect(canonicalClauseSet('FILTER d.m == { and : 1 }')).toBe('d.m == { and : 1 }');
    expect(canonicalClauseSet('FILTER d.m == { or : 1 }')).toBe('d.m == { or : 1 }');
    expect(wholeFilter('FILTER d.x IN @options')).toBe('d.x IN @options');
    expect(wholeFilter('FILTER @filter == 1')).toBe('@filter == 1');
    expect(wholeFilter('FILTER d.meta == { options: 1 } && d.status == "running"')).toBe(
      "d.meta == { options: 1 } && d.status == 'running'"
    );
    // The conflation the truncation caused.
    expect(wholeFilter('FILTER d.meta == { options: 1 } && d.status == "running"')).not.toBe(
      wholeFilter('FILTER d.meta == { options: 2 } && d.status == "failed"')
    );
    // A lowercase identifier is not the UPDATE keyword either.
    expect(statementUpdate('LET update = 1 RETURN d')).toBe('');
    expect(statementUpdate('FILTER @update == 1 RETURN d')).toBe('');
  });

  test('a literal in a ternary term is read by value too', () => {
    expect(canonicalClauseSet('FILTER (d.a ? d.b == "x" : d.c)')).toBe(
      canonicalClauseSet("FILTER (d.a ? d.b == 'x' : d.c)")
    );
  });

  test('an escaped quote states one value whatever its spelling', () => {
    expect(canonicalClauseSet('FILTER d.n == "it\\\'s"')).toBe(canonicalClauseSet("FILTER d.n == 'it\\'s'"));
    expect(canonicalClauseSet('FILTER d.n == "a\\\\b"')).toBe(canonicalClauseSet("FILTER d.n == 'a\\\\b'"));
    // An escape that NAMES a character is not the backslash spelling of it.
    expect(canonicalClauseSet('FILTER d.n == "a\\nb"')).not.toBe(canonicalClauseSet('FILTER d.n == "a\\\\nb"'));
    // The form is idempotent: one spelling means re-reading it changes nothing.
    for (const text of ["FILTER d.n == 'it\\'s'", 'FILTER d.n == "a\\nb"', 'FILTER d.n == "a\\\\nb"']) {
      const one = canonicalClauseSet(text);
      expect(canonicalClauseSet(one)).toBe(one);
    }
    // A quote inside a backtick name or a regex is text, not a delimiter.
    expect(canonicalClauseSet("FILTER (d.`a'b` == 1 ? d.x : d.y)")).toBe("(d.`a'b` == 1 ? d.x : d.y)");
    expect(canonicalClauseSet("FILTER (d.name =~ /x'y/ ? d.x : d.y)")).toBe("(d.name =~ /x'y/ ? d.x : d.y)");
  });

  test('every named escape states its character, not its spelling', () => {
    // [named escape, backslash spelling, the character it names, the exact form]
    for (const [named, spelled, character, form] of [
      ['\\n', '\\\\n', '\n', "d.n == 'a\\nb'"],
      ['\\t', '\\\\t', '\t', "d.n == 'a\\tb'"],
      ['\\r', '\\\\r', '\r', "d.n == 'a\\rb'"],
      ['\\b', '\\\\b', '\b', "d.n == 'a\\bb'"],
      ['\\f', '\\\\f', '\f', "d.n == 'a\\fb'"],
      ['\\u0041', '\\\\u0041', 'A', "d.n == 'aAb'"]
    ]) {
      const a = canonicalClauseSet(`FILTER d.n == "a${named}b"`);
      const b = canonicalClauseSet(`FILTER d.n == "a${spelled}b"`);
      expect(a).not.toBe(b);
      // The exact form: each character keeps its own escaped spelling.
      expect(a).toBe(form);
      // The escape names exactly its character: the literal character agrees.
      expect(a).toBe(canonicalClauseSet(`FILTER d.n == "a${character}b"`));
      // The same VALUE in the other quote style states the same form.
      expect(canonicalClauseSet(`FILTER d.n == 'a${named}b'`)).toBe(a);
      // A literal holding a real backslash round-trips: the re-emit table
      // and the parse table agree on every escape they share.
      const escaped = canonicalClauseSet(`FILTER d.n == "x\\\\${named}"`);
      expect(canonicalClauseSet(escaped)).toBe(escaped);
      // And the form is idempotent.
      expect(canonicalClauseSet(a)).toBe(a);
      expect(canonicalClauseSet(b)).toBe(b);
    }
  });

  test('a FILTER keyword needs no whitespace before its clause', () => {
    expect(canonicalClauseSet('FILTER(d.a == 1)')).toBe(canonicalClauseSet('FILTER d.a == 1'));
    // …but it is a WORD: FILTERED is a name, not a FILTER.
    expect(canonicalClauseSet('FILTERED(d.a)')).toBe('FILTERED(d.a)');
  });

  test('IN inside a FILTER is part of the clause, not a clause boundary', () => {
    expect(wholeFilter('FOR d IN c FILTER d.a IN [1, 2] RETURN d')).toBe('d.a IN [1, 2]');
    expect(wholeFilter('FILTER d.a NOT IN [1] RETURN d')).toBe('d.a NOT IN [1]');
    expect(wholeFilter("FILTER d.repo_id IN @ids FILTER d.status == 'running'")).not.toBe(
      wholeFilter("FILTER d.repo_id IN @other FILTER d.status == 'running'")
    );
    expect(leasePredicate('FILTER d.liveness IN [1] && d.liveness != null', 'd.liveness')).toBe(
      canonicalClauseSet('FILTER d.liveness IN [1] && d.liveness != null')
    );
  });

  // #2764: the lease guard is routed per GUARD OCCURRENCE, not per clause.
  // A clause that states the candidate guard AND the lease guard is one
  // clause; excluding it as a whole drops the candidate guard too, and the
  // candidate comparison then refuses a statement that states the contract.
  test('a clause stating both the candidate and the lease guard is routed per guard', () => {
    const candidate = (statement, expected) => () =>
      requireCandidateFilter(statement, expected, 'boot sweep', 'd.liveness');
    const both = "FOR d IN c FILTER d.status == 'running' && d.liveness == null RETURN d";
    expect(candidate(both, "FILTER d.status == 'running'")).not.toThrow();
    expect(candidate(both, 'FILTER d.liveness == null')).toThrow(/no longer states the candidate filter/);
    // The lease guard inside the mixed clause still belongs to the lease
    // predicate: it is exempted from the candidate AND pinned as lease.
    expect(leasePredicate("FILTER d.status == 'running' && d.liveness == null", 'd.liveness')).toBe(
      'd.liveness == null'
    );
    // A group holding no disjunction is a conjunction like any other: its
    // guards are routed, not the group as a whole.
    expect(
      candidate(
        `FOR d IN c FILTER (d.status == 'running' && d.liveness == null) RETURN d`,
        "FILTER d.status == 'running'"
      )
    ).not.toThrow();
    expect(leasePredicate('FILTER d.a == 1 && (d.liveness == null && d.c == 3)', 'd.liveness')).toBe(
      'd.liveness == null'
    );
    // The refusing direction of the same descent: the lease guard is not a
    // candidate, so a group routed as a whole would wrongly accept it.
    expect(
      candidate(`FOR d IN c FILTER (d.status == 'running' && d.liveness == null) RETURN d`, 'FILTER d.liveness == null')
    ).toThrow(/no longer states the candidate filter/);
    // A disjunctive group stays one atom: its conjunction is not an
    // independent guard (`A && B || C` does not state A on the C branch).
    expect(leasePredicate('FILTER (d.liveness == null && d.a == 1 || d.b == 2)', 'd.liveness')).toBe(
      '(d.a == 1 && d.liveness == null || d.b == 2)'
    );
  });

  // The AND keyword spells the same conjunction as `&&`, in either case.
  test.each(['AND', 'and'])('the %s keyword states the same conjunction', (operator) => {
    expect(() =>
      requireCandidateFilter(
        `FOR d IN c FILTER d.status == 'running' ${operator} d.liveness == null RETURN d`,
        "FILTER d.status == 'running'",
        'boot sweep',
        'd.liveness'
      )
    ).not.toThrow();
    // The lease side is routed too: a keyword read as a disjunction would
    // keep the two guards in one atom.
    expect(leasePredicate(`FILTER d.status == 'running' ${operator} d.liveness == null`, 'd.liveness')).toBe(
      'd.liveness == null'
    );
  });

  // The per-guard routing must not accept a MIXED statement: `&&` binds
  // tighter than `||`, so `A && B || C` does not state A on the C branch,
  // and a clause holding a top-level disjunction is routed whole.
  test('a clause mixing conjunction and disjunction is not split into independent guards', () => {
    const mixed = "FOR d IN c FILTER d.status == 'running' && d.liveness == null || d.liveness.at <= @s RETURN d";
    expect(() => requireCandidateFilter(mixed, "FILTER d.status == 'running'", 'boot sweep', 'd.liveness')).toThrow(
      /no longer states the candidate filter/
    );
    // Routed whole: the status guard stays attached to the lease guard, so
    // the lease predicate is the WHOLE clause, not the lease disjunct alone.
    expect(leasePredicate(mixed, 'd.liveness')).toBe(
      "(d.liveness == null && d.status == 'running' || d.liveness.at <= @s)"
    );
  });

  // #2765: the kind is a VALUE interpolated into a regular expression; a
  // kind holding a metacharacter must match itself only, not be a pattern.
  test('the leg locator matches the kind literally', () => {
    const locator = legLocator('ragas.run');
    expect(locator.test("FOR d IN c FILTER d.kind == 'ragas.run' && d.status == 'running' RETURN d")).toBe(true);
    expect(locator.test("FOR d IN c FILTER d.kind == 'ragasXrun' && d.status == 'running' RETURN d")).toBe(false);
    const plus = legLocator('a+b');
    expect(plus.test("FILTER d.kind == 'a+b' && d.status == 'running'")).toBe(true);
    expect(plus.test("FILTER d.kind == 'aab' && d.status == 'running'")).toBe(false);
  });

  // #2714: the lease-aware sweep is located by its CLAUSES, not by a needle
  // on the raw text.
  test('the running-lease locator matches the sweep by its clauses', () => {
    const sweep = runningLeaseLocator('d.liveness');
    expect(
      sweep.test(
        "FOR d IN c FILTER d.status == 'running' FILTER d.liveness == null || d.liveness.at <= @s " +
          'UPDATE d WITH { liveness: null } IN c RETURN 1'
      )
    ).toBe(true);
    // The lease heartbeat names the lease but states no running-status clause.
    expect(
      sweep.test('FOR d IN c FILTER d._key == @key && d.liveness.at <= @s UPDATE d WITH { liveness: null } IN c')
    ).toBe(false);
    // A status-carrying statement with no lease clause is not the sweep.
    expect(sweep.test("FOR d IN c FILTER d.status == 'running' UPDATE d WITH { progress: 1 } IN c")).toBe(false);
    // A mention in a RETURN projection is not a clause.
    expect(
      sweep.test("FOR d IN c FILTER d.status == 'running' UPDATE d WITH { p: 1 } IN c RETURN { liveness: d.liveness }")
    ).toBe(false);
    // The running-status clause follows the document variable the lease
    // field names: a locator hard-wired to `d` would never match `r`.
    const rSweep = runningLeaseLocator('r.conversion_liveness');
    expect(
      rSweep.test(
        "FOR r IN c FILTER r.status == 'running' FILTER r.conversion_liveness == null " +
          'UPDATE r WITH { conversion_liveness: null } IN c'
      )
    ).toBe(true);
    expect(
      rSweep.test(
        "FOR r IN c FILTER d.status == 'running' FILTER r.conversion_liveness == null " +
          'UPDATE r WITH { conversion_liveness: null } IN c'
      )
    ).toBe(false);
  });

  // #2780 defect 1: the clause scanners read a nested region (brackets,
  // braces, an AQL inline filter) as top level when they track only
  // parentheses.
  test('a nested bracket or brace region is not top level', () => {
    expect(wholeFilter('FOR d IN c FILTER d.items[* FILTER CURRENT.x == 1] RETURN d')).toBe(
      'd.items[* FILTER CURRENT.x == 1]'
    );
    expect(wholeFilter('FILTER d.obj == { a: 1 || b: 2 } && d.x == 1')).toBe('d.obj == { a: 1 || b: 2 } && d.x == 1');
    expect(wholeFilter('FILTER d.arr[0 || 1] == 1 && d.x == 1')).toBe('d.arr[0 || 1] == 1 && d.x == 1');
  });

  // #2780 defect 2: a lease-field mention inside a subquery belongs to the
  // subquery's scope, not to the clause that carries it.
  test('a lease field named inside a subquery does not make the clause a lease clause', () => {
    expect(
      leasePredicate(
        'FILTER LENGTH(FOR m IN y FILTER m.conversion_liveness != null RETURN m) == 0',
        'conversion_liveness'
      )
    ).toBe(null);
    expect(
      leasePredicate(
        'FILTER d.liveness == null && LENGTH(FOR m IN y FILTER m.liveness != null RETURN m) == 0',
        'liveness'
      )
    ).toBe('d.liveness == null');
    // AQL keywords are case-insensitive, and an inline filter's bracket
    // region has a scope of its own too.
    expect(leasePredicate('FILTER LENGTH((for m in y FILTER m.liveness != null RETURN m)) == 0', 'liveness')).toBe(
      null
    );
    expect(leasePredicate('FILTER LENGTH(d.items[* FILTER CURRENT.liveness != null]) == 0', 'liveness')).toBe(null);
    expect(
      leasePredicate('FILTER LENGTH((WITH y FOR m IN y FILTER m.liveness != null RETURN m)) == 0', 'liveness')
    ).toBe(null);
    expect(leasePredicate('FILTER LENGTH([FOR m IN y FILTER m.liveness != null RETURN m]) == 0', 'liveness')).toBe(
      null
    );
    expect(leasePredicate('FILTER LENGTH(d.items[** FILTER CURRENT.liveness != null]) == 0', 'liveness')).toBe(null);
    expect(leasePredicate('FILTER LENGTH([LET m = 1 RETURN m.liveness]) == 0', 'liveness')).toBe(null);
    expect(
      leasePredicate('FILTER LENGTH([WITH y FOR m IN y FILTER m.liveness != null RETURN m]) == 0', 'liveness')
    ).toBe(null);
    // The optional expansion (`?`) and a leading comment are read too.
    expect(leasePredicate('FILTER LENGTH(d.items[? FILTER CURRENT.liveness != null]) == 0', 'liveness')).toBe(null);
    expect(
      leasePredicate('FILTER LENGTH((/* q */ FOR m IN y FILTER m.liveness != null RETURN m)) == 0', 'liveness')
    ).toBe(null);
    // A subquery that is a bare conjunct keeps its scope: peeling its
    // parentheses would read its mention as the clause's own.
    expect(
      leasePredicate(
        'FOR d IN c FILTER d.liveness == null && (FOR m IN y FILTER m.liveness != null RETURN m) RETURN d',
        'liveness'
      )
    ).toBe('d.liveness == null');
    // The layers are peeled one at a time: a redundant pair around the
    // subquery does not hide its scope.
    expect(
      leasePredicate(
        'FOR d IN c FILTER d.liveness == null && ((FOR m IN y FILTER m.liveness != null RETURN m)) RETURN d',
        'liveness'
      )
    ).toBe('d.liveness == null');
    // An atom that merely ENDS with a parenthesis is not a group: its own
    // field mention is the clause's.
    expect(leasePredicate('FOR d IN c FILTER d.liveness == TO_STRING(x) RETURN d', 'd.liveness')).toBe(
      'd.liveness == TO_STRING(x)'
    );
  });

  // The other side of the scope rule: a mere GROUP, an array index and an
  // object literal state the same scope as the text around them, so a
  // mention inside one still names the field.
  test('a lease field named inside a mere group or literal still counts', () => {
    expect(leasePredicate('FILTER (d.liveness == null)', 'd.liveness')).toBe('d.liveness == null');
    expect(leasePredicate('FILTER { k: d.liveness } == 1', 'd.liveness')).toBe('{ k: d.liveness } == 1');
    expect(leasePredicate('FILTER d.arr[d.liveness] == 1', 'd.liveness')).toBe('d.arr[d.liveness] == 1');
  });
});

// #2801 — the lease-payload pin reads the payload object's TOP level. The
// key the lease is written under is a TOP-LEVEL entry of the WITH payload:
// a key of the same NAME inside a nested object is a different entry (a
// statement that writes no lease at all must never satisfy the pin), and a
// nested object VALUE is read balanced (an object cut at its first inner
// brace hides everything written after it).
describe('the lease-payload pin reads the payload top level (#2801)', () => {
  const { payloadValue, requireLeasePayload } = require('./lease-predicate');

  test('a nested key never satisfies a pin on the top-level key', () => {
    // No 'liveness' entry at the payload's top level: the pin must refuse.
    expect(payloadValue('UPDATE d WITH { error: { liveness: null } } IN c', 'liveness')).toBeNull();
    expect(() =>
      requireLeasePayload('UPDATE d WITH { error: { liveness: null } } IN c', 'liveness', 'null', 't')
    ).toThrow(/no 'liveness' key at all/);
  });

  test('a top-level key written after a nested object is still read', () => {
    expect(payloadValue('UPDATE d WITH { error: { a: 1 }, liveness: null } IN c', 'liveness')).toBe('null');
    expect(() =>
      requireLeasePayload('UPDATE d WITH { error: { a: 1 }, liveness: null } IN c', 'liveness', 'null', 't')
    ).not.toThrow();
  });

  test('an object value is read balanced, past its first inner brace', () => {
    expect(payloadValue('UPDATE d WITH { lease: { inner: { deep: 1 }, tail: 2 } } IN c', 'lease')).toBe(
      '{ inner: { deep: 1 }, tail: 2 }'
    );
    expect(payloadValue('UPDATE d WITH { lease: { a: 1, b: 2 } } IN c', 'lease')).toBe('{ a: 1, b: 2 }');
  });

  test('a dotted key path reads inside the value the outer key wrote', () => {
    expect(
      payloadValue(
        "UPDATE r WITH { conversion: MERGE(r.conversion, { status: 'failed', code: 'X' }) } IN c",
        'conversion.status'
      )
    ).toBe("'failed'");
    // A segment the nested value does not carry is absent, not the outer value.
    expect(
      payloadValue("UPDATE r WITH { conversion: MERGE(r.conversion, { code: 'X' }) } IN c", 'conversion.status')
    ).toBeNull();
  });

  test('the pin accepts the honest flat statement, unchanged', () => {
    expect(() => requireLeasePayload('UPDATE d WITH { liveness: null } IN c', 'liveness', 'null', 't')).not.toThrow();
    expect(payloadValue('UPDATE d WITH { liveness: null } IN c', 'liveness')).toBe('null');
    // The value's spelling is the pin's: the form reads the value by its TEXT
    // (predicates are the literals-canonicalised surface, not payloads).
    expect(payloadValue('UPDATE d WITH { liveness: "hold" } IN c', 'liveness')).toBe('"hold"');
  });

  test('a whole-identifier key only: liveness does not match lease_liveness', () => {
    expect(payloadValue('UPDATE d WITH { lease_liveness: null } IN c', 'liveness')).toBeNull();
  });

  test('a quoted key is SKIPPED, not fatal — the plain key after it is still read', () => {
    expect(payloadValue("UPDATE d WITH { 'error': { code: 'x' }, liveness: null } IN c", 'liveness')).toBe('null');
  });

  test('the payload search stops at the statement IN clause (a bind-var payload)', () => {
    // No literal payload object: the first '{' in the text is the RETURN
    // projection, and a projection key must never satisfy the pin.
    expect(payloadValue('UPDATE d WITH @p IN c RETURN { liveness: 1 }', 'liveness')).toBeNull();
  });
});

// #2804 — a keyword-shaped VALUE is not a clause keyword. The clause scanner
// reads clause keywords at depth 0; a word in a VALUE position (after an
// operator or an object key's colon) is a value, whatever it spells.
describe('a keyword-shaped value is a value (#2804)', () => {
  test('a bare keyword value does not truncate the FILTER clause', () => {
    // The conflation the truncation caused: two different predicates, one form.
    expect(wholeFilter('FILTER d.x == options')).toBe('d.x == options');
    expect(wholeFilter('FILTER d.x == window')).toBe('d.x == window');
    expect(wholeFilter('FILTER d.x == options')).not.toBe(wholeFilter('FILTER d.x == window'));
  });

  test('a keyword-shaped object value keeps its value', () => {
    expect(canonicalClauseSet('FILTER d.m == { a: and }')).toBe('d.m == { a: and }');
    expect(canonicalClauseSet('FILTER d.m == { a: and }')).not.toBe('d.m == { a: && }');
  });

  test('the operator keywords still normalise outside a value position', () => {
    expect(canonicalClauseSet('FILTER d.a == 1 and d.b == 2')).toBe(canonicalClauseSet('FILTER d.a == 1 && d.b == 2'));
  });

  test('updatedCollection reads the collection through the clause-keyword table, and accepts @@name', () => {
    // The private regex omitted OPTIONS (and SORT/LIMIT/COLLECT/WINDOW): the
    // name read as everything up to RETURN and failed the identifier test.
    expect(updatedCollection('UPDATE d WITH { keepNull: false } IN c OPTIONS { keepNull: true } RETURN NEW')).toBe('c');
    expect(updatedCollection('UPDATE d WITH { x: 1 } IN @@col')).toBe('@@col');
    expect(updatedCollection('UPDATE d WITH { x: 1 } IN c RETURN NEW')).toBe('c');
    expect(updatedCollection('UPDATE d WITH { x: 1 } IN c')).toBe('c');
  });

  test('scannedCollection anchors on the statement-level FOR, not the first FOR', () => {
    // A leading subquery's FOR is another scope's: its collection is not
    // the one the statement scans.
    expect(scannedCollection('LET x = (FOR e IN edges FILTER e.ok RETURN e) FOR d IN c FILTER d.ok RETURN d')).toBe(
      'c'
    );
    expect(scannedCollection('[FOR m IN y FILTER m.ok RETURN m] FOR d IN c FILTER d.ok RETURN d')).toBe('c');
    expect(scannedCollection('FOR d IN c FILTER d.ok RETURN d')).toBe('c');
  });

  test('the name-end walk reads PAST a quoted literal (#2897)', () => {
    // The depth-0 FOR finder skips quoted literals; the shared name-end
    // walk must read the same way — a literal holding a clause keyword is a
    // VALUE, and the name capture ends at the first keyword OUTSIDE it. A
    // walk that stops inside the literal reads a truncated name ('['a).
    // What the walk fixes is the name REGION both readers read: the
    // readers themselves still answer null for a quoted source (the
    // identifier test rejects any region holding a quote), so this is the
    // region rule made consistent, not a pin restoration.
    expect(nameEndAt("['a LIMIT b'] FILTER")).toBe(14);
    expect(nameEndAt('`my FOR col` FILTER')).toBe(13);
    // No literal in the region: the first clause keyword ends the name.
    expect(nameEndAt('c LIMIT 1')).toBe(2);
  });
});
