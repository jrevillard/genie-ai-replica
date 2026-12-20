// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The concept-ceiling DOMAIN factory — the four-rung ladder over injected
// deps (the #2901 purity doctrine: env, parsePositiveInt, deriveCeiling,
// the window view and the logger are handed in; the shim composes them
// with the real bits). No jest.mock — plain fakes.

const {
  createConceptCeiling,
  CEILING_SOURCES,
  DEFAULT_MAX_CONCEPT_DOC_CHARS
} = require('../../src/domain/concept-ceiling/service');

function makeSvc(over = {}) {
  const calls = { warn: [] };
  const svc = createConceptCeiling({
    parsePositiveInt:
      over.parsePositiveInt ||
      ((raw, fallback, opts) => {
        const n = parseInt(raw, 10);
        return Number.isInteger(n) && n >= (opts && opts.min ? opts.min : 1) ? n : fallback;
      }),
    deriveCeiling:
      over.deriveCeiling || ((window) => ({ fits: true, ceiling: window * 3.35, terms: { total: 10551 } })),
    currentWindow: over.currentWindow || (() => ({ window: 65536, source: 'discovered' })),
    logger: { warn: (...a) => calls.warn.push(a) },
    env: over.env || {},
    ...over
  });
  return { svc, calls };
}

describe('concept-ceiling domain — the ladder', () => {
  test('rung 1: the operator pin wins, uncapped, window not read', () => {
    const win = jest.fn(() => ({ window: 65536, source: 'discovered' }));
    const { svc } = makeSvc({ env: { OKF_MAX_CONCEPT_DOC_CHARS: '1234' }, currentWindow: win });
    const eff = svc.effectiveCeiling();
    expect(eff).toEqual({ ceiling: 1234, source: CEILING_SOURCES.OPERATOR_PIN, window: null });
    expect(win).not.toHaveBeenCalled();
  });

  test('rung 1: an unset or unusable pin falls through', () => {
    const noPin = makeSvc({ env: {} });
    expect(noPin.svc.effectiveCeiling().source).toBe(CEILING_SOURCES.DERIVED);
    const bad = makeSvc({ env: { OKF_MAX_CONCEPT_DOC_CHARS: 'abc' } });
    expect(bad.svc.effectiveCeiling().source).toBe(CEILING_SOURCES.DERIVED);
  });

  test('rung 2: the derived ceiling when the window fits', () => {
    const { svc } = makeSvc();
    const eff = svc.effectiveCeiling();
    expect(eff.ceiling).toBe(65536 * 3.35);
    expect(eff.source).toBe(CEILING_SOURCES.DERIVED);
    expect(eff.window).toBe(65536);
  });

  test('rung 2→4: an unusable window warns ONCE per window value, then the static default', () => {
    const { svc, calls } = makeSvc({
      currentWindow: () => ({ window: 2048, source: 'unknown' }),
      deriveCeiling: () => ({ fits: false, ceiling: null, terms: { total: 10551 } })
    });
    const eff = svc.effectiveCeiling();
    expect(eff).toEqual({
      ceiling: DEFAULT_MAX_CONCEPT_DOC_CHARS,
      source: CEILING_SOURCES.STATIC_DEFAULT,
      window: 2048
    });
    expect(eff.ceiling).toBe(250000);
    expect(calls.warn).toHaveLength(1);
    expect(calls.warn[0][0]).toBe('ceiling.window_too_small');
    // once per window value: the second read with the SAME window is silent
    svc.effectiveCeiling();
    svc.effectiveCeiling();
    expect(calls.warn).toHaveLength(1);
    // a CHANGED window warns again (keyed by the window)
    const other = makeSvc({
      currentWindow: () => ({ window: 1024, source: 'unknown' }),
      deriveCeiling: () => ({ fits: false, ceiling: null, terms: { total: 10551 } })
    });
    other.svc.effectiveCeiling();
    expect(other.calls.warn).toHaveLength(1);
  });

  test('rung 3: the last derived ceiling survives an endpoint failure (stale beats broken)', () => {
    let window = { window: 65536, source: 'discovered' };
    const { svc } = makeSvc({ currentWindow: () => window });
    expect(svc.effectiveCeiling().source).toBe(CEILING_SOURCES.DERIVED);
    window = { window: null, source: 'unknown' }; // the endpoint went dark
    const eff = svc.effectiveCeiling();
    expect(eff.source).toBe(CEILING_SOURCES.LAST_KNOWN);
    expect(eff.ceiling).toBe(65536 * 3.35);
    expect(eff.window).toBeNull();
  });

  test('a no-window view at all (null window) stays on the static default without a warn', () => {
    const { svc, calls } = makeSvc({ currentWindow: () => ({ window: null, source: 'unknown' }) });
    const eff = svc.effectiveCeiling();
    expect(eff).toEqual({
      ceiling: DEFAULT_MAX_CONCEPT_DOC_CHARS,
      source: CEILING_SOURCES.STATIC_DEFAULT,
      window: null
    });
    expect(calls.warn).toHaveLength(0);
  });

  test('maxConceptDocChars is the ceiling alone', () => {
    const { svc } = makeSvc({ env: { OKF_MAX_CONCEPT_DOC_CHARS: '999' } });
    expect(svc.maxConceptDocChars()).toBe(999);
  });

  test('the reset hook clears the last-known and the warn-once set', () => {
    const { svc, calls } = makeSvc({
      currentWindow: () => ({ window: 2048, source: 'unknown' }),
      deriveCeiling: () => ({ fits: false, ceiling: null, terms: { total: 10551 } })
    });
    svc.effectiveCeiling();
    svc._resetForTesting();
    svc.effectiveCeiling();
    expect(calls.warn).toHaveLength(2); // the warn-once set was cleared
  });
});

describe('concept-ceiling domain — the refusal', () => {
  test('conceptTooLargeError names size, ceiling, SOURCE and remedy', () => {
    const { svc } = makeSvc({ env: { OKF_MAX_CONCEPT_DOC_CHARS: '5000' } });
    const err = svc.conceptTooLargeError({ label: 'doc-7', chars: 6000, ceiling: 5000 });
    expect(err).toBeInstanceOf(svc.ConceptTooLargeError);
    expect(err.name).toBe('ConceptTooLargeError');
    expect(err.code).toBe('CONCEPT_TOO_LARGE');
    expect(err.status).toBe(409);
    expect(err.details).toEqual({
      concept_id: 'doc-7',
      chars: 6000,
      ceiling: 5000,
      ceiling_source: CEILING_SOURCES.OPERATOR_PIN
    });
    expect(err.message).toContain('6000 characters, over the 5000-character ceiling');
    expect(err.message).toContain(CEILING_SOURCES.OPERATOR_PIN);
    expect(err.message).toContain('OKF_MAX_CONCEPT_DOC_CHARS');
  });

  test('a custom remedy replaces the default text', () => {
    const { svc } = makeSvc();
    const err = svc.conceptTooLargeError({ label: 'x', chars: 10, ceiling: 5, remedy: 'Split it.' });
    expect(err.message).toContain('Split it.');
    expect(err.message).not.toContain('OKF_MAX_CONCEPT_DOC_CHARS');
  });

  test('the refusal SOURCE is read from the live ceiling, not handed in', () => {
    // A caller cannot pass a source inconsistent with the ceiling: the
    // error builder reads effectiveCeiling() itself.
    const env = {};
    const { svc } = makeSvc({ env });
    const before = svc.conceptTooLargeError({ label: 'a', chars: 9, ceiling: 8 });
    expect(before.details.ceiling_source).toBe(CEILING_SOURCES.DERIVED);
    env.OKF_MAX_CONCEPT_DOC_CHARS = '8';
    const after = svc.conceptTooLargeError({ label: 'a', chars: 9, ceiling: 8 });
    expect(after.details.ceiling_source).toBe(CEILING_SOURCES.OPERATOR_PIN);
  });
});

describe('concept-ceiling domain — the surface', () => {
  test('CEILING_SOURCES and the default are stable', () => {
    expect(CEILING_SOURCES).toEqual({
      OPERATOR_PIN: 'operator-pin',
      DERIVED: 'discovered-from-window',
      LAST_KNOWN: 'last-known-derived',
      STATIC_DEFAULT: 'static-default'
    });
    expect(DEFAULT_MAX_CONCEPT_DOC_CHARS).toBe(250000);
  });
});
