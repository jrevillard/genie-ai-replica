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

const { canonicalClauseSet } = require('./lease-predicate');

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
  });

  test('a disjunction split across two FILTER clauses conjoins — a different predicate', () => {
    expect(canonicalClauseSet('FILTER d.a == 1 || d.b == 2')).not.toBe(
      canonicalClauseSet(['FILTER d.a == 1', 'FILTER d.b == 2'])
    );
  });
});
