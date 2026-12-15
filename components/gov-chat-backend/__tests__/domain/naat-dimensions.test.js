// The pure rules of the NAAT profile → group mapping (GL#1238): vocabulary
// validation, the desired set, the skip/anomaly contracts and the
// never-group guards.
const { validateEnvelope, computeDesiredSet } = require('../../src/domain/naat/dimensions');
const spec = require('../../config/naat-profile-dimensions.json');

describe('domain/naat dimensions', () => {
  describe('envelope validation', () => {
    it('rejects a non-object profile', () => {
      expect(validateEnvelope(null, spec).ok).toBe(false);
      expect(validateEnvelope('sunni', spec).ok).toBe(false);
      expect(validateEnvelope([], spec).ok).toBe(false);
    });

    it('accepts an empty profile (base-only user)', () => {
      expect(validateEnvelope({}, spec).ok).toBe(true);
    });

    it('accepts an unknown value (it skips later, it does not 400)', () => {
      expect(validateEnvelope({ sect: 'druze' }, spec).ok).toBe(true);
    });
  });

  describe('desired set', () => {
    it('sunni → naat-sect-sunni only', () => {
      const r = computeDesiredSet({ sect: 'sunni' }, spec);
      expect(r.groups).toEqual(['naat-sect-sunni']);
      expect(r.anomalies).toEqual([]);
    });

    it('shia-twelver → naat-sect-shia-twelver', () => {
      expect(computeDesiredSet({ sect: 'shia-twelver' }, spec).groups).toEqual(['naat-sect-shia-twelver']);
    });

    it('the two-profile smoke (the integration gate): sunni vs shia-twelver never share a sect group', () => {
      const sunni = computeDesiredSet({ sect: 'sunni', madhhab: 'hanafi', ormas: ['nu'] }, spec);
      const shia = computeDesiredSet({ sect: 'shia-twelver', madhhab: 'jafari', ormas: ['mui'] }, spec);
      expect(sunni.groups).toEqual(['naat-madhhab-hanafi', 'naat-ormas-nu', 'naat-sect-sunni']);
      expect(shia.groups).toEqual(['naat-ormas-mui', 'naat-sect-shia-twelver']); // jafari: valid, no delivered group yet
      expect(sunni.groups.filter((g) => shia.groups.includes(g))).toEqual([]);
    });

    it('bare "shia" provisions NOTHING sect-gated and raises the anomaly', () => {
      const r = computeDesiredSet({ sect: 'shia' }, spec);
      expect(r.groups).toEqual([]);
      expect(r.sectGatedProvisioned).toBe(false);
      expect(r.anomalies).toHaveLength(1);
      expect(r.anomalies[0].code).toBe('bare-shia-no-subchoice');
      expect(r.anomalies[0].detail).toMatch(/no undeclared creed/);
    });

    it('never collapses shia → shia-twelver', () => {
      const r = computeDesiredSet({ sect: 'shia' }, spec);
      expect(r.groups).not.toContain('naat-sect-shia-twelver');
    });

    it('a bare shia with a DECLARED sub-choice provisions that sub-choice', () => {
      // "shia" in an array alongside the declared twelver value (a sloppy but
      // honest payload): the declared value wins, the bare value skips.
      const r = computeDesiredSet({ sect: ['shia', 'shia-twelver'] }, spec);
      expect(r.groups).toEqual(['naat-sect-shia-twelver']);
    });

    it('madhhab all-values: vocabulary-valid values with no delivered groups yield zero groups', () => {
      // maliki/hanbali/jafari are in the contract's vocabulary; naat-data has
      // no groups for them yet — valid, zero groups, no invention.
      for (const v of ['maliki', 'hanbali', 'jafari']) {
        const r = computeDesiredSet({ madhhab: v }, spec);
        expect(r.groups).toEqual([]);
        expect(r.skipped).toEqual([]);
      }
      expect(computeDesiredSet({ madhhab: 'hanafi' }, spec).groups).toEqual(['naat-madhhab-hanafi']);
      expect(computeDesiredSet({ madhhab: 'shafii' }, spec).groups).toEqual(['naat-madhhab-shafii']);
    });

    it('ormas maps every declared value', () => {
      const r = computeDesiredSet({ ormas: ['nu', 'muhammadiyah', 'persis', 'mui', 'deoband-in'] }, spec);
      expect(r.groups).toEqual([
        'naat-ormas-deoband-in',
        'naat-ormas-muhammadiyah',
        'naat-ormas-mui',
        'naat-ormas-nu',
        'naat-ormas-persis'
      ]);
    });

    it('unknown and blank values skip with a reason and never block the rest', () => {
      const r = computeDesiredSet({ sect: 'sufi', madhhab: '', manhaj: 'salafi', tariqa: 'qadiri' }, spec);
      expect(r.groups).toEqual(['naat-manhaj-salafi']);
      expect(r.skipped).toEqual([
        { dimension: 'sect', value: 'sufi', reason: 'unknown-value' },
        { dimension: 'madhhab', value: '', reason: 'blank' },
        { dimension: 'tariqa', value: 'qadiri', reason: 'unknown-value' }
      ]);
    });

    it('inconsistent combinations map independently and log the anomaly', () => {
      const r = computeDesiredSet({ sect: 'shia-twelver', madhhab: 'hanafi' }, spec);
      expect(r.groups).toEqual(['naat-madhhab-hanafi', 'naat-sect-shia-twelver']);
      expect(r.anomalies).toHaveLength(1);
      expect(r.anomalies[0].code).toBe('cross-school-combination');
    });

    it('calcMethod is NEVER a group, even if a payload carries it', () => {
      const r = computeDesiredSet({ calcMethod: 'mwl', sect: 'sunni' }, spec);
      expect(r.groups).toEqual(['naat-sect-sunni']);
    });

    it('lang is schema-ready but v1Ignored — a carried value maps nothing yet', () => {
      const r = computeDesiredSet({ lang: 'de' }, spec);
      expect(r.groups).toEqual([]);
    });

    it('normalizes case and whitespace', () => {
      expect(computeDesiredSet({ sect: '  Sunni ' }, spec).groups).toEqual(['naat-sect-sunni']);
    });

    it('throws on a corrupt spec that smuggles a protected group', () => {
      const corrupt = JSON.parse(JSON.stringify(spec));
      corrupt.dimensions.madhhab.values.hanafi.groups.push('naat-base');
      expect(() => computeDesiredSet({ madhhab: 'hanafi' }, corrupt)).toThrow(/naat-base/);
    });

    it('throws on a corrupt spec that emits a non-dimension group', () => {
      const corrupt = JSON.parse(JSON.stringify(spec));
      corrupt.dimensions.madhhab.values.hanafi.groups.push('some-other-group');
      expect(() => computeDesiredSet({ madhhab: 'hanafi' }, corrupt)).toThrow(/non-dimension group/);
    });
  });
});
