// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Giant wave L19 (#2711) — the DIRECT seam suite for the ragas benchmark's
// domain factory (src/domain/ragas/suite.js). The 137-test legacy suite
// drives the shim and owns the behavior depth; this suite pins the SEAM:
// the injected surface, the foreign re-export identities, the pure
// attribution trio, the ownership gates, and the Arango bind contract.

const { createRagasSuite } = require('../../src/domain/ragas/suite');
const { createRagasStore } = require('../../src/adapters/arangodb/ragas-store');
const { isArangoNotFound } = require('../../src/host/composition').arangoErrors;
const { norm } = require('../../src/host/composition').ragasAttributionService;

const COLLECTION = 'okf_head_test_runs';

const SUITE_DOC = () => ({
  _key: 'rs1',
  repo_id: 'r1',
  kind: 'ragas_suite',
  suite_key: 'rs1',
  name: 'r1 benchmark',
  payload: {
    entries: [
      { id: 'a', query: 'q1' },
      { id: 'b', query: 'q2' }
    ],
    metrics: ['faithfulness']
  }
});

function make(over = {}) {
  const calls = { queries: [], replaces: [], removes: [] };
  const suiteDoc = over.suiteDoc || SUITE_DOC();
  const col = {
    indexes: async () => [{ fields: ['repo_id'] }],
    ensureIndex: async () => {},
    document: async () => {
      calls.documents = (calls.documents || 0) + 1;
      return suiteDoc;
    },
    replace: async (k, doc) => {
      calls.replaces.push([k, doc]);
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
      return { all: async () => over.rows || [suiteDoc] };
    },
    listCollections: async () => [{ name: COLLECTION }],
    createCollection: async () => {},
    collection: () => col
  };
  const rerankTexts = over.rerankTexts || (async () => []);
  const sidecarStub = over.sidecar || { submit: async () => ({}) };
  const deps = {
    store: createRagasStore({ getDb: async () => db, logger: { info: jest.fn(), warn: jest.fn() } }),
    fetchClient: { fetch: jest.fn() },
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
    withSpan: async (name, fn) => fn({ setAttribute: jest.fn() }),
    isArangoNotFound,
    createHash: require('node:crypto').createHash,
    nodeCrypto: require('node:crypto'),
    frontmatterService: { vllmChatCompletions: jest.fn(), teiEmbed: jest.fn() },
    modelCache: {},
    repositoryService: { getById: jest.fn(async () => ({ _key: 'r1' })) },
    headTestService: {},
    pairingService: {},
    modelConfigService: { resolveModelOverride: jest.fn(async () => null) },
    ragasAttributionService: { norm, collectEvidence: jest.fn(), probeCandidateRank: jest.fn() },
    rerankTexts,
    getServiceToken: async () => 'token',
    sidecar: sidecarStub,
    runLease: require('../../src/host/http/lib/run-lease'),
    nowMs: () => 1000,
    nowIso: () => '2026-01-01T00:00:00.000Z',
    env: {},
    ...(over.deps || {})
  };
  return { svc: createRagasSuite(deps), db, calls, deps, sidecarStub, rerankTexts };
}

describe('ragas-suite domain factory (L19 seam)', () => {
  test('pins the export surface incl. the test hook and the foreign re-export identities', () => {
    const { svc, sidecarStub, rerankTexts } = make();
    for (const k of [
      'beginSuiteGeneration',
      'cancelSuiteGeneration',
      'generateSuite',
      'getSuite',
      'updateSuiteRows',
      'addQueries',
      'renameSuite',
      'deleteSuite',
      'deleteRun',
      'rescoreRun',
      'beginRunSuite',
      'cancelSuiteRun',
      'runSuite',
      'getRunSuite',
      'listRuns',
      'beginExplainFailures',
      'explainFailures',
      'getExplainFailures',
      'probeEntry',
      'exportSuiteXlsx',
      'exportSuiteTemplate',
      'importSuiteXlsx',
      'exportResultsXlsx',
      'sweepInterruptedRuns',
      'answerFidelity',
      'serveGraphNames',
      'sourceRepoHistogram',
      'wrongSourceRate',
      'compareJudges',
      'loadSecondJudgeRun',
      'secondJudgeSentence',
      'attributeFailures',
      'buildEnvAdvice',
      'summarizeRun'
    ]) {
      expect(typeof svc[k]).toBe('function');
    }
    expect(svc.__testRunInFlight).toBeInstanceOf(Map);
    expect(Array.isArray(svc.ALL_METRICS)).toBe(true);
    expect(Array.isArray(svc.DEFAULT_METRICS)).toBe(true);
    expect(svc.rerankTexts).toBe(rerankTexts); // the foreign re-export rides the injected dep
    expect(svc.sidecar).toBe(sidecarStub); // the egress-guard identity the test pins
  });

  test('the pure attribution trio: the histogram counts per repo, the wrong-source rate nulls honestly', () => {
    const { svc } = make();
    const attribution = [
      { repo_id: 'r1', graph_name: 'G1' },
      { repo_id: 'r2', graph_name: 'G2' },
      { graph_name: 'G1' }
    ];
    expect(svc.sourceRepoHistogram(attribution)).toEqual({ r1: 1, r2: 1, G1: 1 }); // repo_id missing falls to graph_name
    expect(svc.wrongSourceRate(attribution, ['G1'])).toBeCloseTo(1 / 3, 5);
    expect(svc.wrongSourceRate(attribution, [])).toBeNull(); // no carrier = NOT MEASURED
    expect(svc.wrongSourceRate([], ['G1'])).toBeNull();
  });

  test('renameSuite: a blank name is a 400 AFTER the world is consulted; a real name writes through', async () => {
    const m = make();
    await expect(m.svc.renameSuite('r1', 'rs1', { name: '   ' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      status: 400
    });
    expect(m.calls.documents).toBeGreaterThan(0); // the keyed load happened first (legacy order)
    const renamed = await m.svc.renameSuite('r1', 'rs1', { name: '  Renamed  ' });
    expect(renamed.name).toBe('Renamed');
    expect(m.calls.replaces.length).toBe(1);
  });

  test('listRuns: @kinds rides as a LIST — the default narrows to ragas_run, all widens to both', async () => {
    const runOnly = make();
    await runOnly.svc.listRuns('r1', { limit: 5 });
    expect(runOnly.calls.queries[0][0]).toContain('d.kind IN @kinds');
    expect(runOnly.calls.queries[0][1]).toEqual({ rid: 'r1', lim: 20, kinds: ['ragas_run'] }); // clampCount floors at 20
    const all = make();
    await all.svc.listRuns('r1', { kind: 'all', limit: 7 });
    expect(all.calls.queries[0][1]).toEqual({ rid: 'r1', lim: 20, kinds: ['ragas_run', 'ragas_suite'] });
  });

  test('getSuite rides the injected world; a foreign repo_id is a 404', async () => {
    const good = make();
    const doc = await good.svc.getSuite('r1', 'rs1');
    expect(doc.suite_key).toBe('rs1');
    const bad = make({ suiteDoc: { ...SUITE_DOC(), repo_id: 'OTHER' } });
    await expect(bad.svc.getSuite('r1', 'rs1')).rejects.toMatchObject({ code: 'SUITE_NOT_FOUND', status: 404 });
  });
});
