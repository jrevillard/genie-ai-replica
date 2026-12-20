// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Giant wave L18 (#2711) — the DIRECT seam suite for the head-suite lab's
// domain factory (src/domain/head-suite/service.js). The legacy 209-test
// suite drives the shim and owns the behavior depth; this suite pins the
// SEAM: the injected surface (30 exports + the _internals bag), the
// clock/actor injections landing in the written docs, the bind-parameter
// contract, and the boundary verdict's honest-empty semantics.

const { createHeadSuite } = require('../../src/domain/head-suite/service');
const { createHeadSuiteStore } = require('../../src/adapters/arangodb/head-suite-store');
const headFailureClasses = require('../../src/domain/head/failure-classes');
const { routeKnobs, routeParity, intEnv } = require('../../src/host/composition').routeKnobs;
const { norm } = require('../../src/host/composition').ragasAttributionService;

const COLLECTION = 'okf_head_test_runs';

const SUITE_DOC = () => ({
  _key: 'suite-1',
  repo_id: 'r1',
  kind: 'suite',
  suite_key: 'suite-1',
  name: 'My Suite',
  payload: { positive: [{ query: 'q1', kind: 'positive' }], negative: [] },
  created_at: '2025-12-31T00:00:00.000Z'
});

function make(over = {}) {
  const calls = { queries: [], replaces: [], removes: [] };
  const rows = over.rows !== undefined ? over.rows : [over.suiteDoc || SUITE_DOC()];
  const suiteDoc = over.suiteDoc || SUITE_DOC();
  const col = {
    indexes: async () => [{ fields: ['repo_id'] }, { fields: ['created_at'] }],
    ensureIndex: async () => {},
    document: async () => suiteDoc,
    replace: async (k, doc, opts) => {
      calls.replaces.push([k, doc, opts]);
      return {};
    },
    remove: async (k) => {
      calls.removes.push(k);
      return {};
    },
    save: async () => ({})
  };
  const db = {
    query: async (q, bind) => {
      calls.queries.push([q, bind]);
      return { all: async () => rows };
    },
    listCollections: async () => [{ name: COLLECTION }],
    createCollection: async () => {},
    collection: () => col
  };
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
  const deps = {
    store: createHeadSuiteStore({ getDb: async () => db, logger }),
    logger,
    withSpan: async (name, fn) => fn({ setAttribute: jest.fn() }),
    normText: norm,
    frontmatterService: { vllmChatCompletions: jest.fn(), teiEmbed: jest.fn() },
    modelCache: {},
    repositoryService: { getById: jest.fn(async () => ({ _key: 'r1' })) },
    headTestService: {},
    pairingService: {},
    evaluationContextService: {},
    rerankTexts: jest.fn(),
    sidecar: {},
    headFailureClasses,
    nodeCrypto: require('node:crypto'),
    routeKnobs,
    routeParity,
    intEnv,
    leaseInstance: 'seam-host:1',
    nowMs: () => 1000,
    nowIso: () => '2026-01-01T00:00:00.000Z',
    env: {},
    ...(over.deps || {})
  };
  return { svc: createHeadSuite(deps), db, calls, deps };
}

describe('head-suite domain factory (L18 seam)', () => {
  test('pins the export surface including the test-only internals', () => {
    const { svc } = make();
    const surface = [
      'generateSuite',
      'beginSuiteGeneration',
      'bindSuite',
      'suiteGenerationInFlight',
      'suiteGenerationFailed',
      'addQueries',
      'getSuite',
      'updateSuiteRows',
      'exportSuiteXlsx',
      'importSuiteXlsx',
      'beginRunSuite',
      'getRunSuite',
      'suiteRunRunning',
      'sweepInterruptedRuns',
      'renameSuite',
      'deleteSuite',
      'probeSuiteQuery',
      'probeVerdict',
      'probeReason',
      'runSuite',
      'probeQueryLight',
      'listRuns',
      'explainSuiteFailures',
      'beginExplainFailures',
      'forbiddenCollisionCards',
      'stealMatrix',
      'getExplainFailures',
      'recommendTagSet',
      'beginRecommendTagSet',
      'getRecommendJob'
    ];
    for (const k of surface) expect(typeof svc[k]).toBe('function');
    expect(typeof svc._internals.summarizeRun).toBe('function');
    expect(typeof svc._internals.buildConfusion).toBe('function');
    expect(typeof svc._internals.nearMissQueries).toBe('function');
  });

  test('_internals.summarizeRun: the boundary verdict counts apart, the errored row is population', () => {
    const { svc } = make();
    const results = [
      { kind: 'positive', under_test_wins_head: true, sibling_count: 3, margin: 0.2 },
      { kind: 'negative', head_claimed: false, sibling_count: 3 },
      { kind: 'negative', intended_carrier: 'out', head_claimed: false, sibling_count: 3 },
      { kind: 'negative', intended_carrier: 'out', head_claimed: true, sibling_count: 3 },
      { kind: 'negative', intended_carrier: 'out', error: 'routing leg failed', head_claimed: null, sibling_count: 3 }
    ];
    const s = svc._internals.summarizeRun(results, { repo_id: 'r1', knobs: {} });
    expect(s.n_queries).toBe(5);
    expect(s.positive_pass_rate).toBe(1);
    // boundary: 3 out rows, 2 evaluatable (the errored one is population only)
    expect(s.boundary).toEqual({ total: 3, evaluatable: 2, held: 1, breached: 1 });
    // the routing negatives exclude the boundary rows
    expect(s.negative_total).toBe(1);
    expect(s.negative_pass_rate).toBe(1);
  });

  test('_internals.summarizeRun: no boundary row means NOT MEASURED (null, never held)', () => {
    const { svc } = make();
    const s = svc._internals.summarizeRun([{ kind: 'negative', head_claimed: false, sibling_count: 3 }], {
      repo_id: 'r1',
      knobs: {}
    });
    expect(s.boundary).toBeNull();
    expect(s.steals).toBeNull(); // no positives at all: the steal accounting was not measured
    expect(s.positive_pass_rate).toBeNull();
    expect(s.negative_pass_rate).toBe(1);
  });

  test('getSuite: the doc rides the injected world; a foreign repo_id is a 404', async () => {
    const good = make();
    const suite = await good.svc.getSuite('r1', 'suite-1');
    expect(suite.suite_key).toBe('suite-1');
    expect(good.deps.repositoryService.getById).toHaveBeenCalledWith('r1', { authz: undefined, lean: true });
    const bad = make({ suiteDoc: { ...SUITE_DOC(), repo_id: 'OTHER' } });
    await expect(bad.svc.getSuite('r1', 'suite-1')).rejects.toMatchObject({
      code: 'SUITE_NOT_FOUND',
      status: 404
    });
  });

  test('updateSuiteRows: an empty edit payload is a 400 VALIDATION_ERROR before any db touch', async () => {
    const m = make();
    await expect(m.svc.updateSuiteRows('r1', 'suite-1', {})).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      status: 400
    });
    expect(m.calls.queries.length).toBe(0); // refused BEFORE loadSuiteDoc
  });

  test('renameSuite: the injected clock stamps updated_at, the actor lands as updated_by', async () => {
    const m = make();
    const renamed = await m.svc.renameSuite('r1', 'suite-1', { name: '  Renamed  ' }, { actor: { user_id: 'u1' } });
    expect(renamed.name).toBe('Renamed');
    expect(renamed.updated_at).toBe('2026-01-01T00:00:00.000Z'); // the INJECTED clock, not Date
    expect(renamed.updated_by).toBe('u1');
    expect(m.calls.replaces[0][0]).toBe('suite-1');
    expect(m.deps.logger.info).toHaveBeenCalledWith('head-suite.renamed', expect.objectContaining({ was: 'My Suite' }));
    await expect(m.svc.renameSuite('r1', 'suite-1', { name: '   ' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      status: 400
    });
  });

  test('replaceDoc forwards the driver options (the interrupted-run sweep pins the rev)', async () => {
    const m = make();
    await m.deps.store.replaceDoc('run-1', { status: 'failed' }, { ignoreRevs: false });
    expect(m.calls.replaces[0]).toEqual(['run-1', { status: 'failed' }, { ignoreRevs: false }]);
  });

  test('listRuns: the @kind bind rides ONLY when the filter is present (the Arango bind contract)', async () => {
    const runOnly = make();
    await runOnly.svc.listRuns('r1', { kind: 'run', limit: 5 });
    expect(runOnly.calls.queries[0][0]).toContain('FILTER d.kind == @kind');
    expect(runOnly.calls.queries[0][1]).toEqual({ rid: 'r1', lim: 5, kind: 'run' });
    const all = make();
    await all.svc.listRuns('r1', { kind: 'all', limit: 5 });
    expect(all.calls.queries[0][0]).not.toContain('@kind');
    expect(all.calls.queries[0][1]).toEqual({ rid: 'r1', lim: 5 }); // NO unused bind parameter
  });
});
