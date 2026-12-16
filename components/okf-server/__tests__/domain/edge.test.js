// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Seam tests for the edge factory (src/domain/edge/service.js). The
// through-shim suites (edge-service.test.js + edge-author-links.test.js)
// drive the real hexagon over the arango-mock and own P1-P6, G22, #1666,
// the replace semantics and the boundary probing; these pin the factory
// contracts their mock shapes never exercised: the GRAPH FALLBACK (a
// missing repo doc composes OKF_<repo_id> — pre-convention repos), P8
// (created_at is PRESERVED on overwrite — re-indexing must not churn
// provenance), and P11's domain side (a re-index removes EXACTLY the
// parser-edge keys the store lists — never a blanket delete).

const nodeCrypto = require('node:crypto');
const { createEdge } = require('../../src/domain/edge/service');

const hash24 = (v) => nodeCrypto.createHash('sha256').update(String(v)).digest('hex').slice(0, 24);

function makeDeps(overrides = {}) {
  const store = {
    fetchRepoDoc: jest.fn(async () => ({ repo_id: 'r-1', name: 'R One', version: 1, ingested_at: null })),
    fetchAuthorRows: jest.fn(async () => []),
    fetchConceptIds: jest.fn(async () => []),
    fetchMetaRow: jest.fn(async () => [{ concept_id: 'c-1', title: 'One', labels: [], links: [], bundle_version: 2 }]),
    probeRepoConceptIds: jest.fn(async () => []),
    fetchParserEdgeKeys: jest.fn(async () => []),
    removeEdgeByKey: jest.fn(async () => {}),
    saveEntity: jest.fn(async () => ({})),
    saveAuthorEdge: jest.fn(async () => ({})),
    fetchEdgeCreatedAt: jest.fn(async () => null),
    saveEdge: jest.fn(async () => ({}))
  };
  const deps = {
    store,
    logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
    withSpan: jest.fn(async (name, fn) => fn({ setAttribute: jest.fn() })),
    audit: { writeAudit: jest.fn(async () => ({})) },
    workingGraphName: jest.fn(() => 'OKF_r-one_v1'),
    recordEdges: jest.fn(),
    nowIso: () => '2026-12-15T00:00:00.000Z',
    hash24
  };
  return Object.assign({ ...deps, ...overrides }, { _store: deps.store });
}

const LINKED_META = [
  {
    concept_id: 'c-1',
    title: 'One',
    labels: [],
    links: [{ to_concept_id: 'c-2', label: 'see' }],
    bundle_version: 2
  }
];

describe('edge factory', () => {
  test('the WORKING arm: a present repo doc → the injected authority names the graph', async () => {
    const deps = makeDeps();
    deps._store.fetchMetaRow = jest.fn(async () => LINKED_META);
    deps._store.probeRepoConceptIds = jest.fn(async () => ['c-2']);
    const svc = createEdge(deps);
    await svc.writeRepoConceptEdges('r-1', 'c-1', {});
    expect(deps.workingGraphName).toHaveBeenCalledWith(expect.objectContaining({ repo_id: 'r-1' }));
    expect(deps._store.fetchParserEdgeKeys).toHaveBeenCalledWith('OKF_r-one_v1', expect.anything());
  });

  test('GRAPH FALLBACK: a missing repo doc composes OKF_<repo_id> (pre-convention repos)', async () => {
    const deps = makeDeps();
    deps._store.fetchRepoDoc = jest.fn(async () => null);
    deps._store.fetchMetaRow = jest.fn(async () => LINKED_META);
    deps._store.probeRepoConceptIds = jest.fn(async () => ['c-2']);
    const svc = createEdge(deps);
    await svc.writeRepoConceptEdges('r-legacy', 'c-1', {});
    // every graph-scoped store op received the fallback graph name
    expect(deps._store.fetchParserEdgeKeys).toHaveBeenCalledWith('OKF_r-legacy', expect.anything());
    expect(deps._store.saveEntity).toHaveBeenCalledWith('OKF_r-legacy', expect.anything());
    expect(deps._store.saveEdge).toHaveBeenCalledWith('OKF_r-legacy', expect.anything());
  });

  test('P8: created_at is PRESERVED on overwrite; a fresh edge gets nowIso()', async () => {
    const deps = makeDeps();
    deps._store.fetchMetaRow = jest.fn(async () => LINKED_META);
    deps._store.probeRepoConceptIds = jest.fn(async () => ['c-2']);
    deps._store.fetchEdgeCreatedAt = jest.fn(async () => ({ created_at: '2026-01-01T00:00:00.000Z' }));
    const svc = createEdge(deps);
    await svc.writeRepoConceptEdges('r-1', 'c-1', {});
    const saved = deps._store.saveEdge.mock.calls[0][1];
    expect(saved.created_at).toBe('2026-01-01T00:00:00.000Z'); // provenance preserved
    deps._store.fetchEdgeCreatedAt = jest.fn(async () => null);
    deps._store.saveEdge.mockClear();
    await svc.writeRepoConceptEdges('r-1', 'c-1', {});
    expect(deps._store.saveEdge.mock.calls[0][1].created_at).toBe('2026-12-15T00:00:00.000Z'); // nowIso()
  });

  test('P11 (domain side): a re-index removes EXACTLY the listed parser keys — never a blanket delete', async () => {
    const deps = makeDeps();
    deps._store.fetchMetaRow = jest.fn(async () => LINKED_META);
    deps._store.probeRepoConceptIds = jest.fn(async () => ['c-2']);
    deps._store.fetchParserEdgeKeys = jest.fn(async () => ['stale-1', 'stale-2']);
    const svc = createEdge(deps);
    const out = await svc.writeRepoConceptEdges('r-1', 'c-1', {});
    expect(deps._store.removeEdgeByKey).toHaveBeenCalledTimes(2);
    expect(deps._store.removeEdgeByKey).toHaveBeenCalledWith('OKF_r-one_v1', 'stale-1');
    expect(deps._store.removeEdgeByKey).toHaveBeenCalledWith('OKF_r-one_v1', 'stale-2');
    expect(out.written).toBe(1);
    expect(deps.recordEdges).toHaveBeenCalledWith(1);
    expect(deps.audit.writeAudit).toHaveBeenCalledTimes(1);
  });
});
