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
// { ok: false, reason: 'no-offset', datePart } and downstream rules treat
// it as NEVER fresh (trust currency, staleness); `datePart` carries the
// calendar-validated YYYY-MM-DD so a remedy site (the autocorrect panel)
// can normalize WITHOUT a second grammar. Anything else is unparseable.
//
// PURE: pure builtins only (R1) — no luxon, no injection. Calendar
// validity rides the Date.UTC round-trip (a component that rolled over,
// e.g. 2026-02-30 or seconds=60, fails the strict equality check).
// js-yaml's Date coercion artifacts are accepted defensively (a Date
// instance is a valid date-time; the CALLER decides whether to normalize
// its string form — the helper only reports).

'use strict';

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
// ONE datetime pattern: the optional trailing group IS the offset —
// undefined offset group == the invalid no-offset form.
const DATE_TIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3})\d*)?)?([Zz]|[+-]\d{2}:?\d{2})?$/;
const OFFSET_GROUP_RE = /^([Zz]|[+-](\d{2}):?(\d{2}))$/;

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

/** Offset group → signed ms (Z/z = 0); null when out of range. */
function offsetMsOf(group) {
  if (group === 'Z' || group === 'z') return 0;
  const m = group.match(OFFSET_GROUP_RE);
  if (!m) return null;
  const hh = Number(m[2]);
  const mm = Number(m[3]);
  if (hh > 23 || mm > 59) return null;
  return (group[0] === '+' ? 1 : -1) * (hh * 60 + mm) * 60000;
}

/**
 * Parse one OKF timestamp value.
 * @param {*} value the raw frontmatter value (string, Date, or anything else)
 * @returns {{ok: true, form: 'date'|'datetime', canonical: string, instantMs: number}
 *          |{ok: false, reason: 'no-offset', datePart: string}
 *          |{ok: false, reason: 'unparseable'}}
 *   canonical is the UNTRIMMED original for strings (the authorial form is
 *   preserved verbatim — consumer tolerance) and ISO-8601 UTC for Date
 *   instances; only surrounding whitespace is ignored for the match itself.
 *   `datePart` rides the no-offset result: the calendar-validated
 *   YYYY-MM-DD of the value, so a remedy site can normalize to the legacy
 *   date-only form from the SAME parse (never a second grammar).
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

  const dt = s.match(DATE_TIME_RE);
  if (!dt) return { ok: false, reason: 'unparseable' };
  const datePartMs = utcMsStrict(
    Number(dt[1]),
    Number(dt[2]),
    Number(dt[3]),
    Number(dt[4]),
    Number(dt[5]),
    Number(dt[6] || 0),
    Number((dt[7] || '').padEnd(3, '0'))
  );
  if (datePartMs === null) return { ok: false, reason: 'unparseable' };
  const datePart = `${dt[1]}-${dt[2]}-${dt[3]}`;
  if (dt[8] === undefined) return { ok: false, reason: 'no-offset', datePart };
  const offMs = offsetMsOf(dt[8]);
  if (offMs === null) return { ok: false, reason: 'unparseable' };
  return { ok: true, form: 'datetime', canonical: value, instantMs: datePartMs - offMs };
}

module.exports = { parseTimestamp };
