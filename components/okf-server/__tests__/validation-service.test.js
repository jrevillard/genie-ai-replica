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
  // The real ELIGIBLE_ROW text, read from its leaf module (never re-spelled
  // here): the shared pager composes the filter from it, and a mock without
  // it would build queries reading `FILTER undefined` while every shape
  // assertion stayed green over a dead query.
  ELIGIBLE_ROW: require('../src/host/http/lib/eligible-row').ELIGIBLE_ROW,
  listEligibleIds: jest.fn(async () => []),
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

const { returnMembers } = require('./helpers/return-members');
const db = require('../shared-lib/db-connection-service').__mockDb;
const conceptMeta = require('../services/concept-meta-service');
const ingestService = require('../services/ingest-service');
const validationService = require('../src/host/composition').validationService;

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
 * concept repository emitted tens of thousands of IDENTICAL warn lines (the
 * comparison-cap warning fired once per candidate row, on every scan) and
 * the event loop was saturated by the storm — the gateway answered 502
 * while the validation ran. Three contracts:
 *   - the cap warn fires ONCE per scan, not once per row;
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

  // One clock-stubbed scan: the yields are counted off the setImmediate spy,
  // so the assertions hold on any machine speed (no wall-clock timing). The
  // budget reads the MONOTONIC clock (process.hrtime.bigint), so that is
  // what the stub drives.
  const scanWithClock = async (rows, opts, hrFn) => {
    const hrSpy = jest.spyOn(process.hrtime, 'bigint').mockImplementation(hrFn);
    const spy = jest.spyOn(global, 'setImmediate');
    try {
      spy.mockClear();
      const res = await validationService.findNearDuplicateGroupsDetailed(rows, opts);
      return { res, yields: spy.mock.calls.length };
    } finally {
      spy.mockRestore();
      hrSpy.mockRestore();
    }
  };

  const capWarns = () => logger.warn.mock.calls.filter((c) => String(c[0]).includes('comparison cap'));

  // One capped scan feeds both warn-shape tests: 21,945 pairs > the cap,
  // 20,000 comparisons — the scan takes a real fraction of a second, so it
  // runs once here instead of once per assertion.
  let cappedReport;
  let cappedWarnList;
  let cappedWarn;
  beforeAll(async () => {
    cappedReport = await validationService.computeReport(sameLengthRows(210));
    // captured BEFORE the per-test mockClear — the calls list is cleared by
    // beforeEach, the captured arrays are not.
    cappedWarnList = capWarns();
    cappedWarn = cappedWarnList.find(([, d]) => d && d.comparisons === 20000);
  });

  beforeEach(() => {
    logger.warn.mockClear();
  });

  test('a capped scan logs ONE warn line — not one per comparison', () => {
    // C(210, 2) = 21,945 pairs > the 20,000 cap: the scan trips it.
    expect(cappedReport.near_dup_complete).toBe(false);
    expect(cappedWarnList).toHaveLength(1);
    expect(cappedWarn[1]).toMatchObject({ comparisons: 20000, cap: 20000 });
  });

  test('the one warn line names the corpus and the pairs it skipped', () => {
    expect(cappedWarnList).toHaveLength(1);
    const details = cappedWarn[1];
    expect(details.rows).toBe(210);
    // The CANDIDATES are the rows that passed the length floor — not the
    // concepts the scan covered: on a capped scan the tail of the list
    // never entered a comparison at all (that is what skipped_pairs
    // measures).
    expect(details.candidates_eligible).toBe(210);
    expect(details.min_body).toBe(400);
    // 21,945 pairs in total, 20,000 compared — the rest were skipped.
    expect(details.skipped_pairs).toBe(1945);
  });

  test('a scan that fits under the cap says it is complete', async () => {
    const report = await validationService.computeReport(sameLengthRows(10));

    expect(report.near_dup_complete).toBe(true);
    expect(capWarns()).toHaveLength(0);
  });

  test('a big scan yields — a queued timer fires while it runs', async () => {
    // The 502 behind the gateway was the scan holding the event loop. The
    // timer below can only fire while the scan is running if the scan
    // yields. The clock is stubbed to advance 100 ms per read, so the
    // budget expires on every clock read whatever the machine's speed —
    // the yields are guaranteed, the timer is not racing the scan.
    let ticked = false;
    setTimeout(() => {
      ticked = true;
    }, 0);
    let reads = 0;
    const { res } = await scanWithClock(sameLengthRows(120), {}, () => {
      reads += 1;
      return BigInt(reads * 100_000_000); // +100 ms per read
    });

    expect(res.comparisons).toBeGreaterThan(1000); // C(120, 2) = 7,140 pairs
    expect(ticked).toBe(true);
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
    let reads = 0;
    const { res, yields } = await scanWithClock(spacedRows(10), {}, () => {
      reads += 1;
      return BigInt(reads * 100_000_000); // +100 ms per read
    });

    expect(res.comparisons).toBe(0); // the spacing took the comparisons out
    // 1 clock read before the loop + 1 per row = 11 reads; every one
    // after the first expires the budget.
    expect(yields).toBeGreaterThanOrEqual(9);
  });

  test('the comparison phase yields on its time budget', async () => {
    // The time budget is the branch that bounds the stall when one
    // comparison costs milliseconds. The clock is stubbed: the construction
    // reads (the init + one per row) all return the same instant, then
    // every later read jumps 1000 ms forward. 25 same-length rows compare
    // C(25,2) = 300 pairs, and the comparison loop reads the clock every 50
    // comparisons, so the ONLY yields possible here come from the time
    // branch: 6 of them. Removing the time branch turns this red.
    let reads = 0;
    const { res, yields } = await scanWithClock(sameLengthRows(25), {}, () => {
      reads += 1;
      return reads <= 26 ? 0n : BigInt((reads - 26) * 1_000_000_000);
    });

    expect(res.comparisons).toBe(300);
    expect(yields).toBeGreaterThanOrEqual(6);
  });

  test('the yield budget does not depend on the wall clock', async () => {
    // The wall clock can step backwards (NTP) or stand still (a frozen
    // host): a budget read from it would either never expire again or
    // expire on every read — and a scan that stops yielding holds the event
    // loop for its whole run, the exact 502 this MR fixes. The budget reads
    // a monotonic clock, so a FROZEN wall clock does not silence it: the
    // scan below runs UNDER the freeze, and the yields it produces come
    // from the monotonic stub alone.
    const frozen = Date.now();
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => frozen);
    const prev = db.query.getMockImplementation();
    try {
      // A scan that THROWS must not leave the wall clock frozen for the
      // rest of the file (the okf-server jest config restores nothing):
      // the restore lives in the finally below, and it must run even when
      // the scan fails. The rejection is asserted OUTSIDE that inner
      // finally — an assertion inside it swallows the rejection and the
      // finally never runs on the failure path.
      await expect(
        (async () => {
          try {
            db.query.mockImplementation(async () => {
              throw new Error('the database is down');
            });
            await validationService.getValidationReport('repo-1');
          } finally {
            db.query.mockImplementation(prev);
          }
        })()
      ).rejects.toThrow('the database is down');

      // The scan runs UNDER the freeze: a budget read from the wall clock
      // would never expire here and the scan would stop yielding.
      let reads = 0;
      const { yields } = await scanWithClock(sameLengthRows(120), {}, () => {
        reads += 1;
        return BigInt(reads * 100_000_000); // +100 ms per read
      });
      expect(yields).toBeGreaterThan(0);
    } finally {
      db.query.mockImplementation(prev);
      nowSpy.mockRestore();
    }
    expect(Date.now()).not.toBe(frozen); // the freeze is gone
  });

  test('the paged load walks the concept_id keyset, not an offset', async () => {
    // The load is PAGED (a 10k-concept corpus is ~240 MB of JSON). The pages
    // walk the concept_id KEYSET: an OFFSET page shifts when the corpus
    // moves under it (a row read twice, or missed), a keyset page does not.
    // The mock carries no AQL engine, so this is the query's SHAPE
    // contract: the next page must start after the last id of the previous
    // one.
    const page1 = Array.from({ length: 400 }, (_, i) => ({
      concept_id: `c${String(i).padStart(4, '0')}`,
      title: 'T',
      is_index: false,
      links: [],
      issues: [],
      sources: null,
      body_head: 'x',
      body_len: 10 // under the near-dup length floor: the scan skips the row
    }));
    const page2 = [{ ...page1[0], concept_id: 'c0400' }];
    const calls = [];
    const prev = db.query.getMockImplementation();
    db.query.mockImplementation(async (text, binds) => {
      calls.push({ text: String(text), binds });
      if (String(text).includes('eligible_id')) {
        // the repository's ids, as the eligible-id query returns them
        return { all: async () => [...page1, ...page2].map((r) => ({ eligible_id: r.concept_id })) };
      }
      const pages = calls.filter((c) => !c.text.includes('eligible_id'));
      return { all: async () => (pages.length === 1 ? page1 : page2) };
    });
    try {
      const report = await validationService.getValidationReport('repo-1');

      const pages = calls.filter((c) => !c.text.includes('eligible_id'));
      expect(pages.length).toBe(2);
      expect(pages[1].text).toContain('m.concept_id > @last');
      expect(pages[1].text).not.toContain('@offset');
      expect(pages[1].binds.last).toBe('c0399'); // the last id of page 1
      // The healthy path: the corpus was covered whole.
      expect(report.load_complete).toBe(true);
      expect(report.load_partial_reason).toBeNull();
      expect(report.rows_loaded).toBe(401);
      expect(report.rows_eligible).toBe(401);
      expect(report.rows_missed).toBe(0);
    } finally {
      db.query.mockImplementation(prev);
    }
  });

  test('the validation load projects its OWN columns — the 24k head and the length', async () => {
    // #2579 — the load now walks the shared pager, which builds the RETURN
    // clause from the columns the caller names. The caller names them: drop
    // one and the report loses it (the dedup scan reads the FULL body; this
    // one reads a 24k head). The mock has no AQL engine, so the projection
    // is pinned as the query's SHAPE.
    const calls = [];
    const prev = db.query.getMockImplementation();
    db.query.mockImplementation(async (text, binds) => {
      calls.push({ text: String(text), binds });
      if (String(text).includes('eligible_id')) {
        return { all: async () => [{ eligible_id: 'c1' }] };
      }
      return {
        all: async () => [
          {
            concept_id: 'c1',
            title: 'T',
            is_index: false,
            links: [],
            issues: [],
            sources: null,
            body_head: 'x',
            body_len: 10
          }
        ]
      };
    });
    try {
      await validationService.getValidationReport('repo-1');

      const load = calls.find((c) => c.text.includes('okf_concepts_meta') && !c.text.includes('eligible_id'));
      expect(returnMembers(load.text).sort()).toEqual([
        'body_head',
        'body_len',
        'concept_id',
        'is_index',
        'issues',
        'links',
        'sources',
        'title'
      ]);
      expect(load.text).toContain('body_head: SUBSTRING(m.body, 0, 24000)');
      expect(load.text).toContain('body_len: LENGTH(m.body)');
    } finally {
      db.query.mockImplementation(prev);
    }
  });

  test('the walk does not stop on a JavaScript idea of the order', async () => {
    // The database orders strings with ICU collation; JavaScript compares
    // code units. The two disagree on case ('B' is 0x42, 'a' is 0x61), so a
    // walk that checks the cursor with JavaScript stops on a HEALTHY
    // corpus — it truncated two thirds of a repository while the report
    // still claimed completeness. The ordering is the engine's alone: the
    // pages below arrive in the database's order ('a…' then 'B…') and the
    // walk must read all of them.
    const page = (prefix, from, to) =>
      Array.from({ length: to - from }, (_, i) => ({
        concept_id: `${prefix}${String(from + i).padStart(4, '0')}`,
        title: 'T',
        is_index: false,
        links: [],
        issues: [],
        sources: null,
        body_head: 'x',
        body_len: 10
      }));
    const pages = [page('a', 0, 400), page('B', 400, 800), page('C', 800, 801)];
    let served = 0;
    const prev = db.query.getMockImplementation();
    db.query.mockImplementation(async (text) => {
      if (String(text).includes('eligible_id')) {
        return { all: async () => pages.flat().map((r) => ({ eligible_id: r.concept_id })) };
      }
      const index = served;
      served += 1;
      return { all: async () => pages[index] };
    });
    try {
      const report = await validationService.getValidationReport('repo-1');

      expect(report.rows_loaded).toBe(801);
      expect(report.rows_eligible).toBe(801);
      expect(report.load_complete).toBe(true);
    } finally {
      db.query.mockImplementation(prev);
    }
  });

  test('a corpus the load could NOT cover is reported as partial', async () => {
    // The corpus moves under the walk (an import writes while the report
    // loads), or a row the walk cannot read (its concept_id is missing, so
    // the keyset never reaches it). Either way the report covers LESS than
    // the repository — the payload must say so (load_complete: false)
    // instead of passing a partial corpus off as the whole one.
    const prev = db.query.getMockImplementation();
    db.query.mockImplementation(async (text) => {
      if (String(text).includes('eligible_id')) {
        return { all: async () => [{ eligible_id: 'c1' }, { eligible_id: 'c2' }] };
      }
      return {
        all: async () => [
          {
            concept_id: 'c1',
            title: 'T',
            is_index: false,
            links: [],
            issues: [],
            sources: null,
            body_head: 'x',
            body_len: 10
          }
        ]
      };
    });
    try {
      const report = await validationService.getValidationReport('repo-1');

      expect(report.load_complete).toBe(false);
      expect(report.load_partial_reason).toBe('rows_missing');
      expect(report.rows_loaded).toBe(1);
      expect(report.rows_eligible).toBe(2);
      expect(report.rows_missed).toBe(1);
      const { logger } = require('../shared-lib/logger');
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('the report did not cover every row of the repository'),
        expect.objectContaining({ repo_id: 'repo-1', loaded: 1, eligible: 2, missed: 1 })
      );
    } finally {
      db.query.mockImplementation(prev);
    }
  });

  test('a row REMOVED while the report loads cannot hide a row the walk missed', async () => {
    // The completeness check compares IDENTITIES, not counts. Two counts
    // cancel out when a row leaves the repository while the walk runs and
    // another row the walk never read stays behind: the walk read 2 rows,
    // the repository holds 2 rows, and the report called a corpus it had
    // MISSED a row "complete". The ids cannot cancel — the row the walk
    // never read is still there, and the report says so.
    const prev = db.query.getMockImplementation();
    db.query.mockImplementation(async (text) => {
      if (String(text).includes('eligible_id')) {
        // R2 (read by the walk) + R3, whose concept_id is missing: R1 was
        // removed while the walk ran, and R3 is a row the walk can never
        // read. Counts: 2 read, 2 held — equal, and wrong.
        return { all: async () => [{ eligible_id: 'r2' }, { eligible_id: null }] };
      }
      return {
        all: async () => [
          {
            concept_id: 'r1',
            title: 'T',
            is_index: false,
            links: [],
            issues: [],
            sources: null,
            body_head: 'x',
            body_len: 10
          },
          {
            concept_id: 'r2',
            title: 'T',
            is_index: false,
            links: [],
            issues: [],
            sources: null,
            body_head: 'x',
            body_len: 10
          }
        ]
      };
    });
    try {
      const report = await validationService.getValidationReport('repo-1');

      expect(report.rows_loaded).toBe(2);
      expect(report.rows_eligible).toBe(2);
      expect(report.rows_missed).toBe(1); // R3 — the counts alone cannot see it
      expect(report.load_complete).toBe(false);
      expect(report.load_partial_reason).toBe('rows_missing');
    } finally {
      db.query.mockImplementation(prev);
    }
  });

  test('two eligible rows sharing ONE concept id, split across a page boundary, leave the report partial', async () => {
    // The unique index on (repo_id, concept_id) is the guard — it is
    // provisioned by the deployment's migrate tier and demanded at boot,
    // so a running server holds it and only a row that PREDATES it can be
    // a duplicate. The walk's keyset is STRICT
    // (`concept_id > @last`), so when the pair STRADDLES a page boundary
    // the copy that would fall on the next page is dropped — the row is
    // missed, while the shared id is in readIds either way, so the identity
    // comparison sees nothing. The count conjunct is what catches it. (Both
    // copies inside ONE page are both read — the companion test below.)
    //
    // The mock below is FAITHFUL: it applies the engine's own predicate
    // (`concept_id > @last`) to a corpus of 401 rows whose last two share
    // the id 'c0399', so the walk reads 400 rows and the STRICT comparison
    // drops the copy that would have fallen on the next page. A mock that
    // simply returned fewer rows would prove the count conjunct alone.
    const row = (concept_id) => ({
      concept_id,
      title: 'T',
      is_index: false,
      links: [],
      issues: [],
      sources: null,
      body_head: 'x',
      body_len: 10
    });
    const ids = Array.from({ length: 400 }, (_, i) => `c${String(i).padStart(4, '0')}`);
    const corpus = [...ids.map(row), row('c0399')]; // 401 rows, the last two share an id
    const prev = db.query.getMockImplementation();
    db.query.mockImplementation(async (text, binds) => {
      if (String(text).includes('eligible_id')) {
        return { all: async () => corpus.map((r) => ({ eligible_id: r.concept_id })) };
      }
      // the engine's page: the strict predicate, then the page size
      const page = corpus.filter((r) => r.concept_id > binds.last).slice(0, 400);
      return { all: async () => page };
    });
    try {
      const report = await validationService.getValidationReport('repo-1');

      expect(report.rows_loaded).toBe(400);
      expect(report.rows_eligible).toBe(401);
      expect(report.load_complete).toBe(false);
      // Every id WAS read — the gap is in rows, not in ids, and the reason
      // must say so: a consumer reading 'rows_missing' would hunt for an id
      // the walk skipped, and there is none.
      expect(report.rows_missed).toBe(0);
      expect(report.load_partial_reason).toBe('duplicate_ids');
    } finally {
      db.query.mockImplementation(prev);
    }
  });

  test('two eligible rows sharing one concept id IN THE SAME PAGE are both read', async () => {
    // The other half of the mechanism: the strict keyset only drops the
    // second copy when the pair straddles a page boundary. Both copies
    // inside one page are both read, so the report covers every row and
    // 'complete' is the honest verdict — a false 'partial' here would
    // make every report on such a repository read as broken.
    const prev = db.query.getMockImplementation();
    db.query.mockImplementation(async (text) => {
      if (String(text).includes('eligible_id')) {
        return { all: async () => [{ eligible_id: 'c1' }, { eligible_id: 'c1' }] };
      }
      const row = {
        concept_id: 'c1',
        title: 'T',
        is_index: false,
        links: [],
        issues: [],
        sources: null,
        body_head: 'x',
        body_len: 10
      };
      return { all: async () => [row, { ...row }] };
    });
    try {
      const report = await validationService.getValidationReport('repo-1');

      expect(report.rows_loaded).toBe(2);
      expect(report.rows_eligible).toBe(2);
      expect(report.rows_missed).toBe(0);
      expect(report.load_complete).toBe(true);
      expect(report.load_partial_reason).toBeNull();
    } finally {
      db.query.mockImplementation(prev);
    }
  });

  test('the eligible-id read asks for an explicit batch size', async () => {
    // The id list is one document per eligible row — a 10k-concept
    // repository is 10k documents. The driver's default cursor batch is
    // 1000, so an unset batch size turns one transfer into ten round
    // trips. The read therefore asks for a deliberate size (the value is a
    // tuning knob: what the gate pins is that a size is asked for, not
    // which one).
    const prev = db.query.getMockImplementation();
    const options = [];
    db.query.mockImplementation(async (text, binds, opts) => {
      if (String(text).includes('eligible_id')) {
        options.push(opts);
        return { all: async () => [{ eligible_id: 'c1' }] };
      }
      return {
        all: async () => [
          {
            concept_id: 'c1',
            title: 'T',
            is_index: false,
            links: [],
            issues: [],
            sources: null,
            body_head: 'x',
            body_len: 10
          }
        ]
      };
    });
    try {
      await validationService.getValidationReport('repo-1');

      expect(options.length).toBe(1);
      expect(options[0]).toEqual(expect.objectContaining({ batchSize: expect.any(Number) }));
      expect(options[0].batchSize).toBeGreaterThan(0);
    } finally {
      db.query.mockImplementation(prev);
    }
  });

  test('the eligible ids are read AFTER the walk, so a row that appeared mid-report is caught', async () => {
    // The eligible-id list is a DETECTOR, not a snapshot: its job is to name
    // the rows the walk did not read exactly when it missed one. A row that
    // appears while the walk is past it is missed — the list asked AFTER the
    // walk sees it, the list asked BEFORE it does not. The walk below is
    // TWO pages long and the list answers with the late row only once the
    // LAST page has been served, so a list read mid-walk is caught too.
    const page = (prefix, from, to) =>
      Array.from({ length: to - from }, (_, i) => ({
        concept_id: `${prefix}${String(from + i).padStart(4, '0')}`,
        title: 'T',
        is_index: false,
        links: [],
        issues: [],
        sources: null,
        body_head: 'x',
        body_len: 10
      }));
    const pages = [page('c', 0, 400), page('c', 400, 401)];
    const read = pages.flat().map((r) => r.concept_id);
    let pagesServed = 0;
    const prev = db.query.getMockImplementation();
    db.query.mockImplementation(async (text) => {
      if (String(text).includes('eligible_id')) {
        // 'late' appeared while the walk was past its position — the walk
        // never reads it, and only a list read after the walk can see it.
        const ids = pagesServed >= pages.length ? [...read, 'late'] : read;
        return { all: async () => ids.map((id) => ({ eligible_id: id })) };
      }
      pagesServed += 1;
      return { all: async () => pages[pagesServed - 1] };
    });
    try {
      const report = await validationService.getValidationReport('repo-1');

      expect(report.rows_loaded).toBe(401);
      expect(report.rows_eligible).toBe(402); // the list ran after the walk
      expect(report.rows_missed).toBe(1);
      expect(report.load_complete).toBe(false);
    } finally {
      db.query.mockImplementation(prev);
    }
  });

  test('a report that covers MORE than the repository is stale, not partial', async () => {
    // A row deleted after the walk read it leaves the report a superset of
    // the repository: the rows it holds are the ones that still exist. The
    // identity comparison keeps that verdict — the deleted row is not in
    // the repository's list, so nothing the report covers is missing.
    const prev = db.query.getMockImplementation();
    db.query.mockImplementation(async (text) => {
      if (String(text).includes('eligible_id')) {
        return { all: async () => [{ eligible_id: 'c1' }, { eligible_id: 'c2' }] };
      }
      return {
        all: async () => [
          {
            concept_id: 'c1',
            title: 'T',
            is_index: false,
            links: [],
            issues: [],
            sources: null,
            body_head: 'x',
            body_len: 10
          },
          {
            concept_id: 'c2',
            title: 'T',
            is_index: false,
            links: [],
            issues: [],
            sources: null,
            body_head: 'x',
            body_len: 10
          },
          {
            concept_id: 'c3',
            title: 'T',
            is_index: false,
            links: [],
            issues: [],
            sources: null,
            body_head: 'x',
            body_len: 10
          }
        ]
      };
    });
    try {
      const report = await validationService.getValidationReport('repo-1');

      expect(report.rows_loaded).toBe(3);
      expect(report.rows_eligible).toBe(2);
      expect(report.rows_missed).toBe(0);
      expect(report.load_complete).toBe(true);
      expect(report.load_partial_reason).toBeNull();
    } finally {
      db.query.mockImplementation(prev);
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

describe('#2695 — wireCitationHub reads through the pager', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db._reset();
    db.query.mockReset();
    db.query.mockImplementation(async () => ({ all: async () => [] }));
  });

  function pagedMock(pages) {
    const calls = [];
    db.query.mockImplementation(async (text, binds) => {
      calls.push({ text: String(text), binds });
      return { all: async () => pages[calls.length - 1] || [] };
    });
    return calls;
  }

  test('the hub wire is a bounded keyset walk, not one unbounded query', async () => {
    const page = (n) =>
      Array.from({ length: 400 }, (_, i) => ({
        concept_id: `c${String(n * 400 + i).padStart(4, '0')}`,
        title: 'T',
        is_index: false,
        links: [],
        sources: null,
        fm_links: []
      }));
    const calls = pagedMock([
      page(0),
      [{ concept_id: 'c0400', title: 'T', is_index: false, links: [], sources: null, fm_links: [] }],
      []
    ]);
    await validationService.wireCitationHub('repo-1', { hub_concept_id: 'sources', actor: { sub: 'steward' } });

    const walkPages = calls.filter((c) => c.text.includes('okf_concepts_meta'));
    expect(walkPages.length).toBeGreaterThanOrEqual(2); // the corpus was walked in pages
    expect(walkPages[1].text).toContain('m.concept_id > @last');
    expect(walkPages[1].text).not.toContain('@offset');
    // The eligibility filter is COMPOSED, not a literal here: an undefined
    // ELIGIBLE_ROW would render `FILTER undefined` and still satisfy every
    // shape assertion above (the mocks must carry the real text).
    for (const c of walkPages) {
      expect(c.text).toContain('m.repo_id == @r AND m.index_status != "rejected"');
      expect(c.text).not.toContain('undefined');
    }
  });

  test("the projection is the wire's own columns — the wire never reads bodies", () => {
    const calls = pagedMock([[]]);
    // one call is enough to pin the shape
    return validationService.wireCitationHub('repo-1', { hub_concept_id: 'sources', actor: {} }).then(() => {
      const walk = calls.find((c) => c.text.includes('okf_concepts_meta'));
      expect(returnMembers(walk.text).sort()).toEqual([
        'concept_id',
        'fm_links',
        'is_index',
        'links',
        'sources',
        'title'
      ]);
      expect(walk.text).not.toContain('m.body');
    });
  });
});

describe('#2694/#2695 — gradeLoad pins the load-verdict taxonomy', () => {
  // The ONE verdict both the validation report and the dedup analysis
  // publish. Each case is a distinct cause a consumer must be able to act on.
  const rows = (...ids) => ids.map((concept_id) => ({ concept_id }));
  const cases = [
    // [name, rows read, eligible ids, expected]
    [
      'complete: every id read, counts agree',
      rows('a', 'b'),
      ['a', 'b'],
      { load_complete: true, load_partial_reason: null, missed: 0 }
    ],
    [
      'rows_missing: an eligible id the walk never read',
      rows('a'),
      ['a', 'b'],
      { load_complete: false, load_partial_reason: 'rows_missing', missed: 1 }
    ],
    [
      'rows_missing: a NULL id is never in readIds',
      rows('a'),
      ['a', null],
      { load_complete: false, load_partial_reason: 'rows_missing', missed: 1 }
    ],
    [
      'duplicate_ids: every id read, fewer rows than eligible',
      rows('a'),
      ['a', 'a'],
      { load_complete: false, load_partial_reason: 'duplicate_ids', missed: 0 }
    ],
    [
      'the unread id WINS when both causes apply',
      rows('a'),
      ['a', 'a', 'b'],
      { load_complete: false, load_partial_reason: 'rows_missing', missed: 1 }
    ],
    [
      'a superset is graded complete (stale, not partial)',
      rows('a', 'b', 'c'),
      ['a', 'b'],
      { load_complete: true, load_partial_reason: null, missed: 0 }
    ]
  ];
  test.each(cases)('%s', (_name, read, eligible, expected) => {
    expect(validationService.gradeLoad(read, eligible)).toEqual(expected);
  });
});
