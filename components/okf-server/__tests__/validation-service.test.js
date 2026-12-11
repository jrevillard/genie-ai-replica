'use strict';
/**
 * Step-7 validation service tests (#1030 + #1036): the unified issue list
 * (conformance / orphans / near-duplicates / citations) and the citation
 * hub wiring — hub generation through the import pipeline + frontmatter
 * links[] appends through patchConceptFields.
 */

jest.mock('../shared-lib/db-connection-service', () => {
  const mockDb = require('./mocks/arango-mock').createMockDb();
  return { getConnection: jest.fn(() => Promise.resolve(mockDb)), __mockDb: mockDb };
});
jest.mock('../services/concept-meta-service', () => ({
  patchConceptFields: jest.fn(async () => ({}))
}));
jest.mock('../services/ingest-service', () => ({
  ingestRepoConcepts: jest.fn(async () => ({ total: 1, created: 1, summary: {} }))
}));
jest.mock('../services/repository-service', () => ({
  getById: jest.fn(async () => ({ repo_id: 'repo-1', lifecycle_state: 'draft', version: null }))
}));
jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }
}));

const db = require('../shared-lib/db-connection-service').__mockDb;
const conceptMeta = require('../services/concept-meta-service');
const ingestService = require('../services/ingest-service');
const validationService = require('../services/validation-service');

function row(over = {}) {
  return {
    concept_id: 'c1',
    title: 'C1',
    is_index: false,
    links: [],
    issues: [],
    sources: null,
    body_head: '',
    body_len: 0,
    ...over
  };
}

describe('computeReport — orphans (#1036 Class A)', () => {
  test('a page with no links out and none in is an orphan; linked pages are not', async () => {
    const report = await validationService.computeReport([
      row({ concept_id: 'index', links: [{ to_concept_id: 'a' }] }),
      row({ concept_id: 'a', links: [{ to_concept_id: 'b' }] }),
      row({ concept_id: 'b', links: [] }),
      row({ concept_id: 'lonely', links: [] })
    ]);
    const orphans = report.issues.filter((i) => i.type === 'orphan').map((i) => i.concept_id);
    expect(orphans).toEqual(['lonely']);
    expect(orphans).not.toContain('b'); // b has no OUT but HAS in — reachable
    for (const i of report.issues) expect(i.remedy).toBeTruthy(); // #1030 bar
  });

  test('a page linking only to itself counts as an orphan (self-loops are dropped)', async () => {
    const report = await validationService.computeReport([row({ concept_id: 's', links: [{ to_concept_id: 's' }] })]);
    expect(report.issues.filter((i) => i.type === 'orphan')).toHaveLength(1);
  });
});

describe('computeReport — near-duplicates (#1036 Class B)', () => {
  const filler = (seed) =>
    (seed + ' The clinical management of noncommunicable diseases requires continuous attention.').repeat(40);

  test('near-identical bodies group; distinct content does not', async () => {
    const base = filler('alpha');
    const rows = [
      row({ concept_id: 'set-1', body_head: base, body_len: base.length }),
      row({ concept_id: 'set-2', body_head: base.replace('alpha', 'beta'), body_len: base.length }),
      row({ concept_id: 'other', body_head: filler('completely different content about maritime law'), body_len: 1400 })
    ];
    const groups = await validationService.findNearDuplicateGroups(rows);
    expect(groups).toHaveLength(1);
    expect(groups[0].sort()).toEqual(['set-1', 'set-2']);
  });

  test('short bodies are never compared (too small to judge)', async () => {
    const report = await validationService.computeReport([
      row({ concept_id: 'x1', body_head: 'tiny', body_len: 4 }),
      row({ concept_id: 'x2', body_head: 'tiny', body_len: 4 })
    ]);
    expect(report.issues.filter((i) => i.type === 'near_duplicate')).toHaveLength(0);
  });
});

/**
 * #2203 — the near-dup scan at 10k-concept scale. Live evidence: a 9,893
 * concept repository emitted 52,168 IDENTICAL warn lines (one per capped
 * comparison) and the event loop was saturated by the storm — the gateway
 * answered 502 while the validation ran. Three contracts:
 *   - the cap warn fires ONCE per scan, not once per comparison;
 *   - the scan YIELDS to the event loop, so a big validation never blocks the
 *     request path for seconds;
 *   - the report says the scan was PARTIAL (near_dup_complete: false).
 */
describe('#2203 — the near-dup scan at scale', () => {
  const { logger } = require('../shared-lib/logger');

  // Same length for every row (the id is padded to keep the lengths equal),
  // long enough to clear the 400-char floor: EVERY pair is inside the 5%
  // length window, so the pair count is the full C(n, 2).
  const bodyFor = (i) =>
    `concept-${String(i).padStart(4, '0')} ` +
    'The clinical management of noncommunicable diseases requires continuous attention. '.repeat(6);
  const sameLengthRows = (n) =>
    Array.from({ length: n }, (_, i) => {
      const body = bodyFor(i);
      return row({ concept_id: `c${i}`, body_head: body, body_len: body.length });
    });

  beforeEach(() => {
    logger.warn.mockClear();
  });

  test('a capped scan logs ONE warn line — not one per comparison', async () => {
    // C(210, 2) = 21,945 pairs > the 20,000 cap: the scan trips it.
    const report = await validationService.computeReport(sameLengthRows(210));

    expect(report.near_dup_complete).toBe(false);
    const capWarns = logger.warn.mock.calls.filter((c) => String(c[0]).includes('comparison cap'));
    expect(capWarns).toHaveLength(1);
    expect(capWarns[0][1]).toMatchObject({ comparisons: 20000, cap: 20000 });
  });

  test('the one warn line names the corpus and the pairs it skipped', async () => {
    await validationService.computeReport(sameLengthRows(210));

    const capWarns = logger.warn.mock.calls.filter((c) => String(c[0]).includes('comparison cap'));
    expect(capWarns).toHaveLength(1);
    const details = capWarns[0][1];
    expect(details.candidates).toBe(210);
    // 21,945 pairs in total, 20,000 compared — the rest were skipped.
    expect(details.skipped_pairs).toBe(1945);
  });

  test('a scan that fits under the cap says it is complete', async () => {
    const report = await validationService.computeReport(sameLengthRows(10));

    expect(report.near_dup_complete).toBe(true);
    expect(logger.warn.mock.calls.filter((c) => String(c[0]).includes('comparison cap'))).toHaveLength(0);
  });

  test('a big scan yields — a queued timer fires while it runs', async () => {
    // The 502 behind the gateway was the scan holding the event loop. The
    // timer below can only fire while the scan is running if the scan
    // yields.
    let ticked = false;
    setTimeout(() => {
      ticked = true;
    }, 0);
    const res = await validationService.findNearDuplicateGroupsDetailed(sameLengthRows(120));

    expect(res.comparisons).toBeGreaterThan(1000); // C(120, 2) = 7,140 pairs
    expect(ticked).toBe(true);
  });

  test('the yields scale with the WORK — a single trailing yield would not pass', async () => {
    // The timer above also passes for ONE yield after the whole scan: the
    // event loop only turns once the scan is done. The yields are counted
    // instead, and they must grow with the work.
    const spy = jest.spyOn(global, 'setImmediate');
    const yieldsFor = async (rows, opts) => {
      spy.mockClear();
      await validationService.findNearDuplicateGroupsDetailed(rows, opts);
      return spy.mock.calls.length;
    };
    try {
      // COMPARISON phase, count floor: C(100,2) = 4,950 pairs. The cap cuts
      // the scan at 100 comparisons; the full scan compares all 4,950 — and
      // yields every 500 of them.
      const few = await yieldsFor(sameLengthRows(100), { cap: 100 });
      const many = await yieldsFor(sameLengthRows(100), { cap: 20000 });
      expect(many - few).toBeGreaterThanOrEqual(5);
    } finally {
      spy.mockRestore();
    }
  });

  test('the fingerprint construction yields on its time budget', async () => {
    // Building a row's shingle set costs milliseconds on a long body, so
    // the construction pass over 10k rows is CPU-bound like the comparison
    // pass. Machine-independent by construction: the clock is stubbed to
    // advance 100 ms per read, so the 25 ms budget expires on every row
    // after the first, whatever the machine's real speed. The rows are
    // spaced more than 5% apart in length, so the comparison loop has
    // NOTHING to compare — every yield measured here is a construction
    // yield.
    const spacedRows = (n) =>
      Array.from({ length: n }, (_, i) => {
        const body =
          `concept-${i} `.padEnd(12) +
          'The clinical management of noncommunicable diseases requires attention. '.repeat(60 + i * 10);
        return row({ concept_id: `L${i}`, body_head: body, body_len: body.length });
      });
    const realNow = Date.now;
    let reads = 0;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => {
      reads += 1;
      return realNow() + reads * 100; // each read is 100 ms after the last
    });
    const spy = jest.spyOn(global, 'setImmediate');
    try {
      spy.mockClear();
      const res = await validationService.findNearDuplicateGroupsDetailed(spacedRows(10));

      expect(res.comparisons).toBe(0); // the spacing took the comparisons out
      // 1 clock read before the loop + 1 per row = 11 reads; every one
      // after the first expires the budget.
      expect(spy.mock.calls.length).toBeGreaterThanOrEqual(9);
    } finally {
      spy.mockRestore();
      nowSpy.mockRestore();
    }
  });

  test('the comparison phase yields on its time budget before the count floor', async () => {
    // The count floor fires every 500 comparisons; the time budget must
    // fire long before that on a slow corpus — it is the branch that bounds
    // the stall when one comparison costs milliseconds. The clock is
    // stubbed: the construction reads (the init + one per row) all return
    // the same instant, then every later read jumps 1000 ms forward. 25
    // same-length rows compare C(25,2) = 300 pairs — under the 500 floor —
    // and the comparison loop reads the clock every 50 comparisons, so the
    // ONLY yields possible here come from the time branch: 6 of them.
    let reads = 0;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => {
      reads += 1;
      return reads <= 26 ? 0 : (reads - 26) * 1000;
    });
    const spy = jest.spyOn(global, 'setImmediate');
    try {
      spy.mockClear();
      const res = await validationService.findNearDuplicateGroupsDetailed(sameLengthRows(25));

      expect(res.comparisons).toBe(300); // under the 500 floor
      expect(spy.mock.calls.length).toBeGreaterThanOrEqual(6);
    } finally {
      spy.mockRestore();
      nowSpy.mockRestore();
    }
  });
});

describe('computeReport — citations (#1036 Option 2)', () => {
  test('citing pages with no hub → one issue, hub_concept_id null', async () => {
    const report = await validationService.computeReport([
      row({ concept_id: 'a', sources: [{ id: 's1', resource: 'https://x' }] }),
      row({ concept_id: 'b', sources: [{ id: 's2', resource: 'https://y' }] }),
      row({ concept_id: 'plain' })
    ]);
    const cit = report.issues.find((i) => i.type === 'citation');
    expect(cit).toBeTruthy();
    expect(cit.hub_concept_id).toBeNull();
    expect(report.citations.citing.sort()).toEqual(['a', 'b']);
  });

  test('a bundled sources page is detected as the hub; unlinked citing pages counted', async () => {
    // #2198: the title branch is an EXACT match ('Sources'/'Citations'/
    // 'References') — the old substring rule let 'WHO Primary Sources Used
    // in this Bundle' hijack hub detection (and, in wireCitationHub, let an
    // index titled '28-living-reference' suppress hub generation entirely).
    const rows = [
      row({ concept_id: 'who-sources', title: 'Sources', links: [] }),
      row({
        concept_id: 'a',
        sources: [{ id: 's1' }],
        links: [{ to_concept_id: 'who-sources', label: 'Sources' }]
      }),
      row({ concept_id: 'b', sources: [{ id: 's2' }], links: [] })
    ];
    const report = await validationService.computeReport(rows);
    const cit = report.issues.find((i) => i.type === 'citation');
    expect(cit.hub_concept_id).toBe('who-sources');
    expect(report.citations.needing_link).toEqual(['b']);
  });

  test('no issue when every citing page already links to the hub', async () => {
    const rows = [
      row({ concept_id: 'sources', title: 'Sources' }),
      row({
        concept_id: 'a',
        sources: [{ id: 's1' }],
        links: [{ to_concept_id: 'sources' }]
      })
    ];
    expect((await validationService.computeReport(rows)).issues.filter((i) => i.type === 'citation')).toHaveLength(0);
  });
});

describe('computeReport — conformance mapping', () => {
  test('blocker codes map to blocker severity; remedy always present', async () => {
    const report = await validationService.computeReport([
      row({ concept_id: 'c1', issues: [{ code: 'MISSING_TYPE', message: 'no type' }] }),
      row({ concept_id: 'c2', issues: [{ code: 'UNPARSEABLE_STALE_AFTER', message: 'bad date' }] })
    ]);
    const byCode = Object.fromEntries(report.issues.map((i) => [i.code, i]));
    expect(byCode.MISSING_TYPE.severity).toBe('blocker');
    expect(byCode.UNPARSEABLE_STALE_AFTER.severity).toBe('warning');
  });
});

describe('wireCitationHub', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db._reset();
    db.query.mockReset();
  });

  function mockRows(rows) {
    db.query.mockImplementation(async () => ({ all: async () => rows }));
  }

  test('generates the hub through the import pipeline when missing, then wires citing pages', async () => {
    mockRows([
      {
        concept_id: 'a',
        title: 'A',
        links: [],
        sources: [{ id: 's1', title: 'WHO fact sheet', resource: 'https://who/x' }],
        fm_links: []
      },
      {
        concept_id: 'b',
        title: 'B',
        links: [],
        sources: [{ id: 's2', title: 'PEN', resource: 'https://who/pen' }],
        fm_links: []
      },
      { concept_id: 'plain', title: 'P', links: [], sources: null, fm_links: [] }
    ]);
    const result = await validationService.wireCitationHub('repo-1', { actor: { sub: 'steward' } });

    expect(result.hub_created).toBe(true);
    expect(result.hub_concept_id).toBe('sources');
    expect(result.wired).toBe(2);
    // Hub born through the SAME import pipeline (skipCuration — no label pass).
    expect(ingestService.ingestRepoConcepts).toHaveBeenCalledTimes(1);
    const call = ingestService.ingestRepoConcepts.mock.calls[0];
    expect(call[1].skipCuration).toBe(true);
    expect(call[1].concepts[0].concept_id).toBe('sources');
    expect(call[1].concepts[0].body).toContain('WHO fact sheet');
    // Frontmatter links[] appends through patchConceptFields — born right.
    expect(conceptMeta.patchConceptFields).toHaveBeenCalledTimes(2);
    expect(conceptMeta.patchConceptFields.mock.calls[0][2]).toEqual({
      frontmatterPatch: { links: [{ target: 'sources.md', label: 'Sources' }] }
    });
  });

  test('wires to an EXISTING hub (explicit) without creating one; skips already-linked', async () => {
    mockRows([
      { concept_id: 'who-sources', title: 'Sources', links: [], sources: null, fm_links: [] },
      {
        concept_id: 'a',
        title: 'A',
        links: [{ to_concept_id: 'who-sources' }],
        sources: [{ id: 's1' }],
        fm_links: [{ target: 'who-sources.md', label: 'Sources' }]
      },
      { concept_id: 'b', title: 'B', links: [], sources: [{ id: 's2' }], fm_links: [{ target: 'other.md' }] }
    ]);
    const result = await validationService.wireCitationHub('repo-1', { hub_concept_id: 'who-sources' });

    expect(result.hub_created).toBe(false);
    expect(ingestService.ingestRepoConcepts).not.toHaveBeenCalled();
    expect(result.already_linked).toBe(1);
    expect(result.wired).toBe(1);
    // The existing fm link is PRESERVED (array replaced whole — send merged).
    expect(conceptMeta.patchConceptFields.mock.calls[0][2]).toEqual({
      frontmatterPatch: { links: [{ target: 'other.md' }, { target: 'who-sources.md', label: 'Sources' }] }
    });
  });

  // #2198 (2026-11-26, live): an index titled '28-living-reference' hijacked
  // hub detection — the projection carried NO is_index (so !undefined was
  // true for every row) and the title branch was a SUBSTRING match. The hub
  // was "found", generation never ran, and a success-shaped no-op returned.
  describe('#2198 — the hub-hijack defect', () => {
    test('the wire query projects is_index', async () => {
      mockRows([]);
      await validationService.wireCitationHub('repo-1', { actor: { sub: 's' } });
      const q = String(db.query.mock.calls[0][0]);
      expect(q).toContain('is_index');
    });

    test('a repo whose index is titled "28-living-reference" still gets a REAL Sources hub', async () => {
      mockRows([
        {
          concept_id: '28-living-reference',
          title: '28-living-reference',
          is_index: true,
          links: [],
          sources: null,
          fm_links: []
        },
        { concept_id: 'a', title: 'A', is_index: false, links: [], sources: [{ id: 's1' }], fm_links: [] }
      ]);
      const result = await validationService.wireCitationHub('repo-1', { actor: { sub: 's' } });

      expect(result.hub_created).toBe(true);
      expect(result.hub_concept_id).toBe('sources');
      expect(result.wired).toBe(1);
      expect(result.outcome).toBe('generated');
      expect(ingestService.ingestRepoConcepts).toHaveBeenCalledTimes(1);
    });

    test('the title branch is an EXACT match — a substring page never hijacks generation', async () => {
      // 'Living References FAQ' contains 'references' — under the substring
      // rule it became the hub and suppressed generation. Exact match only.
      mockRows([
        {
          concept_id: 'ref-faq',
          title: 'Living References FAQ',
          is_index: false,
          links: [],
          sources: null,
          fm_links: []
        },
        { concept_id: 'a', title: 'A', is_index: false, links: [], sources: [{ id: 's1' }], fm_links: [] }
      ]);
      const result = await validationService.wireCitationHub('repo-1', { actor: { sub: 's' } });
      expect(result.hub_created).toBe(true);
      expect(result.hub_concept_id).toBe('sources');
    });

    test('an exact-title alias page is USED, reported as hub_alias, and wired to', async () => {
      mockRows([
        { concept_id: 'ref-faq', title: 'References', is_index: false, links: [], sources: null, fm_links: [] },
        {
          concept_id: 'a',
          title: 'A',
          is_index: false,
          links: [{ to_concept_id: 'ref-faq' }],
          sources: [{ id: 's1' }],
          fm_links: [{ target: 'ref-faq.md', label: 'Sources' }]
        },
        { concept_id: 'b', title: 'B', is_index: false, links: [], sources: [{ id: 's2' }], fm_links: [] }
      ]);
      const result = await validationService.wireCitationHub('repo-1', { actor: { sub: 's' } });
      expect(result.hub_created).toBe(false);
      expect(result.hub_concept_id).toBe('ref-faq');
      expect(result.hub_alias).toBe(true);
      expect(result.hub_title).toBe('References');
      expect(result.wired).toBe(1); // b gets wired
      expect(result.already_linked).toBe(1); // a already points there
      expect(result.outcome).toBe('using_existing');
      expect(ingestService.ingestRepoConcepts).not.toHaveBeenCalled();
    });

    test('zero work honestly says so — outcome nothing_to_do, never a bare success', async () => {
      // No citing pages, no hub, no sources: generation still runs (the rule
      // is ALWAYS generate when no hub exists) — the nothing_to_do case needs
      // an existing hub with nobody to wire.
      mockRows([
        { concept_id: 'sources', title: 'Sources', is_index: false, links: [], sources: null, fm_links: [] },
        { concept_id: 'plain', title: 'P', is_index: false, links: [], sources: null, fm_links: [] }
      ]);
      const result = await validationService.wireCitationHub('repo-1', { actor: { sub: 's' } });
      expect(result.hub_created).toBe(false);
      expect(result.hub_alias).toBe(false); // id-regex hit, not a title alias
      expect(result.wired).toBe(0);
      expect(result.already_linked).toBe(0);
      expect(result.outcome).toBe('nothing_to_do');
    });
  });
});

describe('proposeLinks (llm-curation-service)', () => {
  const axios = require('axios');
  jest.mock('axios');

  beforeEach(() => {
    jest.clearAllMocks();
    db._reset();
    db.query.mockReset();
    process.env.VLLM_ENDPOINT = 'https://llm.test';
    process.env.VLLM_MODEL_ID = 'test-model';
  });

  test('validates targets against the repo catalog; drops self/linked/invented', async () => {
    const repo = { repo_id: 'r1' };
    db.query.mockImplementation(async (query) => {
      const q = String(query || '');
      if (q.includes('m.concept_id == @c')) {
        return {
          all: async () => [
            {
              concept_id: 'lonely',
              title: 'Lonely',
              body: 'Talks about PEN and stroke care.',
              links: [{ to_concept_id: 'existing' }]
            }
          ]
        };
      }
      return {
        all: async () => [
          { id: 'who-pen', title: 'PEN package' },
          { id: 'stroke', title: 'Stroke' },
          { id: 'existing', title: 'Existing' }
        ]
      };
    });
    axios.post.mockResolvedValueOnce({
      data: {
        choices: [
          {
            message: {
              content: JSON.stringify({
                links: [
                  { to_concept_id: 'who-pen', label: 'PEN package' },
                  { to_concept_id: 'invented-id', label: 'Fake' },
                  { to_concept_id: 'existing', label: 'Dup' },
                  { to_concept_id: 'lonely', label: 'Self' }
                ]
              })
            }
          }
        ]
      }
    });

    const { proposeLinks } = require('../services/llm-curation-service');
    const result = await proposeLinks(repo, 'lonely');
    expect(result.proposals).toEqual([{ to_concept_id: 'who-pen', label: 'PEN package', title: 'PEN package' }]);
  });

  test('fail-soft: an LLM error returns empty proposals, never throws', async () => {
    db.query.mockImplementation(async (query) => {
      const q = String(query || '');
      if (q.includes('m.concept_id == @c'))
        return { all: async () => [{ concept_id: 'l', title: 'L', body: 'b', links: [] }] };
      return { all: async () => [{ id: 'p1', title: 'P1' }] };
    });
    axios.post.mockRejectedValueOnce(new Error('llm down'));
    const { proposeLinks } = require('../services/llm-curation-service');
    const result = await proposeLinks({ repo_id: 'r1' }, 'l');
    expect(result.proposals).toEqual([]);
    expect(result.error).toContain('llm down');
  });
});
