'use strict';

jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }
}));
jest.mock('../shared-lib/tracing', () => ({ withSpan: jest.fn((n, fn) => fn()) }));
jest.mock('../shared-lib/db-connection-service', () => ({ getConnection: jest.fn() }));
jest.mock('../src/domain/audit/service', () => ({
  createAuditService: () => ({ writeAudit: jest.fn().mockResolvedValue({}) })
}));
jest.mock('../src/domain/ingest/service', () => {
  const real = jest.requireActual('../src/domain/ingest/service');
  return {
    IngestError: real.IngestError,
    createIngestService: () => ({
      deleteConcept: jest.fn(async () => ({ meta: 1, chunks: 2, has_source: 1, links_to: 1, entity: 1 }))
    })
  };
});

// A base paragraph long enough for the near-dup machinery (>= DUP_MIN_BODY 400).
const PARA =
  'The ministry of health publishes the national immunisation schedule every year. ' +
  'Parents receive reminders through the community health workers who visit each village ' +
  'on a rotating basis. The schedule covers measles, polio, tuberculosis and hepatitis B, ' +
  'with booster doses tracked in the district registry. ';

function row(id, body, extra = {}) {
  return {
    concept_id: id,
    title: id.replace(/-/g, ' '),
    links: [],
    body,
    updated_at: '2026-11-01T00:00:00.000Z',
    ...extra
  };
}

const service = require('../src/host/composition').dedupService;
const { findNearDuplicateGroups, findNearDuplicateGroupsDetailed } =
  require('../src/host/composition').validationService;

beforeEach(() => {
  jest.clearAllMocks();
});

describe('groupDuplicates (#2232 — detect before publish)', () => {
  test('groups exact-hash duplicates completely, whatever the slug', () => {
    const rows = [
      row('a', PARA + '  '), // trailing whitespace normalizes away
      row('b', PARA),
      row('c', PARA + 'Distinct appendix content for the third concept only.')
    ];
    const res = service.groupDuplicates(rows);
    expect(res.groups).toHaveLength(1);
    expect(res.groups[0].members.map((m) => m.concept_id).sort()).toEqual(['a', 'b']);
    expect(res.groups[0].signal).toBe('exact');
    expect(res.near_dup_complete).toBe(true);
  });

  test('keeper: most in-bound links wins, then longest body, then earliest updated_at', () => {
    const rows = [
      row('keeper', PARA, { links: [] }),
      row('other', PARA),
      // two rows LINK to keeper — degree 2 beats an equal-length rival
      row('x', 'unrelated body one', { links: [{ to_concept_id: 'keeper', label: 'l' }] }),
      row('y', 'unrelated body two', { links: [{ to_concept_id: 'keeper', label: 'l' }] }),
      // a second dup pair with EQUAL in-degree (no links at all) — the
      // LONGER body wins; the two sit inside the 5% near-window AND above
      // the 400-char floor the near scan applies
      row('p', PARA + PARA),
      row('q', PARA + PARA + ' 12345')
    ];
    const res = service.groupDuplicates(rows);
    const g1 = res.groups.find((g) => g.members.some((m) => m.concept_id === 'keeper'));
    expect(g1.keeper).toBe('keeper');
    const g2 = res.groups.find((g) => g.members.some((m) => m.concept_id === 'q'));
    expect(g2.keeper).toBe('q');
  });

  test('groups NEAR duplicates (same machinery as validation) with signal near', () => {
    const near = PARA + PARA; // ~700 chars
    const twin = near.slice(0, 300) + 'wd' + near.slice(302); // two chars differ mid-text
    const rows = [row('n1', near), row('n2', twin), row('far', PARA + ' totally different closing remark.')];
    const res = service.groupDuplicates(rows);
    expect(res.groups).toHaveLength(1);
    expect(res.groups[0].signal).toBe('near');
    expect(res.near_dup_complete).toBe(true);
  });

  test('a hit comparison cap reports near_dup_complete false and names the cap', () => {
    // Five mutually-similar long bodies vs a tiny cap: the scan must stop and
    // SAY so — never a silent partial result.
    const base = PARA + PARA;
    const rows = [1, 2, 3, 4, 5].map((i) =>
      row('r' + i, i === 1 ? base : base.slice(0, 300) + 'w'.repeat(i) + base.slice(302))
    );
    const res = service.groupDuplicates(rows, { nearCap: 2 });
    expect(res.near_dup_complete).toBe(false);
    expect(res.cap).toBe(2);
  });

  test('a near group spanning two exact groups merges into one', () => {
    // a+b share a hash; b+c are near-identical; the union is ONE group of 3.
    const near = PARA + PARA;
    const twin = near.slice(0, 300) + 'wd' + near.slice(302);
    const rows = [row('a', near), row('b', near), row('c', twin)];
    const res = service.groupDuplicates(rows);
    expect(res.groups).toHaveLength(1);
    expect(res.groups[0].members).toHaveLength(3);
  });

  test('findNearDuplicateGroupsDetailed reports stats; the legacy shape is unchanged', () => {
    const base = PARA + PARA;
    const twin = base.slice(0, 300) + 'wd' + base.slice(302);
    const rows = [
      { concept_id: 'n1', body_len: base.length, body_head: base },
      { concept_id: 'n2', body_len: twin.length, body_head: twin }
    ];
    const detailed = findNearDuplicateGroupsDetailed(rows);
    expect(detailed.groups).toEqual([['n1', 'n2']]);
    expect(detailed.complete).toBe(true);
    expect(detailed.comparisons).toBeGreaterThan(0);
    // the existing validation caller keeps its shape
    expect(findNearDuplicateGroups(rows)).toEqual([['n1', 'n2']]);
  });
});

describe('pruneDuplicates (#2232 — the cascade, one audit row per group)', () => {
  const { deleteConcept } = require('../src/host/composition').ingestService;
  const { writeAudit } = require('../src/host/composition').auditService;

  test('prunes exactly the selection with the single-concept cascade, keeper untouched', async () => {
    const res = await service.pruneDuplicates('repo-1', {
      group: ['keeper', 'dup1', 'dup2'],
      keeper: 'keeper',
      prune: ['dup1', 'dup2'],
      actor: { sub: 'u1', name: 'U' }
    });
    expect(res.ok).toBe(true);
    expect(deleteConcept).toHaveBeenCalledTimes(2);
    expect(deleteConcept).toHaveBeenCalledWith('repo-1', 'dup1', { actor: { sub: 'u1', name: 'U' } });
    expect(deleteConcept).toHaveBeenCalledWith('repo-1', 'dup2', { actor: { sub: 'u1', name: 'U' } });
    expect(res.totals).toMatchObject({ chunks: 4 });
  });

  test('one audit row per GROUP naming members, keeper and who', async () => {
    await service.pruneDuplicates('repo-1', {
      group: ['keeper', 'dup1'],
      keeper: 'keeper',
      prune: ['dup1'],
      actor: { sub: 'u1', name: 'U' }
    });
    expect(writeAudit).toHaveBeenCalledTimes(1);
    expect(writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'concept.dedup_prune',
        repo_id: 'repo-1',
        concept_id: 'keeper',
        details: expect.objectContaining({
          group_members: ['keeper', 'dup1'],
          keeper: 'keeper',
          pruned: ['dup1']
        })
      })
    );
  });

  test('a prunee that vanished mid-flow is REPORTED, not fatal', async () => {
    deleteConcept.mockResolvedValueOnce(null); // 404 at the cascade
    const res = await service.pruneDuplicates('repo-1', {
      group: ['keeper', 'gone'],
      keeper: 'keeper',
      prune: ['gone'],
      actor: {}
    });
    expect(res.ok).toBe(true);
    expect(res.results[0]).toMatchObject({ concept_id: 'gone', ok: false, reason: 'CONCEPT_NOT_FOUND' });
  });

  test('validation: prunee outside the group, keeper inside prune, empty prune — all refused', async () => {
    await expect(
      service.pruneDuplicates('repo-1', { group: ['k', 'd'], keeper: 'k', prune: ['outsider'], actor: {} })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(
      service.pruneDuplicates('repo-1', { group: ['k', 'd'], keeper: 'k', prune: ['k'], actor: {} })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(
      service.pruneDuplicates('repo-1', { group: ['k', 'd'], keeper: 'k', prune: [], actor: {} })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(deleteConcept).not.toHaveBeenCalled();
  });
});

describe('runAnalysis — the job carries the analysis result (live finding 2026-12-02)', () => {
  // The wrap of the analysis in withSpan went out WITHOUT an await: the
  // envelope then read .groups off a PROMISE, the done-log threw
  // "Cannot read properties of undefined (reading 'length')", and EVERY
  // uncached analysis died — on every repository (found live on the step-7
  // bulk-dedup card). groupDuplicates itself always passed; the job flow
  // around it had no test at all. This is that regression test: through
  // startAnalysis, against the mocked db, the terminal job must be done
  // WITH a populated result envelope.
  test('a completed analysis job is done with a populated result envelope', async () => {
    const { getConnection } = require('../shared-lib/db-connection-service');
    const q = jest.fn();
    getConnection.mockResolvedValue({ query: q });
    // first query = the repo version stamp; the rest = paged row loads
    // (a page shorter than PAGE 400 ends the load loop)
    q.mockImplementation(async (query) => {
      if (query.startsWith('LET n')) {
        return { all: async () => [{ count: 2, stamp: '2026-11-01T00:00:00.000Z' }] };
      }
      return { all: async () => [row('a', PARA), row('b', PARA)] };
    });

    const job = service.startAnalysis('repo-live');
    let snap = service.getAnalysisJob(job.job_id);
    for (let i = 0; i < 100 && snap && snap.status === 'running'; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
      snap = service.getAnalysisJob(job.job_id);
    }

    expect(snap).not.toBeNull();
    expect(snap.status).toBe('done');
    expect(snap.error).toBeUndefined();
    expect(Array.isArray(snap.result.groups)).toBe(true);
    expect(snap.result.groups).toHaveLength(1);
    expect(snap.result.groups[0].members.map((m) => m.concept_id).sort()).toEqual(['a', 'b']);
    expect(snap.result.near_dup_complete).toBe(true);
    expect(snap.result.concept_count).toBe(2);
  });
});
