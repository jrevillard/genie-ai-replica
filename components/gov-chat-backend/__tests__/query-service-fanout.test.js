'use strict';

// Story 1.1 — the BFF's chatqna payload shape for every I/O Matrix scenario
// (spec: spec-1-1-retriever-multigraph-fanout-rrf.md). Pins the carrier
// construction rules: the server's `engaged` flag gates everything, GRAPH is
// prepended ONLY in hybrid mode, okf_only passes exclude_legacy, and legacy
// mode adds NOTHING (byte-identical payload).

require('./setup-env');

const fs = require('fs');
const path = require('path');

jest.mock('dotenv', () => ({ config: jest.fn() }));

jest.mock(
  '../shared-lib',
  () => ({
    logger: {
      info: jest.fn(),
      error: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn()
    },
    dbService: { getConnection: jest.fn() },
    // Re-exported by the real shared-lib index; parsePositiveInt is pure.
    parsePositiveInt: require('./mocks/shared-lib').parsePositiveInt
  }),
  { virtual: true }
);

jest.mock('arangojs', () => ({
  aql: (strings, ...values) => ({ _aql: true, strings, values })
}));

jest.mock('worker_threads', () => ({
  Worker: jest.fn().mockImplementation(() => ({
    on: jest.fn(),
    postMessage: jest.fn(),
    terminate: jest.fn()
  }))
}));

jest.mock('../src/host/chat/retrieval-config-client', () => {
  // The REAL module for everything but the network calls: the predicates it
  // exports (isPostureUnknown, over synthesis_reason) must not be
  // re-implemented here, or the mock drifts from production silently.
  const actual = jest.requireActual('../src/host/chat/retrieval-config-client');
  return {
    ...actual,
    getRetrievalConfig: jest.fn(),
    getAuthorizedGraphs: jest.fn()
  };
});

const retrievalConfigClient = require('../src/host/chat/retrieval-config-client');
const { logger } = require('../shared-lib');

function okfConfig(overrides = {}) {
  return {
    config: { mode: 'legacy' },
    source: 'database',
    serving_graph_count: 0,
    serving_repo_ids: [],
    serving_graphs: [],
    engaged: false,
    warnings: [],
    ...overrides
  };
}

function makeQueryData(overrides = {}) {
  return {
    userId: 'user-1',
    sessionId: 'session-1',
    messages: [{ role: 'user', content: 'What is the tax rate?' }],
    context: { categoryLabel: null, serviceLabels: [], language: 'en' },
    ...overrides
  };
}

const BEARER = { authorization: 'Bearer test-token' };

// The one db-mock builder for every sticky/carrier test: initStreamQuery's
// seams (queries/serviceCategories/services collections + the AQL cursor).
// Every consumer wires the SAME surface — one copy to maintain.
function stickyDb(rows) {
  const mockDb = {
    collection: jest.fn().mockReturnValue({
      save: jest.fn().mockResolvedValue({ _key: 'query-1' }),
      update: jest.fn().mockResolvedValue({ _key: 'query-1' })
    }),
    query: jest.fn().mockResolvedValue({ all: jest.fn().mockResolvedValue(rows) })
  };
  queryService.db = mockDb;
  // The real connector over the fake handle: the sticky read it performs is
  // the one the assertions inspect on mockDb.query.
  queryService.queryEdges = require('../src/adapters/arangodb/query-edges').createQueryEdges({
    getDb: () => mockDb
  });
  queryService.queries = mockDb.collection();
  queryService.serviceCategories = mockDb.collection();
  queryService.services = mockDb.collection();
  return mockDb;
}

// The one warning channel for an unknown posture. Counting the emissions
// pins the "ONE emission site" invariant: a duplicated warning would double
// the dashboard's degraded-query count.
function fanoutWarnings() {
  return logger.warn.mock.calls.filter(([message]) => message === 'QueryService.fanout_warning');
}

let queryService;

// The query-store port's fake: the document CRUD the service performs goes
// through it (the collection mock's save/update are the same jest.fn's).
function installQueryStore(collection) {
  queryService.queryStore = {
    saveQuery: collection.save,
    // The port's contract: the updated document (never driver metadata).
    updateQuery: jest.fn(async (id, patch) => ({ _key: id, ...patch })),
    findQuery: jest.fn(async (id) => ({ _key: id })),
    removeQuery: jest.fn()
  };
}

beforeEach(() => {
  jest.clearAllMocks();

  // DB seams used by initStreamQuery (categoryId resolution is skipped — the
  // fixture context carries categoryLabel null).
  const mockDb = {
    collection: jest.fn().mockReturnValue({
      save: jest.fn().mockResolvedValue({ _key: 'query-1' }),
      update: jest.fn().mockResolvedValue({ _key: 'query-1' })
    }),
    query: jest.fn()
  };
  const { dbService } = require('../shared-lib');
  dbService.getConnection.mockResolvedValue(mockDb);

  jest.isolateModules(() => {
    queryService = require('../src/host/chat/query-service');
  });
  queryService.initialized = true;
  queryService.db = mockDb;
  installQueryStore(mockDb.collection());
  // The scope resolution is a real path here, not a swallowed TypeError.
  queryService.scopeCatalog = {
    resolveCategoryId: jest.fn().mockResolvedValue('cat-1'),
    resolveServiceIds: jest.fn().mockResolvedValue(['svc-1'])
  };
});

afterEach(() => {
  delete process.env.ARANGO_GRAPH_NAME;
});

describe('QueryService fan-out carrier (Story 1.1 — I/O Matrix)', () => {
  it('LEGACY_DEFAULT: engaged false + mode legacy → payload byte-identical to pre-1.1', async () => {
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(okfConfig({ config: { mode: 'legacy' } }));

    const { opeaPayload } = await queryService.initStreamQuery(makeQueryData(), BEARER);

    expect(opeaPayload.context).toEqual({
      categoryLabel: null,
      serviceLabels: [],
      language: 'en'
    });
    // No carrier keys at all — the pre-1.1 context, byte for byte.
    // categoryLabels (plural) rides along since main's English-SSOT wire: the
    // chatqna contract accepts both spellings, and a declared scope must
    // never die at this boundary.
    expect(Object.keys(opeaPayload.context).sort()).toEqual([
      'categoryLabel',
      'categoryLabels',
      'language',
      'serviceLabels'
    ]);
    expect(retrievalConfigClient.getAuthorizedGraphs).not.toHaveBeenCalled();
  });

  it('HYBRID_WITH_SERVING: engaged true + hybrid → GRAPH prepended first, OKF graphs after', async () => {
    process.env.ARANGO_GRAPH_NAME = 'GRAPH';
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({ config: { mode: 'hybrid' }, engaged: true, serving_graph_count: 2 })
    );
    retrievalConfigClient.getAuthorizedGraphs.mockResolvedValue({
      graph_names: ['OKF_agro_v1', 'OKF_health_v2']
    });

    const { opeaPayload } = await queryService.initStreamQuery(makeQueryData(), BEARER);

    expect(opeaPayload.context.authorized_graph_names).toEqual(['GRAPH', 'OKF_agro_v1', 'OKF_health_v2']);
    expect(opeaPayload.context.mode).toBe('hybrid');
    // hybrid never sets the exclusion flag — the legacy corpus is a leg here.
    expect(opeaPayload.context.exclude_legacy).toBeUndefined();
    expect(retrievalConfigClient.getAuthorizedGraphs).toHaveBeenCalledTimes(1);
  });

  it('OKF_ONLY_WITH_SERVING: engaged true + okf_only → NO GRAPH, exclude_legacy true', async () => {
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({ config: { mode: 'okf_only' }, engaged: true, serving_graph_count: 2 })
    );
    retrievalConfigClient.getAuthorizedGraphs.mockResolvedValue({
      graph_names: ['OKF_agro_v1', 'OKF_health_v2']
    });

    const { opeaPayload } = await queryService.initStreamQuery(makeQueryData(), BEARER);

    // okf_only means OKF only — the legacy free-form corpus is NEVER included.
    expect(opeaPayload.context.authorized_graph_names).toEqual(['OKF_agro_v1', 'OKF_health_v2']);
    expect(opeaPayload.context.mode).toBe('okf_only');
    expect(opeaPayload.context.exclude_legacy).toBe(true);
  });

  it('HYBRID_ZERO_SERVING: engaged false + hybrid → empty carrier, authz never called', async () => {
    process.env.ARANGO_GRAPH_NAME = 'GRAPH';
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({ config: { mode: 'hybrid' }, engaged: false, serving_graph_count: 0 })
    );

    const { opeaPayload } = await queryService.initStreamQuery(makeQueryData(), BEARER);

    expect(opeaPayload.context.authorized_graph_names).toEqual([]);
    expect(opeaPayload.context.mode).toBe('hybrid');
    expect(opeaPayload.context.exclude_legacy).toBeUndefined();
    // The carrier is empty regardless — the authz call is skipped.
    expect(retrievalConfigClient.getAuthorizedGraphs).not.toHaveBeenCalled();
    // A REAL hybrid zero-serving response is normal free-form-only operation
    // (the okf-server's own engagement comment): it stays warning-free —
    // only a locally synthesized hybrid posture reaches the warning channel.
    expect(logger.warn).not.toHaveBeenCalledWith('QueryService.fanout_warning', expect.anything());
  });

  it('OKF_ONLY_ZERO_SERVING: engaged false + okf_only → empty carrier + exclude_legacy + structured warning', async () => {
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({
        config: { mode: 'okf_only' },
        engaged: false,
        serving_graph_count: 0,
        warnings: ['okf_only with zero serving graphs — OKF contribution is zero (ADR-039 D2)']
      })
    );

    const { opeaPayload } = await queryService.initStreamQuery(makeQueryData(), BEARER);

    expect(opeaPayload.context.authorized_graph_names).toEqual([]);
    expect(opeaPayload.context.mode).toBe('okf_only');
    expect(opeaPayload.context.exclude_legacy).toBe(true);
    // Telemetry for the admin dashboard — NOT surfaced to the user chat.
    expect(logger.warn).toHaveBeenCalledWith(
      'QueryService.fanout_warning',
      expect.objectContaining({
        fanout: { warning: 'okf_only_zero_serving', mode: 'okf_only', engaged: false }
      })
    );
    expect(fanoutWarnings()).toHaveLength(1);
  });

  it('LEGACY_DEGRADED: a locally synthesized legacy posture is reported as an UNKNOWN posture, not as a legacy deployment', async () => {
    // The upstream could not be reached and no fresh posture was available (a
    // garbled body, an expired last-known-good): the BFF serves its local
    // fallback. A dashboard must not read that as "the deployment runs
    // legacy" — the same reasoning as the okf_only case, on the other branch.
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({
        config: { mode: 'legacy' },
        source: 'bff-fail-closed-default',
        synthesis_reason: 'upstream_unreachable',
        engaged: false
      })
    );

    await queryService.initStreamQuery(makeQueryData(), BEARER);

    expect(logger.warn).toHaveBeenCalledWith(
      'QueryService.fanout_warning',
      expect.objectContaining({
        fanout: { warning: 'posture_unknown', mode: 'legacy', engaged: false },
        // The ambiguous case by design: the fail-closed default shares its
        // source label and mode with the by-design defaults — the REASON is
        // what lets a dashboard separate an outage from a parked stack.
        source: 'bff-fail-closed-default',
        synthesis_reason: 'upstream_unreachable'
      })
    );
    expect(fanoutWarnings()).toHaveLength(1);
  });

  it('MALFORMED_UPSTREAM: a garbled upstream body is distinguishable from an outage by the synthesis reason', async () => {
    // Both unknown-posture reasons share the fail-closed source label and the
    // legacy mode — the reason is the ONLY thing that tells a transport
    // outage from a broken upstream payload. A warning payload that hardcoded
    // one reason would make the other invisible.
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({
        config: { mode: 'legacy' },
        source: 'bff-fail-closed-default',
        synthesis_reason: 'malformed_response',
        engaged: false
      })
    );

    await queryService.initStreamQuery(makeQueryData(), BEARER);

    expect(logger.warn).toHaveBeenCalledWith(
      'QueryService.fanout_warning',
      expect.objectContaining({
        fanout: { warning: 'posture_unknown', mode: 'legacy', engaged: false },
        source: 'bff-fail-closed-default',
        synthesis_reason: 'malformed_response'
      })
    );
    expect(fanoutWarnings()).toHaveLength(1);
    // The synthesized composition has no upstream report behind it: a
    // `server_warnings` field here would always be [] and would read as
    // "the okf-server answered cleanly with an empty serving set".
    const warn = logger.warn.mock.calls.find(([m]) => m === 'QueryService.fanout_warning');
    expect(warn[1]).not.toHaveProperty('server_warnings');
  });

  it('LEGACY_BY_DESIGN: a parked OKF stack and a scope-less caller stay WARNING-FREE (their legacy answer is the correct posture)', async () => {
    // The by-design defaults share the fail-closed source label with the
    // genuinely unknown cases, but they carry their own synthesis reason:
    // warning per query on a PARKED deployment (the shipped default) would
    // bury the real signal (#1687).
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({
        config: { mode: 'legacy' },
        source: 'bff-fail-closed-default',
        synthesis_reason: 'parked',
        engaged: false
      })
    );

    await queryService.initStreamQuery(makeQueryData(), BEARER);
    expect(logger.warn).not.toHaveBeenCalledWith('QueryService.fanout_warning', expect.anything());

    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({
        config: { mode: 'legacy' },
        source: 'bff-fail-closed-default',
        synthesis_reason: 'caller_without_scope',
        engaged: false
      })
    );

    await queryService.initStreamQuery(makeQueryData(), BEARER);
    expect(logger.warn).not.toHaveBeenCalledWith('QueryService.fanout_warning', expect.anything());
  });

  it('HYBRID_DEGRADED: a degraded hybrid posture reaches the warning channel (callers silently get legacy-only answers)', async () => {
    // The last-known-good composition carries the last-known mode: a hybrid
    // deployment riding out an outage serves an empty carrier with NO
    // explicit signal — the most consequential degraded case, and it must
    // not be invisible (#1687). A REAL hybrid zero-serving response stays
    // warning-free (normal free-form-only operation).
    process.env.ARANGO_GRAPH_NAME = 'GRAPH';
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({
        config: { mode: 'hybrid' },
        source: 'bff-last-known-good',
        synthesis_reason: 'upstream_unreachable',
        engaged: false,
        serving_graph_count: 0
      })
    );

    const { opeaPayload } = await queryService.initStreamQuery(makeQueryData(), BEARER);

    expect(opeaPayload.context.authorized_graph_names).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      'QueryService.fanout_warning',
      expect.objectContaining({
        fanout: { warning: 'posture_unknown', mode: 'hybrid', engaged: false },
        // The source label is what separates "serving a stale last-known-good
        // posture" from "serving the plain fail-closed default" — the two
        // share the warning code and the reason.
        source: 'bff-last-known-good',
        synthesis_reason: 'upstream_unreachable'
      })
    );
    expect(fanoutWarnings()).toHaveLength(1);
  });

  it('OKF_ONLY_DEGRADED: a locally synthesized composition is NOT reported as "the deployment serves zero graphs"', async () => {
    // The upstream could not be reached, so the BFF served its last-known-good
    // posture. The serving set is UNKNOWN (not empty): the warning code and
    // the source label must say so, or the dashboard reads an outage as a
    // misconfigured deployment.
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({
        config: { mode: 'okf_only' },
        source: 'bff-last-known-good',
        synthesis_reason: 'upstream_unreachable',
        engaged: false,
        serving_graph_count: 0,
        warnings: []
      })
    );

    await queryService.initStreamQuery(makeQueryData(), BEARER);

    expect(logger.warn).toHaveBeenCalledWith(
      'QueryService.fanout_warning',
      expect.objectContaining({
        fanout: { warning: 'posture_unknown', mode: 'okf_only', engaged: false }
      })
    );
    // And it is not double-warned as a genuine zero-serving deployment: the
    // okf_only branch's own warning is for REAL upstream responses only.
    expect(logger.warn).not.toHaveBeenCalledWith(
      'QueryService.fanout_warning',
      expect.objectContaining({ fanout: expect.objectContaining({ warning: 'okf_only_zero_serving' }) })
    );
    expect(fanoutWarnings()).toHaveLength(1);
    // The resolved line carries the source label — the honest provenance.
    expect(logger.info).toHaveBeenCalledWith(
      'QueryService.fanout_config_resolved',
      expect.objectContaining({ source: 'bff-last-known-good', mode: 'okf_only', engaged: false })
    );
  });

  it('UNAUTHORIZED_REPO: the authz-resolver returns only the authorized graph', async () => {
    process.env.ARANGO_GRAPH_NAME = 'GRAPH';
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({ config: { mode: 'hybrid' }, engaged: true, serving_graph_count: 3 })
    );
    // 3 repos serving; the caller is scoped to 1 — the resolver already
    // filtered (isolation boundary); the BFF only prepends GRAPH (hybrid).
    retrievalConfigClient.getAuthorizedGraphs.mockResolvedValue({ graph_names: ['OKF_authorized_v1'] });

    const { opeaPayload } = await queryService.initStreamQuery(makeQueryData(), BEARER);

    expect(opeaPayload.context.authorized_graph_names).toEqual(['GRAPH', 'OKF_authorized_v1']);
  });

  it('BFF_CANNOT_REACH_OKF_SERVER: last-known-good default (legacy) → byte-identical payload, chat still succeeds', async () => {
    // The client failed closed: legacy default (never-read LKG).
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({ config: { mode: 'legacy' }, source: 'bff-fail-closed-default' })
    );

    const { opeaPayload } = await queryService.initStreamQuery(makeQueryData(), BEARER);

    expect(opeaPayload.context).toEqual({
      categoryLabel: null,
      serviceLabels: [],
      language: 'en'
    });
    expect(retrievalConfigClient.getAuthorizedGraphs).not.toHaveBeenCalled();
  });

  it('SOURCE tripwire: no BFF code reads RETRIEVER_FANOUT_ENABLED (opacity is by absence)', () => {
    // RETRIEVER_FANOUT_ENABLED is the retriever-side kill switch; the BFF must
    // never consult it. This tripwire reads the BFF source at test time and
    // fails the moment any service/route file starts reading the flag — the
    // previous version toggled the env var around two identical invocations,
    // which exercised the same deterministic code path either way and could
    // not fail for the opacity reason it claimed (review test-audit). The
    // fanout-carrier assertions in this suite remain the behavioural
    // coverage; this one pins the structural fact the carrier tests assume.
    const sources = [
      path.join(__dirname, '..', 'src', 'host', 'chat', 'query-service.js'),
      path.join(__dirname, '..', 'src', 'host', 'http', 'routers', 'query-routes.js')
    ];
    for (const file of sources) {
      const text = fs.readFileSync(file, 'utf8');
      expect(text).not.toContain('RETRIEVER_FANOUT_ENABLED');
    }
  });

  it('BEARER_TOKEN_EXPIRED: a 401 from the client propagates — no silent legacy fallback', async () => {
    retrievalConfigClient.getRetrievalConfig.mockRejectedValue(
      Object.assign(new Error('token expired'), { statusCode: 401 })
    );

    await expect(queryService.initStreamQuery(makeQueryData(), BEARER)).rejects.toMatchObject({ statusCode: 401 });
  });

  it('unexpected resolver error: fails closed to the legacy payload (chat still succeeds)', async () => {
    retrievalConfigClient.getRetrievalConfig.mockRejectedValue(new Error('boom'));

    const { opeaPayload } = await queryService.initStreamQuery(makeQueryData(), BEARER);

    expect(opeaPayload.context).toEqual({
      categoryLabel: null,
      serviceLabels: [],
      language: 'en'
    });
  });

  it('no bearer header: the carrier is skipped entirely (legacy payload)', async () => {
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({ config: { mode: 'hybrid' }, engaged: true })
    );

    const { opeaPayload } = await queryService.initStreamQuery(makeQueryData(), {});

    expect(opeaPayload.context).toEqual({
      categoryLabel: null,
      serviceLabels: [],
      language: 'en'
    });
    expect(retrievalConfigClient.getRetrievalConfig).not.toHaveBeenCalled();
  });

  it('ARANGO_GRAPH_NAME env override: the hybrid prepend uses the configured legacy graph name', async () => {
    process.env.ARANGO_GRAPH_NAME = 'LEGACY_CORPUS';
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({ config: { mode: 'hybrid' }, engaged: true, serving_graph_count: 1 })
    );
    retrievalConfigClient.getAuthorizedGraphs.mockResolvedValue({ graph_names: ['OKF_a_v1'] });

    const { opeaPayload } = await queryService.initStreamQuery(makeQueryData(), BEARER);

    expect(opeaPayload.context.authorized_graph_names).toEqual(['LEGACY_CORPUS', 'OKF_a_v1']);
  });
});

describe('QueryService fan-out carrier — createQuery non-stream path (Story 1.1)', () => {
  // createQuery hands the payload to runOPEAWorker (no return of the payload
  // itself) — pin the shape at the worker boundary.
  beforeEach(() => {
    // createQuery resolves the (non-null) categoryLabel through AQL.
    queryService.db.query.mockResolvedValue({ next: jest.fn().mockResolvedValue(null) });
    queryService.runOPEAWorker = jest.fn().mockResolvedValue({ response: 'ok', metadata: {}, responseTime: 5 });
  });

  it('hybrid engaged: the worker payload carries GRAPH first, OKF graphs after', async () => {
    process.env.ARANGO_GRAPH_NAME = 'GRAPH';
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({ config: { mode: 'hybrid' }, engaged: true, serving_graph_count: 1 })
    );
    retrievalConfigClient.getAuthorizedGraphs.mockResolvedValue({ graph_names: ['OKF_agro_v1'] });

    await queryService.createQuery(makeQueryData(), BEARER);

    expect(queryService.runOPEAWorker).toHaveBeenCalledTimes(1);
    const payload = queryService.runOPEAWorker.mock.calls[0][1];
    expect(payload.context.authorized_graph_names).toEqual(['GRAPH', 'OKF_agro_v1']);
    expect(payload.context.mode).toBe('hybrid');
    expect(payload.context.exclude_legacy).toBeUndefined();
  });

  it('okf_only engaged: the worker payload carries NO legacy graph + exclude_legacy true', async () => {
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({ config: { mode: 'okf_only' }, engaged: true, serving_graph_count: 2 })
    );
    retrievalConfigClient.getAuthorizedGraphs.mockResolvedValue({ graph_names: ['OKF_agro_v1', 'OKF_health_v2'] });

    await queryService.createQuery(makeQueryData(), BEARER);

    const payload = queryService.runOPEAWorker.mock.calls[0][1];
    expect(payload.context.authorized_graph_names).toEqual(['OKF_agro_v1', 'OKF_health_v2']);
    expect(payload.context.mode).toBe('okf_only');
    expect(payload.context.exclude_legacy).toBe(true);
  });

  it('the worker result completes the minted doc through the persist tail (Story 2.4b: one tail)', async () => {
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(okfConfig({ config: { mode: 'legacy' } }));

    await queryService.createQuery(makeQueryData(), BEARER);

    // The legacy non-stream branch answers through the SAME persist tail the
    // agentic branch uses: the doc `save` minted is completed with the
    // worker's response + metadata, answered, and the sticky routed set
    // rides the update payload.
    expect(queryService.queryStore.saveQuery).toHaveBeenCalledTimes(1);
    expect(queryService.queryStore.updateQuery).toHaveBeenCalledWith(
      'query-1',
      expect.objectContaining({
        response: 'ok',
        responseTime: 5,
        isAnswered: true,
        metadata: {},
        okfRoutedGraphs: []
      })
    );
  });
});

describe('QueryService sticky routing (Story 1.3 — conversation continuity)', () => {
  it('STICKY_ATTACHED: prior routed graphs ride the hybrid carrier as sticky_graph_names', async () => {
    process.env.ARANGO_GRAPH_NAME = 'GRAPH';
    const mockDb = stickyDb([['OKF_agro_v1']]);
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({ config: { mode: 'hybrid' }, engaged: true, serving_graph_count: 2 })
    );
    retrievalConfigClient.getAuthorizedGraphs.mockResolvedValue({
      graph_names: ['OKF_agro_v1', 'OKF_health_v2']
    });

    const { opeaPayload } = await queryService.initStreamQuery(makeQueryData(), BEARER);

    expect(opeaPayload.context.sticky_graph_names).toEqual(['OKF_agro_v1']);
    expect(opeaPayload.context.authorized_graph_names).toEqual(['GRAPH', 'OKF_agro_v1', 'OKF_health_v2']);
    expect(mockDb.query).toHaveBeenCalledWith(expect.stringContaining('okfRoutedGraphs'), {
      sessionId: 'session-1',
      userId: 'user-1'
    });
  });

  it('STICKY_FILTERED: unauthorized graphs and the legacy graph never stick', async () => {
    process.env.ARANGO_GRAPH_NAME = 'GRAPH';
    stickyDb([['OKF_evil_v1', 'GRAPH', 'OKF_agro_v1']]);
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({ config: { mode: 'hybrid' }, engaged: true, serving_graph_count: 2 })
    );
    retrievalConfigClient.getAuthorizedGraphs.mockResolvedValue({ graph_names: ['OKF_agro_v1'] });

    const { opeaPayload } = await queryService.initStreamQuery(makeQueryData(), BEARER);

    // Authorization wins: OKF_evil_v1 not authorized → dropped; GRAPH is
    // always searched anyway → never sticky.
    expect(opeaPayload.context.sticky_graph_names).toEqual(['OKF_agro_v1']);
  });

  it('STICKY_ABSENT_ON_FIRST_QUERY: no prior routed set → no sticky key (pre-1.3 shape)', async () => {
    process.env.ARANGO_GRAPH_NAME = 'GRAPH';
    stickyDb([[]]);
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({ config: { mode: 'hybrid' }, engaged: true, serving_graph_count: 2 })
    );
    retrievalConfigClient.getAuthorizedGraphs.mockResolvedValue({ graph_names: ['OKF_agro_v1'] });

    const { opeaPayload } = await queryService.initStreamQuery(makeQueryData(), BEARER);

    expect(opeaPayload.context.sticky_graph_names).toBeUndefined();
  });

  it('STICKY_PERSISTED: finalize writes distinct OKF graph names, legacy excluded', async () => {
    process.env.ARANGO_GRAPH_NAME = 'GRAPH';
    stickyDb([[]]);
    const metadata = {
      source_documents: [
        { document_id: 'a', graph_name: 'OKF_agro_v1' },
        { document_id: 'b', graph_name: 'OKF_agro_v1' },
        { document_id: 'c', graph_name: 'GRAPH' },
        { document_id: 'd', graph_name: 'OKF_health_v2' },
        { document_id: 'e', graph_name: null }
      ]
    };
    await queryService.finalizeStreamQuery('query-1', 'answer', 100, metadata);

    const updateArg = queryService.queryStore.updateQuery.mock.calls[0][1];
    expect(updateArg.okfRoutedGraphs).toEqual(['OKF_agro_v1', 'OKF_health_v2']);
  });

  it('STICKY_LOOKUP_FAILURE: db error degrades to no sticky — query unaffected', async () => {
    process.env.ARANGO_GRAPH_NAME = 'GRAPH';
    const mockDb = stickyDb([[]]);
    mockDb.query.mockRejectedValue(new Error('arango down'));
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({ config: { mode: 'hybrid' }, engaged: true, serving_graph_count: 2 })
    );
    retrievalConfigClient.getAuthorizedGraphs.mockResolvedValue({ graph_names: ['OKF_agro_v1'] });

    const { opeaPayload } = await queryService.initStreamQuery(makeQueryData(), BEARER);

    expect(opeaPayload.context.sticky_graph_names).toBeUndefined();
    expect(opeaPayload.context.authorized_graph_names).toEqual(['GRAPH', 'OKF_agro_v1']);
    expect(logger.warn).toHaveBeenCalledWith(
      'QueryService.sticky_load_failed',
      expect.objectContaining({ queryId: 'query-1' })
    );
  });
});

describe('QueryService carrier hardening (#2081 F3/F5/F6)', () => {
  afterEach(() => {
    delete process.env.OKF_CARRIER_MAX_GRAPHS;
  });

  // F3 — sticky scoping. A sessionId is client-supplied, so two different
  // users' conversations can carry the SAME session id; the sticky lookup
  // must bind the userId too, so a set persisted by another user never
  // routes this caller's query.
  it('F3 STICKY_USER_SCOPED: the sticky lookup filters by BOTH sessionId and userId', async () => {
    process.env.ARANGO_GRAPH_NAME = 'GRAPH';
    const mockDb = stickyDb([['OKF_agro_v1']]);
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({ config: { mode: 'hybrid' }, engaged: true, serving_graph_count: 2 })
    );
    retrievalConfigClient.getAuthorizedGraphs.mockResolvedValue({ graph_names: ['OKF_agro_v1'] });

    const { opeaPayload } = await queryService.initStreamQuery(makeQueryData(), BEARER);

    expect(opeaPayload.context.sticky_graph_names).toEqual(['OKF_agro_v1']);
    expect(mockDb.query).toHaveBeenCalledWith(expect.stringContaining('q.userId == @userId'), {
      sessionId: 'session-1',
      userId: 'user-1'
    });
  });

  it('F3 STICKY_USER_ABSENT: an undefined userId binds null (Arango refuses undefined bind values)', async () => {
    // userId is REQUIRED upstream (initStreamQuery validates it), so the
    // undefined-bind guard on the lookup itself is only reachable directly —
    // this pins the guard that keeps the AQL from ever binding undefined.
    const mockDb = stickyDb([[]]);

    await queryService._loadStickyGraphs('session-1', undefined, 'query-1');

    expect(mockDb.query).toHaveBeenCalledWith(expect.any(String), {
      sessionId: 'session-1',
      userId: null
    });
  });

  it('STICKY_NO_USER: a sessionId without a userId skips the sticky lookup entirely (#2973)', async () => {
    // The lookup binds the userId, and `q.userId == null` matches no
    // persisted query document: a session-only binding would pay the
    // indexed read for a set that is silently empty.
    process.env.ARANGO_GRAPH_NAME = 'GRAPH';
    const mockDb = stickyDb([['OKF_agro_v1']]);
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({ config: { mode: 'hybrid' }, engaged: true, serving_graph_count: 2 })
    );
    retrievalConfigClient.getAuthorizedGraphs.mockResolvedValue({ graph_names: ['OKF_agro_v1'] });

    const posture = await queryService.resolveFanoutPosture(BEARER, {
      queryId: 'query-1',
      queryData: { sessionId: 'session-1', userId: null }
    });

    expect(posture.stickyGraphs).toEqual([]);
    expect(mockDb.query).not.toHaveBeenCalled();
    // The skip is named: an operator can tell it from an empty result.
    expect(logger.debug).toHaveBeenCalledWith(
      'QueryService.sticky_skipped_incomplete_binding',
      expect.objectContaining({ queryId: 'query-1' })
    );
  });

  it('STICKY_USER_BOUND: the same session WITH a userId does run the lookup (#2973)', async () => {
    // The mirror of STICKY_NO_USER: without it, a gate that always skipped
    // would keep the suite green.
    process.env.ARANGO_GRAPH_NAME = 'GRAPH';
    const mockDb = stickyDb([['OKF_agro_v1']]);
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({ config: { mode: 'hybrid' }, engaged: true, serving_graph_count: 2 })
    );
    retrievalConfigClient.getAuthorizedGraphs.mockResolvedValue({ graph_names: ['OKF_agro_v1'] });

    const posture = await queryService.resolveFanoutPosture(BEARER, {
      queryId: 'query-1',
      queryData: { sessionId: 'session-1', userId: 'user-1' }
    });

    expect(posture.stickyGraphs).toEqual(['OKF_agro_v1']);
    expect(mockDb.query).toHaveBeenCalledWith(expect.stringContaining('q.userId == @userId'), {
      sessionId: 'session-1',
      userId: 'user-1'
    });
  });

  // F5a — the carrier-length cap (BFF side). Crawl-scale deployments can be
  // authorized for thousands of graphs; the payload handed to chatqna (and
  // echoed by the retriever's debug response) grows unbounded. The cap is
  // env-tunable with a generous default (4096) so a crawl-scale venue keeps
  // working until an operator pins a number.
  it('F5 CARRIER_CAP: an oversized authorized carrier is head-clamped to 4096 with ONE warn', async () => {
    process.env.ARANGO_GRAPH_NAME = 'GRAPH';
    stickyDb([[]]);
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({ config: { mode: 'hybrid' }, engaged: true, serving_graph_count: 4200 })
    );
    const oversized = Array.from({ length: 4200 }, (_, i) => 'OKF_bulk_' + i + '_v1');
    retrievalConfigClient.getAuthorizedGraphs.mockResolvedValue({ graph_names: oversized });

    const { opeaPayload } = await queryService.initStreamQuery(makeQueryData(), BEARER);

    expect(opeaPayload.context.authorized_graph_names).toHaveLength(4096);
    // Head-clamp: the legacy graph rides FIRST in hybrid, so the cap keeps it.
    expect(opeaPayload.context.authorized_graph_names[0]).toBe('GRAPH');
    expect(logger.warn).toHaveBeenCalledWith(
      'QueryService.carrier_clamped',
      expect.objectContaining({
        queryId: 'query-1',
        limit: 4096,
        authorized_original: 4201,
        authorized_final: 4096
      })
    );
    expect(fanoutWarnings()).toHaveLength(0);
  });

  it('F5 CARRIER_CAP_ENV: OKF_CARRIER_MAX_GRAPHS is env-tunable', async () => {
    process.env.OKF_CARRIER_MAX_GRAPHS = '3';
    process.env.ARANGO_GRAPH_NAME = 'GRAPH';
    stickyDb([[]]);
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({ config: { mode: 'hybrid' }, engaged: true, serving_graph_count: 3 })
    );
    retrievalConfigClient.getAuthorizedGraphs.mockResolvedValue({
      graph_names: ['OKF_a_v1', 'OKF_b_v1', 'OKF_c_v1']
    });

    const { opeaPayload } = await queryService.initStreamQuery(makeQueryData(), BEARER);

    expect(opeaPayload.context.authorized_graph_names).toEqual(['GRAPH', 'OKF_a_v1', 'OKF_b_v1']);
    expect(logger.warn).toHaveBeenCalledWith(
      'QueryService.carrier_clamped',
      expect.objectContaining({ limit: 3, authorized_original: 4, authorized_final: 3 })
    );
  });

  it('CARRIER_CAP_PINNED: OKF_CARRIER_MAX_GRAPHS bounds the hybrid carrier and the pin is logged once', async () => {
    process.env.ARANGO_GRAPH_NAME = 'GRAPH';
    process.env.OKF_CARRIER_MAX_GRAPHS = '2';
    stickyDb([[]]);
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({ config: { mode: 'hybrid' }, engaged: true, serving_graph_count: 3 })
    );
    retrievalConfigClient.getAuthorizedGraphs.mockResolvedValue({
      graph_names: ['OKF_agro_v1', 'OKF_health_v2', 'OKF_tax_v3']
    });

    const { opeaPayload } = await queryService.initStreamQuery(makeQueryData(), BEARER);

    // Head-clamp keeps GRAPH first (hybrid), then the first authorized graph.
    expect(opeaPayload.context.authorized_graph_names).toEqual(['GRAPH', 'OKF_agro_v1']);
    expect(logger.info).toHaveBeenCalledWith('QueryService.carrier_limit_pinned', { limit: 2 });
    expect(logger.warn.mock.calls.filter(([m]) => m === 'QueryService.carrier_clamped').length).toBe(1);
  });

  it('CARRIER_CAP_STICKY: a sticky graph past the cap window is not attached', async () => {
    process.env.ARANGO_GRAPH_NAME = 'GRAPH';
    process.env.OKF_CARRIER_MAX_GRAPHS = '2';
    stickyDb([['OKF_tax_v3']]);
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({ config: { mode: 'hybrid' }, engaged: true, serving_graph_count: 3 })
    );
    retrievalConfigClient.getAuthorizedGraphs.mockResolvedValue({
      graph_names: ['OKF_agro_v1', 'OKF_health_v2', 'OKF_tax_v3']
    });

    const { opeaPayload } = await queryService.initStreamQuery(makeQueryData(), BEARER);

    // OKF_tax_v3 is authorized but outside the capped carrier → not sticky.
    expect(opeaPayload.context.authorized_graph_names).toEqual(['GRAPH', 'OKF_agro_v1']);
    expect(opeaPayload.context.sticky_graph_names).toBeUndefined();
  });

  it('F5 CARRIER_CAP_OKF_ONLY: okf_only clamps the carrier AND the sticky set to the same cap', async () => {
    process.env.OKF_CARRIER_MAX_GRAPHS = '2';
    stickyDb([['OKF_a_v1', 'OKF_b_v1', 'OKF_c_v1', 'OKF_d_v1']]);
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({ config: { mode: 'okf_only' }, engaged: true, serving_graph_count: 4 })
    );
    retrievalConfigClient.getAuthorizedGraphs.mockResolvedValue({
      graph_names: ['OKF_a_v1', 'OKF_b_v1', 'OKF_c_v1', 'OKF_d_v1']
    });

    const { opeaPayload } = await queryService.initStreamQuery(makeQueryData(), BEARER);

    expect(opeaPayload.context.authorized_graph_names).toHaveLength(2);
    expect(opeaPayload.context.sticky_graph_names).toHaveLength(2);
    expect(logger.warn).toHaveBeenCalledWith(
      'QueryService.carrier_clamped',
      expect.objectContaining({
        limit: 2,
        authorized_original: 4,
        authorized_final: 2,
        sticky_original: 4,
        sticky_final: 2
      })
    );
  });

  it('CARRIER_CAP_OKF_ONLY_PARITY: okf_only applies the same cap', async () => {
    process.env.ARANGO_GRAPH_NAME = 'GRAPH';
    process.env.OKF_CARRIER_MAX_GRAPHS = '1';
    stickyDb([['OKF_health_v2']]);
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({ config: { mode: 'okf_only' }, engaged: true, serving_graph_count: 2 })
    );
    retrievalConfigClient.getAuthorizedGraphs.mockResolvedValue({
      graph_names: ['OKF_agro_v1', 'OKF_health_v2']
    });

    const { opeaPayload } = await queryService.initStreamQuery(makeQueryData(), BEARER);

    expect(opeaPayload.context.authorized_graph_names).toEqual(['OKF_agro_v1']);
    expect(opeaPayload.context.exclude_legacy).toBe(true);
    // OKF_health_v2 is authorized but past the cap window → not sticky.
    expect(opeaPayload.context.sticky_graph_names).toBeUndefined();
  });

  it('CARRIER_CAP_OKF_ONLY_LEGACY_GUARD: the legacy graph is never sticky in okf_only', async () => {
    process.env.ARANGO_GRAPH_NAME = 'GRAPH';
    stickyDb([['GRAPH', 'OKF_health_v2']]);
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({ config: { mode: 'okf_only' }, engaged: true, serving_graph_count: 2 })
    );
    // The authz answer names GRAPH: without the legacy guard, the sticky filter
    // (authorization only) would keep it and defeat exclude_legacy.
    retrievalConfigClient.getAuthorizedGraphs.mockResolvedValue({
      graph_names: ['OKF_agro_v1', 'OKF_health_v2', 'GRAPH']
    });

    const { opeaPayload } = await queryService.initStreamQuery(makeQueryData(), BEARER);

    expect(opeaPayload.context.sticky_graph_names).toEqual(['OKF_health_v2']);
  });

  it('F5 CARRIER_CAP_UNREACHED: a carrier within the cap never warns', async () => {
    process.env.ARANGO_GRAPH_NAME = 'GRAPH';
    stickyDb([[]]);
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({ config: { mode: 'hybrid' }, engaged: true, serving_graph_count: 2 })
    );
    retrievalConfigClient.getAuthorizedGraphs.mockResolvedValue({ graph_names: ['OKF_a_v1'] });

    const { opeaPayload } = await queryService.initStreamQuery(makeQueryData(), BEARER);

    expect(opeaPayload.context.authorized_graph_names).toEqual(['GRAPH', 'OKF_a_v1']);
    expect(logger.warn).not.toHaveBeenCalledWith('QueryService.carrier_clamped', expect.anything());
  });

  // F6 — sticky-filter symmetry. In hybrid the sticky filter drops the
  // legacy graph; okf_only forgot the same conjunct. A resolver that hands
  // back the legacy name (misconfiguration) would make okf_only STICK the
  // very graph its exclude_legacy=true forbids — and the retriever searches
  // sticky graphs unconditionally, so the stick would defeat the exclusion.
  it('F6 STICKY_LEGACY_OKF_ONLY: the legacy graph never sticks in okf_only either (hybrid symmetry)', async () => {
    stickyDb([['GRAPH', 'OKF_a_v1']]);
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({ config: { mode: 'okf_only' }, engaged: true, serving_graph_count: 2 })
    );
    retrievalConfigClient.getAuthorizedGraphs.mockResolvedValue({ graph_names: ['GRAPH', 'OKF_a_v1'] });

    const { opeaPayload } = await queryService.initStreamQuery(makeQueryData(), BEARER);

    expect(opeaPayload.context.exclude_legacy).toBe(true);
    expect(opeaPayload.context.sticky_graph_names).toEqual(['OKF_a_v1']);
  });
});

describe('QueryService carrier hardening — #2082 review round', () => {
  afterEach(() => {
    delete process.env.OKF_CARRIER_MAX_GRAPHS;
  });

  it('R1 STICKY_USER_ON_CREATEQUERY: the non-stream path binds the caller userId too', async () => {
    // Regression guard: createQuery hands the carrier to the worker with the
    // SAME sticky semantics as the stream path — the userId bind included.
    process.env.ARANGO_GRAPH_NAME = 'GRAPH';
    const mockDb = stickyDb([['OKF_agro_v1']]);
    queryService.runOPEAWorker = jest.fn().mockResolvedValue({ response: 'ok', metadata: {}, responseTime: 5 });
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({ config: { mode: 'hybrid' }, engaged: true, serving_graph_count: 2 })
    );
    retrievalConfigClient.getAuthorizedGraphs.mockResolvedValue({ graph_names: ['OKF_agro_v1'] });
    // createQuery resolves the (non-null) categoryLabel through AQL.
    queryService.db.query.mockImplementation((aqlOrString) =>
      String(aqlOrString).includes('okfRoutedGraphs')
        ? Promise.resolve({ all: jest.fn().mockResolvedValue([['OKF_agro_v1']]) })
        : Promise.resolve({ next: jest.fn().mockResolvedValue(null) })
    );

    await queryService.createQuery(makeQueryData(), BEARER);

    const stickyCall = mockDb.query.mock.calls.find(([q]) => String(q).includes('okfRoutedGraphs'));
    expect(stickyCall).toBeDefined();
    expect(String(stickyCall[0])).toContain('q.userId == @userId');
    expect(stickyCall[1]).toEqual({ sessionId: 'session-1', userId: 'user-1' });
    expect(queryService.runOPEAWorker.mock.calls[0][1].context.sticky_graph_names).toEqual(['OKF_agro_v1']);
  });

  it('R2 STICKY_WITHIN_CAPPED_SET: sticky cleans against the CAPPED authorized carrier', async () => {
    // When the authorized list alone exceeds the cap, a sticky graph that
    // falls PAST the cap window is absent from the carrier — attaching it
    // would make the retriever's diagnostics name a set it never searches.
    process.env.OKF_CARRIER_MAX_GRAPHS = '2';
    process.env.ARANGO_GRAPH_NAME = 'GRAPH';
    // The sticky set carries a graph that sits BEYOND the cap window (c) and
    // one within it (a) — only the within-window one may survive.
    stickyDb([['OKF_c_v1', 'OKF_a_v1']]);
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({ config: { mode: 'okf_only' }, engaged: true, serving_graph_count: 4 })
    );
    retrievalConfigClient.getAuthorizedGraphs.mockResolvedValue({
      graph_names: ['OKF_a_v1', 'OKF_b_v1', 'OKF_c_v1', 'OKF_d_v1']
    });

    const { opeaPayload } = await queryService.initStreamQuery(makeQueryData(), BEARER);

    // authorized head-clamped to [OKF_a_v1, OKF_b_v1]; sticky keeps only
    // what is IN that capped carrier.
    expect(opeaPayload.context.authorized_graph_names).toEqual(['OKF_a_v1', 'OKF_b_v1']);
    expect(opeaPayload.context.sticky_graph_names).toEqual(['OKF_a_v1']);
  });

  it('R3 CARRIER_CAP_STRICT_PARSE: a malformed pin falls back to the default (parity with the Python int() parse)', async () => {
    // "100abc" must NOT prefix-parse as 100 — the Python siblings take the
    // default on the same typo, and the three layers must not silently run
    // different caps on one deployment. The fixture discriminates: 150
    // graphs is UNDER a strict default (4096) but OVER the prefix-parsed
    // 100, so only the prefix-parse clamps.
    process.env.OKF_CARRIER_MAX_GRAPHS = '100abc';
    process.env.ARANGO_GRAPH_NAME = 'GRAPH';
    stickyDb([[]]);
    retrievalConfigClient.getRetrievalConfig.mockResolvedValue(
      okfConfig({ config: { mode: 'hybrid' }, engaged: true, serving_graph_count: 150 })
    );
    const many = Array.from({ length: 150 }, (_, i) => 'OKF_bulk_' + i + '_v1');
    retrievalConfigClient.getAuthorizedGraphs.mockResolvedValue({ graph_names: many });

    const { opeaPayload } = await queryService.initStreamQuery(makeQueryData(), BEARER);

    // Strict parse → the default cap (4096) applies: nothing clamped.
    expect(opeaPayload.context.authorized_graph_names).toEqual(['GRAPH', ...many]);
    expect(logger.warn).not.toHaveBeenCalledWith('QueryService.carrier_clamped', expect.anything());
  });
});
