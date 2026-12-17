'use strict';

// The topic-link-authoring domain seam tests (MR 4p of the hexagonal
// carry-over, #2711). Only factory-introduced contracts live here: the
// store-port assertion (loadConcepts + queryRows), the injected
// crypto/instance/gate boundaries, the content-addressed resume cursor
// (#2196), the reduce's deterministic drop rules, the spanning batch
// dealer, the prompt handle maps, and the lease/fence contracts. The
// behavioural suite (topic-link-authoring-service.test.js) drives the
// real hexagon at the legacy path and stays untouched.

const { createTopicLinkService } = require('../../src/domain/topic-link/service');
const domain = require('../../src/domain/topic-link/service');
const { createTopicLinkStore } = require('../../src/adapters/arangodb/topic-link-store');

function fakeLogger() {
  return { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
}
const withSpan = async (name, fn) => fn({ setAttribute: jest.fn() });

const STORE_OPS = ['loadConcepts', 'queryRows'];
const FULL_STORE = {};
for (const op of STORE_OPS) FULL_STORE[op] = jest.fn(async () => []);

const nodeCrypto = require('node:crypto');

function makeDeps(over) {
  return Object.assign(
    {
      store: Object.assign({}, FULL_STORE),
      createHash: (...a) => nodeCrypto.createHash(...a),
      instanceId: 'test-instance',
      runGate: {
        reserve: jest.fn(),
        release: jest.fn(),
        has: jest.fn(() => false)
      },
      runPool: async (items, lanes, fn) => Promise.all(items.map((it, i) => fn(it, i))),
      writeAudit: jest.fn(async () => null),
      withSpan,
      logger: fakeLogger(),
      modelCache: {
        requireOptedInBase: () => 'http://vllm:8000',
        resolveDeploymentModel: async () => ({ model: 'm', remainingMs: 60000 }),
        deploymentKey: () => null
      },
      conceptMeta: () => null,
      adaptiveChatCompletion: async () => ({ data: { choices: [{ message: { content: '{"links": []}' } }] } }),
      openAiChatUrl: (host) => host + '/v1/chat/completions',
      env: {},
      knobs: {
        defaultBatch: 8,
        defaultLanes: 4,
        defaultMaxPerConcept: 6,
        defaultNeighbors: 12,
        defaultSnippetChars: 700,
        defaultCatalogCap: 60,
        maxTokens: 2000,
        timeoutMs: 60000,
        heartbeatIntervalMs: 10000,
        heartbeatFreshMs: 60000
      }
    },
    over
  );
}

const CONCEPTS = [
  {
    concept_id: 'a-sec1',
    title: 'Maize guide',
    summary: 'growing maize',
    labels: ['Agri'],
    tags: ['maize'],
    links: []
  },
  {
    concept_id: 'a-sec2',
    title: 'Maize pests',
    summary: 'pests of maize',
    labels: ['Agri'],
    tags: ['maize'],
    links: [{ to_concept_id: 'b' }]
  },
  { concept_id: 'b', title: 'Bean guide', summary: 'growing beans', labels: ['Agri'], tags: ['beans'], links: [] },
  { concept_id: 'index', title: 'Root', summary: 'the index', labels: [], tags: [], links: [], is_index: true }
];

test('the factory asserts the full store port', () => {
  const deps = makeDeps();
  delete deps.store.queryRows;
  expect(() => createTopicLinkService(deps)).toThrow(/queryRows/);
});

test('the exported AQL contract consts ride the domain module', () => {
  // the suite pins the date function + the two-slot DOCUMENT bind invariant
  expect(domain.RUN_STATE_AQL).toMatch(/DOCUMENT\(@collection, @repo_id\)/);
  expect(domain.LEASE_TAKE_AQL).toMatch(/DATE_TIMESTAMP/);
  expect(domain.LEASE_TAKE_AQL).not.toMatch(/DATE_PARSE/);
  expect(domain.LEASE_REFRESH_AQL).toMatch(/instance == @instance/);
  expect(domain.LEASE_RELEASE_AQL).toMatch(/topic_links_heartbeat: null/);
  expect(domain.REPOS_COLLECTION).toBe('okf_repositories');
  expect(domain.LINK_TYPES).toContain('related_to');
});

test('INSTANCE_ID is the injected identity (os stays shim-side)', () => {
  const svc = createTopicLinkService(makeDeps());
  expect(svc.INSTANCE_ID).toBe('test-instance');
  expect(domain.INSTANCE_ID).toBeUndefined(); // R1: os.hostname() is never a domain import
});

test('batchKey is the content address of the batch ids (sha1, 12 hex)', () => {
  const svc = createTopicLinkService(makeDeps());
  const k1 = svc.batchKey([{ concept_id: 'a' }, { concept_id: 'b' }]);
  const k2 = svc.batchKey([{ concept_id: 'a' }, { concept_id: 'b' }]);
  const k3 = svc.batchKey([{ concept_id: 'a' }, { concept_id: 'c' }]);
  expect(k1).toBe(k2);
  expect(k1).not.toBe(k3);
  expect(k1).toHaveLength(12);
  expect(k1).toBe(nodeCrypto.createHash('sha1').update('a\nb').digest('hex').slice(0, 12));
});

test('buildBatches deals round-robin across source documents and appends overflow', () => {
  const svc = createTopicLinkService(makeDeps());
  const c = (id) => ({ concept_id: id });
  const concepts = [c('x-sec1'), c('y-sec1'), c('x-sec2'), c('y-sec2'), c('x-sec3'), c('z')];
  const batches = svc.buildBatches(concepts, 2);
  // SPANNING (the invariant the deal exists for): no batch carries two ids
  // from the same source document. Short batches are legal (the deal loop
  // emits what a round fills); nothing is dropped.
  for (const b of batches) {
    const sources = b.map((c2) => String(c2.concept_id).replace(/-sec\d+$/i, ''));
    expect(new Set(sources).size).toBe(sources.length);
  }
  // every concept dealt exactly once
  const flat = batches
    .flat()
    .map((c2) => c2.concept_id)
    .sort();
  expect(flat).toEqual(['x-sec1', 'x-sec2', 'x-sec3', 'y-sec1', 'y-sec2', 'z']);
});

describe('reduceProposals', () => {
  test('drops self-loops, danglings, unknown sources, already-linked pairs and duplicates', () => {
    const svc = createTopicLinkService(makeDeps());
    const concepts = [
      { concept_id: 'a', title: 'A', links: [{ to_concept_id: 'b' }] },
      { concept_id: 'b', title: 'B', links: [] }
    ];
    const { plan, stats } = svc.reduceProposals({
      concepts,
      proposals: [
        { from: 'a', to: 'a' }, // self-loop
        { from: 'a', to: 'ghost' }, // dangling
        { from: 'ghost', to: 'b' }, // unknown_from
        { from: 'a', to: 'b' }, // already_linked
        { from: 'a', to: 'b' }, // duplicate (same target after the above)
        { from: 'a', to: 'b', type: 'is_a' }, // also already-linked
        { from: 'b', to: 'a' } // kept
      ]
    });
    // every a→b variant hits the existing-link rule first — duplicates only
    // counts a repeated target that was NOT already linked
    expect(stats).toMatchObject({
      proposed: 7,
      self_loops: 1,
      dangling: 1,
      unknown_from: 1,
      already_linked: 3,
      duplicates: 0,
      kept: 1
    });
    expect(plan.get('b')).toEqual([{ to_concept_id: 'a', label: 'A', type: 'related_to' }]);
    expect(plan.has('a')).toBe(false);
  });

  test('the cap keeps specific relations first, then target order — stable across runs', () => {
    const svc = createTopicLinkService(makeDeps());
    const concepts = [
      { concept_id: 'a', title: 'A', links: [] },
      { concept_id: 'b1', title: 'B1', links: [] },
      { concept_id: 'b2', title: 'B2', links: [] },
      { concept_id: 'b3', title: 'B3', links: [] }
    ];
    const proposals = [
      { from: 'a', to: 'b3' }, // related_to — weakest
      { from: 'a', to: 'b2' }, // related_to
      { from: 'a', to: 'b1', type: 'part_of' } // specific
    ];
    const { plan, stats } = svc.reduceProposals({ concepts, proposals, maxPerConcept: 2 });
    expect(stats.over_cap).toBe(1);
    expect(plan.get('a').map((l) => l.to_concept_id)).toEqual(['b1', 'b2']); // part_of first, then id order
  });

  test('an unknown type falls back to related_to and a missing label derives from the target title', () => {
    const svc = createTopicLinkService(makeDeps());
    const concepts = [
      { concept_id: 'a', title: 'A', links: [] },
      { concept_id: 'b', title: 'Bean guide', links: [] }
    ];
    const { plan } = svc.reduceProposals({ concepts, proposals: [{ from: 'a', to: 'b', type: 'junk' }] });
    expect(plan.get('a')[0].type).toBe('related_to');
    expect(plan.get('a')[0].label).toBe('Bean guide');
  });
});

describe('the resume cursor (#2196)', () => {
  test('normalizeCursor derives through from the contiguous prefix, never trusts the store', () => {
    const svc = createTopicLinkService(makeDeps());
    expect(
      svc.normalizeCursor({
        batches: [
          [0, 'k0'],
          [1, 'k1'],
          [3, 'k3']
        ]
      })
    ).toEqual({
      through: 2,
      batches: [
        [0, 'k0'],
        [1, 'k1'],
        [3, 'k3']
      ]
    });
    expect(svc.normalizeCursor(null)).toEqual({ through: 0, batches: [] });
    // junk entries filtered
    expect(svc.normalizeCursor({ batches: [[0, 'k'], ['x', 'y'], [-1, 'z'], [1]] })).toEqual({
      through: 1,
      batches: [[0, 'k']]
    });
  });

  test('batchesToSkip skips only KEY-matching batches; stale re-asks; shrunken drops', () => {
    const svc = createTopicLinkService(makeDeps());
    const batches = [[{ concept_id: 'a' }], [{ concept_id: 'b' }], [{ concept_id: 'c' }]];
    const cursor = {
      batches: [
        [0, svc.batchKey(batches[0])], // done — skip
        [1, 'stale-key'], // corpus moved — re-ask
        [9, 'whatever'] // corpus shrank — drop
      ]
    };
    const out = svc.batchesToSkip(cursor, batches);
    expect([...out.skip]).toEqual([0]);
    expect(out.skipped).toBe(1);
    expect(out.stale).toBe(1);
    expect(out.dropped).toBe(1);
  });

  test('advanceCursor merges lockstep and re-derives through', () => {
    const svc = createTopicLinkService(makeDeps());
    const next = svc.advanceCursor(
      { batches: [[0, 'k0']] },
      new Map([
        [1, 'k1'],
        [2, 'k2']
      ])
    );
    expect(next).toEqual({
      through: 3,
      batches: [
        [0, 'k0'],
        [1, 'k1'],
        [2, 'k2']
      ]
    });
    // a non-string key is ignored (the lockstep guard)
    const guarded = svc.advanceCursor({ batches: [] }, new Map([[0, 42]]));
    expect(guarded).toEqual({ through: 0, batches: [] });
  });
});

describe('the map/reduce seams', () => {
  test('buildNeighborIndex caps neighbours and orders deterministically', () => {
    const svc = createTopicLinkService(makeDeps());
    const concepts = CONCEPTS.filter((c) => !c.is_index);
    const idx = svc.buildNeighborIndex(concepts, 1);
    // 'b' shares TWO tokens with a-sec1 (guide, growing) — it out-scores
    // a-sec2 (maize alone), so the IDF-weighted cap keeps it
    expect(idx.get('a-sec1')).toEqual(['b']);
    expect(idx.has('index')).toBe(false); // the caller filters the index root
  });

  test('resolveHandle maps handles and raw-id echoes, nulls the rest', () => {
    const svc = createTopicLinkService(makeDeps());
    const handles = new Map([
      ['D1', 'a-sec1'],
      ['P1', 'b']
    ]);
    expect(svc.resolveHandle('D1', handles)).toBe('a-sec1');
    expect(svc.resolveHandle('a-sec1', handles)).toBe('a-sec1'); // raw echo
    expect(svc.resolveHandle('concepts/a-sec1.md', handles)).toBe('a-sec1'); // normalized echo
    expect(svc.resolveHandle('D9', handles)).toBeNull();
    expect(svc.resolveHandle('', handles)).toBeNull();
  });

  test('buildLinkMapPrompt hands out D/P handles and keeps docHandles to the batch', () => {
    const svc = createTopicLinkService(makeDeps());
    const { messages, handles, docHandles } = svc.buildLinkMapPrompt(
      [CONCEPTS[0]],
      [{ concept_id: 'b', title: 'Bean guide' }]
    );
    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe('system');
    expect(messages[1].content).toMatch(/D1:/);
    expect(messages[1].content).toMatch(/P1: Bean guide/);
    expect(handles.get('D1')).toBe('a-sec1');
    expect(handles.get('P1')).toBe('b');
    expect(docHandles.has('P1')).toBe(false);
  });

  test('mapProposals refuses to run without the write hook (the cursor certifies WRITTEN batches)', async () => {
    const svc = createTopicLinkService(makeDeps());
    await expect(svc.mapProposals([], new Map(), new Map(), {})).rejects.toThrow(/onBatchAnswered/);
  });
});

describe('the lease contracts', () => {
  test('liveHeartbeat answers the lease only when fresh and parsable', () => {
    const svc = createTopicLinkService(makeDeps());
    const fresh = { at: new Date().toISOString(), instance: 'other' };
    expect(svc.liveHeartbeat(fresh)).toEqual({ at: fresh.at, instance: 'other' });
    expect(svc.liveHeartbeat({ at: 'not-a-date', instance: 'x' })).toBeNull();
    const old = { at: new Date(Date.now() - 10 * 60000).toISOString(), instance: 'other' };
    expect(svc.liveHeartbeat(old)).toBeNull();
    expect(svc.liveHeartbeat(null)).toBeNull();
  });

  test('takeLease executes the TAKE statement with the instance bind through queryRows', async () => {
    const store = Object.assign({}, FULL_STORE, { queryRows: jest.fn(async () => [{ _key: 'r1' }]) });
    const svc = createTopicLinkService(makeDeps({ store }));
    const hb = { at: 't', instance: 'test-instance' };
    const ok = await svc.takeLease('r1', hb);
    expect(ok).toBe(true);
    const [aql, binds] = store.queryRows.mock.calls[0];
    expect(aql).toBe(domain.LEASE_TAKE_AQL);
    expect(binds).toMatchObject({
      collection: 'okf_repositories',
      repo_id: 'r1',
      instance: 'test-instance',
      hb,
      fresh_ms: 60000
    });
    // no row matched → false (the lease is held live by another instance)
    const empty = Object.assign({}, FULL_STORE, { queryRows: jest.fn(async () => []) });
    const svc2 = createTopicLinkService(makeDeps({ store: empty }));
    expect(await svc2.takeLease('r1', hb)).toBe(false);
  });

  test('releaseLease is best-effort and ignores the answer', async () => {
    const store = Object.assign({}, FULL_STORE, { queryRows: jest.fn(async () => []) });
    const svc = createTopicLinkService(makeDeps({ store }));
    await expect(svc.releaseLease('r1')).resolves.toBeUndefined();
    const [aql, binds] = store.queryRows.mock.calls[0];
    expect(aql).toBe(domain.LEASE_RELEASE_AQL);
    expect(binds).toMatchObject({ repo_id: 'r1', instance: 'test-instance' });
  });

  test('runInFlightError carries the 409 refusal shape', () => {
    const svc = createTopicLinkService(makeDeps());
    const err = svc.runInFlightError();
    expect(err.code).toBe('RUN_IN_FLIGHT');
    expect(err.status).toBe(409);
  });

  test('claimRun rides the injected gate; a refused claim answers false', () => {
    const runGate = { reserve: jest.fn(), release: jest.fn(), has: jest.fn(() => false) };
    const svc = createTopicLinkService(makeDeps({ runGate }));
    expect(svc.claimRun('r1')).toBe(true);
    expect(runGate.reserve).toHaveBeenCalledWith(
      'r1',
      'test-instance',
      expect.objectContaining({ code: 'RUN_IN_FLIGHT' })
    );
    runGate.reserve.mockImplementation(() => {
      throw new Error('in flight');
    });
    expect(svc.claimRun('r1')).toBe(false);
    svc.releaseRun('r1');
    expect(runGate.release).toHaveBeenCalledWith('r1');
  });
});

describe('the store seams', () => {
  test('loadConcepts rides the port; queryRows owns the awaited-cursor shape', async () => {
    const rows = [{ concept_id: 'a' }];
    const store = Object.assign({}, FULL_STORE, {
      loadConcepts: jest.fn(async () => rows),
      queryRows: jest.fn(async () => [{ topic_links: null, heartbeat: null }])
    });
    const svc = createTopicLinkService(makeDeps({ store }));
    expect(await svc.loadConcepts('r1')).toBe(rows);
    expect(store.loadConcepts).toHaveBeenCalledWith('r1');
    const st = await svc.readRunState('r1');
    expect(st).toEqual({ topic_links: null, heartbeat: null });
    const [aql, binds] = store.queryRows.mock.calls[0];
    expect(aql).toBe(domain.RUN_STATE_READ_AQL);
    expect(binds).toEqual({ collection: 'okf_repositories', repo_id: 'r1' });
  });

  test('getTopicLinkRunState strips the cursor and reports an interrupted run honestly', async () => {
    const store = Object.assign({}, FULL_STORE, { queryRows: jest.fn(async () => [{ heartbeat: null }]) });
    const svc = createTopicLinkService(makeDeps({ store }));
    // no state → null
    expect(await svc.getTopicLinkRunState({ repo_id: 'r1' })).toBeNull();
    // a 'running' state with no gate slot and no lease → failed honestly
    const out = await svc.getTopicLinkRunState({
      repo_id: 'r1',
      topic_links: { status: 'running', cursor: [[0, 'k']] }
    });
    expect(out.status).toBe('failed');
    expect(out.error).toMatch(/interrupted/);
    expect(out.cursor).toBeUndefined(); // stripped
    // a terminal state passes through with the cursor stripped
    const done = await svc.getTopicLinkRunState({ repo_id: 'r1', topic_links: { status: 'done' } });
    expect(done.status).toBe('done');
  });
});

describe('the adapters', () => {
  test('the arangodb adapter asserts the port and queryRows awaits the cursor', async () => {
    const cursor = { all: async () => [{ x: 1 }] };
    const getDb = jest.fn(async () => ({
      collection: () => ({}),
      query: jest.fn(async () => cursor)
    }));
    const store = createTopicLinkStore({ getDb });
    for (const op of STORE_OPS) expect(typeof store[op]).toBe('function');
    expect(await store.queryRows('FOR x', { a: 1 })).toEqual([{ x: 1 }]);
    expect(await store.loadConcepts('r1')).toEqual([{ x: 1 }]); // the same awaited-cursor shape
  });
});
