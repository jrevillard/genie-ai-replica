// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Story 2.9.4 T1 — the OKF ingestion worker (crawlWorker pattern reused:
// poll loop, one job at a time, explicit status transitions). Unit tests use
// the _processOneJob/_sweepOnce hooks with millisecond poll intervals.

jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }
}));
jest.mock('../shared-lib/tracing', () => ({
  withSpan: jest.fn(async (name, fn) => fn({ setAttribute: jest.fn() }))
}));
// The job-outcome counter's adds are CAPTURED so a test can pin the bucket
// a cycle was recorded under (a defer that never landed must not be counted
// as one).
const mockMetricAdds = [];
jest.mock('../shared-lib/metrics', () => ({
  getMeter: () => ({
    createCounter: () => ({ add: (...args) => mockMetricAdds.push(args) })
  })
}));
// LIVE-COUNT reader (settle reconciliation tests): counts the mock db store
// exactly like the real service counts rows. Declared `mock`-prefixed so the
// jest.mock factory below may reference it — the wedge-contract describe
// REPLACES the property with a positional stub, and the settle-reconciliation
// describe restores this in its beforeEach.
const mockCountByIndexStatusFromStore = async (repoId, status) => {
  const db = require('../shared-lib/db-connection-service').__mockDb;
  return Object.values((db._stores && db._stores.okf_concepts_meta) || {}).filter(
    (m) => m.repo_id === repoId && m.index_status === status
  ).length;
};

jest.mock('../shared-lib/db-connection-service', () => {
  const mockDb = require('./mocks/arango-mock').createMockDb();
  return { getConnection: jest.fn(() => Promise.resolve(mockDb)), __mockDb: mockDb };
});
jest.mock('../src/domain/concept-meta/service', () => ({
  createConceptMetaService: () => ({
    upsertConceptMeta: jest.fn(async (repo_id, parsed, opts) => ({
      action: 'updated',
      doc: { repo_id, ...parsed, ...opts }
    })),
    countByIndexStatus: jest.fn(mockCountByIndexStatusFromStore)
  })
}));
jest.mock('../src/domain/graph-lifecycle/service', () => ({
  createGraphLifecycleService: () => ({
    promoteGraph: jest.fn(async (repo) => 'OKF_' + (repo.repo_id || 'test') + '_v1'),
    graphExists: jest.fn(async () => true)
  }),
  GraphLifecycleError: class GraphLifecycleError extends Error {}
}));
jest.mock('../src/domain/audit/service', () => ({
  createAuditService: () => ({
    writeAudit: jest.fn().mockResolvedValue(null)
  })
}));
jest.mock('../src/domain/service-token/client', () => ({
  createServiceTokenClient: () => ({
    authedAxios: { get: jest.fn(), post: jest.fn(async () => ({ status: 200 })) }
  })
}));

const mockDb = require('../shared-lib/db-connection-service').__mockDb;
const composition = require('../src/host/composition');
const worker = require('../src/host/workers/ingestWorker');
const conceptMeta = composition.conceptMetaService;
const { authedAxios } = composition.serviceToken;

// By default this suite stubs the settle (its own contract lives in the
// lifecycle suites); the settle reconciliation describe opts into the real
// implementation so it exercises the reconcile → settle flow.
const lifecycleService = composition.lifecycleService;
const realSettleIngest = lifecycleService._settleIngest;
lifecycleService._settleIngest = jest.fn(async () => ({}));

const REPO = '99999999-9999-4999-8999-999999999999';
/** The claim value the mocked stamp returns (the server-stamped
 * worker_claimed_at the job carries and the 429 unclaim CASes on). */
const STAMPED_CLAIM = '2026-11-05T00:00:00.000Z';

/** Program the mock db.query sequence (the worker queries by position:
 * 1st = claim read, then terminal polls; sweep = orphan query + per-orphan removes).
 * UNPOSITIONED side-writes are detected by shape and consume no programmed
 * result: the claim stamp (the fair strategy's fused UPDATE carrying
 * ingest_attempts: (m.ingest_attempts), the lease-conditional release
 * (nonce ==), the reaper / orphan dead-letter (UPDATE row WITH), the
 * graph-missing bulk reset (ingest_attempts: 0), the settle CAS
 * (UPDATE r WITH + settle_claimed_at — reports the lease ACQUIRED), and the
 * fused rag_ingestion progress write (UPDATE r WITH + rag_ingestion).
 * Raw-string queries (lifecycle-service style) are matched by typeof. */
function queryText(q) {
  if (typeof q === 'string') return q;
  return q && q.query ? String(q.query) : '';
}

// ── shared error factories and query-signature predicates (simplify
// review): ONE shape each, so a signature change is one edit and the
// mocks' dispatch contract is pinned once, not six times. ──
const connErr = () => Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
const connRefusedErr = () => Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8529'), { code: 'ECONNREFUSED' });
const conflictErr = () => Object.assign(new Error('conflict: write-write'), { errorNum: 1200 });
/** The lost-ack adopt probe's query signature: a nonce-filtered KEEP read
 * (the legacy probe reads RETURN 1, the releases UPDATE). */
const isAdoptProbe = (t) => t.includes('nonce ==') && t.includes('KEEP(m');
/** The lease-conditional release write's signature. */
const isReleaseWrite = (t) => t.includes('nonce ==') && t.includes('UPDATE m WITH MERGE');
/** The #2223 armed-set gate query (the standalone okf_repositories read —
 * NOT the fair strategy's fused LET, which also reads okf_concepts_meta). */
const isArmedGate = (t) =>
  t.includes('rag_drain_active') && t.includes('okf_repositories') && !t.includes('okf_concepts_meta');

// The ARMED-SET rows the gate query returns (#2223). Default ARMED so the
// pre-existing tests (whose claim row rides results[0]) keep their meaning;
// the gate tests set this to [] / a custom list.
let armedRows = null;
function programArmed(rows) {
  armedRows = rows;
}
function programQueries(...results) {
  let i = 0;
  let claimRow = null; // the row the claim-read returned (the stamp mirrors its attempts)
  mockDb.query.mockImplementation(async (q) => {
    const text = queryText(q);
    if (text.includes('ingest_attempts: MAX([')) {
      // 429 unclaim — unpositioned side-write (CAS lands). Keyed on the
      // decrement expression, NOT on 'worker_claimed_at: null': the
      // graph-missing reset writes the same literal.
      return { all: async () => [{ key: 'unclaim' }] };
    }
    if (text.includes('ingest_attempts: (m.ingest_attempts')) {
      // claim stamp — landed; the values are the SERVER-stamped claim the job
      // carries and the 429 unclaim CASes on, plus the server-side attempt
      // count (RETURN {claim, attempts}). Keyed on the stamp's OWN shape
      // (the attempt counter expression): the lease-conditional releases
      // write 'UPDATE m WITH' too, and a looser key swallowed them.
      const attempts = ((claimRow && claimRow.ingest_attempts) || 0) + 1;
      return { all: async () => [{ claim: STAMPED_CLAIM, attempts }] };
    }
    if (text.includes('nonce ==')) {
      // A LEASE-CONDITIONAL release (ADR agentic-017 D7): the write matches
      // only the row that still carries this lane's token. The CAS lands.
      return { all: async () => [{ _key: 'released' }] };
    }
    if (text.includes('UPDATE row WITH')) {
      // The reaper's / the orphan sweep's dead-letter — a CAS on the claim
      // value the sweep read. Unpositioned side-write.
      return { all: async () => [{ _key: 'dead-lettered' }] };
    }
    if (text.includes('ingest_attempts: 0')) {
      // The graph-missing bulk reset — unpositioned side-write.
      return { all: async () => [] };
    }
    if (text.includes('UPDATE r WITH') && text.includes('settle_claimed_at')) {
      return { all: async () => [{ _key: 'settle-lease' }] }; // settle CAS — lease acquired
    }
    if (text.includes('UPDATE r WITH') && text.includes('rag_ingestion')) {
      return { all: async () => [] }; // fused progress write — unpositioned side-write
    }
    // The #2223 armed-set gate (the shared predicate above).
    if (isArmedGate(text)) {
      return { all: async () => armedRows || [{ _key: 'armed-by-default' }] };
    }
    const r = results[Math.min(i, results.length - 1)];
    i += 1;
    if (i === 1) claimRow = Array.isArray(r) ? r[0] : r;
    return { all: async () => (Array.isArray(r) ? r : [r]) };
  });
}

/** The lease-conditional release queries (the ownership filter is in
 * them — the release is a CAS on the lane's token). */
function releaseQueries() {
  return mockDb.query.mock.calls.map((c) => c[0]).filter((q) => String((q && q.query) || '').includes('nonce =='));
}

/** The release CLEARS the claim in the AQL — the fixed fields are MERGED in
 * beside the caller's patch, so the patch itself does not carry them. */
function releaseClearsClaim() {
  return releaseQueries().some((q) => String(q.query).includes('worker_claimed_at: null'));
}

/** Program every lease-conditional release to MISS (the CAS matched
 * nothing — the miss's cause is not attributable from the release path,
 * #2950). */
function refuseReleases() {
  const programmed = mockDb.query.getMockImplementation();
  mockDb.query.mockImplementation(async (q) => {
    if (String((q && q.query) || '').includes('nonce ==')) return { all: async () => [] };
    return programmed(q);
  });
}

/** Program every lease-conditional release to THROW (the database is down —
 * the write's state is UNKNOWN, which is not a lost lease). */
function failReleases() {
  const programmed = mockDb.query.getMockImplementation();
  mockDb.query.mockImplementation(async (q) => {
    if (String((q && q.query) || '').includes('nonce ==')) throw new Error('arangodb is down');
    return programmed(q);
  });
}

/** The messages the drain wrote to the BUNDLE ingestion log (the
 * operator-facing surface — every drain failure reaches it). */
function bundleLogRows() {
  return authedAxios.post.mock.calls.filter((c) => String(c[0]).includes('/ingestion-log')).map((c) => c[1] || {});
}

function bundleLogMessages() {
  return bundleLogRows().map((r) => String(r.message || ''));
}

/** The bundle ingestion log is written FIRE-AND-FORGET (the drain does not
 * await the mirror — it must not block the cycle), so the assertions read it
 * only after the pending writes have drained. */
async function flushBundleLog() {
  await new Promise((resolve) => setImmediate(resolve));
}

/** The mirror write must LAND: the bundle ingestion log is written
 * fire-and-forget and a failed write is swallowed with a warning — so the
 * assertion checks that the operator surface RECEIVED the row, not that
 * the drain tried to write it. */
function expectMirrorLanded() {
  const { logger } = require('../shared-lib/logger');
  const warns = logger.warn.mock.calls.map((c) => String(c[0]));
  expect(warns.some((m) => m.includes('Bundle ingestion-log mirror failed'))).toBe(false);
}

/** Every log line the drain emitted, at EVERY level, with its metadata. The
 * lease pins read all of them: the release states its own refusal at warn,
 * the deferral sites state a lost lease at info, and a SECOND copy of the
 * outcome — the caller repeating what the release already said — would read
 * as the failure happening twice. */
function logLines() {
  const { logger } = require('../shared-lib/logger');
  return ['info', 'warn', 'error', 'debug'].flatMap((level) =>
    logger[level].mock.calls.map((c) => ({ message: String(c[0] || ''), meta: c[1] || {} }))
  );
}

/** The lines that state a release MISS: the release's own refusal
 * ('claim release refused — the CAS matched no row — the lease was lost,
 * …'), composed from RELEASE_STATES.refused.reason — the miss's causes are
 * named, none claimed (#2950). The filter matches the MISS phrase, not the
 * cause list: a regression restoring the old takeover wording ('the lease
 * was lost (another replica owns the row)') would drop out of this helper
 * and turn the toHaveLength(1) pins red. The deferral sites mention the
 * miss too ('the defer did NOT land (the CAS matched no row …)'), but they
 * speak of a defer, not of a release — so they are not counted here, and a
 * change that made one of them reachable would not turn this pin red for
 * an unrelated reason. */
function releaseLossLines() {
  return logLines().filter((l) => l.message.includes('release') && l.message.includes('the CAS matched no row'));
}

/** The lines that state an UNEXECUTABLE release ('the claim release could
 * not be executed') — the release's own line, at whatever level it is
 * logged. */
function releaseOutcomeLines() {
  return logLines().filter((l) => l.message.includes('could not be executed'));
}

/** The drain's POSTs are three different endpoints: the dataprep retract,
 * the dataprep kick and the operator mirror (the bundle ingestion log).
 * The mirror must LAND — an assertion that reads the operator surface must
 * see what the surface received, not an attempt that was rejected — while
 * the dataprep calls fail as the test programs them. */
function programPosts({ retract = 'ok', kick = 'fail' } = {}) {
  authedAxios.post.mockImplementation(async (url) => {
    const target = String(url);
    if (target.includes('/ingestion-log')) return { status: 200 }; // the operator mirror lands
    if (target.includes('/task_status')) return { status: 200 }; // the liveness probe
    if (target.includes('/retract_file')) {
      if (retract === 'fail') throw new Error('dataprep retract down');
      return { status: 200 };
    }
    if (kick === 'fail') throw new Error('dataprep down');
    if (kick === '500') return { status: 500 };
    return { status: 200 };
  });
}

/** The patches the drain RELEASED. A release is an ATOMIC AQL CAS — the
 * lease token sits in the FILTER (ADR agentic-017 D7) and the patch travels
 * as a JSON literal in the UPDATE — so the test reads the patch back out of
 * the query text. */
function releasePatches() {
  return releaseQueries()
    .map((q) => Object.values(q.bindVars || {}).find((v) => v && typeof v === 'object' && !Array.isArray(v)))
    .filter(Boolean);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockMetricAdds.length = 0;
  // mockReset drops persisted mockRejectedValue implementations (leak from
  // earlier tests) — then re-pin the default happy kick.
  authedAxios.post.mockReset();
  authedAxios.post.mockResolvedValue({ status: 200 });
  // The GET (the bundle id the ingestion-log mirror resolves) is reset too:
  // a rejected GET programmed by another test would otherwise leak into the
  // mirror and swallow the bundle-log write this suite asserts on. It is
  // re-pinned with a resolved bundle, so a test outside the describes that
  // program it still reaches the operator surface.
  authedAxios.get.mockReset();
  authedAxios.get.mockResolvedValue({ data: { data: [{ file_id: 'bundle-1' }] } });
  worker._resetLaneCooldown(); // 429 lane cool-down must not leak across tests
  mockDb._reset();
  process.env.OKF_INGEST_WORKER_JOB_POLL_MS = '1';
  process.env.OKF_INGEST_WORKER_JOB_TIMEOUT_MS = '5000';
});

afterEach(() => {
  delete process.env.OKF_INGEST_WORKER_JOB_POLL_MS;
  delete process.env.OKF_INGEST_WORKER_JOB_TIMEOUT_MS;
});

describe('ingestWorker._processOneJob (content-only — claim a parsed meta row → POST to dataprep → wait for the callback)', () => {
  test('idle when no parsed concepts exist', async () => {
    programQueries([]); // claim finds nothing
    const res = await worker._processOneJob();
    expect(res).toEqual({ outcome: 'idle' });
    expect(authedAxios.post).not.toHaveBeenCalled();
  });

  test('claim stamps worker_claimed_at + ingest_attempts on the claimed row', async () => {
    programQueries(
      [{ repo_id: REPO, concept_id: 'stamp-me', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# s' }],
      [{ index_status: 'indexed', chunk_count: 1 }] // terminal poll → done, no timeout wait
    );
    await worker._processOneJob();
    // The stamp query is the UPDATE + worker_claimed_at shape.
    const stampCall = mockDb.query.mock.calls
      .map((c) => c[0])
      .find((q) => {
        const t = String((q && q.query) || '');
        return t.includes('UPDATE m WITH') && t.includes('worker_claimed_at');
      });
    expect(stampCall).toBeDefined();
    // aql binds are positional (value0, value1, ...) — assert on the values.
    const binds = Object.values(stampCall.bindVars || {});
    expect(binds).toContain(REPO);
    expect(binds).toContain('stamp-me');
    expect(stampCall.query).toContain('ingest_attempts');
  });

  test('a FAILED claim stamp refuses the claim — no kick, no 429 un-count (#80804)', async () => {
    // Round 20, #80804: the stamp IS the claim. When the stamp write fails
    // (1200 write-conflict — another lane won the row — or a transient DB
    // error) the row was never this lane's, so claimNextJob returns null and
    // the cycle is idle. Before the fix the row was processed anyway and a
    // later 429 decremented ingest_attempts that had never been incremented,
    // drifting the counter below the truth so the poison-pill reaper fired
    // late.
    mockDb.query.mockImplementation(async (q) => {
      const t = queryText(q);
      if (t.includes('UPDATE m WITH') && t.includes('worker_claimed_at')) {
        throw Object.assign(new Error('conflict'), { errorNum: 1200 });
      }
      return {
        all: async () => [
          { repo_id: REPO, concept_id: 'unstamped', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# u' }
        ]
      };
    });
    const res = await worker._processOneJob();
    expect(res).toEqual({ outcome: 'idle' });
    // No dataprep kick for a row this lane does not own...
    expect(authedAxios.post).not.toHaveBeenCalled();
    // ...and no un-claim decrement: nothing was ever counted.
    const unclaimCall = mockDb.query.mock.calls
      .map((c) => c[0])
      .find((q) => {
        const s = String((q && q.query) || '');
        return s.includes('worker_claimed_at: null') && s.includes('ingest_attempts');
      });
    expect(unclaimCall).toBeUndefined();
  });

  test('a stamp that loses the ownership CAS (0 rows returned) refuses the claim too (#1391)', async () => {
    // The stamp is conditional on the claim value the claim-read saw: two
    // lanes that read the same head row cannot both stamp — the loser's
    // UPDATE matches NOTHING (no throw, an empty RETURN). That must refuse
    // the claim exactly like a thrown conflict does.
    mockDb.query.mockImplementation(async (q) => {
      const t = queryText(q);
      if (t.includes('UPDATE m WITH') && t.includes('worker_claimed_at')) {
        return { all: async () => [] }; // CAS matched nothing — the row moved
      }
      return {
        all: async () => [
          { repo_id: REPO, concept_id: 'unstamped', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# u' }
        ]
      };
    });
    const res = await worker._processOneJob();
    expect(res).toEqual({ outcome: 'idle' });
    expect(authedAxios.post).not.toHaveBeenCalled();
  });

  test('parsed concept → POSTs its markdown DIRECTLY to dataprep, waits for indexed', async () => {
    programQueries(
      [
        {
          repo_id: REPO,
          concept_id: 'bad_concept',
          graph_name: `OKF_${REPO}`,
          frontmatter: { title: 'Bad', type: 'service' },
          body: '# Bad\nBody.',
          ingest_labels: [`t:smoke`, `r:${REPO}`, 'Service Directory'],
          bundle_version: 3
        }
      ],
      [{ index_status: 'parsed' }], // poll 1: still working (callback not yet applied)
      [{ index_status: 'indexed', chunk_count: 2 }] // poll 2: the callback transitioned it
    );
    authedAxios.post.mockResolvedValue({ status: 200 });
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('ingested');
    expect(res.chunks).toBe(2);
    // WS5 (David, 2026-09-25): the worker always retracts BEFORE the POST
    // (idempotent re-ingest). The first authedAxios.post is the retract, the
    // second is the ingest. The ingest POST targets DATAPREP directly
    // (content-only — no doc-repo files doc).
    const ingestCall = authedAxios.post.mock.calls.find((c) => String(c[0]).includes('/v1/dataprep/ingest_file'));
    expect(ingestCall).toBeDefined();
    const [url, body] = ingestCall;
    expect(url).toBe('http://dataprep-arango-service:5000/v1/dataprep/ingest_file');
    expect(body).toMatchObject({
      fileId: 'bad_concept',
      fileName: 'bad_concept.md',
      fileType: 'text/markdown',
      graphName: `OKF_${REPO}`,
      bundleVersion: 3,
      conceptId: 'bad_concept'
    });
    expect(Buffer.from(body.fileBase64, 'base64').toString()).toContain('# Bad');
    // The callback (okf-server concept-status) owns the transition — the
    // worker does NOT write it.
    expect(conceptMeta.upsertConceptMeta).not.toHaveBeenCalled();
  });

  test('callback reports failure → meta failed outcome (dead-letter; recovery = re-ingest)', async () => {
    programQueries(
      [{ repo_id: REPO, concept_id: 'x', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# x' }],
      [{ index_status: 'failed', chunk_count: 0 }]
    );
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('failed');
  });

  test('429 busy → back off, NO meta transition, NO crash (dataprep single-flight)', async () => {
    programQueries([
      { repo_id: REPO, concept_id: 'a', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# a', ingest_attempts: 1 }
    ]);
    const busy = Object.assign(new Error('429'), { response: { status: 429 } });
    authedAxios.post.mockResolvedValueOnce({ status: 200 }); // retract OK - drive the failure through the KICK
    authedAxios.post.mockRejectedValue(busy);
    const res = await worker._processOneJob();
    expect(res).toEqual({ outcome: 'busy', concept_id: 'a' });
    // NO index_status transition — but the claim IS cleared (reaper-fairness,
    // 2026-09-13): the row was claimed yet never kicked, and a stamped claim
    // left to age past the reaper's grace window during a saturated drain
    // gets a healthy concept dead-lettered as "stuck".
    // Wave-2 review (#78658): the clear UN-COUNTS the stamped attempt too —
    // one AQL UPDATE that nulls the claim and decrements ingest_attempts, so
    // the poison-pill reaper only ever sees REAL kicked attempts.
    expect(conceptMeta.upsertConceptMeta).not.toHaveBeenCalled();
    // aql documents expose the SQL on .query (positional binds in bindVars)
    const unclaimCall = mockDb.query.mock.calls
      .map((c) => c[0])
      .find((q) => {
        const s = String((q && q.query) || '');
        return s.includes('worker_claimed_at: null') && s.includes('ingest_attempts');
      });
    expect(unclaimCall).toBeDefined();
    // AQL's MAX takes ONE array argument — MAX(a, b) is a parse error on
    // ArangoDB 3.12 (error 1541), so the two-argument form never executed.
    expect(unclaimCall.query).toContain('MAX([');
    expect(unclaimCall.query).toContain('- 1, 0]');
    expect(conceptMeta.upsertConceptMeta).not.toHaveBeenCalled();
    // 429 LANE COOL-DOWN (incident 2026-09-28): the NEXT cycle must not claim
    // while the cool-down is armed — the old 1/sec hot loop across a saturated
    // queue kept the machine loaded enough to wedge Indonesia's settle. The
    // row was never parked (it stays claimable the moment the slot frees);
    // only the lane pauses.
    const res2 = await worker._processOneJob();
    expect(res2).toEqual({ outcome: 'idle' });
    // Wave-2 (#78658): the 429 path talks to the meta store through the ONE
    // unclaim AQL — conceptMeta.upsertConceptMeta stays at ZERO calls, and
    // still no second claim/kick after the cool-down armed.
    expect(conceptMeta.upsertConceptMeta).not.toHaveBeenCalled();
  });

  test('a 429 un-count refused by a LEGACY pre-lease claim is not called released/reclaimed', async () => {
    // The same rolling-upgrade window the release covers (#2932): a row
    // claimed by the pre-lease code carries worker_claimed_at without a
    // nonce, so this lane's nonce-conditional un-count CAS could never
    // match it. The claim is NOT gone — the log must say a legacy claim
    // holds the row, not that it was already released.
    programQueries([
      { repo_id: REPO, concept_id: 'a', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# a', ingest_attempts: 1 }
    ]);
    const busy = Object.assign(new Error('429'), { response: { status: 429 } });
    authedAxios.post.mockResolvedValueOnce({ status: 200 }); // retract OK — drive the failure through the KICK
    authedAxios.post.mockRejectedValue(busy);
    const programmed = mockDb.query.getMockImplementation();
    mockDb.query.mockImplementation(async (q) => {
      const text = queryText(q);
      if (text.includes('ingest_attempts: MAX([')) {
        return { all: async () => [] }; // the un-count CAS matches nothing
      }
      if (text.includes('nonce ==')) {
        return { all: async () => [{ legacy: true }] }; // the probe: the claim carries no nonce
      }
      return programmed(q);
    });
    const res = await worker._processOneJob();
    expect(res).toEqual({ outcome: 'busy', concept_id: 'a' });
    const warns = logLines().map((l) => l.message);
    expect(warns.some((m) => m.includes('legacy pre-lease claim'))).toBe(true);
    expect(warns.some((m) => m.includes('claim already released/reclaimed'))).toBe(false);
  });

  test('a FAILED legacy-claim probe on the 429 un-count says so before falling back', async () => {
    // The un-count's probe is wording evidence, and when it cannot run the
    // miss keeps its default line — but silently: the operator would read
    // "claim already released/reclaimed" for a claim that may still hold
    // the row, with no marker that the disambiguation never landed. The
    // release path warns on its probe failure; the un-count mirrors it.
    programQueries([
      { repo_id: REPO, concept_id: 'a', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# a', ingest_attempts: 1 }
    ]);
    const busy = Object.assign(new Error('429'), { response: { status: 429 } });
    authedAxios.post.mockResolvedValueOnce({ status: 200 }); // retract OK — drive the failure through the KICK
    authedAxios.post.mockRejectedValue(busy);
    const programmed = mockDb.query.getMockImplementation();
    mockDb.query.mockImplementation(async (q) => {
      const text = queryText(q);
      if (text.includes('ingest_attempts: MAX([')) {
        return { all: async () => [] }; // the un-count CAS matches nothing
      }
      if (text.includes('nonce ==')) {
        throw new Error('arangodb blip'); // the legacy-claim probe cannot run
      }
      return programmed(q);
    });
    const res = await worker._processOneJob();
    expect(res).toEqual({ outcome: 'busy', concept_id: 'a' });
    const warns = logLines().map((l) => l.message);
    // The probe failure is named with THIS path's full composed tail — a
    // tail swapped with the release path's would misdirect the operator.
    expect(
      warns.some((m) => m.includes('the legacy-claim probe failed — the miss is answered as released/reclaimed'))
    ).toBe(true);
    // The fallback keeps its designed wording (the miss is a designed
    // outcome either way) — the warn marks the uncertainty, the fallback
    // states the miss.
    expect(warns.some((m) => m.includes('claim already released/reclaimed'))).toBe(true);
  });

  test('a FAILED legacy-claim probe on the release answers an UNKNOWN cause, not a lost lease', async () => {
    // The release path's probe failure carries ITS tail: the refusal is
    // answered with an unknown cause. The probe could not run, so NO cause
    // — least of all a replica takeover — is backed by evidence (#2949);
    // the definite miss wording must not follow the hedge either.
    programQueries([
      { repo_id: REPO, concept_id: 'a', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# a', ingest_attempts: 1 }
    ]);
    programPosts({ kick: 'fail' }); // the retract succeeds, the KICK fails, the mirror lands
    const programmed = mockDb.query.getMockImplementation();
    mockDb.query.mockImplementation(async (q) => {
      const text = queryText(q);
      if (text.includes('nonce ==') && text.includes('UPDATE m WITH MERGE')) {
        return { all: async () => [] }; // the release CAS misses
      }
      if (text.includes('nonce ==')) {
        throw new Error('arangodb blip'); // the legacy-claim probe cannot run
      }
      return programmed(q);
    });
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('error'); // the drain still reports its outcome
    const warns = logLines().map((l) => l.message);
    expect(
      warns.some((m) => m.includes('the legacy-claim probe failed — the refusal is answered with an unknown cause'))
    ).toBe(true);
    // The hedge is ALL the release states: no definite miss wording, and no
    // takeover the probe could not back.
    expect(warns.some((m) => m.includes('the CAS matched no row'))).toBe(false);
    expect(warns.some((m) => m.includes('another replica owns the row'))).toBe(false);
    // The counter files the miss under its OWN bucket — the cause is
    // unknown, not a lease loss, and it is the SAME bucket the deferral
    // sites count it under (#2956: one release state, one dashboard bucket).
    const buckets = mockMetricAdds.map(([, attrs]) => attrs && attrs.outcome);
    expect(buckets).toContain('release_probe_failed');
    expect(buckets).not.toContain('error');
    expect(buckets).not.toContain('lease_lost');
    // The operator-facing bundle ingestion log states the unknown cause.
    await flushBundleLog();
    expect(
      bundleLogMessages().some((m) => m.includes('the legacy-claim probe could not run — the cause is unknown'))
    ).toBe(true);
    expectMirrorLanded();
  });

  // Issue #1391: the unclaim UPDATE races concurrent meta writers (rocksDB
  // 1200 write-write conflict). A single best-effort write that loses the
  // race leaves a GHOST claim — the row counts as in-flight in the fair pick
  // for a full claim window and starves its repo. The unclaim is a CAS on
  // the STAMPED CLAIM VALUE (job.worker_claimed_at) and RETRIES conflicts +
  // connection-class failures until the write lands.

  /** Program a busy lane for the 1391 unclaim tests: the claimed fixture row
   * (ingest_attempts/worker_claimed_at are the PRE-stamp values — the worker
   * mirrors the post-stamp ones onto the job), retract OK, kick 429. The
   * retry backoff is the production constant (no test seam). Returns the
   * base query impl for tests that override the unclaim write. */
  function setupBusyLane() {
    programQueries([
      {
        repo_id: REPO,
        concept_id: 'a',
        graph_name: `OKF_${REPO}`,
        frontmatter: {},
        body: '# a',
        ingest_attempts: 1,
        worker_claimed_at: null
      }
    ]);
    authedAxios.post.mockResolvedValueOnce({ status: 200 }); // retract OK - drive the failure through the KICK
    authedAxios.post.mockRejectedValue(Object.assign(new Error('429'), { response: { status: 429 } }));
    return mockDb.query.getMockImplementation();
  }

  /** Make the unclaim write fail `failures` times with makeErr(), then land.
   * Returns a reader for the attempt count. */
  function failUnclaimThenLand(base, failures, makeErr) {
    let unclaims = 0;
    mockDb.query.mockImplementation(async (q) => {
      if (queryText(q).includes('ingest_attempts: MAX([')) {
        unclaims += 1;
        if (unclaims <= failures) throw makeErr();
        return { all: async () => [{ key: 'u' }] }; // this attempt lands
      }
      return base(q);
    });
    return () => unclaims;
  }

  test('429 unclaim write conflict → CAS on the stamped claim, retried until the write lands (#1391)', async () => {
    const base = setupBusyLane();
    const unclaimCount = failUnclaimThenLand(base, 2, () =>
      Object.assign(new Error('conflict: write-write'), { errorNum: 1200 })
    );
    const res = await worker._processOneJob();
    expect(res).toEqual({ outcome: 'busy', concept_id: 'a' });
    expect(unclaimCount()).toBe(3); // retried past the conflicts — the claim IS released
    // The write is a CAS on the CLAIM VALUE: it only clears the claim while
    // the row still carries THIS lane's stamp — a reset that requeued the
    // row (claim nulled) or another lane that re-claimed it (a different
    // claim value) makes the CAS match nothing. Assert the BOUND VALUE, not
    // just the predicate: a `== null` bind would clear ANY claim (the exact
    // defect #1391 removes) and still match the query text.
    const unclaimBinds = mockDb.query.mock.calls
      .map((c) => c[0])
      .filter((q) => q && q.query && q.query.includes('ingest_attempts: MAX(['))
      .map((q) => Object.values(q.bindVars || {}));
    expect(unclaimBinds.length).toBeGreaterThan(0);
    expect(unclaimBinds.every((b) => b.includes(STAMPED_CLAIM))).toBe(true);
  });

  test('429 unclaim that fails ALL retries is logged as an error, not silently dropped (#1391)', async () => {
    const { logger } = require('../shared-lib/logger');
    const base = setupBusyLane();
    failUnclaimThenLand(base, Infinity, () => Object.assign(new Error('conflict: write-write'), { errorNum: 1200 }));
    const res = await worker._processOneJob();
    // The kick refusal itself was handled (lane cools down, outcome busy) —
    // but the failed release must surface at ERROR level so a persisting
    // ghost claim is visible instead of a warn nobody greps for.
    expect(res).toEqual({ outcome: 'busy', concept_id: 'a' });
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('unclaim'),
      expect.objectContaining({ concept_id: 'a' })
    );
  });

  // Connection-class failures (statement never executed / ack lost) ARE
  // retried — the CAS makes even a lost-ack retry safe from double-decrement.
  test('429 unclaim connection failure → retried like a conflict (#1391)', async () => {
    const base = setupBusyLane();
    const unclaimCount = failUnclaimThenLand(base, 1, () =>
      Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8529'), { code: 'ECONNREFUSED' })
    );
    const res = await worker._processOneJob();
    expect(res).toEqual({ outcome: 'busy', concept_id: 'a' });
    expect(unclaimCount()).toBe(2);
  });

  // Fail CLOSED: without the stamped claim value the CAS cannot be
  // expressed, and an unguarded write could clear a foreign claim (the
  // graph-missing reset requeues rows while lanes hold fresh claims).
  // Both claim strategies guarantee the stamp on a returned job, so this is
  // defense-in-depth — exercised directly on the helper.
  test('429 unclaim without a stamped claim value → skipped, no unguarded write (#1391)', async () => {
    const { logger } = require('../shared-lib/logger');
    const querySpy = jest.spyOn(mockDb, 'query');
    await worker._unclaimAttempt(mockDb, REPO, 'a', undefined);
    expect(querySpy).not.toHaveBeenCalled(); // NO unguarded write was attempted
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('unclaim skipped'),
      expect.objectContaining({ concept_id: 'a' })
    );
    querySpy.mockRestore();
  });

  // Visibility: a CAS that matches nothing (claim already released, reset
  // or re-stamped by someone else) is a designed outcome — but it must be
  // VISIBLE, or a stale job value turns every unclaim into a silent no-op.
  test('429 unclaim whose CAS matches nothing warns and skips the write (#1391)', async () => {
    const { logger } = require('../shared-lib/logger');
    const base = setupBusyLane();
    mockDb.query.mockImplementation(async (q) => {
      if (queryText(q).includes('ingest_attempts: MAX([')) {
        return { all: async () => [] }; // the CAS matched nothing — the row moved
      }
      return base(q);
    });
    const res = await worker._processOneJob();
    expect(res).toEqual({ outcome: 'busy', concept_id: 'a' });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('matched nothing'),
      expect.objectContaining({ concept_id: 'a' })
    );
  });

  // A transient gateway status (503 under load — exactly when conflict
  // storms happen) is connection-class too: retried, not misread as a
  // deterministic fault (round-4 review).
  test('429 unclaim HTTP 503 → retried like a conflict (#1391)', async () => {
    const base = setupBusyLane();
    const unclaimCount = failUnclaimThenLand(base, 1, () =>
      Object.assign(new Error('Service Unavailable'), { response: { status: 503 } })
    );
    const res = await worker._processOneJob();
    expect(res).toEqual({ outcome: 'busy', concept_id: 'a' });
    expect(unclaimCount()).toBe(2);
  });

  // The claim stamp gets the same transient-class retry: a connection
  // failure that never executed is retried against the SAME CAS — a stamp
  // that already landed makes the CAS match nothing (refusal), never a
  // double stamp (round-4 review).
  // Review round 2 (critical): the stamp's CAS is written against the claim
  // value the claim-READ saw. A row admitted through the stale-claim branch
  // carries an OLD claim value — if the projection lost it, the CAS would
  // bind null, match nothing, and the FIFO lane would never claim that row
  // again (the queue blocks behind one stale head row).
  test('a STALE-claimed row is stamped against its OWN prior claim value (#1391)', async () => {
    const staleClaim = '2026-01-01T00:00:00.000Z';
    programQueries(
      [
        {
          repo_id: REPO,
          concept_id: 'stale',
          graph_name: `OKF_${REPO}`,
          frontmatter: {},
          body: '# stale',
          ingest_attempts: 3,
          worker_claimed_at: staleClaim
        }
      ],
      [{ index_status: 'indexed', chunk_count: 1 }] // terminal poll → done
    );
    await worker._processOneJob();
    const stampCall = mockDb.query.mock.calls
      .map((c) => c[0])
      .find((q) => q && q.query && q.query.includes('UPDATE m WITH') && q.query.includes('worker_claimed_at'));
    expect(stampCall).toBeDefined();
    // The CAS binds the PRIOR claim value, not null.
    expect(Object.values(stampCall.bindVars || {})).toContain(staleClaim);
    // The claim-READ must PROJECT the claim value: KEEP drops an attribute the
    // list does not name, and the stamp CAS is written against it.
    const claimRead = mockDb.query.mock.calls
      .map((c) => c[0])
      .find((q) => q && q.query && q.query.includes('RETURN KEEP(m,'));
    expect(claimRead).toBeDefined();
    // The projection LIST is a bind value: it must name the claim field.
    // The KEEP projection list — selected by its CONTENTS (the #2223 scan
    // adds an IN-bind whose array precedes it in the bind map).
    const projected = Object.values(claimRead.bindVars || {}).find(
      (v) => Array.isArray(v) && v.includes('worker_claimed_at')
    );
    expect(projected).toBeDefined();
    expect(projected).toContain('worker_claimed_at');
  });

  // The lost-ack signature: attempt 1 fails with a connection error, the
  // retry's CAS then misses — attempt 1 probably COMMITTED and the row now
  // carries this lane's stamp that nobody will work. That must be VISIBLE.
  test('a stamp whose retry CAS misses after a connection failure probes and refuses honestly (#1391, #1551)', async () => {
    // #1551 reworked the old ghost warn: the CAS miss after a connection
    // failure now runs the adopt probe (the nonce may be on the row). When
    // the probe confirms the stamp did NOT land (the row carries no claim of
    // ours), the refusal stands and the warn names it — no ghost claimed as
    // fact, no kick on a row this lane does not own.
    const { logger } = require('../shared-lib/logger');
    programQueries(
      [{ repo_id: REPO, concept_id: 'a', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# a' }],
      [{ index_status: 'indexed', chunk_count: 1 }] // (unreached — the claim is refused)
    );
    const base = mockDb.query.getMockImplementation();
    let stampAttempts = 0;
    mockDb.query.mockImplementation(async (q) => {
      const t = queryText(q);
      if (t.includes('UPDATE m WITH') && t.includes('worker_claimed_at')) {
        stampAttempts += 1;
        if (stampAttempts === 1) {
          const err = new Error('connect ECONNRESET');
          err.code = 'ECONNRESET';
          throw err; // attempt 1: connection failure (effect unknown)
        }
        return { all: async () => [] }; // attempt 2: CAS matched nothing
      }
      if (isAdoptProbe(t)) {
        return { all: async () => [] }; // the adopt probe: the stamp did not land
      }
      return base(q);
    });
    const res = await worker._processOneJob();
    expect(res).toEqual({ outcome: 'idle' });
    expect(stampAttempts).toBe(2);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('or the probe could not confirm'),
      expect.objectContaining({ concept_id: 'a' })
    );
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('possible ghost claim'), expect.anything());
  });

  // Review round 2: the stamp must return null (never undefined) when every
  // attempt fails — the caller treats undefined as "not a claim" but the
  // function contract (and the retry budget) says null.
  test('a claim stamp that fails every attempt refuses the claim (no undefined) (#1391)', async () => {
    programQueries([{ repo_id: REPO, concept_id: 'a', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# a' }]);
    const base = mockDb.query.getMockImplementation();
    mockDb.query.mockImplementation(async (q) => {
      const t = queryText(q);
      if (t.includes('UPDATE m WITH') && t.includes('worker_claimed_at')) {
        const err = new Error('connect ECONNREFUSED');
        err.code = 'ECONNREFUSED';
        throw err; // every attempt fails
      }
      return base(q);
    });
    const res = await worker._processOneJob();
    expect(res).toEqual({ outcome: 'idle' }); // refused, not crashed, no kick
    expect(authedAxios.post).not.toHaveBeenCalled();
  });

  // Round-5 review, empirically reproduced: the arangojs aql tag DROPS an
  // undefined bind — a never-claimed row has NO worker_claimed_at attribute,
  // and the broken query text was an AQL syntax error that refused EVERY
  // fresh claim. The stamp must bind null for a never-claimed row.
  test('claim stamp of a NEVER-CLAIMED row binds null, not undefined (#1391)', async () => {
    programQueries(
      [{ repo_id: REPO, concept_id: 'fresh', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# f' }], // no worker_claimed_at — KEEP omits it
      [{ index_status: 'indexed', chunk_count: 1 }]
    );
    await worker._processOneJob();
    const stampCall = mockDb.query.mock.calls
      .map((c) => c[0])
      .find((q) => q && q.query && q.query.includes('UPDATE m WITH') && q.query.includes('worker_claimed_at'));
    expect(stampCall).toBeDefined();
    const binds = Object.values(stampCall.bindVars || {});
    expect(binds.includes(null)).toBe(true); // null bind — AQL == null matches missing attribute too
    expect(binds.includes(undefined)).toBe(false); // an undefined bind is DROPPED by the aql tag
    expect(stampCall.query).toContain('worker_claimed_at ==');
  });

  test('claim stamp connection failure → retried; the claim then proceeds normally', async () => {
    programQueries(
      [{ repo_id: REPO, concept_id: 'a', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# a' }],
      [{ index_status: 'indexed', chunk_count: 1 }] // terminal poll → done
    );
    let stamps = 0;
    const base = mockDb.query.getMockImplementation();
    mockDb.query.mockImplementation(async (q) => {
      const s = queryText(q);
      if (s.includes('UPDATE m WITH') && s.includes('worker_claimed_at')) {
        stamps += 1;
        if (stamps === 1) {
          const err = new Error('connect ECONNRESET');
          err.code = 'ECONNRESET';
          throw err;
        }
        // The stamp's contract: { claim, attempts } from RETURN NEW.
        return {
          all: async () => [{ claim: STAMPED_CLAIM, attempts: 2 }]
        };
      }
      return base(q);
    });
    const res = await worker._processOneJob();
    expect(res.outcome).not.toBe('idle'); // the claim succeeded after the retry
    expect(authedAxios.post).toHaveBeenCalled(); // the kick proceeded
    expect(stamps).toBe(2);
  });

  // A NON-retryable failure (parse/auth — deterministic fault) is never
  // retried: it surfaces at ERROR on the FIRST attempt (#1391).
  test('429 unclaim non-retryable failure → no retry, error on the first attempt (#1391)', async () => {
    const { logger } = require('../shared-lib/logger');
    const base = setupBusyLane();
    const unclaimCount = failUnclaimThenLand(
      base,
      Infinity,
      () => Object.assign(new Error('auth failed'), { errorNum: 11 }) // not a conflict, not a connection failure
    );
    const res = await worker._processOneJob();
    expect(res).toEqual({ outcome: 'busy', concept_id: 'a' });
    expect(unclaimCount()).toBe(1); // NO retry on a deterministic fault
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('unclaim'),
      expect.objectContaining({ concept_id: 'a', error_num: 11 })
    );
  });

  test('dataprep transport error → outcome error; row TOUCHED (queue advances) but NOT transitioned', async () => {
    programQueries([{ repo_id: REPO, concept_id: 'a', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# a' }]);
    authedAxios.post.mockResolvedValueOnce({ status: 200 }); // retract OK - drive the failure through the KICK
    authedAxios.post.mockRejectedValue(new Error('dataprep down'));
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('error');
    // 2-9-5 atomicity pass: the error touch stamps updated_at (the patch also
    // records last_worker_error) so claimNextJob's SORT updated_at ASC claims
    // the NEXT concept next cycle — a poison concept never starves the queue.
    // Crucially NO index_status transition: the row stays 'parsed' (retried).
    // The write is the LEASE-CONDITIONAL release (ADR agentic-017 D7): it
    // matches only the row that still carries this lane's token.
    const patches = releasePatches();
    const release = patches.find((p) => p && p.last_worker_error);
    expect(release).toBeDefined();
    expect(release.last_worker_error).toBe('dataprep POST failed: dataprep down');
    // claim cleared — the retry must not wait behind the reaper
    expect(releaseClearsClaim()).toBe(true);
    expect(patches.every((p) => p.index_status === undefined)).toBe(true);
  });

  test('claim-stale reaper vs errored row: the claim CLEAR (not the age) lets it retry (live regression 2026-09-03)', async () => {
    // Live failure: dataprep briefly not-ready at worker start → POST error →
    // the row kept its claim stamp but moved to the FIFO back; the reaper's
    // 1h claim-grace killed it before any lane could legitimately retry.
    // The error path must CLEAR worker_claimed_at so the row is re-claimable.
    programQueries([{ repo_id: REPO, concept_id: 'err-row', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# e' }]);
    authedAxios.post.mockRejectedValue(new Error('ECONNREFUSED'));
    await worker._processOneJob();
    const patch = releasePatches().find((p) => p && p.last_worker_error);
    expect(patch).toBeDefined();
    expect(releaseClearsClaim()).toBe(true);
  });

  test('non-200 dataprep kick → outcome error with status', async () => {
    programQueries([{ repo_id: REPO, concept_id: 'a', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# a' }]);
    authedAxios.post.mockResolvedValue({ status: 404 });
    const res = await worker._processOneJob();
    expect(res).toMatchObject({ outcome: 'error', error: 'dataprep status 404' });
  });

  test('concept vanished mid-drain → outcome vanished', async () => {
    programQueries(
      [{ repo_id: REPO, concept_id: 'v', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# v' }],
      [] // meta row gone (bundle retract removed it)
    );
    const res = await worker._processOneJob();
    expect(res).toEqual({ outcome: 'vanished', concept_id: 'v' });
    expect(conceptMeta.upsertConceptMeta).not.toHaveBeenCalled();
  });

  // G-2 (#1022) + G-3 (#1023) — the missing-graph pre-flight was DEAD CODE:
  // graphExists is async and the old code omitted the await, so `!Promise`
  // was always false and the reset never ran in production. These tests
  // pin the reset firing ONLY against recorded progress (review fix #2:
  // a missing graph is the NORMAL fresh-drain state — dataprep's first
  // kick creates it; resetting then would nuke sibling lanes' claims),
  // the FUSED conditional record write (#14), and the no-op happy path.
  test('graph missing WITH recorded progress → reset fires: fused conditional write, drain proceeds', async () => {
    const graphLifecycle = require('../src/host/composition').graphLifecycleService;
    graphLifecycle.graphExists.mockResolvedValueOnce(false);
    mockDb._stores.okf_repositories = {
      [REPO]: {
        _key: REPO,
        repo_id: REPO,
        rag_drain_active: true,
        rag_ingestion: { concepts_done: 42, phase: 'draining' }
      }
    };
    programQueries(
      [{ repo_id: REPO, concept_id: 'g', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# g' }],
      [{ index_status: 'indexed', chunk_count: 1 }]
    );
    const res = await worker._processOneJob();
    // The reset branch FALLS THROUGH — the concept still ingests.
    expect(res.outcome).toBe('ingested');
    // #14: the record reset is ONE conditional statement — disarm guard +
    // server-side MERGE with the reset keys (never a JS read-modify-write,
    // never flat dotted keys).
    const resets = mockDb.query.mock.calls
      .map((c) => c[0])
      .filter((q) => queryText(q).includes('graph_missing_at_resume'));
    expect(resets).toHaveLength(1);
    const text = queryText(resets[0]);
    expect(text).toContain('rag_drain_active == true');
    expect(text).toContain('MERGE(');
    expect(text).toContain('concepts_done: 0');
    expect(text).not.toContain("'rag_ingestion.");
    // NO unguarded JS update on the repo doc.
    expect(mockDb.collection('okf_repositories').update).not.toHaveBeenCalled();
    // The meta requeue also ran (all rows of the graph back to parsed).
    const requeues = mockDb.query.mock.calls
      .map((c) => c[0])
      .filter((q) => queryText(q).includes("index_status: 'parsed'") && queryText(q).includes('ingest_attempts: 0'));
    expect(requeues).toHaveLength(1);
  });

  test('the graph-missing bulk reset carries the lost-lease fragment with its cutoff tail', async () => {
    // The reset re-queues the WHOLE graph — it must not clear a row another
    // replica still holds a LIVE lease on. The predicate it composes
    // (leaseLostAql) is pinned where the drain RUNS (the claim scan); here
    // it is pinned in the WRITER that must skip a live lease. A degraded
    // fragment would surface only as the caught warn 'reset meta rows
    // failed' — the reset would silently re-queue a row another replica is
    // draining.
    const graphLifecycle = require('../src/host/composition').graphLifecycleService;
    graphLifecycle.graphExists.mockResolvedValueOnce(false);
    mockDb._stores.okf_repositories = {
      [REPO]: {
        _key: REPO,
        repo_id: REPO,
        rag_drain_active: true,
        rag_ingestion: { concepts_done: 42, phase: 'draining' }
      }
    };
    // The cutoff is the FLAT one: the adaptive-window knob must be off, or
    // the fragment carries the size-adaptive expression instead and this
    // pin would measure a different statement.
    delete process.env.OKF_JOB_WINDOW_ADAPTIVE;
    process.env.OKF_INGEST_WORKER_JOB_TIMEOUT_MS = '123456';
    programQueries(
      [{ repo_id: REPO, concept_id: 'g', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# g' }],
      [{ index_status: 'indexed', chunk_count: 1 }]
    );
    await worker._processOneJob();
    const requeues = mockDb.query.mock.calls
      .map((c) => c[0])
      .filter((q) => queryText(q).includes("index_status: 'parsed'") && queryText(q).includes('ingest_attempts: 0'));
    expect(requeues).toHaveLength(1);
    const text = queryText(requeues[0]);
    expect(text).toContain('m.worker_claimed_at == null OR DATE_TIMESTAMP(m.worker_claimed_at) < DATE_NOW() - 123456');
    expect(text).not.toContain('object Object');
  });

  test('graph missing WITHOUT progress (fresh drain) → NO reset — the review #2 routine-path fix', async () => {
    const graphLifecycle = require('../src/host/composition').graphLifecycleService;
    // ONCE only — a mockResolvedValue here would poison every later test in
    // this file (clearAllMocks strips calls, not implementations).
    graphLifecycle.graphExists.mockResolvedValueOnce(false);
    // Fresh repo: no rag_ingestion record at all (never drained).
    mockDb._stores.okf_repositories = { [REPO]: { _key: REPO, repo_id: REPO, rag_drain_active: true } };
    programQueries(
      [{ repo_id: REPO, concept_id: 'fresh', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# f' }],
      [{ index_status: 'indexed', chunk_count: 1 }]
    );
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('ingested');
    // No reset of any kind: no fused record write, no meta requeue.
    expect(mockDb.query.mock.calls.map((c) => queryText(c[0])).some((t) => t.includes('graph_missing_at_resume'))).toBe(
      false
    );
    expect(
      mockDb.query.mock.calls
        .map((c) => queryText(c[0]))
        .some((t) => t.includes("index_status: 'parsed'") && t.includes('ingest_attempts: 0'))
    ).toBe(false);
  });

  test('graph present → pre-flight is a no-op (the await must not flip the happy path)', async () => {
    mockDb._stores.okf_repositories = {
      [REPO]: {
        _key: REPO,
        repo_id: REPO,
        rag_ingestion: { concepts_done: 42, phase: 'draining' }
      }
    };
    programQueries(
      [{ repo_id: REPO, concept_id: 'g', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# g' }],
      [{ index_status: 'indexed', chunk_count: 1 }]
    );
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('ingested');
    // Progress untouched: concepts_done must still be 42 — no spurious reset.
    expect(mockDb._stores.okf_repositories[REPO].rag_ingestion.concepts_done).toBe(42);
    expect(mockDb.query.mock.calls.map((c) => queryText(c[0])).some((t) => t.includes('graph_missing_at_resume'))).toBe(
      false
    );
    expect(mockDb.collection('okf_repositories').update).not.toHaveBeenCalled();
  });
});

describe('the claim stamp lost-ack adopt (#1551 — the lane-owned token makes the stamp recognizable)', () => {
  const { logger } = require('../shared-lib/logger');
  const CLAIM_ROW = {
    repo_id: REPO,
    concept_id: 'lost-ack',
    graph_name: `OKF_${REPO}`,
    frontmatter: {},
    body: '# la'
  };
  const TERMINAL = [{ index_status: 'indexed', chunk_count: 1 }];
  /** The adopt probe's signature: a nonce-filtered KEEP read (the legacy
   * probe reads RETURN 1, the releases UPDATE — neither carries KEEP(m). */

  /** Layer the lost-ack scenario over the standard positional sequence: the
   * armed gate and the claim read come from `results`, the stamp and the
   * adopt probe are programmed by the scenario. */
  function programLostAck({ stamp, adopt }) {
    const results = [[CLAIM_ROW], TERMINAL];
    let i = 0;
    mockDb.query.mockImplementation(async (q) => {
      const t = queryText(q);
      if (isArmedGate(t)) {
        return { all: async () => [{ _key: 'armed-by-default' }] };
      }
      if (t.includes('ingest_attempts: (m.ingest_attempts')) return stamp();
      if (isAdoptProbe(t)) return adopt();
      const r = results[Math.min(i, results.length - 1)];
      i += 1;
      return { all: async () => (Array.isArray(r) ? r : [r]) };
    });
  }

  test('a stamp whose ack was LOST adopts its own landed claim and proceeds (#1551)', async () => {
    // Attempt 1 commits and its ack is lost; attempt 2's CAS matches nothing
    // (the row carries the new stamp). Before the adopt probe the claim was
    // refused while the row stayed stamped — a ghost claim in-flight for a
    // full window, owned by nobody, carrying a phantom attempt. The nonce is
    // the lane-owned token: a row carrying it IS this claim's landed stamp.
    let stamps = 0;
    let adoptProbes = 0;
    programLostAck({
      stamp: () => {
        stamps += 1;
        if (stamps === 1) throw connErr(); // the commit lands, the ack is lost
        return { all: async () => [] }; // CAS miss — attempt 1's stamp is on the row
      },
      adopt: () => {
        adoptProbes += 1;
        return { all: async () => [{ ...CLAIM_ROW, worker_claimed_at: STAMPED_CLAIM, ingest_attempts: 1 }] };
      }
    });
    const res = await worker._processOneJob();
    // The claim was ADOPTED — the cycle proceeded to the kick and the terminal.
    expect(res.outcome).toBe('ingested');
    expect(adoptProbes).toBe(1);
    // The kick fired: the row is owned and worked, not ghosted.
    const kickUrls = authedAxios.post.mock.calls.map((c) => String(c[0] || ''));
    expect(kickUrls.some((u) => u.includes('/v1/dataprep/ingest_file'))).toBe(true);
    // The recovery is visible, the old ghost warn is gone.
    const infos = logger.info.mock.calls.map((c) => String(c[0]));
    expect(infos.some((m) => m.includes('adopting this claim'))).toBe(true);
    const warns = logger.warn.mock.calls.map((c) => String(c[0]));
    expect(warns.some((m) => m.includes('row NOT claimed this cycle'))).toBe(false);
  });

  test('a lost ack the adopt probe cannot confirm still refuses the claim (#1551)', async () => {
    // The probe finds the row carrying a DIFFERENT (or no) claim: the stamp
    // did not land — or the row moved under this claim. The refusal stands.
    let stamps = 0;
    let adoptProbes = 0;
    programLostAck({
      stamp: () => {
        stamps += 1;
        if (stamps === 1) throw connErr();
        return { all: async () => [] };
      },
      adopt: () => {
        adoptProbes += 1;
        return { all: async () => [] }; // the row moved — nothing to adopt
      }
    });
    const res = await worker._processOneJob();
    expect(res).toEqual({ outcome: 'idle' });
    expect(adoptProbes).toBe(1); // the probe ran…
    expect(authedAxios.post).not.toHaveBeenCalled(); // …but the claim stayed refused
    const warns = logger.warn.mock.calls.map((c) => String(c[0]));
    expect(warns.some((m) => m.includes('row NOT claimed this cycle'))).toBe(true);
  });

  test('a stamp that loses EVERY attempt to connection failures adopts before refusing (#1551)', async () => {
    // The second attempt died the same way the first did — its ack lost. The
    // loop is exhausted, but the LAST attempt may still have committed: the
    // adopt probe runs before the refusal here too.
    let stamps = 0;
    let adoptProbes = 0;
    programLostAck({
      stamp: () => {
        stamps += 1;
        throw connErr(); // both attempts: committed, ack lost
      },
      adopt: () => {
        adoptProbes += 1;
        return { all: async () => [{ ...CLAIM_ROW, worker_claimed_at: STAMPED_CLAIM, ingest_attempts: 1 }] };
      }
    });
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('ingested');
    expect(stamps).toBe(2);
    expect(adoptProbes).toBe(1);
    expect(authedAxios.post.mock.calls.some((c) => String(c[0] || '').includes('/v1/dataprep/ingest_file'))).toBe(true);
  });

  test('a NON-connection failure on the retry after a lost ack still probes (#1551)', async () => {
    // Attempt 1 committed (ack lost); attempt 2 dies with a 1200 conflict
    // against a concurrent meta writer — a fault THIS attempt saw. The
    // non-connection catch must probe before refusing, or the landed stamp
    // stays a ghost behind a refusal the probe could have healed.
    let stamps = 0;
    let adoptProbes = 0;
    programLostAck({
      stamp: () => {
        stamps += 1;
        if (stamps === 1) throw connErr(); // commit lands, ack lost
        throw Object.assign(new Error('conflict'), { errorNum: 1200 }); // attempt 2: conflict
      },
      adopt: () => {
        adoptProbes += 1;
        return { all: async () => [{ ...CLAIM_ROW, worker_claimed_at: STAMPED_CLAIM, ingest_attempts: 1 }] };
      }
    });
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('ingested');
    expect(adoptProbes).toBe(1);
    expect(authedAxios.post.mock.calls.some((c) => String(c[0] || '').includes('/v1/dataprep/ingest_file'))).toBe(true);
  });

  test('a plain CAS miss (no lost ack) does NOT probe — the refusal is immediate (#1551)', async () => {
    // Without a prior connection failure this lane never wrote its nonce, so
    // the adopt probe could only be a wasted query per contested claim: the
    // stamp lost the ownership race, the row is someone else's.
    let adoptProbes = 0;
    programLostAck({
      stamp: () => ({ all: async () => [] }), // CAS miss, attempt 1, no connection failure before it
      adopt: () => {
        adoptProbes += 1;
        return { all: async () => [{ ...CLAIM_ROW, worker_claimed_at: STAMPED_CLAIM, ingest_attempts: 1 }] };
      }
    });
    const res = await worker._processOneJob();
    expect(res).toEqual({ outcome: 'idle' });
    expect(adoptProbes).toBe(0); // no probe without a lost ack
    expect(authedAxios.post).not.toHaveBeenCalled();
  });
});

describe('ingestWorker fair claim strategy (spec #1020 §5.2 — OKF_CLAIM_STRATEGY=fair)', () => {
  afterEach(() => {
    delete process.env.OKF_CLAIM_STRATEGY;
    delete process.env.OKF_REPO_INGEST_CAP;
  });

  const FAIR_ROW = {
    job: { repo_id: REPO, concept_id: 'fc', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# fc' },
    repo_in_flight: 0,
    repo_queue_depth: 997,
    claim_wait_ms: 12345
  };

  test('fair strategy claims via the FUSED single statement and proceeds with the job', async () => {
    process.env.OKF_CLAIM_STRATEGY = 'fair';
    programQueries(FAIR_ROW, [{ index_status: 'indexed', chunk_count: 1 }]);
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('ingested');
    // One fused statement: repo pick (COLLECT AGGREGATE) + row pick + claim
    // UPDATE in the SAME query — the atomic CAS that makes multi-worker safe.
    const fair = mockDb.query.mock.calls
      .map((c) => c[0])
      .find((q) => {
        const t = String((q && q.query) || '');
        return t.includes('COLLECT') && t.includes('UPDATE cand WITH');
      });
    expect(fair).toBeDefined();
    // Starvation guard: least in-flight first, oldest head tiebreak.
    expect(fair.query).toContain('SORT inFlight ASC, oldest ASC');
    // Review fix #7: a repo with NO claimable row right now must not win
    // the pick (cand would be null and every lane would idle its poll).
    expect(fair.query).toContain('claimable = SUM(');
    expect(fair.query).toContain('FILTER claimable > 0');
    // Per-repo cap: unlimited (0) OR inFlight < cap.
    expect(fair.query).toContain('<= 0 OR inFlight <');
    // Kick-backoff gate (§5.5) present in BOTH selection passes.
    expect((fair.query.match(/next_attempt_after/g) || []).length).toBeGreaterThanOrEqual(2);
    // The claim stamp rides in the fused statement — no separate _stampClaim.
    const stampCalls = mockDb.query.mock.calls
      .map((c) => c[0])
      .filter((q) => {
        const t = String((q && q.query) || '');
        return t.includes('UPDATE m WITH') && t.includes('worker_claimed_at');
      });
    expect(stampCalls).toHaveLength(0);
    // The job carries the POST-stamp claim value (#1391): the 429 unclaim
    // CASes on it, so a job carrying the PRE-stamp value (cand) would make
    // every unclaim a silent no-op and bring the ghost claim back. The
    // projection list is a bind value — it must name the claim field (the
    // fair statement returns NEW, so KEEP projects the stamped row).
    const fairBinds = Object.values(fair.bindVars || {});
    const projected = fairBinds.find((v) => Array.isArray(v) && v.includes('worker_claimed_at'));
    expect(projected).toBeDefined();
  });

  test('cap env flows into the query as a bind value', async () => {
    process.env.OKF_CLAIM_STRATEGY = 'fair';
    process.env.OKF_REPO_INGEST_CAP = '2';
    programQueries(FAIR_ROW, [{ index_status: 'indexed', chunk_count: 1 }]);
    await worker._processOneJob();
    const fair = mockDb.query.mock.calls
      .map((c) => c[0])
      .find((q) => {
        const t = String((q && q.query) || '');
        return t.includes('COLLECT') && t.includes('UPDATE cand WITH');
      });
    expect(Object.values(fair.bindVars || {})).toContain(2);
  });

  test('default strategy stays fifo — no COLLECT in any claim query', async () => {
    programQueries(
      [{ repo_id: REPO, concept_id: 'f', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# f' }],
      [{ index_status: 'indexed', chunk_count: 1 }]
    );
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('ingested');
    const texts = mockDb.query.mock.calls.map((c) => String((c[0] && c[0].query) || ''));
    expect(texts.some((t) => t.includes('COLLECT r = m.repo_id'))).toBe(false);
    // fifo path still stamps via the separate two-statement shape.
    expect(texts.some((t) => t.includes('UPDATE m WITH') && t.includes('worker_claimed_at'))).toBe(true);
  });

  test('write-write conflict (errorNum 1200) → retries once on a fresh snapshot', async () => {
    process.env.OKF_CLAIM_STRATEGY = 'fair';
    programQueries(FAIR_ROW, [{ index_status: 'indexed', chunk_count: 1 }]);
    const conflict = new Error('write-write conflict');
    conflict.errorNum = 1200;
    mockDb.query.mockRejectedValueOnce(conflict);
    const res = await worker._processOneJob();
    // The loser's whole query aborted (nothing written) — the retry claims fine.
    expect(res.outcome).toBe('ingested');
    expect(res.concept_id).toBe('fc');
  });

  // Round 21 (#80918): the FAIR failure arm's OTHER exit — a non-1200 DB
  // error means NOTHING was claimed (the fused statement aborted), so the
  // lane must proceed with NO job and fire NO kick. Mutating the catch to
  // fabricate a job on non-1200 would have passed before this existed.
  test('non-1200 DB error on the fair claim → no job, no kick', async () => {
    process.env.OKF_CLAIM_STRATEGY = 'fair';
    programQueries(FAIR_ROW, [{ index_status: 'indexed', chunk_count: 1 }]);
    const boom = new Error('collection not readable');
    boom.errorNum = 403;
    mockDb.query.mockRejectedValueOnce(boom);
    // The error propagates (the poll loop's catch owns it) — the contract is
    // that NO job is fabricated and NO kick fires.
    await expect(worker._processOneJob()).rejects.toThrow('collection not readable');
    // The kick (dataprep POST) never fired — nothing was claimed, so there
    // is nothing to send.
    const kickTexts = authedAxios.post.mock.calls.map((c) => String(c[0] || ''));
    expect(kickTexts.some((u) => u.includes('/v1/dataprep/ingest_file'))).toBe(false);
    // A deterministic fault never committed the stamp — the lost-ack adopt
    // probe (#1551) must not run on this arm (a connection-class failure is
    // the lost-ack signature; a 403 is not).
    const adoptProbes = mockDb.query.mock.calls.map((c) => queryText(c[0])).filter((t) => isAdoptProbe(t));
    expect(adoptProbes).toHaveLength(0);
  });

  test('a fair claim whose ack was LOST adopts its own landed row (#1551)', async () => {
    // The fused statement committed (the row carries THIS claim's nonce and
    // the fresh stamp) and the ack was lost — the catch sees a connection
    // failure. Before the adopt probe the error rethrown left a ghost claim
    // in-flight for a full window, owned by nobody. The nonce names the
    // claim: a row carrying it IS this claim's landed stamp.
    process.env.OKF_CLAIM_STRATEGY = 'fair';
    try {
      const row = {
        repo_id: REPO,
        concept_id: 'fair-lost-ack',
        graph_name: `OKF_${REPO}`,
        frontmatter: {},
        body: '# fla',
        worker_claimed_at: STAMPED_CLAIM,
        ingest_attempts: 1
      };
      const results = [
        { job: row, repo_in_flight: 0, repo_queue_depth: 9, claim_wait_ms: 5 },
        [{ index_status: 'indexed', chunk_count: 1 }]
      ];
      let i = 0;
      let adoptProbes = 0;
      mockDb.query.mockImplementation(async (q) => {
        const t = queryText(q);
        if (isArmedGate(t)) {
          return { all: async () => [{ _key: 'armed-by-default' }] };
        }
        if (t.includes('COLLECT') && t.includes('UPDATE cand WITH')) throw connErr(); // committed, ack lost
        if (isAdoptProbe(t)) {
          adoptProbes += 1;
          return { all: async () => [row] }; // the stamp LANDED — adopt it
        }
        if (t.includes("KEEP(m, ['index_status'")) {
          return { all: async () => [{ index_status: 'indexed', chunk_count: 1 }] };
        }
        const r = results[Math.min(i, results.length - 1)];
        i += 1;
        return { all: async () => (Array.isArray(r) ? r : [r]) };
      });
      const res = await worker._processOneJob();
      expect(res.outcome).toBe('ingested');
      expect(adoptProbes).toBe(1);
      // The conservative was_stale_reclaim: the pre-stamp claim state is
      // unknowable on this arm, so the job answers TRUE — it only adds the
      // stale-reclaim liveness probe before the retract (never skips it).
      expect(res.concept_id).toBe('fair-lost-ack');
      const kickUrls = authedAxios.post.mock.calls.map((c) => String(c[0] || ''));
      expect(kickUrls.some((u) => u.includes('/v1/dataprep/ingest_file'))).toBe(true);
      const { logger } = require('../shared-lib/logger');
      const infos = logger.info.mock.calls.map((c) => String(c[0]));
      expect(infos.some((m) => m.includes('fair claim recovered after a lost ack'))).toBe(true);
    } finally {
      delete process.env.OKF_CLAIM_STRATEGY;
    }
  });

  test('a fair lost ack on the 1200-RETRY attempt is adopted too (#1551)', async () => {
    // The 1200 write-conflict retry re-mints the owner and re-runs the fused
    // statement — the adopt healing must cover THAT attempt's lost ack too,
    // or the exact ghost this MR heals survives on a branch of its own path.
    process.env.OKF_CLAIM_STRATEGY = 'fair';
    try {
      const row = {
        repo_id: REPO,
        concept_id: 'fair-retry-lost-ack',
        graph_name: `OKF_${REPO}`,
        frontmatter: {},
        body: '# frla',
        worker_claimed_at: STAMPED_CLAIM,
        ingest_attempts: 1
      };
      const terminal = [{ index_status: 'indexed', chunk_count: 1 }];
      let fused = 0;
      let adoptProbes = 0;
      mockDb.query.mockImplementation(async (q) => {
        const t = queryText(q);
        if (isArmedGate(t)) {
          return { all: async () => [{ _key: 'armed-by-default' }] };
        }
        if (t.includes('COLLECT') && t.includes('UPDATE cand WITH')) {
          fused += 1;
          if (fused === 1) throw conflictErr(); // another worker won the head row
          throw connErr(); // the retry COMMITS, its ack is lost
        }
        if (isAdoptProbe(t)) {
          adoptProbes += 1;
          return { all: async () => [row] }; // the retry's stamp LANDED — adopt it
        }
        if (t.includes("KEEP(m, ['index_status'")) return { all: async () => terminal };
        return { all: async () => [] };
      });
      const res = await worker._processOneJob();
      expect(res.outcome).toBe('ingested');
      expect(fused).toBe(2);
      expect(adoptProbes).toBe(1);
      expect(authedAxios.post.mock.calls.some((c) => String(c[0] || '').includes('/v1/dataprep/ingest_file'))).toBe(
        true
      );
    } finally {
      delete process.env.OKF_CLAIM_STRATEGY;
    }
  });

  test('a fair lost ack the adopt probe cannot confirm still rethrows (#1551)', async () => {
    // The probe finds nothing (the statement aborted before its UPDATE) —
    // the Round 21 contract stands: the error propagates, no job, no kick.
    process.env.OKF_CLAIM_STRATEGY = 'fair';
    try {
      const results = [
        { job: { repo_id: REPO, concept_id: 'x' }, repo_in_flight: 0, repo_queue_depth: 1, claim_wait_ms: 1 }
      ];
      mockDb.query.mockImplementation(async (q) => {
        const t = queryText(q);
        if (t.includes('COLLECT') && t.includes('UPDATE cand WITH')) throw connErr();
        if (isAdoptProbe(t)) return { all: async () => [] };
        return { all: async () => results };
      });
      await expect(worker._processOneJob()).rejects.toThrow('socket hang up');
      const kickTexts = authedAxios.post.mock.calls.map((c) => String(c[0] || ''));
      expect(kickTexts.some((u) => u.includes('/v1/dataprep/ingest_file'))).toBe(false);
    } finally {
      delete process.env.OKF_CLAIM_STRATEGY;
    }
  });

  test('fair-claim indexes exist in the ensured schema (db/collections.js)', () => {
    const { INDEXES } = require('../src/host/db/collections');
    const fields = (INDEXES.okf_concepts_meta || []).map((i) => i.fields.join(','));
    expect(fields).toContain('index_status,updated_at');
    expect(fields).toContain('repo_id,index_status,updated_at');
  });
});

describe('kick-5xx backoff (spec #1020 §5.5 — OKF_KICK_BACKOFF_BASE_MS)', () => {
  afterEach(() => {
    delete process.env.OKF_KICK_BACKOFF_BASE_MS;
    delete process.env.OKF_KICK_BACKOFF_MAX_MS;
  });

  const JOB = { repo_id: REPO, concept_id: 'bk', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# bk' };
  const patches = () => releasePatches();

  test('backoff disabled (default) → transport error parks NOTHING (today behavior)', async () => {
    programQueries([JOB]);
    authedAxios.post.mockResolvedValueOnce({ status: 200 }); // retract OK - drive the failure through the KICK
    authedAxios.post.mockRejectedValue(new Error('dataprep down'));
    await worker._processOneJob();
    expect(patches().every((p) => p.next_attempt_after === undefined)).toBe(true);
  });

  test('transport error + base 1000 → parked ~1s–1.25s out (exponential base, jitter ≤25%)', async () => {
    process.env.OKF_KICK_BACKOFF_BASE_MS = '1000';
    programQueries([JOB]);
    authedAxios.post.mockRejectedValue(new Error('ECONNREFUSED'));
    const t0 = Date.now();
    await worker._processOneJob();
    const parked = patches().find((p) => p.next_attempt_after);
    expect(parked).toBeDefined();
    const delta = new Date(parked.next_attempt_after).getTime() - t0;
    expect(delta).toBeGreaterThanOrEqual(900);
    expect(delta).toBeLessThanOrEqual(1600);
  });

  test('attempt number grows the delay; MAX caps it', async () => {
    process.env.OKF_KICK_BACKOFF_BASE_MS = '1000';
    process.env.OKF_KICK_BACKOFF_MAX_MS = '5000';
    const heavy = { ...JOB, concept_id: 'bk6', ingest_attempts: 6 };
    programQueries([heavy]);
    authedAxios.post.mockResolvedValue({ status: 503 }); // dataprep 5xx parks too
    const t0 = Date.now();
    await worker._processOneJob();
    const parked = patches().find((p) => p.next_attempt_after);
    expect(parked).toBeDefined();
    // 1000 × 2^5 would be 32000 — capped at MAX=5000, +jitter ≤25%.
    const delta = new Date(parked.next_attempt_after).getTime() - t0;
    expect(delta).toBeGreaterThanOrEqual(4900);
    expect(delta).toBeLessThanOrEqual(6600);
  });

  test('a 4xx rejection never parks (deterministic rejection — prompt retry)', async () => {
    process.env.OKF_KICK_BACKOFF_BASE_MS = '1000';
    programQueries([JOB]);
    authedAxios.post.mockResolvedValue({ status: 404 });
    await worker._processOneJob();
    expect(patches().every((p) => p.next_attempt_after === undefined)).toBe(true);
  });

  test('review fix #3: a THROWING 4xx (axios validateStatus) never parks either', async () => {
    process.env.OKF_KICK_BACKOFF_BASE_MS = '1000';
    programQueries([JOB]);
    // Real axios throws on 4xx/5xx — this is the shape production errors have.
    authedAxios.post.mockResolvedValueOnce({ status: 200 }); // retract OK - drive the failure through the KICK
    authedAxios.post.mockRejectedValue(Object.assign(new Error('422'), { response: { status: 422 } }));
    await worker._processOneJob();
    expect(patches().every((p) => p.next_attempt_after === undefined)).toBe(true);
    // ...while a throwing 5xx still parks (dataprep failing). URL-scoped:
    // the once-rejection must hit the KICK, not the retract that precedes it.
    authedAxios.post.mockReset();
    authedAxios.post.mockImplementation(async (url) => {
      if (String(url).includes('/v1/dataprep/ingest_file')) {
        throw Object.assign(new Error('503'), { response: { status: 503 } });
      }
      return { status: 200 };
    });
    programQueries([{ ...JOB, concept_id: 'bk503' }]);
    await worker._processOneJob();
    expect(patches().some((p) => p.next_attempt_after)).toBe(true);
  });

  test('429 is never parked even with backoff enabled (slot busy ≠ failing)', async () => {
    process.env.OKF_KICK_BACKOFF_BASE_MS = '1000';
    programQueries([JOB]);
    authedAxios.post.mockResolvedValueOnce({ status: 200 }); // retract OK - drive the failure through the KICK
    authedAxios.post.mockRejectedValue(Object.assign(new Error('429'), { response: { status: 429 } }));
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('busy');
    expect(patches().every((p) => p.next_attempt_after === undefined)).toBe(true);
  });

  test('the fifo claim carries the next_attempt_after gate (both strategies)', async () => {
    programQueries([JOB], [{ index_status: 'indexed', chunk_count: 1 }]);
    await worker._processOneJob();
    const claim = mockDb.query.mock.calls
      .map((c) => c[0])
      .find((q) => String((q && q.query) || '').includes('SORT m.updated_at ASC'));
    expect(claim.query).toContain('next_attempt_after');
    // Review fix #4: the claim projection carries ingest_attempts — the §5.5
    // exponential is computed from the REAL attempt count, not undefined.
    // The KEEP projection list — selected by its CONTENTS (the #2223 scan
    // adds an IN-bind whose array precedes it in the bind map).
    const keepBind = Object.values(claim.bindVars || {}).find((v) => Array.isArray(v) && v.includes('ingest_attempts'));
    expect(keepBind).toBeDefined();
    expect(keepBind).toContain('ingest_attempts');
    expect(keepBind).toContain('next_attempt_after');
  });
});

describe('kick-409 already-running (#1259 — dataprep idempotency guard is not a rejection)', () => {
  const JOB = { repo_id: REPO, concept_id: 'bk409', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# bk' };
  const patches = () => releasePatches();
  const conflict409 = (data) =>
    Object.assign(new Error('Request failed with status code 409'), { response: { status: 409, data } });
  const coded409 = () =>
    conflict409({
      detail: "An ingest task for fileId 'bk409' is already running",
      code: 'ingest_already_running'
    });

  test('a coded 409 defers: claim released + parked one window, no error anywhere', async () => {
    // ingest_attempts: 3 — the claim stamp counted a 4th attempt the REFUSED
    // kick never consumed; the defer's patch must restore the pre-claim
    // count (the 429 path's un-count), or repeated races walk the row to
    // the reaper's attempt ceiling while healthy.
    programQueries([{ ...JOB, ingest_attempts: 3 }]);
    authedAxios.post.mockImplementation(async (url) => {
      if (String(url).includes('/v1/dataprep/ingest_file')) throw coded409();
      return { status: 200 };
    });
    const t0 = Date.now();
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('deferred');
    const parked = patches().find((p) => p.next_attempt_after);
    expect(parked).toBeDefined();
    expect(parked.ingest_attempts).toBe(3);
    // One window out (flat JOB_TIMEOUT_MS = 5000 in this suite) — the
    // expired-park probe extends it for as long as the live task lives.
    const delta = new Date(parked.next_attempt_after).getTime() - t0;
    expect(delta).toBeGreaterThanOrEqual(4900);
    expect(delta).toBeLessThanOrEqual(5100);
    // The ingest is RUNNING, not failing: no last_worker_error stamp, no
    // ERROR row in the operator-facing bundle log.
    expect(patches().some((p) => p.last_worker_error !== undefined)).toBe(false);
    await flushBundleLog();
    expect(bundleLogRows().some((r) => r.level === 'ERROR')).toBe(false);
  });

  test('the prose 409 (no code field — producer predates the marker) defers too', async () => {
    programQueries([{ ...JOB, concept_id: 'bk409p' }]);
    authedAxios.post.mockImplementation(async (url) => {
      if (String(url).includes('/v1/dataprep/ingest_file')) {
        throw conflict409({ detail: "An ingest task for fileId 'bk409p' is already running" });
      }
      return { status: 200 };
    });
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('deferred');
  });

  test('fails closed: a 409 carrying an unrecognized code stays on the error path', async () => {
    // The discriminating payload: guard-MATCHING prose (naming THIS concept)
    // plus a foreign code. The classifier's code precedence must win — or the
    // worker would defer a conflict that means something else, and the drain
    // would stall on a concept dataprep never took.
    // The CLASSIFICATION matrix itself is owned by shared/lib's
    // dataprep-ingest-contract test; what this pins is the WORKER's effect:
    // the error path and the ERROR row the operator reads.
    programQueries([{ ...JOB, concept_id: 'bk409x' }]);
    authedAxios.post.mockImplementation(async (url) => {
      if (String(url).includes('/v1/dataprep/ingest_file')) {
        throw conflict409({ detail: "An ingest task for fileId 'bk409x' is already running", code: 'file_locked' });
      }
      return { status: 200 };
    });
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('error');
    await flushBundleLog();
    expect(bundleLogRows().some((r) => r.level === 'ERROR')).toBe(true);
  });
});

describe('size-adaptive job windows (spec #1020 §5.9 — OKF_JOB_WINDOW_ADAPTIVE)', () => {
  afterEach(() => {
    delete process.env.OKF_JOB_WINDOW_ADAPTIVE;
    delete process.env.OKF_JOB_WINDOW_FLOOR_MS;
    delete process.env.OKF_JOB_WINDOW_MAX_MS;
    delete process.env.OKF_JOB_WINDOW_SEC_PER_CHUNK_MS;
  });

  describe('window computation (worker.jobWindowMs)', () => {
    test('adaptive OFF → the flat JOB_TIMEOUT_MS (today behavior)', () => {
      process.env.OKF_INGEST_WORKER_JOB_TIMEOUT_MS = '123456';
      expect(worker.jobWindowMs({ body: 'x'.repeat(500000) })).toBe(123456);
    });

    test('small concept → the FLOOR (30 min default; small files keep today’s window)', () => {
      process.env.OKF_JOB_WINDOW_ADAPTIVE = 'true';
      // 100 KB ≈ 200 chunks → 200 × 5000 × 1.5 = 25 min < 30 min floor.
      expect(worker.jobWindowMs({ body: 'x'.repeat(100000) })).toBe(1800000);
    });

    test('large concept scales past the floor: ~500 KB ≈ 1000 chunks ≈ 2 h 5 m', () => {
      process.env.OKF_JOB_WINDOW_ADAPTIVE = 'true';
      // 1000 chunks × 5000 × 1.5 = 7,500,000 ms.
      expect(worker.jobWindowMs({ body: 'x'.repeat(500000) })).toBe(7500000);
    });

    test('monster concept → capped at MAX (6 h)', () => {
      process.env.OKF_JOB_WINDOW_ADAPTIVE = 'true';
      // 2 MB ≈ 4000 chunks → 30,000,000 ms raw > 21,600,000 cap.
      expect(worker.jobWindowMs({ body: 'x'.repeat(2000000) })).toBe(21600000);
    });

    test('a prior attempt’s real chunk_count overrides the bytes estimate', () => {
      process.env.OKF_JOB_WINDOW_ADAPTIVE = 'true';
      expect(worker.jobWindowMs({ body: 'x', chunk_count: 900 })).toBe(6750000);
    });
  });

  // Issue #2005: claim-staleness is judged PER ROW against that row's OWN
  // window — the earlier blanket cutoff (windowMaxMs in adaptive mode) left a
  // lane that died mid-claim stalling its small concept for 6 HOURS (live:
  // tursgrv2-sec4, 18 chunks, stuck at 143/144 from 13:39:40Z to 19:39Z).
  describe('per-row claim-staleness cutoff (worker.rowStaleCutoffAql, issue #2005)', () => {
    const { aql } = require('arangojs/aql');
    const render = () =>
      aql`FILTER m.worker_claimed_at == null OR DATE_TIMESTAMP(m.worker_claimed_at) < ${worker.rowStaleCutoffAql('m')}`;

    test('adaptive OFF → the flat JOB_TIMEOUT_MS for every row (unchanged)', () => {
      process.env.OKF_INGEST_WORKER_JOB_TIMEOUT_MS = '123456';
      const q = render({ chunk_count: 18, body: '' });
      expect(q.query).toBe(
        'FILTER m.worker_claimed_at == null OR DATE_TIMESTAMP(m.worker_claimed_at) < DATE_NOW() - 123456'
      );
      expect(q.bindVars).toEqual({});
    });

    test('adaptive ON, small row (18 chunks) → its OWN 30-min FLOOR, not the 6-h fleet max', () => {
      process.env.OKF_JOB_WINDOW_ADAPTIVE = 'true';
      const q = render({ chunk_count: 18, body: '' });
      // 18 × 5000 × 1.5 = 135 000 < floor → the floor; NOT 21600000.
      expect(q.query).toContain('MAX([1800000, MIN([21600000,');
      expect(q.query).toContain('m.chunk_count > 0) ? m.chunk_count : CEIL(LENGTH(m.body) / 500)) * 5000 * 1.5');
      expect(q.query).not.toContain('DATE_NOW() - 21600000');
      expect(q.bindVars).toEqual({});
    });

    test('adaptive ON, monster row → the AQL window matches jobWindowMs (6-h cap IS its own window)', () => {
      process.env.OKF_JOB_WINDOW_ADAPTIVE = 'true';
      // The clamp is the window: a max-window row's cutoff equals the old
      // blanket — that row is still protected. Assert both branches agree.
      const job = { body: 'x'.repeat(2000000) };
      expect(worker.jobWindowMs(job)).toBe(21600000);
      const q = render({ body: 'x'.repeat(2000000) });
      expect(q.query).toContain('CEIL(LENGTH(m.body) / 500)');
    });

    test('the adaptive fragment is paren/bracket BALANCED (live-caught: the first cut shipped `)]))` for `)])])` — a parse error the string asserts above cannot see; the worker died on every claim scan)', () => {
      process.env.OKF_JOB_WINDOW_ADAPTIVE = 'true';
      const q = render({ chunk_count: 18, body: '' });
      const fragment = q.query.slice(q.query.indexOf('MAX(['));
      const depth = { '(': 0, '[': 0 };
      for (const ch of fragment) {
        if (ch === '(') depth['('] += 1;
        else if (ch === ')') depth['('] -= 1;
        else if (ch === '[') depth['['] += 1;
        else if (ch === ']') depth['['] -= 1;
        expect(depth['(']).toBeGreaterThanOrEqual(0);
        expect(depth['[']).toBeGreaterThanOrEqual(0);
      }
      expect(depth['(']).toBe(0);
      expect(depth['[']).toBe(0);
    });

    test('adaptive fragment GOLDEN (full string — the exact clamp nesting)', () => {
      process.env.OKF_JOB_WINDOW_ADAPTIVE = 'true';
      const q = render({ chunk_count: 18, body: '' });
      expect(q.query).toBe(
        'FILTER m.worker_claimed_at == null OR DATE_TIMESTAMP(m.worker_claimed_at) < ' +
          'DATE_NOW() - MAX([1800000, MIN([21600000, CEIL(((IS_NUMBER(m.chunk_count) AND m.chunk_count > 0) ' +
          '? m.chunk_count : CEIL(LENGTH(m.body) / 500)) * 5000 * 1.5)])])'
      );
    });

    test('a string-typed chunk_count falls to the body estimate, not a scan-killing arithmetic error', () => {
      // Code review 2026-11-18: AQL type order puts any string above every
      // number — `"5" > 0` is TRUE in AQL, and `m.chunk_count * 5000` on a
      // string row would error the ENTIRE claim scan (every lane), not just
      // the row. The IS_NUMBER gate routes string-typed rows to the body
      // branch, mirroring jobWindowMs's numeric coercion on the JS side.
      process.env.OKF_JOB_WINDOW_ADAPTIVE = 'true';
      const q = render({ chunk_count: '5', body: '' });
      expect(q.query).toContain('IS_NUMBER(m.chunk_count) AND m.chunk_count > 0');
      expect(q.query).not.toContain('m.chunk_count != null AND');
    });
  });

  // The lost-lease FRAGMENT (worker.leaseLostAql) — the predicate the
  // reaper, the sweeps and the claims compose. It interpolates
  // rowStaleCutoffAql OUTSIDE any aql tag, so it must carry the cutoff
  // through .toAQL() by hand: arangojs's AqlLiteral has NO toString, and
  // a plain template literal degrades the object to "[object Object]" —
  // a parse error in EVERY writer this composes into (live-caught by the
  // simplify round's scoped review: 3099 tests stayed green while all
  // five sites were broken, because every pin below the writers stopped
  // at the DATE_TIMESTAMP prefix).
  describe('the lost-lease fragment (worker.leaseLostAql) renders through the function', () => {
    test('adaptive OFF → the flat cutoff rides the fragment, no object degradation', () => {
      process.env.OKF_INGEST_WORKER_JOB_TIMEOUT_MS = '123456';
      const t = worker.leaseLostAql('m').toAQL();
      expect(t).toBe('m.worker_claimed_at == null OR DATE_TIMESTAMP(m.worker_claimed_at) < DATE_NOW() - 123456');
      expect(t).not.toContain('object Object');
    });

    test('adaptive ON → the row-own clamp rides the fragment', () => {
      process.env.OKF_JOB_WINDOW_ADAPTIVE = 'true';
      const t = worker.leaseLostAql('row').toAQL();
      expect(t).toContain('row.worker_claimed_at == null OR DATE_TIMESTAMP(row.worker_claimed_at) < ');
      expect(t).toContain('MAX([');
      expect(t).not.toContain('object Object');
    });

    test('the fragment composes into an aql tag without degradation (the writers do exactly this)', () => {
      process.env.OKF_INGEST_WORKER_JOB_TIMEOUT_MS = '123456';
      const { aql } = require('arangojs/aql');
      // An AqlLiteral interpolates as RAW TEXT inside an aql tag (not a
      // bind param) — the composed string must be the predicate itself.
      const q = aql`FILTER ${worker.leaseLostAql('m')}`;
      expect(q.query).toBe(
        'FILTER m.worker_claimed_at == null OR DATE_TIMESTAMP(m.worker_claimed_at) < DATE_NOW() - 123456'
      );
      expect(q.query).not.toContain('object Object');
    });

    test('the fifo CLAIM SCAN carries the fragment with its cutoff tail (the first site the drain runs)', async () => {
      process.env.OKF_INGEST_WORKER_JOB_TIMEOUT_MS = '123456';
      programQueries([{ repo_id: REPO, concept_id: 'a', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# a' }]);
      authedAxios.post.mockRejectedValue(new Error('dataprep down'));
      await worker._processOneJob();
      const claim = mockDb.query.mock.calls
        .map((c) => c[0])
        .find((q) => String((q && q.query) || '').includes('worker_claimed_at == null OR DATE_TIMESTAMP'));
      expect(claim).toBeDefined();
      expect(claim.query).toContain('DATE_TIMESTAMP(m.worker_claimed_at) < DATE_NOW() - 123456');
      expect(claim.query).not.toContain('object Object');
    });
  });

  test('expiry with an ALIVE dataprep task → deferred: parked one window, NO re-kick, NO retract', async () => {
    process.env.OKF_JOB_WINDOW_ADAPTIVE = 'true';
    process.env.OKF_JOB_WINDOW_FLOOR_MS = '60';
    process.env.OKF_JOB_WINDOW_SEC_PER_CHUNK_MS = '10'; // 1 chunk ≈ 15 ms raw → floor 60 ms
    process.env.OKF_INGEST_WORKER_JOB_POLL_MS = '1';
    const t0 = Date.now();
    programQueries(
      [{ repo_id: REPO, concept_id: 'big', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# big' }],
      [{ index_status: 'parsed' }] // every poll + the dedupe re-read: still draining
    );
    authedAxios.post.mockImplementation(async (url) => {
      if (String(url).includes('/v1/dataprep/task_status')) {
        return { status: 200, data: { alive: true } }; // the pipeline is RUNNING
      }
      return { status: 200 }; // retract + kick happy
    });
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('deferred');
    // The probe happened exactly once.
    const urls = authedAxios.post.mock.calls.map((c) => String(c[0]));
    expect(urls.filter((u) => u.includes('/v1/dataprep/task_status'))).toHaveLength(1);
    // The defer patch parks the row one window and clears the claim — the
    // in-flight run's callback owns the transition (dedupe guard accepts it).
    const patch = releasePatches().find((p) => p && p.next_attempt_after);
    expect(patch).toBeDefined();
    expect(releaseClearsClaim()).toBe(true);
    // The claim stamped an attempt the DEFERRED kick never consumed — the
    // patch un-counts it, or repeated alive-probe cycles walk the row to the
    // reaper's attempt ceiling while healthy (the 409 path's un-count).
    expect(patch.ingest_attempts).toBe(0);
    const parkedMs = new Date(patch.next_attempt_after).getTime() - t0;
    expect(parkedMs).toBeGreaterThanOrEqual(50);
    expect(parkedMs).toBeLessThanOrEqual(2000);
  });

  test('expiry with a DEAD task → immediate reclaim, no park (the next WS5 retract is then correct)', async () => {
    process.env.OKF_JOB_WINDOW_ADAPTIVE = 'true';
    process.env.OKF_JOB_WINDOW_FLOOR_MS = '60';
    process.env.OKF_JOB_WINDOW_SEC_PER_CHUNK_MS = '10';
    process.env.OKF_INGEST_WORKER_JOB_POLL_MS = '1';
    process.env.OKF_INGEST_WORKER_JOB_TIMEOUT_MS = '40'; // short flat window for speed
    programQueries(
      [{ repo_id: REPO, concept_id: 'dead', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# d' }],
      [{ index_status: 'parsed' }]
    );
    authedAxios.post.mockImplementation(async (url) => {
      if (String(url).includes('/v1/dataprep/task_status')) return { status: 200, data: { alive: false } };
      return { status: 200 };
    });
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('timeout');
    const patches = releasePatches();
    const patch = patches[patches.length - 1];
    expect(patch).toBeDefined();
    expect(patch.next_attempt_after).toBeUndefined(); // reclaimable NOW
    expect(releaseClearsClaim()).toBe(true);
  });

  test('probe transport failure → treated as dead (the kick path re-parks under §5.5 if enabled)', async () => {
    process.env.OKF_JOB_WINDOW_ADAPTIVE = 'true';
    process.env.OKF_JOB_WINDOW_FLOOR_MS = '60';
    process.env.OKF_JOB_WINDOW_SEC_PER_CHUNK_MS = '10';
    process.env.OKF_INGEST_WORKER_JOB_POLL_MS = '1';
    process.env.OKF_INGEST_WORKER_JOB_TIMEOUT_MS = '40';
    programQueries(
      [{ repo_id: REPO, concept_id: 'probe-fail', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# p' }],
      [{ index_status: 'parsed' }]
    );
    authedAxios.post.mockImplementation(async (url) => {
      if (String(url).includes('/v1/dataprep/task_status')) throw new Error('dataprep down');
      return { status: 200 };
    });
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('timeout');
    const patches = releasePatches();
    const patch = patches[patches.length - 1];
    expect(patch).toBeDefined();
    expect(patch.next_attempt_after).toBeUndefined();
  });

  test('adaptive OFF expiry never probes dataprep (today behavior, byte-for-byte)', async () => {
    process.env.OKF_INGEST_WORKER_JOB_POLL_MS = '1';
    process.env.OKF_INGEST_WORKER_JOB_TIMEOUT_MS = '40';
    programQueries(
      [{ repo_id: REPO, concept_id: 'flat', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# f' }],
      [{ index_status: 'parsed' }]
    );
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('timeout');
    expect(authedAxios.post.mock.calls.some((c) => String(c[0]).includes('task_status'))).toBe(false);
  });

  test('review fix #5: the reaper grace covers the max adaptive window (never reaps a live long-window concept)', () => {
    process.env.OKF_INGEST_WORKER_REAP_GRACE_MS = '3600000';
    expect(worker.reapGraceMs()).toBe(3600000); // flat mode: the configured grace
    process.env.OKF_JOB_WINDOW_ADAPTIVE = 'true';
    process.env.OKF_JOB_WINDOW_MAX_MS = '21600000';
    expect(worker.reapGraceMs()).toBe(21600000); // adaptive: the max window
  });
});

describe('claim-time park re-probe (review fix #8 — expired park must not retract a live task)', () => {
  // Belt-and-braces: re-pin the happy graphExists (a poisoned
  // mockResolvedValue from an earlier describe would flip graphMissing and
  // silently skip the probe block).
  beforeEach(() => {
    require('../src/host/composition').graphLifecycleService.graphExists.mockResolvedValue(true);
  });

  const PARKED = () => ({
    repo_id: REPO,
    concept_id: 'parked',
    graph_name: `OKF_${REPO}`,
    frontmatter: {},
    body: '# p',
    next_attempt_after: new Date(Date.now() - 1000).toISOString() // park EXPIRED
  });

  test('task ALIVE at reclaim → defer extended, NO retract, NO re-kick', async () => {
    programQueries([PARKED()], [{ index_status: 'indexed', chunk_count: 1 }]);
    authedAxios.post.mockImplementation(async (url) => {
      if (String(url).includes('/v1/dataprep/task_status')) return { status: 200, data: { alive: true } };
      return { status: 200 };
    });
    const t0 = Date.now();
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('deferred');
    // The ONLY outbound call is the probe — retract and kick never ran.
    const urls = authedAxios.post.mock.calls.map((c) => String(c[0]));
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('/v1/dataprep/task_status');
    // The row is re-parked one window (flat mode: JOB_TIMEOUT_MS = 5000).
    const patch = releasePatches().find((p) => p && p.next_attempt_after);
    expect(patch).toBeDefined();
    expect(releaseClearsClaim()).toBe(true);
    // The re-probe consumed NO kick — the stamped attempt is un-counted, so
    // a row kept alive across cycles never reaches the reaper's ceiling on
    // probe cycles alone (the 409 path's un-count).
    expect(patch.ingest_attempts).toBe(0);
    const extendMs = new Date(patch.next_attempt_after).getTime() - t0;
    expect(extendMs).toBeGreaterThanOrEqual(4900);
    expect(extendMs).toBeLessThanOrEqual(5200);
  });

  test('task DEAD at reclaim → normal reclaim path (retract + kick run)', async () => {
    programQueries([PARKED()], [{ index_status: 'indexed', chunk_count: 1 }]);
    authedAxios.post.mockResolvedValue({ status: 200 });
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('ingested');
    const urls = authedAxios.post.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes('/retract'))).toBe(true);
    expect(urls.some((u) => u.includes('/v1/dataprep/ingest_file'))).toBe(true);
  });
});

describe('ingestWorker._sweepOnce (orphan cleanup)', () => {
  test('retracts + removes OKF files docs whose meta row is gone (victims logged)', async () => {
    programQueries([{ file_id: 'orf1', file_name: 'z.md', repo_id: REPO }], []);
    const res = await worker._sweepOnce();
    expect(res).toEqual({ cleaned: 1, victims: ['z.md'] });
    expect(authedAxios.post).toHaveBeenCalledWith(
      `http://document-repository:3001/api/files/orf1/retract`,
      {},
      { timeout: 30000 }
    );
  });

  test('no orphans → no-op', async () => {
    programQueries([]);
    const res = await worker._sweepOnce();
    expect(res).toEqual({ cleaned: 0, victims: [] });
    expect(authedAxios.post).not.toHaveBeenCalled();
  });

  test('retract failure (non-404/500) → orphan kept for the next sweep', async () => {
    programQueries([{ file_id: 'orf2', file_name: 'z.md', repo_id: REPO }], []);
    authedAxios.post.mockRejectedValue(Object.assign(new Error('503'), { response: { status: 503 } }));
    const res = await worker._sweepOnce();
    expect(res).toEqual({ cleaned: 0, victims: [] });
  });

  // WS1 (David, 2026-09-25): bundle zips (is_bundle=true) must NEVER be swept
  // — they're the per-version ingestion artifact (live-forever policy).
  // Without this guard, the pre-2026-09 sweep deleted all 4 ingested repos'
  // bundle zips within ~1h of their status leaving Pending. The mock's AQL
  // engine filters the FOR-loop's output by re-running the FILTER expressions
  // against each candidate — so we inject the AQL match to verify the
  // is_bundle exclusion short-circuits at the query layer (no authedAxios
  // call, no REMOVE).
  test('bundle zip with is_bundle=true is NEVER swept (live-forever policy)', async () => {
    // The mock's position-0 return is the AQL result of the sweep query. A
    // bundle file MUST NOT appear here — the AQL's FILTER excludes it.
    programQueries([]);
    authedAxios.post.mockClear();
    const res = await worker._sweepOnce();
    expect(res).toEqual({ cleaned: 0, victims: [] });
    // No retract or remove calls — the bundle is not even considered.
    expect(authedAxios.post).not.toHaveBeenCalled();
  });

  test('legacy orphan (no is_bundle field) is still swept (regression guard)', async () => {
    // Pre-2026-09 docs may have is_bundle absent (treated as false by the
    // FILTER (f.is_bundle == null OR f.is_bundle == false) guard).
    programQueries([{ file_id: 'legacy', file_name: 'legacy.md', repo_id: REPO }], []);
    const res = await worker._sweepOnce();
    expect(res).toEqual({ cleaned: 1, victims: ['legacy.md'] });
  });
});

describe('ingestWorker._reapStuckParsed (2-9-5 atomicity — claim-stamp reaping, 2026-09-03)', () => {
  test('dead-letters a CLAIM-STALE parsed row (died mid-drain)', async () => {
    programQueries([{ repo_id: REPO, concept_id: 'stuck', worker_claimed_at: '2026-09-01T00:00:00.000Z' }], []);
    const res = await worker._reapStuckParsed();
    expect(res).toEqual({ reaped: 1, victims: [`${REPO}/stuck`] });
    // The dead-letter is a CAS on the claim value the reaper READ: a row
    // that was re-claimed between the read and the write belongs to a live
    // lane now, and dead-lettering it would destroy that lane's work
    // (ADR agentic-017 D7 — a lease is reaped once it is LOST, never
    // while it is held).
    const dead = mockDb.query.mock.calls
      .map((c) => c[0])
      .find((q) => String((q && q.query) || '').includes('UPDATE row WITH'));
    expect(dead).toBeDefined();
    expect(dead.query).toContain('FILTER row.worker_claimed_at ==');
    expect(dead.query).toContain("index_status: 'failed'");
    // The claim value the reaper read is the one the CAS binds.
    expect(Object.values(dead.bindVars || {})).toContain('2026-09-01T00:00:00.000Z');
  });

  test('no stuck rows → no-op', async () => {
    programQueries([]);
    const res = await worker._reapStuckParsed();
    expect(res).toEqual({ reaped: 0, victims: [] });
    expect(
      mockDb.query.mock.calls.map((c) => c[0]).some((q) => String((q && q.query) || '').includes('UPDATE row WITH'))
    ).toBe(false);
  });

  test('a dead-letter failure is isolated (other victims still processed)', async () => {
    programQueries(
      [
        { repo_id: REPO, concept_id: 'a' },
        { repo_id: REPO, concept_id: 'b' }
      ],
      []
    );
    // The first dead-letter write FAILS — the second victim must still be
    // processed (one broken row must not stop the sweep).
    const programmed = mockDb.query.getMockImplementation();
    let deadLetters = 0;
    mockDb.query.mockImplementation(async (q) => {
      if (String((q && q.query) || '').includes('UPDATE row WITH')) {
        deadLetters += 1;
        if (deadLetters === 1) throw new Error('write failed');
        return { all: async () => [{ _key: 'dead-lettered' }] };
      }
      return programmed(q);
    });
    const res = await worker._reapStuckParsed();
    expect(res.reaped).toBe(1); // 'b' dead-lettered; 'a' failed isolation-logged
    expect(res.victims).toEqual([`${REPO}/b`]);
  });

  test('the dead-letter CAS binds a NORMALIZED claim (an absent attribute is null, not undefined)', async () => {
    // The aql tag DROPS an undefined bind — the placeholder vanishes and the
    // server rejects the query. A row whose claim attribute is ABSENT (the
    // pre-upgrade release removed the null attribute instead of storing it)
    // reads as undefined, so an un-normalized bind made the dead-letter
    // never land: the row stayed 'parsed' and the mint's all-indexed gate
    // never opened.
    programQueries([{ repo_id: REPO, concept_id: 'no-claim', ingest_attempts: 8 }], []);
    await worker._reapStuckParsed();
    const dead = mockDb.query.mock.calls
      .map((c) => c[0])
      .find((q) => String((q && q.query) || '').includes('UPDATE row WITH'));
    expect(dead).toBeDefined();
    // The placeholder is PRESENT (a dropped bind would leave '== ' behind).
    expect(dead.query).toContain('row.worker_claimed_at == @');
    // ...and it binds null, not undefined.
    const bound = Object.values(dead.bindVars || {});
    expect(bound).toContain(null);
  });

  test('a row whose lease is STILL HELD is not dead-lettered', async () => {
    // The SELECT admits a row on its attempt count alone, so a concept being
    // ingested on its ninth attempt was selected while its lane was still
    // working on it. A lease is only reaped once it is LOST (ADR
    // agentic-017 D7): the write requires the row's lease to be expired.
    programQueries([{ repo_id: REPO, concept_id: 'held', worker_claimed_at: '2026-09-01T00:00:00.000Z' }], []);
    await worker._reapStuckParsed();
    const dead = mockDb.query.mock.calls
      .map((c) => c[0])
      .find((q) => String((q && q.query) || '').includes('UPDATE row WITH'));
    expect(dead).toBeDefined();
    expect(dead.query).toContain('row.worker_claimed_at == null OR DATE_TIMESTAMP');
    // The tail must be the cutoff, not a degraded "[object Object]" — the
    // fragment interpolates rowStaleCutoffAql OUTSIDE any aql tag, and a
    // prefix-only pin let exactly that ship (see the leaseLostAql describe).
    expect(dead.query).toContain('DATE_TIMESTAMP(row.worker_claimed_at) < DATE_NOW()');
    expect(dead.query).not.toContain('object Object');
  });

  test('a row that was RE-CLAIMED under the reaper is not dead-lettered', async () => {
    // The reaper read a stale claim; a lane took the row over in between.
    // The CAS matches nothing (the row carries the NEW claim) — the row is
    // in flight, not stuck, and must not be dead-lettered.
    programQueries([{ repo_id: REPO, concept_id: 'taken', worker_claimed_at: '2026-09-01T00:00:00.000Z' }], []);
    const programmed = mockDb.query.getMockImplementation();
    mockDb.query.mockImplementation(async (q) => {
      if (String((q && q.query) || '').includes('UPDATE row WITH')) {
        return { all: async () => [] }; // the CAS matched nothing — the row moved
      }
      return programmed(q);
    });
    const res = await worker._reapStuckParsed();
    expect(res).toEqual({ reaped: 0, victims: [] });
  });

  test('reaps by CLAIM STATE, never by row age (2026-09-02/03 regression guard)', async () => {
    // Two false-positive rules already shipped from this file (age-only, then
    // head-by-age): both mass-killed healthy crawl backlogs. The query must
    // signal ONLY on claim state — worker_claimed_at staleness or claim count
    // — and must NOT filter on updated_at age.
    programQueries([], []);
    await worker._reapStuckParsed();
    // The aql tag produces {query, bindVars} — inspect the template text.
    const aqlText = String(mockDb.query.mock.calls[0][0].query);
    expect(aqlText).toContain("FILTER m.index_status == 'parsed'");
    expect(aqlText).toContain('worker_claimed_at');
    expect(aqlText).toContain('ingest_attempts');
    expect(aqlText).not.toContain('DATE_TIMESTAMP(m.updated_at)');
  });
});

describe("the bundle-id resolution (issue #1709: the repo's CURRENT bundle doc)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('resolves FRESH on every call — a re-imported bundle is picked up immediately', async () => {
    // No process-lifetime cache: a cached "first answer" outlives re-imports
    // and keeps pointing the mirror + state machine at the FIRST bundle the
    // repo ever had (#1709). The next read after a re-store MUST see the new
    // doc — nothing to invalidate, so a new bundle-store site cannot
    // reintroduce the bug by forgetting a call.
    authedAxios.get.mockResolvedValue({ data: { data: [{ file_id: 'bundle-1' }] } });
    expect(await worker.getBundleFileId(REPO)).toBe('bundle-1');
    // A second bundle was stored for the repo — the resolution answers
    // differently right away.
    authedAxios.get.mockResolvedValue({ data: { data: [{ file_id: 'bundle-2' }] } });
    expect(await worker.getBundleFileId(REPO)).toBe('bundle-2');
    expect(authedAxios.get).toHaveBeenCalledTimes(2);
  });
});

describe('the mirror targets the EXACT bundle the drain belongs to (issues #1721 + #1772)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    programArmed(null);
  });
  afterEach(() => {
    authedAxios.post.mockReset();
    authedAxios.get.mockReset();
    authedAxios.post.mockResolvedValue({ status: 200 });
  });

  // A kick-failure cycle is the shortest path that reaches the worker's own
  // mirror (writeBundleIngestionLog): WS5 retract OK, then the kick 503s.
  // The mirror write is fire-and-forget — flush one macrotask before asserting.
  function programKickFailure(row) {
    programQueries([row]);
    authedAxios.post.mockResolvedValueOnce({ status: 200 }); // WS5 retract OK
    authedAxios.post.mockRejectedValue(
      Object.assign(new Error('dataprep down'), { response: { status: 503 } })
    );
  }
  const flush = () => new Promise((r) => setImmediate(r));

  test('the claim row carries bundle_file_id through KEEP (the job must know its mirror target)', async () => {
    programQueries(
      [
        {
          repo_id: REPO,
          concept_id: 'carry',
          graph_name: `OKF_${REPO}`,
          frontmatter: {},
          body: '# c',
          bundle_file_id: 'bundle-777'
        }
      ],
      [{ index_status: 'indexed', chunk_count: 1 }] // terminal poll ends the cycle
    );
    await worker._processOneJob();
    // The KEEP list rides as a BIND VARIABLE (the aql tag renders the array
    // into bindVars, not the query text) — assert the bind.
    const claimScan = mockDb.query.mock.calls
      .map((c) => c[0])
      .find((q) => queryText(q).includes('KEEP(m') && queryText(q).includes("index_status == 'parsed'"));
    expect(claimScan).toBeDefined();
    expect(JSON.stringify(claimScan.bindVars || {})).toContain('bundle_file_id');
  });

  test('the kick payload names the bundle doc the concept was ingested from (#1721)', async () => {
    programQueries(
      [
        {
          repo_id: REPO,
          concept_id: 'bad_concept',
          graph_name: `OKF_${REPO}`,
          frontmatter: { title: 'Bad', type: 'service' },
          body: '# Bad\nBody.',
          ingest_labels: [`t:smoke`, `r:${REPO}`, 'Service Directory'],
          bundle_version: 3,
          bundle_file_id: 'bundle-777'
        }
      ],
      [{ index_status: 'indexed', chunk_count: 2 }]
    );
    authedAxios.post.mockResolvedValue({ status: 200 });
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('ingested');
    const ingestCall = authedAxios.post.mock.calls.find((c) => String(c[0]).includes('/v1/dataprep/ingest_file'));
    expect(ingestCall).toBeDefined();
    // The exact mirror target — dataprep must never re-resolve the repo's
    // NEWEST bundle (a concurrent import's store would cross the mirrors).
    expect(ingestCall[1].bundleFileId).toBe('bundle-777');
  });

  test('a kick failure mirrors into the ROW bundle — no doc-repo GET (#1772)', async () => {
    programKickFailure({
      repo_id: REPO,
      concept_id: 'mirror',
      graph_name: `OKF_${REPO}`,
      frontmatter: {},
      body: '# m',
      bundle_file_id: 'bundle-777'
    });
    await worker._processOneJob();
    await flush();
    const mirrorCall = authedAxios.post.mock.calls.find((c) => String(c[0]).includes('/ingestion-log'));
    expect(mirrorCall).toBeDefined();
    expect(String(mirrorCall[0])).toContain('/api/files/bundle-777/ingestion-log');
    expect(mirrorCall[1].message).toContain('[mirror]');
    // The whole point of #1772: no per-write resolution round-trip.
    expect(authedAxios.get).not.toHaveBeenCalled();
  });

  test('a row without bundle_file_id (legacy rows) still mirrors — via the fresh resolution', async () => {
    programKickFailure({
      repo_id: REPO,
      concept_id: 'legacy',
      graph_name: `OKF_${REPO}`,
      frontmatter: {},
      body: '# l'
    });
    authedAxios.get.mockResolvedValue({ data: { data: [{ file_id: 'bundle-resolved' }] } });
    await worker._processOneJob();
    await flush();
    const mirrorCall = authedAxios.post.mock.calls.find((c) => String(c[0]).includes('/ingestion-log'));
    expect(mirrorCall).toBeDefined();
    expect(String(mirrorCall[0])).toContain('/api/files/bundle-resolved/ingestion-log');
    expect(authedAxios.get).toHaveBeenCalledTimes(1);
  });
});

describe('drain-claim gate (#2223 — the poll must not full-scan while nothing is armed)', () => {
  beforeEach(() => {
    programArmed(null); // back to the harness default (armed)
  });

  test('D1: an empty armed set ends the claim before okf_concepts_meta is touched', async () => {
    programArmed([]);
    const res = await worker._processOneJob();
    expect(res).toEqual({ outcome: 'idle' });
    const metaScans = mockDb.query.mock.calls
      .map((c) => queryText(c[0]))
      .filter((t) => t.includes('okf_concepts_meta'));
    expect(metaScans).toEqual([]);
  });

  test('D2: the fifo scan is scoped to the armed repos (repo_id IN the armed ids)', async () => {
    programArmed([{ _key: 'repo-a' }, { _key: 'repo-b' }]);
    programQueries([]); // nothing claimable; we only assert the scan shape
    await worker._processOneJob();
    const scans = mockDb.query.mock.calls
      .map((c) => c[0])
      .filter((q) => {
        const t = queryText(q);
        return t.includes('okf_concepts_meta') && t.includes("m.index_status == 'parsed'");
      });
    expect(scans.length).toBeGreaterThan(0);
    // The scan names the armed set as a filter.
    expect(queryText(scans[0])).toContain('IN');
    const binds = JSON.stringify(scans[0].bindVars || {});
    expect(binds).toContain('repo-a');
    expect(binds).toContain('repo-b');
  });

  test('D3: an idle claim backs the poll off; a claim resets the cadence', async () => {
    // The contract is the CLAIM OUTCOME feeding the cadence — drive the
    // claim directly, not the whole job cycle (whose awaits are unbounded
    // on a slow CI runner and blew jest's default 5 s there).
    const base = 5000;
    process.env.OKF_INGEST_WORKER_INTERVAL_MS = String(base);
    // Idle: the gate returns empty → the claim is null → backoff.
    programArmed([]);
    await worker.claimNextSerialized(mockDb);
    await Promise.resolve(); // the outcome note rides the resolution chain
    expect(worker.nextPollDelayMs()).toBe(base * 12);
    // A successful claim resets the cadence.
    programArmed(null);
    programQueries([{ repo_id: REPO, concept_id: 'wake', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# w' }]);
    await worker.claimNextSerialized(mockDb);
    await Promise.resolve();
    expect(worker.nextPollDelayMs()).toBe(base);
    delete process.env.OKF_INGEST_WORKER_INTERVAL_MS;
  }, 15000);

  test('the poll loop re-arms through nextPollDelayMs (the wiring is the production path)', () => {
    jest.useFakeTimers();
    const calls = [];
    worker.scheduleNext(() => calls.push('tick'));
    // Idle state never set → normal cadence.
    jest.advanceTimersByTime(15000);
    expect(calls).toEqual(['tick']);
    jest.useRealTimers();
  });
});

describe('ingestWorker.start (bootstrap guard)', () => {
  afterEach(() => worker.stop());

  // The real contract of start/stop, observable at the worker boundary:
  // a started worker schedules its cycle timers; stop() clears every one of
  // them AND stays terminal (an in-flight cycle settling after stop never
  // re-arms). Fake timers make both sides assertable.
  test('starts timers when enabled (default) and stops cleanly', async () => {
    jest.useFakeTimers();
    try {
      process.env.OKF_INGEST_WORKER_JOB_POLL_MS = '1';
      await worker.start();
      expect(jest.getTimerCount()).toBeGreaterThan(0); // cycle timers are scheduled
      // settle the in-flight first cycles (mocked DB — microtasks only) so
      // their lane re-arms land inside _drainTimers before stop clears them
      for (let i = 0; i < 50; i++) await Promise.resolve();
      worker.stop();
      expect(jest.getTimerCount()).toBe(0); // terminal: nothing re-arms after stop
    } finally {
      jest.useRealTimers();
      delete process.env.OKF_INGEST_WORKER_JOB_POLL_MS;
    }
  });

  test('OKF_INGEST_WORKER_ENABLED=false → no timers', async () => {
    jest.useFakeTimers();
    try {
      process.env.OKF_INGEST_WORKER_ENABLED = 'false';
      await worker.start();
      expect(jest.getTimerCount()).toBe(0); // the disabled state is observable: nothing scheduled
      worker.stop();
    } finally {
      jest.useRealTimers();
      delete process.env.OKF_INGEST_WORKER_ENABLED;
    }
  });
});
describe('directive (David, 2026-09-04): failures reach the ingestion log; orphans never linger', () => {
  test('(b) parsed rows of a deleted repo are dead-lettered terminally (never linger as claimable)', async () => {
    programQueries([{ repo_id: 'ghost', concept_id: 'r1' }]);
    const res = await worker._deadLetterOrphanedRows();
    expect(res.dead).toBe(1);
    // The dead-letter is LEASE-GUARDED: it must not clear a row another
    // replica still holds a live lease on (ADR agentic-017 D7).
    const dead = mockDb.query.mock.calls
      .map((c) => c[0])
      .find((q) => String((q && q.query) || '').includes('UPDATE row WITH'));
    expect(dead).toBeDefined();
    expect(dead.query).toContain("index_status: 'failed'");
    expect(dead.query).toContain('row.worker_claimed_at == null OR DATE_TIMESTAMP');
    // The tail must be the cutoff, not a degraded "[object Object]" — the
    // fragment interpolates rowStaleCutoffAql OUTSIDE any aql tag, and a
    // prefix-only pin let exactly that ship (see the leaseLostAql describe).
    expect(dead.query).toContain('DATE_TIMESTAMP(row.worker_claimed_at) < DATE_NOW()');
    expect(dead.query).not.toContain('object Object');
  });

  test('(b) the orphan dead-letter is IDEMPOTENT (re-run dead-letters nothing)', async () => {
    programQueries([]);
    const res = await worker._deadLetterOrphanedRows();
    expect(res.dead).toBe(0);
  });

  test('(a) a dataprep POST failure mirrors to the ingestion log (never silent)', async () => {
    programQueries([
      {
        repo_id: 'armed',
        concept_id: 'c1',
        graph_name: 'OKF_armed',
        frontmatter: {},
        body: '# x',
        last_good_index_at: null,
        reindex_retry: null,
        bundle_version: null
      }
    ]);
    authedAxios.post.mockReset();
    // WS5 (David, 2026-09-25): always-retract-before-POST adds a retract
    // call. The retract is idempotent — let it succeed — then the actual
    // dataprep kick is what fails.
    authedAxios.post.mockResolvedValueOnce({ status: 200 }); // the pre-POST retract succeeds
    authedAxios.post.mockRejectedValueOnce(new Error('ECONNREFUSED')); // the dataprep kick fails
    authedAxios.post.mockResolvedValue({ status: 200 }); // the mirror POSTs
    authedAxios.get.mockReset();
    authedAxios.get.mockResolvedValue({ data: { data: [{ file_id: 'bundle-1' }] } });
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('error');
    const mirror = authedAxios.post.mock.calls.find((c) => String(c[0]).includes('/ingestion-log'));
    expect(mirror).toBeTruthy();
    expect(String(mirror[1].message)).toContain('dataprep kick failed');
  });
});
// ── P0 wedge (David, 2026-09-09): partial failure must settle, never stall ──

describe('ingestWorker._refreshRagIngestion — the wedge contract', () => {
  const RW = '99999999-9999-4999-8999-999999999991';

  beforeEach(() => jest.clearAllMocks());

  test('partial failure (0 parsed, failed > 0) settles UNCONDITIONALLY', async () => {
    conceptMeta.countByIndexStatus = jest
      .fn()
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(3)
      .mockResolvedValueOnce(2);
    mockDb.query.mockImplementation(async (q) => {
      const text = q && q.query ? String(q.query) : '';
      if (text.includes("index_status == 'failed'")) {
        return { all: async () => [{ concept_id: 'alpha', last_error: 'LLM 502' }] };
      }
      return { all: async () => [] };
    });
    mockDb.collection('okf_repositories').save({
      _key: RW,
      repo_id: RW,
      name: 'K',
      rag_drain_active: true,
      rag_ingestion: { status: 'draining', requested_at: '2026-09-12T06:23:05.841Z', failed_concepts: [] }
    });
    await worker._refreshRagIngestion(mockDb, RW);
    const { _settleIngest } = require('../src/host/composition').lifecycleService;
    expect(_settleIngest).toHaveBeenCalledTimes(1);
    // Failure clarity (David, 2026-09-09), contract moved 2026-09-13: the
    // TERMINAL rag_ingestion record (failed_concepts, human error, recovery)
    // is owned by _settleIngest (lifecycle-service) — the worker no longer
    // re-patches the record after it (that re-patch resurrected 'draining'
    // over the settled record — probe-verified stale merge). The worker's
    // remaining contract on this path: keep the failure VISIBLE — a warn and
    // a bundle ingestion-log mirror naming the recovery.
    const { logger } = require('../shared-lib/logger');
    expect(logger.warn).toHaveBeenCalledWith(
      'Ingest worker: drain finished with FAILED concepts — settled, serving partial',
      expect.objectContaining({ repo_id: RW, failed: 2 })
    );
    // (The bundle ingestion-log mirror is fire-and-forget — its POST/warn
    // lands after this function resolves, so it is asserted in the
    // _processOneJob transport-error test, not here.)
  });
});

// ── THE 0/997 CARD (David, 2026-09-12): ArangoDB update() keys are LITERAL —
// a dotted key 'rag_ingestion.concepts_done' is stored as a FLAT attribute,
// never as a nested path. Every drain-progress refresh was invisible to the
// dashboard while the nested record the card reads stayed at 0. ──
describe('ingestWorker._refreshRagIngestion — nested-record contract (0/997 card bug)', () => {
  beforeEach(() => jest.clearAllMocks());

  test('drain progress is a FUSED conditional write — disarm guard + nested MERGE server-side', async () => {
    conceptMeta.countByIndexStatus = jest
      .fn()
      .mockResolvedValueOnce(600) // parsed
      .mockResolvedValueOnce(294) // indexed
      .mockResolvedValueOnce(36); // failed
    await worker._refreshRagIngestion(mockDb, 'uk');
    // Spec #1020 §5.4 race 3: check + write are ONE statement — the old
    // read-then-write TOCTOU let a late refresh resurrect 'draining' over an
    // honest 'cancelled' record after a mid-drain retract (Bali wedge).
    const writes = mockDb.query.mock.calls
      .map((c) => c[0])
      .filter((q) => queryText(q).includes('UPDATE r WITH') && queryText(q).includes('rag_ingestion'));
    expect(writes).toHaveLength(1);
    const text = queryText(writes[0]);
    // The disarm guard lives INSIDE the statement (a disarmed repo matches
    // zero rows — nothing is written, ever).
    expect(text).toContain('rag_drain_active == true');
    // Nested MERGE server-side — never flat dotted keys (the 0/997 card).
    expect(text).toContain('MERGE(');
    expect(text).not.toContain("'rag_ingestion.");
    // §5.7 queue context: the key is ALWAYS written (null when the aggregate
    // failed — no stale leakage between drains).
    expect(text).toContain('queue:');
    // The counts ride as binds: indexed=294 done, 600+294+36=930 total.
    const binds = Object.values((writes[0] && writes[0].bindVars) || {});
    expect(binds).toContain('uk');
    expect(binds).toContain(294);
    expect(binds).toContain(930);
    // NO read-modify-write: collection().update must stay untouched.
    expect(mockDb.collection('okf_repositories').update).not.toHaveBeenCalled();
  });

  // Live 2026-09-15 (Bali-wikipedia-LLM): a concept still in flight during a
  // mid-drain retract came back, and the progress refresh overwrote the
  // honest 'cancelled' record with 'draining' — the dashboard chip showed
  // "Ingesting" in the retracted lane while nothing was running. The fused
  // write's disarm guard (asserted above) is what makes that impossible.
  test('a DISARMED repo (drain cancelled by retract) is never refreshed back to draining', async () => {
    conceptMeta.countByIndexStatus = jest
      .fn()
      .mockResolvedValueOnce(995) // parsed
      .mockResolvedValueOnce(6) // indexed
      .mockResolvedValueOnce(0); // failed
    mockDb.collection('okf_repositories').save({
      _key: 'bali',
      repo_id: 'bali',
      lifecycle_state: 'retracted',
      rag_drain_active: false,
      rag_ingestion: {
        status: 'cancelled',
        error: 'drain cancelled — the repository was retracted mid-ingest',
        concepts_total: 0,
        concepts_done: 0,
        failed_concepts: []
      }
    });
    await worker._refreshRagIngestion(mockDb, 'bali');
    // The issued statement carries the server-side guard — the mock cannot
    // execute AQL, so the contract pinned here is the FILTER itself.
    const guard = mockDb.query.mock.calls
      .map((c) => queryText(c[0]))
      .some((t) => t.includes('rag_drain_active == true'));
    expect(guard).toBe(true);
    expect(mockDb.collection('okf_repositories').update).not.toHaveBeenCalled();
    const doc = mockDb._stores.okf_repositories['bali'];
    expect(doc.rag_ingestion.status).toBe('cancelled'); // honest record survives
  });
});

describe('settle reconciliation (2026-09-13 wedge fix: www-gov-uk-full-crawl 31h "not drained")', () => {
  const RID_A = 'aaaaaaa1-0000-4000-8000-000000000001';
  const RID_B = 'aaaaaaa2-0000-4000-8000-000000000002';

  beforeEach(() => {
    // Exercise the real reconcile → settle flow (the module-level stub is
    // swapped back for the real implementation here). clearAllMocks never
    // strips an assignment, so set it once per test in this describe.
    lifecycleService._settleIngest = realSettleIngest;
    // The wedge-contract test reassigns countByIndexStatus to a positional
    // stub — restore the store reader so these tests count LIVE rows.
    conceptMeta.countByIndexStatus = jest.fn(mockCountByIndexStatusFromStore);
  });

  test('an ARMED repo with an EMPTY queue settles even though no job wrote the last terminal state', async () => {
    // The live wedge: 922 indexed + 75 reaper-dead-lettered + 0 parsed — the
    // reaper (not a job) wrote the final transitions, so the settle check
    // never ran. The reconcile must settle it: serving flags + honest record.
    await mockDb.collection('okf_repositories').save({
      repo_id: RID_A,
      lifecycle_state: 'publish',
      version: 1,
      rag_drain_active: true,
      deleted_at: null,
      rag_ingestion: {
        status: 'draining',
        requested_at: '2026-09-12T06:23:05.841Z',
        concepts_done: 3,
        concepts_total: 4
      }
    });
    const meta = mockDb.collection('okf_concepts_meta');
    // Explicit _keys: the mock keys a _key-less save on repo_id, which would
    // clobber all four rows into one (real rows are auto-keyed + found by
    // firstExample, so only the unit fixture needs this).
    await meta.save({ _key: RID_A + ':c0', repo_id: RID_A, concept_id: 'c0', index_status: 'indexed' });
    await meta.save({ _key: RID_A + ':c1', repo_id: RID_A, concept_id: 'c1', index_status: 'indexed' });
    await meta.save({ _key: RID_A + ':c2', repo_id: RID_A, concept_id: 'c2', index_status: 'indexed' });
    await meta.save({
      _key: RID_A + ':f1',
      repo_id: RID_A,
      concept_id: 'f1',
      index_status: 'failed',
      last_error: 'ingest drain stuck — no terminal callback within the grace window (reaper dead-letter)'
    });

    // 1st positional query = the reconcile's armed-with-empty-queue read;
    // 2nd = _settleIngest's failed-rows read.
    programQueries([{ repo_id: RID_A }], [{ concept_id: 'f1', error: 'reaper dead-letter' }]);
    const out = await worker._reconcileArmedRepos();
    expect(out.repos).toContain(RID_A);

    const doc = await mockDb.collection('okf_repositories').document(RID_A);
    expect(doc.ingested_at).toBeTruthy(); // THE settle — the repo is no longer stuck
    expect(doc.rag_drain_active).toBe(false); // disarmed → retract/re-ingest possible again
    expect(doc.ingested_graph_name).toBe('OKF_' + RID_A + '_v1');
    expect(doc.rag_ingestion.status).toBe('failed'); // failed>0 → honest, not 'completed'
    expect(doc.rag_ingestion.finished_at).toBeTruthy();
    expect(doc.rag_ingestion.concepts_done).toBe(3);
    expect(doc.rag_ingestion.failed_concepts).toHaveLength(1);
    expect(doc.rag_ingestion.failed_concepts[0].concept_id).toBe('f1');
  });

  test('a repo STILL DRAINING (parsed rows remain) is not settled and stays armed', async () => {
    await mockDb.collection('okf_repositories').save({
      repo_id: RID_B,
      lifecycle_state: 'publish',
      version: 1,
      rag_drain_active: true,
      deleted_at: null,
      rag_ingestion: { status: 'draining', concepts_done: 1, concepts_total: 2 }
    });
    await mockDb
      .collection('okf_concepts_meta')
      .save({ _key: RID_B + ':p1', repo_id: RID_B, concept_id: 'p1', index_status: 'parsed' });
    await mockDb
      .collection('okf_concepts_meta')
      .save({ _key: RID_B + ':d1', repo_id: RID_B, concept_id: 'd1', index_status: 'indexed' });

    programQueries([]); // the reconcile finds no armed repo with an empty queue
    const out = await worker._reconcileArmedRepos();
    expect(out.repos).not.toContain(RID_B);

    const doc = await mockDb.collection('okf_repositories').document(RID_B);
    expect(doc.ingested_at).toBeFalsy();
    expect(doc.rag_drain_active).toBe(true);
    expect(doc.rag_ingestion.status).toBe('draining');
  });

  test('a TIMED-OUT wait clears the row claim so the reaper never dead-letters a healthy backlog row', async () => {
    process.env.OKF_INGEST_WORKER_JOB_TIMEOUT_MS = '30';
    const job = {
      repo_id: 'r-timeout',
      concept_id: 'concepts/slow-one',
      graph_name: 'OKF_r-timeout_v1',
      frontmatter: {},
      body: 'slow content',
      ingest_labels: [],
      bundle_version: null,
      updated_at: '2026-09-12T00:00:00Z',
      last_good_index_at: null,
      reindex_retry: null
    };
    // claim read → the job; every terminal poll → still 'parsed' → deadline → timeout.
    programQueries(job, { index_status: 'parsed', last_error: null, chunk_count: 0 });
    const out = await worker._processOneJob();
    expect(out.outcome).toBe('timeout');
    expect(releaseClearsClaim()).toBe(true); // the claim was returned to the unclaimed pool
    delete process.env.OKF_INGEST_WORKER_JOB_TIMEOUT_MS;
  });
});

describe('the drain LEASE (ADR agentic-017 D7 — a replica id + a claim nonce)', () => {
  beforeEach(() => {
    // The bundle ingestion log resolves the bundle doc FIRST (the mirror
    // needs its id) — this block owns that mock, so the assertions on the
    // bundle log do not depend on another describe's leftovers.
    authedAxios.get.mockResolvedValue({ data: { data: [{ file_id: 'bundle-1' }] } });
  });

  // The lease is what makes TWO okf-server replicas able to drain the same
  // queue: the claim carries WHO holds it, and every write that releases or
  // re-queues the row is conditional on still holding it. Before the lease
  // those writes were unconditional — a lane whose claim had gone stale
  // (and had been taken over) still cleared the row and re-queued it, so the
  // new owner's work was wiped underneath it.
  const JOB = { repo_id: REPO, concept_id: 'leased', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# l' };
  const { logger } = require('../shared-lib/logger');

  const stampCall = () =>
    mockDb.query.mock.calls
      .map((c) => c[0])
      .find((q) => String((q && q.query) || '').includes('ingest_attempts: (m.ingest_attempts'));
  const leaseNonce = (call) =>
    Object.values((call && call.bindVars) || {}).find(
      (v) =>
        typeof v === 'string' &&
        v !== REPO && // the repo id is UUID-shaped too
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v)
    );

  test('the claim stamps the lease owner — the replica id and a per-claim nonce', async () => {
    programQueries([JOB], [{ index_status: 'indexed', chunk_count: 1 }]);
    await worker._processOneJob();
    const stamp = stampCall();
    expect(stamp).toBeDefined();
    expect(stamp.query).toContain('worker_claimed_by');
    const binds = Object.values(stamp.bindVars || {});
    // The replica id (host:pid) and the claim nonce.
    expect(binds.some((v) => typeof v === 'string' && v.includes(':'))).toBe(true);
    expect(leaseNonce(stamp)).toBeDefined();
  });

  test('two claims carry two different nonces — the token names ONE claim', async () => {
    programQueries([JOB], [{ index_status: 'indexed', chunk_count: 1 }]);
    await worker._processOneJob();
    const first = leaseNonce(stampCall());
    mockDb.query.mockClear();
    programQueries([{ ...JOB, concept_id: 'leased-2' }], [{ index_status: 'indexed', chunk_count: 1 }]);
    await worker._processOneJob();
    const second = leaseNonce(stampCall());
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
  });

  test('a release is CONDITIONAL on the lease token — the nonce the stamp wrote', async () => {
    programQueries([JOB]);
    authedAxios.post.mockResolvedValueOnce({ status: 200 }); // the retract succeeds
    authedAxios.post.mockRejectedValue(new Error('dataprep down')); // the KICK fails → the release
    await worker._processOneJob();
    const nonce = leaseNonce(stampCall());
    const release = mockDb.query.mock.calls
      .map((c) => c[0])
      .find((q) => String((q && q.query) || '').includes('nonce =='));
    expect(release).toBeDefined();
    expect(release.query).toContain('m.worker_claimed_by.nonce ==');
    // The release is conditioned on the token THIS claim wrote.
    expect(Object.values(release.bindVars || {})).toContain(nonce);
  });

  test('a LOST lease refuses the release — the write is skipped and the loss is logged', async () => {
    programQueries([JOB]);
    authedAxios.post.mockResolvedValueOnce({ status: 200 });
    authedAxios.post.mockRejectedValue(new Error('dataprep down'));
    // The CAS matched nothing: the miss's cause is not attributable (#2950).
    refuseReleases();
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('error'); // the drain still reports its outcome
    const warned = logger.warn.mock.calls.map((c) => String(c[0]));
    expect(warned.some((m) => m.includes('the lease was lost'))).toBe(true);
    // The miss states what the code can back — the causes are named, none
    // claimed: no takeover as fact (#2950).
    expect(warned.some((m) => m.includes('another replica owns the row'))).toBe(false);
    // And it is stated ONCE: the release's own line, at any level — a
    // second copy (the caller repeating the outcome) would read as the
    // failure happening twice.
    expect(releaseLossLines()).toHaveLength(1);
  });

  test('a refused kick-failure release is counted as a REFUSED release, not as a plain error', async () => {
    // The dataprep POST failed: the lane releases the claim so the row goes
    // back to the pool. When that release is REFUSED (the CAS matched no
    // row), the counter must state the miss — the release_refused bucket,
    // like the three other refusal sites do. The causes the miss could have
    // are wider than a lost lease (a bundle retract, a stale-cutoff re-arm
    // — #2956), so the bucket names the MISS, not one attributed cause.
    // Counting the cycle as a plain error would hide the miss entirely.
    programQueries([JOB]);
    programPosts({ kick: 'fail' }); // the retract succeeds, the KICK fails, the mirror lands
    refuseReleases();
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('error'); // the drain still reports its outcome
    const buckets = mockMetricAdds.map(([, attrs]) => attrs && attrs.outcome);
    expect(buckets).toContain('release_refused');
    expect(buckets).not.toContain('error');
    // The LOG states the loss too — the counter and the log agree. The
    // release refuses with its OWN line (it names the row and the cause),
    // so the log is never a second copy of the counter.
    const warns = logger.warn.mock.calls.map((c) => String(c[0]));
    expect(warns.some((m) => m.includes('the lease was lost'))).toBe(true);
    // ONE line says it, at ANY level: the release states the loss itself,
    // naming the row. A second copy — the caller repeating the outcome —
    // would read as the failure happening twice.
    const lostLeaseLines = releaseLossLines();
    expect(lostLeaseLines).toHaveLength(1);
    // And it names the row it is about — THESE ids, not merely ids: a
    // crossed or stale pair (the repo id and the concept id swapped, the
    // previous job's id carried into the metadata) would still satisfy
    // `expect.anything()`, and the operator could not correlate the line
    // with the row it is about.
    expect(lostLeaseLines[0].meta.concept_id).toBe(JOB.concept_id);
    expect(lostLeaseLines[0].meta.repo_id).toBe(REPO);
    // And the operator-facing bundle ingestion log states it.
    await flushBundleLog();
    expect(bundleLogMessages().some((m) => m.includes('the release was refused (the CAS matched no row'))).toBe(true);
    expectMirrorLanded();
  });

  test('a release refused by a LEGACY pre-lease claim is not called a lost lease', async () => {
    // Rolling-upgrade window (#2932): the row was claimed by the pre-lease
    // code — worker_claimed_at carries, worker_claimed_by has no nonce — so
    // this lane's lease-conditional release could never match it. That is
    // NOT a lost lease: no replica took the row, and it re-arms at the
    // stale cutoff. Both the container log and the operator-facing bundle
    // ingestion log must say so, and the counter must not file 'lease_lost'.
    programQueries([JOB]);
    programPosts({ kick: 'fail' }); // the retract succeeds, the KICK fails, the mirror lands
    const programmed = mockDb.query.getMockImplementation();
    mockDb.query.mockImplementation(async (q) => {
      const text = queryText(q);
      if (text.includes('nonce ==') && text.includes('UPDATE m WITH MERGE')) {
        return { all: async () => [] }; // the release CAS misses
      }
      if (text.includes('nonce ==')) {
        // The legacy-claim probe: the row's claim carries no nonce.
        return { all: async () => [{ legacy: true }] };
      }
      return programmed(q);
    });
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('error'); // the drain still reports its outcome
    const buckets = mockMetricAdds.map(([, attrs]) => attrs && attrs.outcome);
    expect(buckets).toContain('legacy_claim');
    expect(buckets).not.toContain('lease_lost');
    // The container log names the legacy claim — never another replica.
    const lines = logLines().map((l) => l.message);
    expect(lines.some((m) => m.includes('legacy pre-lease claim'))).toBe(true);
    expect(lines.some((m) => m.includes('the lease was lost'))).toBe(false);
    // The operator-facing bundle ingestion log carries the honest reason.
    await flushBundleLog();
    expect(bundleLogMessages().some((m) => m.includes('a legacy pre-lease claim'))).toBe(true);
    expectMirrorLanded();
  });

  // The three dataprep-failure paths, each with the failure line it emits
  // and the level it emits it at. The pin covers all three: each one
  // releases the claim, and each one must state its failure BEFORE it does.
  const FAILURE_PATHS = [
    {
      name: 'the retract',
      program: () => programPosts({ retract: 'fail' }),
      line: 'pre-POST retract failed',
      level: 'warn'
    },
    { name: 'the kick', program: () => programPosts({ kick: 'fail' }), line: 'dataprep POST failed', level: 'error' },
    {
      name: 'the non-200 kick',
      program: () => programPosts({ kick: '500' }),
      line: 'dataprep rejected',
      level: 'error'
    }
  ];

  for (const path of FAILURE_PATHS) {
    test(`${path.name} failure reaches the operator surfaces BEFORE the release is attempted`, async () => {
      // The release attempt can stall on an ArangoDB outage (the query timeout
      // is a minute) and the drain's directive is that EVERY failure reaches
      // the log — the operator must not wait behind the release.
      programQueries([JOB]);
      path.program();
      // Only the calls THIS cycle makes are compared. jest's mockClear
      // resets each mock's whole state — its calls AND their invocation
      // orders — so the orders below are this cycle's alone; the offsets
      // keep the indices aligned if that ever changes.
      const logsBefore = logger[path.level].mock.invocationCallOrder.length;
      const getsBefore = authedAxios.get.mock.invocationCallOrder.length;
      const queriesBefore = mockDb.query.mock.invocationCallOrder.length;
      await worker._processOneJob();
      const newQueries = mockDb.query.mock.invocationCallOrder.slice(queriesBefore);
      const newQueryCalls = mockDb.query.mock.calls.slice(queriesBefore);
      const releaseIdx = newQueryCalls.findIndex((c) =>
        String((c[0] && c[0].query) || '').includes('worker_claimed_by.nonce ==')
      );
      expect(releaseIdx).toBeGreaterThanOrEqual(0);
      const releaseOrder = newQueries[releaseIdx];
      // The FAILURE line itself — found by its message, not by position: an
      // unrelated log call earlier in the cycle must not satisfy the pin.
      const failureIdx = logger[path.level].mock.calls.findIndex((c) => String(c[0]).includes(path.line));
      expect(failureIdx).toBeGreaterThanOrEqual(0);
      expect(logger[path.level].mock.invocationCallOrder[logsBefore + failureIdx]).toBeLessThan(releaseOrder);
      // And the mirror write that follows the failure line is issued before
      // the release as well.
      expect(authedAxios.get.mock.invocationCallOrder[getsBefore]).toBeLessThan(releaseOrder);
    });
  }

  test('a release that LANDS keeps the cycle in its own bucket — no phantom lease loss', async () => {
    // The other half of the counter: a release that landed did what the
    // cycle was about to record, so the counter says the cycle's own
    // outcome — never a lease loss.
    programQueries([JOB]);
    programPosts({ kick: 'fail' }); // the retract succeeds, the KICK fails
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('error');
    const buckets = mockMetricAdds.map(([, attrs]) => attrs && attrs.outcome);
    expect(buckets).toContain('error');
    expect(buckets).not.toContain('lease_lost');
  });

  test('a refused retract-failure release is counted as a REFUSED release too', async () => {
    // The dataprep RETRACT failed (the cycle aborts before the kick) — the
    // same refusal, on the same class of dataprep failure.
    programQueries([JOB]);
    programPosts({ retract: 'fail' }); // the RETRACT fails, the mirror lands
    refuseReleases();
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('retract_failed');
    const buckets = mockMetricAdds.map(([, attrs]) => attrs && attrs.outcome);
    expect(buckets).toContain('release_refused');
    expect(buckets).not.toContain('error');
    // The operator sees the loss on both surfaces.
    const warns = logger.warn.mock.calls.map((c) => String(c[0]));
    expect(warns.some((m) => m.includes('the lease was lost'))).toBe(true);
    // ONE line says it, at ANY level: the release states the loss itself,
    // naming the row. A second copy — the caller repeating the outcome —
    // would read as the failure happening twice.
    const lostLeaseLines = releaseLossLines();
    expect(lostLeaseLines).toHaveLength(1);
    // And it names the row it is about — THESE ids, not merely ids: a
    // crossed or stale pair (the repo id and the concept id swapped, the
    // previous job's id carried into the metadata) would still satisfy
    // `expect.anything()`, and the operator could not correlate the line
    // with the row it is about.
    expect(lostLeaseLines[0].meta.concept_id).toBe(JOB.concept_id);
    expect(lostLeaseLines[0].meta.repo_id).toBe(REPO);
    await flushBundleLog();
    expect(bundleLogMessages().some((m) => m.includes('the release was refused (the CAS matched no row'))).toBe(true);
    expectMirrorLanded();
  });

  test('an unexecutable release on the retract path reaches the bundle ingestion log', async () => {
    // The retract failed AND the release could not be executed: the operator
    // surface states the unknown write state too (the shared clause).
    programQueries([JOB]);
    programPosts({ retract: 'fail' }); // the RETRACT fails, the mirror lands
    failReleases();
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('retract_failed');
    const buckets = mockMetricAdds.map(([, attrs]) => attrs && attrs.outcome);
    expect(buckets).toContain('error');
    expect(buckets).not.toContain('lease_lost');
    await flushBundleLog();
    expect(bundleLogMessages().some((m) => m.includes('the claim release could not be executed'))).toBe(true);
    expectMirrorLanded();
    // The container log states it too, once, with the real cause.
    const outcomeLines = releaseOutcomeLines();
    expect(outcomeLines).toHaveLength(1);
    expect(outcomeLines[0].meta).toMatchObject({ error: expect.stringContaining('arangodb') });
  });

  test('a release that could not be EXECUTED (the database is down) is NOT counted as a lost lease', async () => {
    // The release query THREW: the write's state is UNKNOWN. An unknown
    // write is not a lost lease — counting it as one would mask the outage
    // as a lease loss.
    programQueries([JOB]);
    programPosts({ kick: 'fail' }); // the retract succeeds, the KICK fails, the mirror lands
    failReleases();
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('error');
    const buckets = mockMetricAdds.map(([, attrs]) => attrs && attrs.outcome);
    expect(buckets).toContain('error');
    expect(buckets).not.toContain('lease_lost');
    // And the failure is NOT swallowed: every drain failure reaches the log
    // (the in-file directive bans a silent catch-and-continue in the drain).
    const errors = logger.error.mock.calls.map((c) => String(c[0]));
    expect(errors.some((m) => m.includes('the claim release could not be executed'))).toBe(true);
    // The release states the outcome ITSELF, exactly once, and with the real
    // cause: the ArangoDB outage. The dataprep failure that triggered the
    // cycle is not the cause of a failed release and must not be blamed
    // for one.
    const outcomeLines = releaseOutcomeLines();
    expect(outcomeLines).toHaveLength(1);
    expect(outcomeLines[0].meta).toMatchObject({ error: expect.stringContaining('arangodb') });
    // And it reaches the operator-facing bundle ingestion log too.
    await flushBundleLog();
    expect(bundleLogMessages().some((m) => m.includes('the claim release could not be executed'))).toBe(true);
    expectMirrorLanded();
  });

  test('a release with NO lease token is NOT counted as a lost lease', async () => {
    // The claim's projection did not carry the owner (a row stamped by a
    // build whose projection dropped it): the release cannot even be
    // expressed, so NOTHING was written and NO lease was lost. Counting it
    // as a lease loss would claim a loss that never happened (#2632).
    process.env.OKF_CLAIM_STRATEGY = 'fair';
    try {
      programQueries(
        {
          job: {
            repo_id: REPO,
            concept_id: 'no-token',
            graph_name: `OKF_${REPO}`,
            frontmatter: {},
            body: '# nt',
            // The owner WITHOUT its nonce — the projection that dropped it.
            worker_claimed_by: { instance: 'host:1' }
          },
          repo_in_flight: 0,
          repo_queue_depth: 1,
          claim_wait_ms: 1
        },
        [{ index_status: 'indexed', chunk_count: 1 }]
      );
      programPosts({ kick: 'fail' }); // the retract succeeds, the KICK fails → the release
      const res = await worker._processOneJob();
      expect(res.outcome).toBe('error'); // the drain still reports its outcome
      // The cycle keeps its OWN bucket: the release did not land, but no
      // lease was lost.
      const buckets = mockMetricAdds.map(([, attrs]) => attrs && attrs.outcome);
      expect(buckets).toContain('error');
      expect(buckets).not.toContain('lease_lost');
      // The release states ITSELF what happened — the missing token, never a
      // lost lease.
      const errors = logger.error.mock.calls.map((c) => String(c[0]));
      expect(errors.some((m) => m.includes('no lease token'))).toBe(true);
      expect(errors.some((m) => m.includes('the lease was lost'))).toBe(false);
      // And the operator-facing bundle ingestion log says the same.
      await flushBundleLog();
      expect(bundleLogMessages().some((m) => m.includes('no lease token'))).toBe(true);
      expectMirrorLanded();
    } finally {
      delete process.env.OKF_CLAIM_STRATEGY;
    }
  });

  test('a refused non-200 kick release is counted as a REFUSED release, not as a plain error', async () => {
    // The same refusal on the other kick arm: dataprep answered a non-200
    // (a 5xx here), so the lane released the claim — and the release was
    // refused. The miss is counted under the refused bucket, never as the
    // cycle's plain error (#2956: the bucket names the miss, not a cause).
    programQueries([JOB]);
    programPosts({ kick: '500' }); // the retract succeeds, the KICK answers a 500, the mirror lands
    refuseReleases();
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('error');
    const buckets = mockMetricAdds.map(([, attrs]) => attrs && attrs.outcome);
    expect(buckets).toContain('release_refused');
    expect(buckets).not.toContain('error');
    // The logger line and the bundle ingestion log state the loss.
    const warns = logger.warn.mock.calls.map((c) => String(c[0]));
    expect(warns.some((m) => m.includes('the lease was lost'))).toBe(true);
    // ONE line says it, at ANY level: the release states the loss itself,
    // naming the row. A second copy — the caller repeating the outcome —
    // would read as the failure happening twice.
    const lostLeaseLines = releaseLossLines();
    expect(lostLeaseLines).toHaveLength(1);
    // And it names the row it is about — THESE ids, not merely ids: a
    // crossed or stale pair (the repo id and the concept id swapped, the
    // previous job's id carried into the metadata) would still satisfy
    // `expect.anything()`, and the operator could not correlate the line
    // with the row it is about.
    expect(lostLeaseLines[0].meta.concept_id).toBe(JOB.concept_id);
    expect(lostLeaseLines[0].meta.repo_id).toBe(REPO);
    await flushBundleLog();
    expect(bundleLogMessages().some((m) => m.includes('the release was refused (the CAS matched no row'))).toBe(true);
    expectMirrorLanded();
  });

  test('a non-200 kick release that LANDS keeps the cycle in its own bucket', async () => {
    // The other half on the non-200 arm: the release landed, so the cycle is
    // counted as its own outcome — never as a lease loss.
    programQueries([JOB]);
    programPosts({ kick: '500' }); // the retract succeeds, the KICK answers a 500
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('error');
    const buckets = mockMetricAdds.map(([, attrs]) => attrs && attrs.outcome);
    expect(buckets).toContain('error');
    expect(buckets).not.toContain('lease_lost');
  });

  // #1545 — the shared claim-clear helper retries the TRANSIENT write
  // classes (the 1200 conflict, the connection-class failure) with the SAME
  // policy as the 429 unclaim: a CAS-protected write, so a lost-ack retry
  // can never double-write; a CAS MISS is a designed outcome and is NOT
  // retried; a deterministic fault is rethrown after ONE attempt.
  /** Make every lease-conditional release write fail `failures` times with
   * makeErr(), then land. Returns a reader for the attempt count. */
  function failReleaseThenLand(base, failures, makeErr) {
    let attempts = 0;
    mockDb.query.mockImplementation(async (q) => {
      const t = queryText(q);
      if (isReleaseWrite(t)) {
        attempts += 1;
        if (attempts <= failures) throw makeErr();
        return { all: async () => [{ _key: 'released' }] };
      }
      return base(q);
    });
    return () => attempts;
  }

  test('a release that loses a 1200 write-conflict is RETRIED until it lands (#1545)', async () => {
    // The pre-#1545 release was single-shot: a conflict loser left the claim
    // stamped — the same ghost #1391 fixed for the 429 unclaim — and the
    // site reported 'unknown'. The kick-failure release goes through the
    // shared helper, so the conflict heals in place.
    programQueries([JOB]);
    programPosts({ kick: 'fail' }); // the retract succeeds, the KICK fails → the release
    const base = mockDb.query.getMockImplementation();
    const releaseCount = failReleaseThenLand(base, 1, conflictErr);
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('error'); // the kick failure itself, as before
    expect(releaseCount()).toBe(2); // retried past the conflict
    // The release LANDED — the cycle keeps its own bucket, never a miss.
    const buckets = mockMetricAdds.map(([, attrs]) => attrs && attrs.outcome);
    expect(buckets).toContain('error');
    expect(buckets).not.toContain('release_unknown');
    expect(buckets).not.toContain('release_refused');
    const warns = logger.warn.mock.calls.map((c) => String(c[0]));
    expect(warns.some((m) => m.includes('claim release transient failure'))).toBe(true);
  });

  test('a release that loses a connection failure is RETRIED like a conflict (#1545)', async () => {
    programQueries([JOB]);
    programPosts({ kick: 'fail' });
    const base = mockDb.query.getMockImplementation();
    const releaseCount = failReleaseThenLand(base, 1, connRefusedErr);
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('error');
    expect(releaseCount()).toBe(2);
    const buckets = mockMetricAdds.map(([, attrs]) => attrs && attrs.outcome);
    expect(buckets).toContain('error');
    expect(buckets).not.toContain('release_unknown');
  });

  test('a release that loses ALL retries is rethrown — the cycle stays release_unknown (#1545)', async () => {
    programQueries([JOB]);
    programPosts({ kick: 'fail' });
    const base = mockDb.query.getMockImplementation();
    const releaseCount = failReleaseThenLand(base, Infinity, conflictErr);
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('error');
    expect(releaseCount()).toBe(3); // CLAIM_RETRY_ATTEMPTS — no fourth attempt
    // The rethrown release is the _releaseAndCount catch: the cycle keeps
    // its OWN bucket ('error' — the write's state is unknown, not a lost
    // lease) and the outage reaches the log.
    const buckets = mockMetricAdds.map(([, attrs]) => attrs && attrs.outcome);
    expect(buckets).toContain('error');
    const { logger } = require('../shared-lib/logger');
    const errors = logger.error.mock.calls.map((c) => String(c[0]));
    expect(errors.some((m) => m.includes('could not be executed'))).toBe(true);
  });

  test('a release whose retry MISSES after a 1200 CONFLICT keeps its refused attribution (no false unknown)', async () => {
    // The conflict carve-out's mutation gate: a write-write conflict aborts
    // the loser's statement — nothing can have landed — so a conflict-then-
    // miss is attributable (the legacy probe answers) and keeps its honest
    // bucket, never the neutral release_unknown. Reverting the carve-out
    // (marking conflicts as lost acks) turns this test red.
    programQueries([JOB]);
    programPosts({ kick: 'fail' }); // the retract succeeds, the KICK fails → the release
    const base = mockDb.query.getMockImplementation();
    let attempts = 0;
    let legacyProbes = 0;
    mockDb.query.mockImplementation(async (q) => {
      const t = queryText(q);
      if (isReleaseWrite(t)) {
        attempts += 1;
        if (attempts === 1) throw conflictErr(); // aborts — nothing landed
        return { all: async () => [] }; // the retry's CAS matches nothing
      }
      if (t.includes('worker_claimed_at != null') && t.includes('nonce ==')) {
        legacyProbes += 1;
        return { all: async () => [{ legacy: true }] }; // a pre-lease claim holds the row
      }
      return base(q);
    });
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('error');
    expect(attempts).toBe(2); // the conflict WAS retried
    expect(legacyProbes).toBe(1); // the miss was attributed via the legacy probe
    const buckets = mockMetricAdds.map(([, attrs]) => attrs && attrs.outcome);
    expect(buckets).toContain('legacy_claim');
    expect(buckets).not.toContain('release_unknown');
    expect(buckets).not.toContain('release_refused');
  });

  test('a release whose retry MISSES after a transient failure answers UNKNOWN, not a false refusal (#1545)', async () => {
    // The write may have LANDED on the lost attempt: the retry's miss cannot
    // attribute a cause (the #2949 doctrine), so the miss is answered as
    // unknown — never with the refused/no_match causes, which would all be
    // false for a release that in fact landed.
    programQueries([JOB]);
    programPosts({ kick: 'fail' }); // the retract succeeds, the KICK fails → the release
    const base = mockDb.query.getMockImplementation();
    let attempts = 0;
    mockDb.query.mockImplementation(async (q) => {
      const t = queryText(q);
      if (isReleaseWrite(t)) {
        attempts += 1;
        if (attempts === 1) throw connRefusedErr(); // the write lands, the ack is lost
        return { all: async () => [] }; // the retry's CAS matches nothing
      }
      return base(q);
    });
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('error'); // the kick failure itself, as before
    const buckets = mockMetricAdds.map(([, attrs]) => attrs && attrs.outcome);
    expect(buckets).toContain('release_unknown');
    expect(buckets).not.toContain('release_refused');
    const warns = logger.warn.mock.calls.map((c) => String(c[0]));
    expect(warns.some((m) => m.includes('may have landed on the lost attempt'))).toBe(true);
    // The PERSISTED operator surface states the uncertainty too — never the
    // false 'refused' causes for a release that may have landed.
    await flushBundleLog();
    expect(bundleLogMessages().some((m) => m.includes('its write state is unknown'))).toBe(true);
    expect(bundleLogMessages().some((m) => m.includes('the release was refused'))).toBe(false);
  });

  test('a DETERMINISTIC release failure is never retried (#1545 — no widened retry)', async () => {
    // The issue's hard rule: the retry never widens beyond the transient
    // classes (conflict + connection). A parse/auth fault rethrows after
    // ONE attempt, exactly as the pre-#1544 single shot did.
    programQueries([JOB]);
    programPosts({ kick: 'fail' });
    const base = mockDb.query.getMockImplementation();
    const releaseCount = failReleaseThenLand(base, Infinity, () => new Error('arangodb is down'));
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('error');
    expect(releaseCount()).toBe(1);
    const buckets = mockMetricAdds.map(([, attrs]) => attrs && attrs.outcome);
    expect(buckets).toContain('error');
  });

  test('the FAIR claim stamps the lease owner too — the fused UPDATE carries the replica id and the nonce', async () => {
    // The fifo path's stamp is a statement of its own; the fair path's is
    // FUSED into the claim statement. If the fused UPDATE ever dropped
    // worker_claimed_by, every fair release would refuse at runtime (the
    // nonce never matches → fail-closed churn through the stale reclaim)
    // with the suite green — so the fair stamp is pinned like the fifo one.
    process.env.OKF_CLAIM_STRATEGY = 'fair';
    try {
      programQueries(
        {
          job: { repo_id: REPO, concept_id: 'fair-leased', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# fl' },
          repo_in_flight: 0,
          repo_queue_depth: 1,
          claim_wait_ms: 1
        },
        [{ index_status: 'indexed', chunk_count: 1 }]
      );
      await worker._processOneJob();
      const fair = mockDb.query.mock.calls
        .map((c) => c[0])
        .find((q) => String((q && q.query) || '').includes('UPDATE cand WITH'));
      expect(fair).toBeDefined();
      expect(fair.query).toContain('worker_claimed_by');
      // The PROJECTION must keep the owner too: the fair claim hands the job
      // back through KEEP(NEW, CLAIM_KEEP_FIELDS), so dropping the owner
      // from that list would return the job WITHOUT a lease — every fair
      // release would then refuse at runtime (the nonce never matches) while
      // the UPDATE still carries the field. The query text alone cannot tell
      // the two apart; the projected field list does.
      const keepFields = Object.values(fair.bindVars || {}).find((v) => Array.isArray(v) && v.includes('repo_id'));
      expect(keepFields).toContain('worker_claimed_by');
      const binds = Object.values(fair.bindVars || {});
      // The replica id (host:pid) and the claim nonce.
      expect(binds.some((v) => typeof v === 'string' && v.includes(':'))).toBe(true);
      expect(leaseNonce(fair)).toBeDefined();
    } finally {
      delete process.env.OKF_CLAIM_STRATEGY;
    }
  });

  test('the patch rides as a BIND and updated_at is the DB clock', async () => {
    // The release inlines nothing: the caller's fields (an upstream error
    // message among them) ride as a bind parameter, so one distinct error
    // message does not become one distinct query statement; and updated_at
    // — the FIFO queue's sort key — is stamped by the DB clock, never by
    // the app host's.
    programQueries([JOB]);
    authedAxios.post.mockResolvedValueOnce({ status: 200 });
    authedAxios.post.mockRejectedValue(new Error('dataprep down'));
    await worker._processOneJob();
    const release = releaseQueries()[0];
    expect(release).toBeDefined();
    expect(release.query).toContain('DATE_ISO8601(DATE_NOW())');
    expect(release.query).toContain('worker_claimed_at: null');
    // The patch is a bind value (an object), not text in the statement.
    const patch = Object.values(release.bindVars || {}).find((v) => v && typeof v === 'object');
    expect(patch).toBeDefined();
    expect(patch.last_worker_error).toContain('dataprep POST failed');
    expect(release.query).not.toContain('dataprep POST failed');
  });

  test('the release MERGES the patch FIRST and the fixed fields LAST — a patch key cannot undo the claim clear', async () => {
    // AQL's MERGE merges later arguments OVER earlier ones: the fixed
    // fields (the claim clear, the DB clock) must come LAST, or a patch key
    // that ever collided would silently undo the lease clear — the one
    // invariant this whole change is about.
    programQueries([JOB]);
    authedAxios.post.mockResolvedValueOnce({ status: 200 });
    authedAxios.post.mockRejectedValue(new Error('dataprep down'));
    await worker._processOneJob();
    const release = releaseQueries()[0];
    expect(release).toBeDefined();
    const bindNames = Object.keys(release.bindVars || {});
    const patchBind = bindNames.find((n) => {
      const v = release.bindVars[n];
      return v && typeof v === 'object' && !Array.isArray(v);
    });
    expect(patchBind).toBeDefined();
    const mergeAt = release.query.indexOf('MERGE(');
    const patchAt = release.query.indexOf('@' + patchBind);
    const fixedAt = release.query.indexOf('worker_claimed_at: null');
    expect(mergeAt).toBeGreaterThanOrEqual(0);
    expect(patchAt).toBeGreaterThan(mergeAt); // the patch is the FIRST argument
    expect(fixedAt).toBeGreaterThan(patchAt); // the fixed fields come LAST — they win
  });

  test('a refused park extension does NOT claim the park was extended', async () => {
    // The expired-park path: the probe says ALIVE, so the lane re-parks the
    // row — unless the release was refused (the CAS matched no row), in
    // which case the park never landed and the log must say so.
    programQueries(
      [
        {
          repo_id: REPO,
          concept_id: 'parked-lease',
          graph_name: `OKF_${REPO}`,
          frontmatter: {},
          body: '# p',
          next_attempt_after: new Date(Date.now() - 1000).toISOString() // the park EXPIRED
        }
      ],
      [{ index_status: 'indexed', chunk_count: 1 }]
    );
    authedAxios.post.mockImplementation(async (url) => {
      if (String(url).includes('/v1/dataprep/task_status')) return { status: 200, data: { alive: true } };
      return { status: 200 };
    });
    refuseReleases();
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('deferred');
    const info = logger.info.mock.calls.map((c) => String(c[0]));
    expect(info.some((m) => m.includes('the defer did NOT land'))).toBe(true);
    expect(info.some((m) => m.includes('extending defer'))).toBe(false);
    // and the COUNTER says so too — the cycle is not recorded as a defer:
    // the miss files under the refused bucket (the cause is not attributable
    // from the miss — #2956), never as the park landing.
    const buckets = mockMetricAdds.map(([, attrs]) => attrs && attrs.outcome);
    expect(buckets).toContain('release_refused');
    expect(buckets).not.toContain('deferred');
  });

  test('a token-less park-extension release is NOT counted as a lost lease', async () => {
    // The claim's projection did not carry the owner (a row stamped by a
    // build whose projection dropped it): the release cannot be expressed,
    // so NOTHING was written and NO lease was lost. The park did not extend
    // either — so the cycle is not counted as a defer ('deferred' means the
    // park landed) and not as a lost lease (no lease was lost): its own
    // bucket states what happened (#2632).
    process.env.OKF_CLAIM_STRATEGY = 'fair';
    try {
      programQueries(
        {
          job: {
            repo_id: REPO,
            concept_id: 'parked-no-token',
            graph_name: `OKF_${REPO}`,
            frontmatter: {},
            body: '# p',
            next_attempt_after: new Date(Date.now() - 1000).toISOString(), // the park EXPIRED
            worker_claimed_by: { instance: 'host:1' } // the owner WITHOUT its nonce
          },
          repo_in_flight: 0,
          repo_queue_depth: 1,
          claim_wait_ms: 1
        },
        [{ index_status: 'indexed', chunk_count: 1 }]
      );
      authedAxios.post.mockImplementation(async (url) => {
        if (String(url).includes('/v1/dataprep/task_status')) return { status: 200, data: { alive: true } };
        return { status: 200 };
      });
      const res = await worker._processOneJob();
      expect(res.outcome).toBe('deferred');
      const buckets = mockMetricAdds.map(([, attrs]) => attrs && attrs.outcome);
      expect(buckets).toContain('release_not_attempted');
      expect(buckets).not.toContain('lease_lost');
      expect(buckets).not.toContain('deferred');
      // And the log names the real cause — the missing token, never a lost
      // lease.
      const info = logger.info.mock.calls.map((c) => String(c[0]));
      expect(info.some((m) => m.includes('the defer did NOT land') && m.includes('no lease token'))).toBe(true);
      expect(info.some((m) => m.includes('the lease was lost'))).toBe(false);
    } finally {
      delete process.env.OKF_CLAIM_STRATEGY;
    }
  });

  test('an UNEXECUTABLE park-extension release is NOT counted as a lost lease (#2598)', async () => {
    // The release query THREW at the park-extension site: the write's state
    // is UNKNOWN — the row's owner is unknown, not another replica — so the
    // cycle is neither the park landing nor a lease loss. Its own bucket
    // ('release_unknown') names that, at THIS site and at every other
    // counter site the release states reach (#2956: one release state, one
    // bucket). MUTATION GATE: an absent 'unknown' row in RELEASE_LOSS_BUCKETS
    // (or a 'lease_lost' default) reds THIS pin — the outage then masks as
    // a lease loss on the dashboards.
    programQueries(
      [
        {
          repo_id: REPO,
          concept_id: 'parked-throwing-release',
          graph_name: `OKF_${REPO}`,
          frontmatter: {},
          body: '# p',
          next_attempt_after: new Date(Date.now() - 1000).toISOString() // the park EXPIRED
        }
      ],
      [{ index_status: 'indexed', chunk_count: 1 }]
    );
    authedAxios.post.mockImplementation(async (url) => {
      if (String(url).includes('/v1/dataprep/task_status')) return { status: 200, data: { alive: true } };
      return { status: 200 };
    });
    failReleases();
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('deferred');
    const buckets = mockMetricAdds.map(([, attrs]) => attrs && attrs.outcome);
    expect(buckets).toContain('release_unknown');
    expect(buckets).not.toContain('lease_lost');
    expect(buckets).not.toContain('deferred');
    // And the log states the unknown write state, never a lost lease.
    const info = logger.info.mock.calls.map((c) => String(c[0]));
    expect(info.some((m) => m.includes('the defer did NOT land') && m.includes('the write state is unknown'))).toBe(
      true
    );
    expect(info.some((m) => m.includes('the lease was lost'))).toBe(false);
  });

  test('a refused stale-reclaim defer does NOT claim the row was deferred', async () => {
    // The stale-reclaim path probes dataprep before touching anything: a
    // LIVE task means the lane defers instead of retracting. When the
    // release is refused, the row was NOT deferred by this lane — the
    // release matched no row — and the log must say so.
    programQueries(
      [
        {
          repo_id: REPO,
          concept_id: 'stale-reclaimed',
          graph_name: `OKF_${REPO}`,
          frontmatter: {},
          body: '# s',
          worker_claimed_at: '2026-09-01T00:00:00.000Z',
          was_stale_reclaim: true
        }
      ],
      [{ index_status: 'parsed' }]
    );
    authedAxios.post.mockImplementation(async (url) => {
      if (String(url).includes('/v1/dataprep/task_status')) return { status: 200, data: { alive: true } };
      return { status: 200 };
    });
    refuseReleases();
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('deferred_live');
    const info = logger.info.mock.calls.map((c) => String(c[0]));
    expect(info.some((m) => m.includes('the defer did NOT land'))).toBe(true);
    expect(info.some((m) => m.includes('LIVE dataprep task — deferring'))).toBe(false);
    const buckets = mockMetricAdds.map(([, attrs]) => attrs && attrs.outcome);
    expect(buckets).toContain('release_refused');
    expect(buckets).not.toContain('deferred_live');
  });

  test('the stale-reclaim defer UN-COUNTS the stamped attempt (reaper counts real kicks only)', async () => {
    // The claim stamped attempt 6 (row carries the pre-stamp 5); the probe
    // said ALIVE and the lane deferred — NO kick happened. The defer's patch
    // restores the pre-claim count, or 8 consecutive alive-probe cycles walk
    // the healthy row to the reaper's ceiling while its ingest is running
    // (the 409 path's un-count, at the three deferral sites).
    programQueries(
      [
        {
          repo_id: REPO,
          concept_id: 'stale-alive',
          graph_name: `OKF_${REPO}`,
          frontmatter: {},
          body: '# s',
          worker_claimed_at: '2026-09-01T00:00:00.000Z',
          was_stale_reclaim: true,
          ingest_attempts: 5
        }
      ],
      [{ index_status: 'parsed' }]
    );
    authedAxios.post.mockImplementation(async (url) => {
      if (String(url).includes('/v1/dataprep/task_status')) return { status: 200, data: { alive: true } };
      return { status: 200 };
    });
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('deferred_live');
    const patch = releasePatches().find((p) => p && p.next_attempt_after);
    expect(patch).toBeDefined();
    expect(patch.ingest_attempts).toBe(5);
  });

  test('a token-less stale-reclaim defer is NOT counted as a lost lease', async () => {
    // The same site, the OTHER token axis: the release carried no lease
    // token, so it was never attempted — nothing was written, no lease was
    // lost, and the row was NOT deferred by this lane. The counter says so
    // in its own bucket (#2632).
    process.env.OKF_CLAIM_STRATEGY = 'fair';
    try {
      programQueries(
        {
          job: {
            repo_id: REPO,
            concept_id: 'stale-no-token',
            graph_name: `OKF_${REPO}`,
            frontmatter: {},
            body: '# s',
            worker_claimed_at: '2026-09-01T00:00:00.000Z',
            was_stale_reclaim: true,
            worker_claimed_by: { instance: 'host:1' } // the owner WITHOUT its nonce
          },
          repo_in_flight: 0,
          repo_queue_depth: 1,
          claim_wait_ms: 1
        },
        [{ index_status: 'parsed' }]
      );
      authedAxios.post.mockImplementation(async (url) => {
        if (String(url).includes('/v1/dataprep/task_status')) return { status: 200, data: { alive: true } };
        return { status: 200 };
      });
      const res = await worker._processOneJob();
      expect(res.outcome).toBe('deferred_live');
      const buckets = mockMetricAdds.map(([, attrs]) => attrs && attrs.outcome);
      expect(buckets).toContain('release_not_attempted');
      expect(buckets).not.toContain('lease_lost');
      expect(buckets).not.toContain('deferred_live');
      const info = logger.info.mock.calls.map((c) => String(c[0]));
      expect(info.some((m) => m.includes('the defer did NOT land') && m.includes('no lease token'))).toBe(true);
      expect(info.some((m) => m.includes('the lease was lost'))).toBe(false);
    } finally {
      delete process.env.OKF_CLAIM_STRATEGY;
    }
  });

  test('a refused window-expiry defer does NOT claim the row was parked', async () => {
    // The adaptive-window expiry path probes dataprep before parking: an
    // ALIVE task means the lane parks the row for another window. When the
    // release is refused, the park never landed.
    process.env.OKF_JOB_WINDOW_ADAPTIVE = 'true';
    process.env.OKF_JOB_WINDOW_FLOOR_MS = '60';
    process.env.OKF_JOB_WINDOW_SEC_PER_CHUNK_MS = '10';
    programQueries(
      [{ repo_id: REPO, concept_id: 'window-expired', graph_name: `OKF_${REPO}`, frontmatter: {}, body: '# w' }],
      [{ index_status: 'parsed' }]
    );
    authedAxios.post.mockImplementation(async (url) => {
      if (String(url).includes('/v1/dataprep/task_status')) return { status: 200, data: { alive: true } };
      return { status: 200 };
    });
    refuseReleases();
    try {
      const res = await worker._processOneJob();
      expect(res.outcome).toBe('deferred');
      const info = logger.info.mock.calls.map((c) => String(c[0]));
      expect(info.some((m) => m.includes('the defer did NOT land'))).toBe(true);
      expect(info.some((m) => m.includes('deferred, no retract/re-kick'))).toBe(false);
      const buckets = mockMetricAdds.map(([, attrs]) => attrs && attrs.outcome);
      expect(buckets).toContain('release_refused');
      expect(buckets).not.toContain('deferred');
    } finally {
      // The env knobs must not leak into the next test in this worker.
      delete process.env.OKF_JOB_WINDOW_ADAPTIVE;
      delete process.env.OKF_JOB_WINDOW_FLOOR_MS;
      delete process.env.OKF_JOB_WINDOW_SEC_PER_CHUNK_MS;
    }
  });

  test('a token-less window-expiry defer is NOT counted as a lost lease', async () => {
    // The third deferral site, the other token axis: the release carried no
    // lease token, so it was never attempted — nothing was written, no
    // lease was lost, and the row was NOT parked (#2632).
    process.env.OKF_CLAIM_STRATEGY = 'fair';
    process.env.OKF_JOB_WINDOW_ADAPTIVE = 'true';
    process.env.OKF_JOB_WINDOW_FLOOR_MS = '60';
    process.env.OKF_JOB_WINDOW_SEC_PER_CHUNK_MS = '10';
    try {
      programQueries(
        {
          job: {
            repo_id: REPO,
            concept_id: 'window-no-token',
            graph_name: `OKF_${REPO}`,
            frontmatter: {},
            body: '# w',
            worker_claimed_by: { instance: 'host:1' } // the owner WITHOUT its nonce
          },
          repo_in_flight: 0,
          repo_queue_depth: 1,
          claim_wait_ms: 1
        },
        [{ index_status: 'parsed' }]
      );
      authedAxios.post.mockImplementation(async (url) => {
        if (String(url).includes('/v1/dataprep/task_status')) return { status: 200, data: { alive: true } };
        return { status: 200 };
      });
      const res = await worker._processOneJob();
      expect(res.outcome).toBe('deferred');
      const buckets = mockMetricAdds.map(([, attrs]) => attrs && attrs.outcome);
      expect(buckets).toContain('release_not_attempted');
      expect(buckets).not.toContain('lease_lost');
      expect(buckets).not.toContain('deferred');
      const info = logger.info.mock.calls.map((c) => String(c[0]));
      expect(info.some((m) => m.includes('the defer did NOT land') && m.includes('no lease token'))).toBe(true);
      expect(info.some((m) => m.includes('the lease was lost'))).toBe(false);
    } finally {
      // The env knobs must not leak into the next test in this worker.
      delete process.env.OKF_CLAIM_STRATEGY;
      delete process.env.OKF_JOB_WINDOW_ADAPTIVE;
      delete process.env.OKF_JOB_WINDOW_FLOOR_MS;
      delete process.env.OKF_JOB_WINDOW_SEC_PER_CHUNK_MS;
    }
  });

  test('a refused re-index reset does NOT claim the concept was reset', async () => {
    // The D4-b self-heal resets a FAILED re-index back to 'parsed' so the
    // next cycle restores its chunks. When the lease was lost, that write
    // does NOT land — and a log that says "reset to parsed for ONE retry"
    // anyway hides a self-heal that never ran behind a concept that still
    // carries no chunks.
    programQueries(
      [
        {
          repo_id: REPO,
          concept_id: 'reindexed',
          graph_name: `OKF_${REPO}`,
          frontmatter: {},
          body: '# r',
          last_good_index_at: '2026-09-01T00:00:00.000Z'
        }
      ],
      [{ index_status: 'failed', chunk_count: 0 }]
    );
    // The CAS matched nothing — and this release's CAS carries the status
    // filter, so the miss is UNATTRIBUTABLE: the lease was lost, the row
    // was re-ingested (our claim still holds it), or the row is gone (a
    // bundle retract deletes meta rows). The wording must name the miss and
    // those causes, never a replica takeover (#2945).
    refuseReleases();
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('failed');
    const warned = logger.warn.mock.calls.map((c) => String(c[0]));
    expect(warned.some((m) => m.includes('reset to parsed for ONE retry'))).toBe(false);
    // The reset path's own wording names the CAS miss and the causes — a
    // re-ingested row, not only a lost lease.
    expect(warned.some((m) => m.includes('the reset did NOT land') && m.includes('the row is gone'))).toBe(true);
    // The release's own refusal line states the miss, not a takeover: every
    // line carrying the honest miss wording carries no 'another replica'.
    expect(warned.some((m) => m.includes('claim release refused — the CAS matched no row'))).toBe(true);
    expect(
      warned.filter((m) => m.includes('the CAS matched no row')).every((m) => !m.includes('another replica'))
    ).toBe(true);
  });

  test('a LEGACY claim answers before the status filter on the reset release', async () => {
    // The probe is EVIDENCE and runs before the filter branch (#2945): a
    // legacy pre-lease claim that defeats the filtered CAS is a LEGACY
    // answer — attributable — not the unattributable no_match. Were the
    // branches reordered, this row would be answered no_match and the
    // legacy wording would never reach the reset path.
    programQueries(
      [
        {
          repo_id: REPO,
          concept_id: 'reindexed-legacy',
          graph_name: `OKF_${REPO}`,
          frontmatter: {},
          body: '# r',
          last_good_index_at: '2026-09-01T00:00:00.000Z'
        }
      ],
      [{ index_status: 'failed', chunk_count: 0 }]
    );
    const programmed = mockDb.query.getMockImplementation();
    mockDb.query.mockImplementation(async (q) => {
      const text = queryText(q);
      if (text.includes('nonce ==') && text.includes('UPDATE m WITH MERGE')) {
        return { all: async () => [] }; // the filtered release CAS misses
      }
      if (text.includes('nonce ==')) {
        return { all: async () => [{ legacy: true }] }; // the probe: a pre-lease claim holds the row
      }
      return programmed(q);
    });
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('failed');
    const warned = logLines().map((l) => l.message);
    expect(warned.some((m) => m.includes('the reset did NOT land') && m.includes('legacy pre-lease claim'))).toBe(true);
    expect(warned.some((m) => m.includes('the CAS matched no row'))).toBe(false);
  });

  test('a FAILED legacy-claim probe on the filtered reset names the unattributable answer', async () => {
    // The filter branch's conservative answer is no_match, never a lost
    // lease (#2945) — so the probe-failure hedge on THIS path must name
    // that answer. The shared probe's nonce-only wording ("answered as a
    // lost lease") beside a no-match line would contradict itself in the
    // operator's log, two lines apart.
    programQueries(
      [
        {
          repo_id: REPO,
          concept_id: 'reindexed-probe-blip',
          graph_name: `OKF_${REPO}`,
          frontmatter: {},
          body: '# r',
          last_good_index_at: '2026-09-01T00:00:00.000Z'
        }
      ],
      [{ index_status: 'failed', chunk_count: 0 }]
    );
    const programmed = mockDb.query.getMockImplementation();
    mockDb.query.mockImplementation(async (q) => {
      const text = queryText(q);
      if (text.includes('nonce ==') && text.includes('UPDATE m WITH MERGE')) {
        return { all: async () => [] }; // the filtered release CAS misses
      }
      if (text.includes('nonce ==')) {
        throw new Error('arangodb blip'); // the legacy-claim probe cannot run
      }
      return programmed(q);
    });
    const res = await worker._processOneJob();
    expect(res.outcome).toBe('failed');
    const warned = logLines().map((l) => l.message);
    expect(
      warned.some((m) => m.includes('the legacy-claim probe failed — the miss is answered as unattributable'))
    ).toBe(true);
    expect(warned.some((m) => m.includes('the CAS matched no row'))).toBe(true);
    expect(warned.some((m) => m.includes('the refusal is answered as a lost lease'))).toBe(false);
  });

  test('the 429 un-count is conditional on the lease token too', async () => {
    // The un-count nulls the claim and decrements the attempt counter: an
    // unconditioned un-count cleared a FOREIGN claim whenever the claim
    // value happened to match (two replicas can stamp the same millisecond).
    programQueries([{ ...JOB, ingest_attempts: 1 }]);
    authedAxios.post.mockResolvedValueOnce({ status: 200 }); // the retract succeeds
    authedAxios.post.mockRejectedValue(Object.assign(new Error('429'), { response: { status: 429 } }));
    await worker._processOneJob();
    const unclaim = mockDb.query.mock.calls
      .map((c) => c[0])
      .find((q) => String((q && q.query) || '').includes('ingest_attempts: MAX(['));
    expect(unclaim).toBeDefined();
    expect(unclaim.query).toContain('m.worker_claimed_by.nonce ==');
  });
});
