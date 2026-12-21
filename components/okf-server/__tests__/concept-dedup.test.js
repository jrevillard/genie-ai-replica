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

const { returnMembers } = require('./helpers/return-members');
const { cursorBindOf } = require('./helpers/cursor-bind');
const service = require('../src/host/composition').dedupService;
const { findNearDuplicateGroups, findNearDuplicateGroupsDetailed } =
  require('../src/host/composition').validationService;

beforeEach(() => {
  jest.clearAllMocks();
});

describe('groupDuplicates (#2232 — detect before publish)', () => {
  test('groups exact-hash duplicates completely, whatever the slug', async () => {
    const rows = [
      row('a', PARA + '  '), // trailing whitespace normalizes away
      row('b', PARA),
      row('c', PARA + 'Distinct appendix content for the third concept only.')
    ];
    const res = await service.groupDuplicates(rows);
    expect(res.groups).toHaveLength(1);
    expect(res.groups[0].members.map((m) => m.concept_id).sort()).toEqual(['a', 'b']);
    expect(res.groups[0].signal).toBe('exact');
    expect(res.near_dup_complete).toBe(true);
  });

  test('keeper: most in-bound links wins, then longest body, then earliest updated_at', async () => {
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
    const res = await service.groupDuplicates(rows);
    const g1 = res.groups.find((g) => g.members.some((m) => m.concept_id === 'keeper'));
    expect(g1.keeper).toBe('keeper');
    const g2 = res.groups.find((g) => g.members.some((m) => m.concept_id === 'q'));
    expect(g2.keeper).toBe('q');
  });

  test('groups NEAR duplicates (same machinery as validation) with signal near', async () => {
    const near = PARA + PARA; // ~700 chars
    const twin = near.slice(0, 300) + 'wd' + near.slice(302); // two chars differ mid-text
    const rows = [row('n1', near), row('n2', twin), row('far', PARA + ' totally different closing remark.')];
    const res = await service.groupDuplicates(rows);
    expect(res.groups).toHaveLength(1);
    expect(res.groups[0].signal).toBe('near');
    expect(res.near_dup_complete).toBe(true);
  });

  test('a hit comparison cap reports near_dup_complete false and names the cap', async () => {
    // Five mutually-similar long bodies vs a tiny cap: the scan must stop and
    // SAY so — never a silent partial result.
    const base = PARA + PARA;
    const rows = [1, 2, 3, 4, 5].map((i) =>
      row('r' + i, i === 1 ? base : base.slice(0, 300) + 'w'.repeat(i) + base.slice(302))
    );
    const res = await service.groupDuplicates(rows, { nearCap: 2 });
    expect(res.near_dup_complete).toBe(false);
    expect(res.cap).toBe(2);
  });

  test('a near group spanning two exact groups merges into one', async () => {
    // a+b share a hash; b+c are near-identical; the union is ONE group of 3.
    const near = PARA + PARA;
    const twin = near.slice(0, 300) + 'wd' + near.slice(302);
    const rows = [row('a', near), row('b', near), row('c', twin)];
    const res = await service.groupDuplicates(rows);
    expect(res.groups).toHaveLength(1);
    expect(res.groups[0].members).toHaveLength(3);
  });

  test('findNearDuplicateGroupsDetailed reports stats; the legacy shape is unchanged', async () => {
    const base = PARA + PARA;
    const twin = base.slice(0, 300) + 'wd' + base.slice(302);
    const rows = [
      { concept_id: 'n1', body_len: base.length, body_head: base },
      { concept_id: 'n2', body_len: twin.length, body_head: twin }
    ];
    const detailed = await findNearDuplicateGroupsDetailed(rows);
    expect(detailed.groups).toEqual([['n1', 'n2']]);
    expect(detailed.complete).toBe(true);
    expect(detailed.comparisons).toBeGreaterThan(0);
    // the existing validation caller keeps its shape
    expect(await findNearDuplicateGroups(rows)).toEqual([['n1', 'n2']]);
  });

  test('a corpus with duplicate concept_ids is REFUSED, never grouped (#2805)', async () => {
    // Two meta rows sharing one id (a corrupt corpus: the unique index on
    // (repo_id, concept_id) prevents it in normal operation) used to
    // collapse into ONE id-keyed group: a group mixing two DIFFERENT bodies
    // carried the 'exact' signal, and the bulk-prune offer it fed counts a
    // group's members as prunable duplicates of the keeper.
    const rows = [row('dup', PARA + 'alpha body.'), row('dup', PARA + 'beta body.'), row('solo', PARA + 'alpha body.')];
    await expect(service.groupDuplicates(rows)).rejects.toMatchObject({
      code: 'DEDUP_DUPLICATE_IDS'
    });
    // The refusal names what it refused, so the operator can repair the
    // corpus.
    await expect(service.groupDuplicates(rows)).rejects.toThrow(/'dup'/);
  });

  test('the refusal caps the id enumeration (a corrupt corpus can carry thousands)', async () => {
    const rows = [];
    for (let i = 0; i < 12; i += 1) {
      rows.push(row(`dup-${String(i).padStart(2, '0')}`, PARA + `body ${i}a.`));
      rows.push(row(`dup-${String(i).padStart(2, '0')}`, PARA + `body ${i}b.`));
    }
    let caught = null;
    try {
      await service.groupDuplicates(rows);
    } catch (e) {
      caught = e;
    }
    expect(caught.code).toBe('DEDUP_DUPLICATE_IDS');
    // The first ids name the corruption; the tail is counted, not spelled —
    // the message lands in the job doc and every poll response.
    expect(caught.message).toContain('dup-00');
    expect(caught.message).toContain('more');
    expect(caught.message).not.toContain('dup-11');
    expect(caught.message.length).toBeLessThan(500);
  });

  test('the named slice is bounded in LENGTH, not only in count', async () => {
    // A corrupt corpus can carry pathologically LONG ids too: the count cap
    // alone does not bound the message.
    const rows = [];
    for (let i = 0; i < 3; i += 1) {
      const longId = `very-long-corrupt-id-${'x'.repeat(200)}-${i}`;
      rows.push(row(longId, PARA + `body ${i}a.`), row(longId, PARA + `body ${i}b.`));
    }
    let caught = null;
    try {
      await service.groupDuplicates(rows);
    } catch (e) {
      caught = e;
    }
    expect(caught.code).toBe('DEDUP_DUPLICATE_IDS');
    expect(caught.message.length).toBeLessThan(500);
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
      // #2694: the completeness conjunct's eligible-id read (after the walk).
      if (String(query).includes('eligible_id')) {
        return { all: async () => [{ eligible_id: 'a' }, { eligible_id: 'b' }] };
      }
      return { all: async () => [row('a', PARA), row('b', PARA)] };
    });

    const job = service.startAnalysis('repo-live');
    let snap = await service.getAnalysisJob(job.job_id);
    for (let i = 0; i < 100 && snap && snap.status === 'running'; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
      snap = await service.getAnalysisJob(job.job_id);
    }

    expect(snap).not.toBeNull();
    expect(snap.status).toBe('done');
    expect(snap.error).toBeUndefined();
    expect(Array.isArray(snap.result.groups)).toBe(true);
    expect(snap.result.groups).toHaveLength(1);
    expect(snap.result.groups[0].members.map((m) => m.concept_id).sort()).toEqual(['a', 'b']);
    expect(snap.result.near_dup_complete).toBe(true);
    expect(snap.result.concept_count).toBe(2);
    // #2694: the walk covered both rows the eligible-id read names.
    expect(snap.result.load_complete).toBe(true);
    expect(snap.result.load_partial_reason).toBeNull();
  });

  test('#2694 — a corpus the walk could not cover is reported partial, with its reason', async () => {
    // A meta row whose concept_id is MISSING is eligible but unreadable by
    // the keyset (NULL never satisfies `concept_id > @last`): the eligible-id
    // read sees it, the walk cannot. concept_count alone would render the
    // group set as whole-corpus; the envelope must say it is not.
    const { getConnection } = require('../shared-lib/db-connection-service');
    const q = jest.fn(async (query) => {
      if (String(query).startsWith('LET n')) {
        return { all: async () => [{ count: 3, stamp: '2026-11-01T00:00:00.000Z' }] };
      }
      if (String(query).includes('eligible_id')) {
        return { all: async () => [{ eligible_id: 'a' }, { eligible_id: 'b' }, { eligible_id: null }] };
      }
      return { all: async () => [row('a', PARA), row('b', PARA)] };
    });
    getConnection.mockResolvedValue({ query: q });

    const job = service.startAnalysis('repo-partial');
    let snap = await service.getAnalysisJob(job.job_id);
    for (let i = 0; i < 100 && snap && snap.status === 'running'; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
      snap = await service.getAnalysisJob(job.job_id);
    }
    expect(snap.status).toBe('done');
    expect(snap.result.concept_count).toBe(2);
    expect(snap.result.load_complete).toBe(false);
    expect(snap.result.load_partial_reason).toBe('rows_missing');
  });
});

describe('groupDuplicates hashes each body ONCE (#2699)', () => {
  test('one normalization per row, whatever the number of passes over it', async () => {
    // The exact pass and the group signal both need the row's body hash. The
    // defect was a second full hash (and a second pair of normalized body
    // copies) in the grouping loop. Count the normalizations: they are the
    // expensive part, and one per row is the floor the two passes share.
    const spy = jest.spyOn(String.prototype, 'toLowerCase');
    try {
      // Bodies deliberately BELOW the near scan's floor (DUP_MIN_BODY 400):
      // the near pass then skips shingling, so the only normalizations counted
      // are the exact pass's. A body long enough to shingle would add its own
      // calls and the count below would stop measuring the hash passes.
      const rows = [row('a', 'short body one'), row('b', 'short body one'), row('c', 'short body two')];
      spy.mockClear();
      await service.groupDuplicates(rows);
      // 3 rows, one normalizeBody each. A second hash pass would make it 6.
      expect(spy).toHaveBeenCalledTimes(3);
    } finally {
      spy.mockRestore();
    }
  });

  // (The former 'two rows sharing one concept_id keep their OWN hashes'
  // test asserted the MIXED grouping a duplicate-id corpus produced —
  // both dup rows AND solo under one root. #2805 refuses such a corpus
  // before any grouping: no grouping of it is sound, and the refusal test
  // above carries the corpus shape.)
});

describe('the overlapped eligible-id read never becomes an unhandled rejection', () => {
  test('a failing id read while the grouping runs is caught, not fatal', async () => {
    // #2694 overlaps the id read with the grouping. Without a pre-attached
    // catch, a rejection from the id read is unhandled whenever the grouping
    // finishes first (or rejects too) — and the okf-server has no
    // unhandledRejection handler, so the PROCESS would exit. This test fails
    // on that code (probed) and passes when the promise is marked handled.
    const { getConnection } = require('../shared-lib/db-connection-service');
    getConnection.mockResolvedValue({
      query: jest.fn(async (q) => {
        const t = String(q);
        if (t.includes('MAX(m.updated_at)')) return { all: async () => [{ n: 1, t: 'x' }] };
        if (t.includes('eligible_id')) throw new Error('db read failed');
        return { all: async () => [{ concept_id: 'a', body: 'x', title: 'a', links: [] }] };
      })
    });
    const unhandled = [];
    const onUnhandled = (e) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      const job = service.startAnalysis('repo-overlap');
      for (let i = 0; i < 100; i += 1) {
        const snap = await service.getAnalysisJob(job.job_id);
        if (snap && snap.status !== 'running') break;
        await new Promise((r) => setTimeout(r, 5));
      }
      // one macrotask turn for a stray rejection to surface
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(unhandled).toEqual([]);
  });
});

describe('the dedup load walks the concept_id keyset, not an offset (#2579)', () => {
  // The dedup panel and the validation report read the SAME collection with
  // the SAME filter. The validation loader paged the concept_id KEYSET; the
  // dedup loader paged OFFSET. An OFFSET page shifts when the corpus moves
  // under it (a concept written or removed mid-load shifts every page: a
  // row read twice, or missed), so the panel could propose or prune a group
  // built from a duplicated (or missing) concept. One pager, one guarantee.
  // The mock carries no AQL engine, so this is the query's SHAPE contract:
  // the next page must start after the last id of the previous one.
  test('the second page starts after the last id of the first', async () => {
    const { getConnection } = require('../shared-lib/db-connection-service');
    // the loader's own pages (the version stamp reads the same collection)
    const walkCalls = () =>
      calls.filter(
        (c) => c.text.includes('okf_concepts_meta') && !c.text.startsWith('LET n') && !c.text.includes('eligible_id')
      );
    const page1 = Array.from({ length: 400 }, (_, i) => ({
      concept_id: `c${String(i).padStart(4, '0')}`,
      title: 'T',
      links: [],
      body: 'x', // under the near-dup length floor: the scan skips the row
      updated_at: '2026-11-01T00:00:00.000Z'
    }));
    const page2 = [{ ...page1[0], concept_id: 'c0400' }];
    const calls = [];
    const q = jest.fn(async (query, binds) => {
      calls.push({ text: String(query), binds });
      if (String(query).startsWith('LET n')) {
        return { all: async () => [{ count: 401, stamp: '2026-11-01T00:00:00.000Z' }] };
      }
      // #2694: the completeness conjunct's eligible-id read runs AFTER the
      // walk; it answers the ids the two pages carried.
      if (String(query).includes('eligible_id')) {
        return { all: async () => [...page1, ...page2].map((r) => ({ eligible_id: r.concept_id })) };
      }
      // the loader's own pages (the version stamp reads the same collection)
      return { all: async () => (walkCalls().length === 1 ? page1 : page2) };
    });
    getConnection.mockResolvedValue({ query: q });

    const job = service.startAnalysis('repo-keyset');
    let snap = await service.getAnalysisJob(job.job_id);
    for (let i = 0; i < 100 && snap && snap.status === 'running'; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
      snap = await service.getAnalysisJob(job.job_id);
    }
    expect(snap.status).toBe('done');

    const pages = walkCalls();
    expect(pages.length).toBe(2);
    // the guarantee: the next page starts AFTER the last id of the previous
    // one — the predicate, the cursor it carries, and the ABSENCE of an
    // offset bind (the shape an OFFSET pager would carry). The cursor's BIND
    // NAME is read from the query, so the assertion survives a rename of it.
    const cursorBind = cursorBindOf(pages[1].text);
    expect(cursorBind).not.toBeNull();
    expect(pages[1].text).not.toContain('@offset');
    expect(pages[1].binds[cursorBind]).toBe('c0399'); // the last id of page 1
    expect(Object.keys(pages[1].binds).sort()).toEqual(['page', 'r', cursorBind].sort());
    // the columns the dedup scan needs: the FULL body (the validation report
    // reads a 24k head), the links, the title the panel renders, and the
    // stamp. The EXPRESSION matters as much as the name: `body: m.body` is
    // the whole body, and a head would silently change the panel's groups.
    expect(returnMembers(pages[0].text).sort()).toEqual(['body', 'concept_id', 'links', 'title', 'updated_at']);
    expect(pages[0].text).toContain('body: m.body');
    expect(pages[0].text).not.toContain('SUBSTRING');
    expect(snap.result.concept_count).toBe(401);
  });
});
