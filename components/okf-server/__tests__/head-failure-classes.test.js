// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// #2338 WI-7 — the six-class failure classifier for Explain Failures.
//
// Every failing run row lands in EXACTLY ONE class (the issue's partition
// pin); class 4 (aspirational frontmatter) is a SUITE-level population (the
// boundary rows — they never enter results, so the partition is untouched).
// The classifier is DETERMINISTIC and pure — no DB, no LLM, no clock (the
// detector's law) — and builds on the family predicates lostPositive /
// isSteal (the drift law: the cards, the accounting and this classifier
// must agree on what "lost" and "stolen" mean).

const { classifyFailureRows, FAILURE_CLASSES } = require('../services/head-failure-classes');
const { lostPositive, isSteal } = require('../services/forbidden-collision-detector');

const REPO = 'me';

// row builders — the minimal evidence fields the classifier reads
const lostSteal = (over = {}) => ({
  query: over.query || 'a stolen query',
  kind: 'positive',
  under_test_wins_head: false,
  head_claimed: true,
  winner: over.winner || 'rival-1',
  winner_name: over.winner_name || 'Rival One',
  margin: -0.2,
  ...over
});
const lostVeto = (over = {}) => ({
  query: over.query || 'a vetoed query',
  kind: 'positive',
  under_test_wins_head: false,
  head_claimed: false,
  tag_veto: 'law',
  max_tag: 'law',
  forbidden_cosine: 0.58,
  ...over
});
const lostMargin = (over = {}) => ({
  query: over.query || 'a margin query',
  kind: 'positive',
  under_test_wins_head: false,
  head_claimed: false,
  head_margin: 0.01,
  margin: 0.02,
  head_rank: 2,
  ...over
});
const claimedNeg = (over = {}) => ({
  query: over.query || 'a claimed negative',
  kind: 'negative',
  cls: 'confusable',
  expected_repo: over.expected_repo || 'Sibling',
  head_claimed: true,
  winner: REPO,
  intended_carrier: 'in',
  ...over
});
const claimedAbstention = (over = {}) => ({
  query: over.query || 'an abstention the head claimed',
  kind: 'negative',
  cls: 'abstention',
  expected_repo: null,
  head_claimed: true,
  intended_carrier: 'out',
  ...over
});

describe('#2338 WI-7 — the six-class failure classifier', () => {
  it('exposes the six canonical class keys, in the issue’s order', () => {
    expect(FAILURE_CLASSES).toEqual([
      'rival_lexical_echo',
      'out_of_family_advertising',
      'victim_forbidden_self_sabotage',
      'aspirational_frontmatter',
      'carrier_access_leak',
      'margin_noise'
    ]);
  });

  it('a stolen positive is rival_lexical_echo, evidence names the thief + the margin', () => {
    const r = classifyFailureRows([lostSteal()], REPO, {});
    expect(r.classes.rival_lexical_echo.count).toBe(1);
    expect(r.classes.rival_lexical_echo.rows[0]).toMatchObject({
      query: 'a stolen query',
      winner_name: 'Rival One',
      margin: -0.2
    });
    expect(r.failure_rows[0].failure_class).toBe('rival_lexical_echo');
  });

  it('a vetoed positive is victim_forbidden_self_sabotage, evidence carries the tag + cosine', () => {
    const r = classifyFailureRows([lostVeto()], REPO, {});
    expect(r.classes.victim_forbidden_self_sabotage.count).toBe(1);
    expect(r.classes.victim_forbidden_self_sabotage.rows[0]).toMatchObject({
      tag_veto: 'law',
      forbidden_cosine: 0.58
    });
  });

  it('precedence: a lost positive with BOTH a veto and a rival winner is the veto kill', () => {
    const r = classifyFailureRows([lostVeto({ winner: 'rival-1', winner_name: 'Rival One' })], REPO, {});
    expect(r.classes.victim_forbidden_self_sabotage.count).toBe(1);
    expect(r.classes.rival_lexical_echo.count).toBe(0);
  });

  it('a residual lost positive is margin_noise, evidence carries the margins + rank', () => {
    const r = classifyFailureRows([lostMargin()], REPO, {});
    expect(r.classes.margin_noise.count).toBe(1);
    expect(r.classes.margin_noise.rows[0]).toMatchObject({ head_margin: 0.01, head_rank: 2 });
  });

  it('a legacy lost positive (no gate fields, unclaimed) flows through lostPositive into margin_noise', () => {
    const r = classifyFailureRows([{ query: 'a legacy loss', kind: 'positive' }], REPO, {});
    expect(lostPositive({ query: 'a legacy loss', kind: 'positive' })).toBe(true);
    expect(r.classes.margin_noise.count).toBe(1);
  });

  it('a claimed abstention (exclusion pool) is carrier_access_leak', () => {
    const r = classifyFailureRows([claimedAbstention()], REPO, {});
    expect(r.classes.carrier_access_leak.count).toBe(1);
    expect(r.classes.carrier_access_leak.rows[0]).toMatchObject({ cls: 'abstention', intended_carrier: 'out' });
  });

  it('a claimed exclusion-pool negative without an abstention label is still the leak', () => {
    const r = classifyFailureRows([claimedNeg({ cls: null, intended_carrier: 'out' })], REPO, {});
    expect(r.classes.carrier_access_leak.count).toBe(1);
    expect(r.classes.out_of_family_advertising.count).toBe(0);
  });

  it('a legacy abstention (no provenance stamp) is the leak — the cls names the family', () => {
    const r = classifyFailureRows([claimedAbstention({ intended_carrier: undefined })], REPO, {});
    expect(r.classes.carrier_access_leak.count).toBe(1);
  });

  it('a claimed in-carrier confusable is out_of_family_advertising', () => {
    const r = classifyFailureRows([claimedNeg()], REPO, {});
    expect(r.classes.out_of_family_advertising.count).toBe(1);
    expect(r.classes.out_of_family_advertising.rows[0]).toMatchObject({
      query: 'a claimed negative',
      expected_repo: 'Sibling'
    });
  });

  it('a claimed negative WITH a tag veto is advertising — the veto was WORKING there, never self-sabotage', () => {
    const r = classifyFailureRows([claimedNeg({ tag_veto: 'law' })], REPO, {});
    expect(r.classes.out_of_family_advertising.count).toBe(1);
    expect(r.classes.victim_forbidden_self_sabotage.count).toBe(0);
  });

  it('a claimed negative with a rival winner is still advertising — isSteal needs a lost POSITIVE', () => {
    const r = classifyFailureRows([claimedNeg({ winner: 'rival-1' })], REPO, {});
    expect(isSteal(claimedNeg({ winner: 'rival-1' }), REPO)).toBe(false);
    expect(r.classes.out_of_family_advertising.count).toBe(1);
    expect(r.classes.rival_lexical_echo.count).toBe(0);
  });

  it('THE PARTITION PIN — a mixed fixture lands every failing row exactly once', () => {
    const rows = [
      lostSteal({ query: 'q-steal' }),
      lostVeto({ query: 'q-veto' }),
      lostMargin({ query: 'q-margin' }),
      claimedAbstention({ query: 'q-leak' }),
      claimedNeg({ query: 'q-adv' }),
      // passing rows amid the failures
      { query: 'a won positive', kind: 'positive', under_test_wins_head: true, head_claimed: true },
      { query: 'a correctly refused negative', kind: 'negative', cls: 'confusable', head_claimed: false }
    ];
    const r = classifyFailureRows(rows, REPO, {});
    const perRow = r.failure_rows.map((x) => x.failure_class);
    expect(perRow.sort()).toEqual([
      'carrier_access_leak',
      'margin_noise',
      'out_of_family_advertising',
      'rival_lexical_echo',
      'victim_forbidden_self_sabotage'
    ]);
    const perRowCounts =
      r.classes.rival_lexical_echo.count +
      r.classes.out_of_family_advertising.count +
      r.classes.victim_forbidden_self_sabotage.count +
      r.classes.carrier_access_leak.count +
      r.classes.margin_noise.count;
    expect(perRowCounts).toBe(r.failure_rows.length);
    expect(r.failure_rows.every((x) => FAILURE_CLASSES.includes(x.failure_class))).toBe(true);
    expect(r.failing_total).toBe(5);
  });

  it('error rows and junk are never classified — a measurement failure is not a routing failure', () => {
    const rows = [
      null,
      { query: 'an errored row', kind: 'positive', error: 'embedding failed' },
      { kind: 'positive', under_test_wins_head: false }, // no query
      42,
      'not-a-row'
    ];
    const r = classifyFailureRows(rows, REPO, {});
    expect(r.failure_rows).toHaveLength(0);
    expect(r.failing_total).toBe(0);
  });

  it('class 4 is the SUITE-level boundary population, histogrammed by subject_class — never a per-row class', () => {
    const boundary = [
      { query: 'b1', cls: 'boundary', subject_class: 'commentary' },
      { query: 'b2', cls: 'boundary', subject_class: 'commentary' },
      { query: 'b3', cls: 'boundary', subject_class: 'legal-aid' }
    ];
    const r = classifyFailureRows([lostMargin()], REPO, { boundaryRows: boundary });
    expect(r.classes.aspirational_frontmatter.count).toBe(3);
    expect(r.classes.aspirational_frontmatter.by_subject_class).toEqual({ commentary: 2, 'legal-aid': 1 });
    expect(r.failure_rows.some((x) => x.failure_class === 'aspirational_frontmatter')).toBe(false);
  });

  it('a __proto__ subject_class survives the histogram', () => {
    const r = classifyFailureRows([], REPO, {
      boundaryRows: [{ query: 'b', cls: 'boundary', subject_class: '__proto__' }]
    });
    expect(r.classes.aspirational_frontmatter.by_subject_class['__proto__']).toBe(1);
  });

  it('no boundary rows → class 4 is honestly absent (count 0, empty histogram)', () => {
    const r = classifyFailureRows([], REPO, {});
    expect(r.classes.aspirational_frontmatter.count).toBe(0);
    expect(r.classes.aspirational_frontmatter.by_subject_class).toEqual({});
  });

  it('all six class keys are always present (a stable shape for the FE cards)', () => {
    const r = classifyFailureRows([], REPO, {});
    for (const k of FAILURE_CLASSES) {
      expect(r.classes[k]).toEqual({
        count: 0,
        rows: [],
        ...(k === 'aspirational_frontmatter' ? { by_subject_class: {} } : {})
      });
    }
    expect(r.failure_rows).toEqual([]);
  });
});
