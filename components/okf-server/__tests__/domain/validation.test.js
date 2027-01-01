'use strict';

// Seam suite for the DOMAIN validation factory (leaf wave L11, #2711).
// Requires the real factory directly and injects fakes — no shim, no
// shared-lib. The legacy suite drives the same ladder through the shim;
// this suite pins what is NEW here: the injection surface, the cap
// contract, and the citation-hub wiring vocabulary.

const { createValidation } = require('../../src/domain/validation/service');

function make({ rows, repo, patchCalls } = {}) {
  const calls = { warns: [], infos: [], ingest: [], patch: patchCalls || [] };
  const logger = { warn: (...a) => calls.warns.push(a), info: (...a) => calls.infos.push(a) };
  const withSpan = (name, fn) =>
    fn({
      setAttribute(k, v) {
        (calls.attrs = calls.attrs || {})[k] = v;
      }
    });
  const store = {
    metaRowsForValidation: async () => rows || [],
    metaRowsForCitationWiring: async () => rows || []
  };
  const svc = createValidation({
    repositoryService: {
      getById: async () => repo || { _key: 'r1' }
    },
    ingestService: {
      ingestRepoConcepts: async (...a) => {
        calls.ingest.push(a);
        return { summary: { total: 1 } };
      }
    },
    conceptMeta: {
      patchConceptFields: async (...a) => {
        calls.patch.push(a);
        return {};
      }
    },
    store,
    // The merged domain reads the eligible ids through the connection
    // (#2698) — the suite's fake db answers the one aggregate query empty.
    getDb: async () => ({
      query: async () => ({ all: async () => [] })
    }),
    logger,
    withSpan
  });
  return { svc, calls };
}

// Two near-identical bodies: >=400 chars, 8-gram shingle Jaccard >= 0.85.
// A deterministic pseudo-random body keeps every 8-gram window DISTINCT,
// so bodies differing at ONE position score (L-15)/(L+1) ≈ 0.961 — the
// same regime the measured 0.85 threshold was tuned on (template sets).
function pseudo(n, seed) {
  let s = seed;
  const out = [];
  for (let i = 0; i < n; i++) {
    s = (s * 1103515245 + 12345) % 2147483648;
    out.push(String.fromCharCode(97 + ((s >> 16) % 26)));
  }
  return out.join('');
}
const DUP_A = pseudo(408, 7);
const DUP_B = DUP_A.slice(0, 200) + (DUP_A[200] === 'a' ? 'b' : 'a') + DUP_A.slice(201);

const BASE_ROWS = [
  {
    concept_id: 'concepts/broken',
    title: 'Broken',
    is_index: false,
    links: [{ to_concept_id: 'concepts/other' }],
    issues: [{ code: 'MISSING_TYPE', message: 'no type' }],
    sources: [],
    body_head: 'irrelevant',
    body_len: 100
  },
  {
    concept_id: 'concepts/lone',
    title: 'Lone',
    is_index: false,
    links: [],
    issues: [],
    sources: [],
    body_head: 'irrelevant',
    body_len: 100
  },
  {
    concept_id: 'concepts/dup-a',
    title: 'DupA',
    is_index: false,
    links: [{ to_concept_id: 'concepts/other' }],
    issues: [],
    sources: [],
    body_head: DUP_A,
    body_len: DUP_A.length
  },
  {
    concept_id: 'concepts/dup-b',
    title: 'DupB',
    is_index: false,
    links: [{ to_concept_id: 'concepts/other' }],
    issues: [],
    sources: [],
    body_head: DUP_B,
    body_len: DUP_B.length
  },
  {
    concept_id: 'concepts/citing',
    title: 'Citing',
    is_index: false,
    links: [{ to_concept_id: 'concepts/other' }],
    issues: [],
    sources: [{ id: 's1', title: 'Source One' }],
    body_head: 'irrelevant',
    body_len: 100
  }
];

describe('validation domain factory (L11)', () => {
  test('computeReport composes the four check families with severities and remedies', async () => {
    const { svc } = make();
    const report = await svc.computeReport(BASE_ROWS);
    const byType = {};
    for (const i of report.issues) byType[i.type] = (byType[i.type] || 0) + 1;
    expect(byType).toMatchObject({
      conformance: 1,
      orphan: 1,
      near_duplicate: 1,
      citation: 1
    });
    const conf = report.issues.find((i) => i.type === 'conformance');
    expect(conf.severity).toBe('blocker'); // MISSING_TYPE is a blocker code
    expect(conf.remedy).toMatch(/Autocorrect/);
    const orphan = report.issues.find((i) => i.type === 'orphan');
    expect(orphan.concept_id).toBe('lone');
    const dup = report.issues.find((i) => i.type === 'near_duplicate');
    expect(dup.members.sort()).toEqual(['dup-a', 'dup-b']);
    const cit = report.issues.find((i) => i.type === 'citation');
    expect(cit.severity).toBe('warning');
    expect(report.summary.total).toBe(4);
    expect(report.summary.blockers).toBe(1);
    expect(report.summary.warnings).toBe(3);
  });

  test('W2.2 (#3288): the persisted issue severity carries into the wizard mapping (MALFORMED_ACTOR warns, an error blocks)', async () => {
    const { svc } = make();
    const rows = [
      {
        concept_id: 'concepts/actor-warn',
        title: 'ActorWarn',
        is_index: false,
        links: [{ to_concept_id: 'concepts/other' }],
        // the W2.2 vocabulary residual: a WARNING — never a wizard blocker
        issues: [{ code: 'MALFORMED_ACTOR', severity: 'warning', message: 'no scheme' }],
        sources: [],
        body_head: 'irrelevant',
        body_len: 100
      },
      {
        concept_id: 'concepts/actor-err',
        title: 'ActorErr',
        is_index: false,
        links: [{ to_concept_id: 'concepts/other' }],
        // the W2.2 integrity case: an ERROR — the wizard must block on it
        issues: [{ code: 'MALFORMED_ACTOR', severity: 'error', message: 'empty actor' }],
        sources: [],
        body_head: 'irrelevant',
        body_len: 100
      }
    ];
    const report = await svc.computeReport(rows);
    const conf = report.issues.filter((i) => i.type === 'conformance');
    expect(conf).toHaveLength(2);
    expect(conf.find((i) => i.concept_id === 'actor-warn').severity).toBe('warning');
    expect(conf.find((i) => i.concept_id === 'actor-err').severity).toBe('blocker');
    // the actor remedy is NOT the Autocorrect offer — the planner cannot fix an actor
    for (const c of conf) expect(c.remedy).toMatch(/editor/);
    expect(conf[0].remedy).toContain('Autocorrect cannot fix an actor');
  });

  test('W2.2 (#3288): the legacy BAD_ACTOR_PREFIX backstop keeps pre-upgrade rows blocking', async () => {
    const { svc } = make();
    const rows = [
      {
        concept_id: 'concepts/legacy-actor',
        title: 'LegacyActor',
        is_index: false,
        links: [{ to_concept_id: 'concepts/other' }],
        // a pre-W2.2 row: the retired code, no persisted severity
        issues: [{ code: 'BAD_ACTOR_PREFIX', message: 'bad prefix' }],
        sources: [],
        body_head: 'irrelevant',
        body_len: 100
      }
    ];
    const report = await svc.computeReport(rows);
    const conf = report.issues.find((i) => i.type === 'conformance');
    expect(conf.severity).toBe('blocker'); // the persisted verdict keeps blocking
    expect(conf.remedy).toMatch(/editor/); // and names the real remedy, not Autocorrect
  });

  test('findNearDuplicateGroupsDetailed honors the cap, reports partial results, and warns', async () => {
    const { svc, calls } = make();
    const rows = BASE_ROWS.concat(
      Array.from({ length: 8 }, (_, i) => ({
        concept_id: 'concepts/filler' + i,
        title: 'F' + i,
        is_index: false,
        links: [],
        issues: [],
        sources: [],
        body_head: 'y'.repeat(400) + String(i),
        body_len: 401
      }))
    );
    const res = await svc.findNearDuplicateGroupsDetailed(rows, { cap: 3 });
    expect(res.comparisons).toBe(3);
    expect(res.cap).toBe(3);
    expect(res.complete).toBe(false);
    // The legacy ladder warns at every capped outer candidate — never a
    // silent partial. Assert the warn FIRED and says what happened.
    expect(calls.warns.length).toBeGreaterThanOrEqual(1);
    for (const w of calls.warns) expect(String(w[0])).toMatch(/comparison cap/);
  });

  test('citationState hub detection follows the #2198 exact-title rule', async () => {
    const { svc } = make();
    // A SUBSTRING title match is not a hub (the '28-living-reference' bug).
    const r1 = svc.citationState([
      { concept_id: 'concepts/28-living-reference', title: '28-living-reference', is_index: false, links: [] }
    ]);
    expect(r1.hub_concept_id).toBeNull();
    // An EXACT title match with is_index === false IS a hub (alias route).
    const r2 = svc.citationState([{ concept_id: 'concepts/guide', title: 'Sources', is_index: false, links: [] }]);
    expect(r2.hub_concept_id).toBe('guide');
    expect(r2.hub_alias).toBe(true);
    expect(r2.hub_title).toBe('Sources');
    // The id-regex branch is unchanged, and a row whose projection lacks
    // is_index is NOT a title-hub candidate.
    const r3 = svc.citationState([{ concept_id: 'concepts/sources-hub', title: 'Whatever', links: [] }]);
    expect(r3.hub_concept_id).toBe('sources-hub');
    const r4 = svc.citationState([{ concept_id: 'concepts/vague', title: 'Sources', links: [] }]);
    expect(r4.hub_concept_id).toBeNull();
  });

  test('getValidationReport loads rows through the injected connection and logs once', async () => {
    const { svc, calls } = make({ rows: BASE_ROWS });
    const res = await svc.getValidationReport('repo-1');
    expect(res.repo_id).toBe('repo-1');
    expect(typeof res.generated_at).toBe('string');
    expect(res.summary.total).toBe(4);
    expect(calls.infos).toHaveLength(1);
    expect(calls.infos[0][0]).toBe('OKF validation report');
    expect(calls.attrs['okf.repo_id']).toBe('repo-1');
    expect(calls.attrs['okf.concepts']).toBe(BASE_ROWS.length);
  });

  test('wireCitationHub refuses a frozen repository, then generates the hub and wires the citing page', async () => {
    const { svc, calls } = make({
      repo: { _key: 'r1', ingested_at: '2026-01-01T00:00:00Z' },
      rows: BASE_ROWS
    });
    await expect(svc.wireCitationHub('repo-1')).rejects.toMatchObject({
      code: 'CONTENT_FROZEN',
      status: 409
    });
    expect(calls.ingest).toHaveLength(0); // refusal happens BEFORE any write

    const open = make({
      repo: { _key: 'r1' },
      rows: BASE_ROWS
    });
    const res = await open.svc.wireCitationHub('repo-1', { actor: 'tester' });
    expect(res).toMatchObject({
      hub_concept_id: 'sources',
      hub_created: true,
      hub_alias: false,
      wired: 1,
      already_linked: 0,
      outcome: 'generated'
    });
    expect(open.calls.ingest).toHaveLength(1);
    const [repoId, payload, actor] = open.calls.ingest[0];
    expect(repoId).toBe('repo-1');
    expect(payload.concepts[0].concept_id).toBe('sources');
    expect(payload.skipCuration).toBe(true);
    expect(actor).toBe('tester');
    expect(payload.concepts[0].body).toMatch(/Source One/); // generated from the union of sources
    const [pRepo, pId, patch] = open.calls.patch[0];
    expect(pRepo).toBe('repo-1');
    expect(pId).toBe('citing');
    expect(patch).toMatchObject({
      frontmatterPatch: { links: [{ target: 'sources.md', label: 'Sources' }] }
    });
    expect(open.calls.infos.some((a) => a[0] === 'OKF citations wired to hub')).toBe(true);
  });
});
