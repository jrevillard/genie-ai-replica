// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// ADR okf-046 slice W2.3 (#3276) — the shared timestamp helper contract.
// OKF SPEC v0.3 §5: every timestamp key accepts date-time-with-offset OR
// date-only (start of day UTC); a date-time WITHOUT an offset is invalid
// (treated as never fresh downstream); anything else is unparseable.
// The helper is PURE (pure builtins only — no luxon, no injection): the
// calendar validation rides the Date.UTC round-trip.

const { parseTimestamp } = require('../../src/domain/timestamps');

describe('timestamps.parseTimestamp (W2.3 shared helper)', () => {
  test('date-only: valid, form "date", start of day UTC', () => {
    const r = parseTimestamp('2026-12-29');
    expect(r.ok).toBe(true);
    expect(r.form).toBe('date');
    expect(r.canonical).toBe('2026-12-29');
    expect(r.instantMs).toBe(Date.UTC(2026, 11, 29, 0, 0, 0, 0));
  });

  test('date-time with numeric offset: valid, form "datetime", verbatim canonical, exact instant', () => {
    const r = parseTimestamp('2026-12-29T10:30:00+07:00');
    expect(r.ok).toBe(true);
    expect(r.form).toBe('datetime');
    expect(r.canonical).toBe('2026-12-29T10:30:00+07:00');
    expect(r.instantMs).toBe(Date.UTC(2026, 11, 29, 3, 30, 0)); // 10:30+07:00 == 03:30Z
  });

  test('date-time with Z offset: valid', () => {
    const r = parseTimestamp('2026-12-29T03:30:00Z');
    expect(r.ok).toBe(true);
    expect(r.form).toBe('datetime');
    expect(r.instantMs).toBe(Date.UTC(2026, 11, 29, 3, 30, 0));
  });

  test('offset with colon-less spelling (+0700) is accepted', () => {
    const r = parseTimestamp('2026-12-29T10:30:00+0700');
    expect(r.ok).toBe(true);
    expect(r.instantMs).toBe(Date.UTC(2026, 11, 29, 3, 30, 0));
  });

  test('date-time WITHOUT offset: the invalid v0.3 form — reason "no-offset", never an instant', () => {
    const r = parseTimestamp('2026-12-29T10:30:00');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('no-offset');
    expect(r.instantMs).toBeUndefined();
  });

  test('space-separated date-time without offset: also "no-offset"', () => {
    const r = parseTimestamp('2026-12-29 10:30:00');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('no-offset');
  });

  test('calendar-invalid shapes are unparseable, not no-offset', () => {
    for (const bad of ['2026-02-30', '2026-13-01', '2026-1-1', 'not-a-date', '', '   ']) {
      const r = parseTimestamp(bad);
      expect(r.ok).toBe(false);
      expect(r.reason).toBe('unparseable');
    }
  });

  test('non-string non-Date inputs are unparseable (numbers, null, undefined, objects)', () => {
    for (const bad of [1735455000000, null, undefined, {}, true]) {
      const r = parseTimestamp(bad);
      expect(r.ok).toBe(false);
      expect(r.reason).toBe('unparseable');
    }
  });

  test('a Date instance (js-yaml coercion artifact) is a valid date-time, canonicalized to ISO UTC', () => {
    const d = new Date(Date.UTC(2026, 11, 29, 3, 30, 0));
    const r = parseTimestamp(d);
    expect(r.ok).toBe(true);
    expect(r.form).toBe('datetime');
    expect(r.canonical).toBe('2026-12-29T03:30:00.000Z');
    expect(r.instantMs).toBe(d.getTime());
  });

  test('date-only anchors at the epoch cleanly', () => {
    expect(parseTimestamp('1970-01-01').instantMs).toBe(0);
  });

  test('fractional seconds with offset: valid', () => {
    const r = parseTimestamp('2026-12-29T10:30:00.123+02:00');
    expect(r.ok).toBe(true);
    expect(r.form).toBe('datetime');
    expect(r.instantMs).toBe(Date.UTC(2026, 11, 29, 8, 30, 0, 123));
  });

  test('leap-second-like seconds are unparseable (strict calendar)', () => {
    const r = parseTimestamp('2026-12-29T10:30:60Z');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('unparseable');
  });
});

describe('review fixes (round 1, ADR okf-046 W2.3)', () => {
  test('canonical is the UNTRIMMED original for strings (verbatim contract)', () => {
    const r = parseTimestamp('  2027-03-01  ');
    expect(r.ok).toBe(true);
    expect(r.canonical).toBe('  2027-03-01  ');
  });
});

describe('the no-offset datePart contract (simplify round)', () => {
  test('a no-offset result carries the calendar-validated datePart (the remedy site needs no second grammar)', () => {
    const r = parseTimestamp('2026-12-29 10:30:00');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('no-offset');
    expect(r.datePart).toBe('2026-12-29');
  });

  test('a calendar-INVALID datetime without an offset is unparseable, not no-offset', () => {
    const r = parseTimestamp('2026-13-01T10:30:00');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('unparseable');
  });
});
