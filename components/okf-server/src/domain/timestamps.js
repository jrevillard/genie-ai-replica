// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// src/domain/timestamps.js — the ONE OKF timestamp parser (ADR okf-046,
// slice W2.3 / #3276, OKF SPEC v0.3 §5).
//
// Every OKF timestamp key accepts exactly two forms:
//   - a date-time WITH an offset (…Z / …±hh:mm / …±hhmm),
//   - a date-only (YYYY-MM-DD), anchored at the start of the day UTC.
// A date-time WITHOUT an offset is the invalid form: it parses as
// { ok: false, reason: 'no-offset' } and downstream rules treat it as
// NEVER fresh (trust currency, staleness). Anything else is unparseable.
//
// PURE: pure builtins only (R1) — no luxon, no injection. Calendar
// validity rides the Date.UTC round-trip (a component that rolled over,
// e.g. 2026-02-30 or seconds=60, fails the strict equality check).
// js-yaml's Date coercion artifacts are accepted defensively (a Date
// instance is a valid date-time; the CALLER decides whether to normalize
// its string form — the helper only reports).

'use strict';

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
// date-time shape: date, separator T or space, hh:mm, optional :ss and .frac
const DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3})\d*)?)?$/;
// the offset suffix: Z/z or ±hh:mm or ±hhmm — REQUIRED for the valid form
const OFFSET_RE = /(?:[Zz]|[+-]\d{2}:?\d{2})$/;

/**
 * Strict calendar round-trip: build the UTC epoch from the components and
 * demand every component come back unchanged (rejects 2026-02-30, month
 * 13, hour 25, second 60 — the whole rollover family).
 */
function utcMsStrict(y, mo, d, h, mi, s, ms) {
  const epoch = Date.UTC(y, mo - 1, d, h, mi, s, ms);
  const back = new Date(epoch);
  if (
    back.getUTCFullYear() !== y ||
    back.getUTCMonth() !== mo - 1 ||
    back.getUTCDate() !== d ||
    back.getUTCHours() !== h ||
    back.getUTCMinutes() !== mi ||
    back.getUTCSeconds() !== s
  ) {
    return null;
  }
  return epoch;
}

function offsetMsOf(tail) {
  if (tail === 'Z' || tail === 'z') return 0;
  const m = tail.match(/^([+-])(\d{2}):?(\d{2})$/);
  if (!m) return null;
  const total = Number(m[2]) * 60 + Number(m[3]);
  if (Number(m[2]) > 23 || Number(m[3]) > 59) return null;
  return (m[1] === '+' ? 1 : -1) * total * 60000;
}

/**
 * Parse one OKF timestamp value.
 * @param {*} value the raw frontmatter value (string, Date, or anything else)
 * @returns {{ok: true, form: 'date'|'datetime', canonical: string, instantMs: number}
 *          |{ok: false, reason: 'no-offset'|'unparseable'}}
 *   canonical is the UNTRIMMED original for strings (the authorial form is
 *   preserved verbatim — consumer tolerance) and ISO-8601 UTC for Date
 *   instances; only surrounding whitespace is ignored for the match itself.
 */
function parseTimestamp(value) {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return { ok: false, reason: 'unparseable' };
    return { ok: true, form: 'datetime', canonical: value.toISOString(), instantMs: value.getTime() };
  }
  if (typeof value !== 'string') return { ok: false, reason: 'unparseable' };
  const s = value.trim();
  if (!s) return { ok: false, reason: 'unparseable' };

  const dateOnly = s.match(DATE_ONLY_RE);
  if (dateOnly) {
    const ms = utcMsStrict(Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3]), 0, 0, 0, 0);
    if (ms === null) return { ok: false, reason: 'unparseable' };
    return { ok: true, form: 'date', canonical: value, instantMs: ms };
  }

  // Split a trailing offset off FIRST (Z/z or ±hh[:mm]) — the date-time
  // shape check then runs on the offset-less base; an offset on a value
  // whose base is not a date-time is simply unparseable.
  const offMatch = s.match(OFFSET_RE);
  let baseStr = s;
  let offMs = 0;
  if (offMatch && offMatch.index + offMatch[0].length === s.length) {
    const off = offsetMsOf(offMatch[0]);
    if (off === null) return { ok: false, reason: 'unparseable' };
    baseStr = s.slice(0, offMatch.index).trim();
    offMs = off;
  }

  const dt = baseStr.match(DATE_TIME_RE);
  if (!dt) return { ok: false, reason: 'unparseable' };
  if (!offMatch) return { ok: false, reason: 'no-offset' };
  const base = utcMsStrict(
    Number(dt[1]),
    Number(dt[2]),
    Number(dt[3]),
    Number(dt[4]),
    Number(dt[5]),
    Number(dt[6] || 0),
    Number((dt[7] || '').padEnd(3, '0') || 0)
  );
  if (base === null) return { ok: false, reason: 'unparseable' };
  return { ok: true, form: 'datetime', canonical: value, instantMs: base - offMs };
}

module.exports = { parseTimestamp };
