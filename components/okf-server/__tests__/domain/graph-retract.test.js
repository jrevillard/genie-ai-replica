// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Seam tests for the graph-retract factory (src/domain/graph-retract/service.js).
// The through-shim suite (__tests__/graph-retract-service.test.js) drives the
// real hexagon over the arango-mock; these pin the factory contracts it
// cannot reach with an always-cooperative mock: the SEED candidate order
// (anchor → ingested → computed — the drop order is observable), the
// footgun guard on the COMPUTED leg specifically, the sweep skip for a
// nameless repo, and the fire-and-forget audit (a rejecting audit sink must
// never fail the retract).

const { createGraphRetract } = require('../../src/domain/graph-retract/service');

function makeDeps(overrides = {}) {
  const calls = [];
  const store = {
    fetchRepoDoc: jest.fn(async () => ({ repo_id: 'r-1', name: 'R', version: 1, ingested_at: null })),
    listGraphs: jest.fn(async () => []),
    dropGraphCascade: jest.fn(async (name) => {
      calls.push(['cascade', name]);
      return true;
    }),
    dropCollection: jest.fn(async (name) => {
      calls.push(['collection', name]);
      return true;
    }),
    removeMetaByRepo: jest.fn(async () => 2),
    removeFilesByRepo: jest.fn(async () => 1),
    removeVersionsByRepo: jest.fn(async () => 1),
    removeBundleManifestByKey: jest.fn(async () => 1)
  };
  const deps = {
    store,
    audit: { writeAudit: jest.fn(async () => ({})) },
    logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
    withSpan: jest.fn(async (name, fn) => fn({ setAttribute: jest.fn() })),
    workingGraphName: jest.fn(() => 'OKF_c_v1'),
    slugFor: (n) =>
      String(n || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
  };
  return Object.assign({ ...deps, ...overrides }, { _calls: calls, _store: store });
}

describe('graph-retract factory', () => {
  test('SEED ORDER: the candidates drop anchor → ingested → computed', async () => {
    const deps = makeDeps();
    deps.store.fetchRepoDoc = jest.fn(async () => ({
      repo_id: 'r-1',
      name: 'R',
      version: 1,
      ingested_at: null,
      graph_name: 'OKF_anchor',
      ingested_graph_name: 'OKF_ingested'
    }));
    const svc = createGraphRetract(deps);
    const out = await svc.retractRepoGraph('r-1', {});
    expect(out.graph_name).toEqual(['OKF_anchor', 'OKF_ingested', 'OKF_c_v1']);
    expect(deps._calls.filter((c) => c[0] === 'cascade').map((c) => c[1])).toEqual([
      'OKF_anchor',
      'OKF_ingested',
      'OKF_c_v1'
    ]);
  });

  test('FOOTGUN on the computed leg: a non-OKF computed name is excluded (no candidates → no-okf-graph)', async () => {
    const deps = makeDeps({ workingGraphName: jest.fn(() => 'GRAPH') });
    deps.store.fetchRepoDoc = jest.fn(async () => ({ repo_id: 'r-1', name: 'R', version: 1, ingested_at: null }));
    const svc = createGraphRetract(deps);
    const out = await svc.retractRepoGraph('r-1', {});
    expect(out).toMatchObject({ retracted: false, reason: 'no-okf-graph', dropped: [] });
    expect(deps._calls).toEqual([]);
  });

  test('a NAMELESS repo skips the orphan sweep (listGraphs never called) — teardown path', async () => {
    const deps = makeDeps();
    deps.store.fetchRepoDoc = jest.fn(async () => ({
      repo_id: 'r-1',
      name: '',
      version: 1,
      ingested_at: null,
      graph_name: 'OKF_a'
    }));
    const svc = createGraphRetract(deps);
    const dropped = await svc.dropRepoGraphsForRepo('r-1');
    expect(dropped.length).toBeGreaterThan(0);
    expect(deps._store.listGraphs).not.toHaveBeenCalled();
  });

  test('a REJECTING audit sink never fails the retract (fire-and-forget)', async () => {
    const deps = makeDeps({
      audit: {
        writeAudit: jest.fn(async () => {
          throw new Error('audit-dead');
        })
      }
    });
    const svc = createGraphRetract(deps);
    const out = await svc.retractRepoGraph('r-1', { sub: 'u1', source_ip: '10.0.0.9' });
    expect(out.retracted).toBe(true);
    expect(deps.audit.writeAudit).toHaveBeenCalledTimes(1);
    await new Promise((r) => setTimeout(r, 10)); // let the stray rejection surface if unhandled
  });
});
