'use strict';

// The graph-lifecycle domain seam tests (MR 4h of the hexagonal carry-over,
// #2711). Only factory-introduced contracts live here: the adapter's absence
// classifications (the rewrite's collection-absence continue, the gharial
// cascade's idempotent already-gone), the INVALID_GRAPH_NAME policy guard,
// the resolveGraphName probe order and the domain-owned graphExists. The
// behavioural suite (graph-lifecycle-service.test.js) drives the real
// hexagon at the legacy path and stays untouched.

const { createGraphLifecycleService } = require('../../src/domain/graph-lifecycle/service');
const { createGraphLifecycleStore } = require('../../src/adapters/arangodb/graph-lifecycle-store');

function fakeLogger() {
  return { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
}
const withSpan = async (name, fn) => fn({ setAttribute: jest.fn() });

const NAMES = {
  versionedGraphName: (repo) => 'OKF_v-' + ((repo && repo.version) || 1),
  workingGraphName: () => 'OKF_working',
  draftGraphName: () => 'OKF_draft'
};
const audit = { writeAudit: jest.fn().mockResolvedValue(null) };

const FULL_STORE = {
  collectionExists: async () => false,
  dropGraphDefinition: async () => ({ dropped: false }),
  renameCollection: async () => {},
  dropCollection: async () => {},
  rewriteEdgeEndpoints: async () => ({ absent: true }),
  createGraph: async () => {},
  graphDefinitionExists: async () => false,
  dropGraphCascade: async () => ({ dropped: false }),
  drainedGraphNames: async () => [],
  refreshMetaGraphNames: async () => {}
};

describe('graph-lifecycle hexagon seams (MR4h)', () => {
  test('adapter: the edge-endpoint rewrite continues on BOTH absence spellings, throws on a fault', async () => {
    const notFound1203 = Object.assign(new Error('collection or view not found'), { errorNum: 1203 });
    const absent1202 = Object.assign(new Error('document not found'), { errorNum: 1202 });
    let i = 0;
    const db = {
      query: async () => {
        throw [notFound1203, absent1202][i++];
      }
    };
    const store = createGraphLifecycleStore({ getDb: async () => db });
    await expect(store.rewriteEdgeEndpoints({ '@edge': 'g_HAS_SOURCE' })).resolves.toEqual({
      absent: true
    });
    await expect(store.rewriteEdgeEndpoints({ '@edge': 'g_HAS_SOURCE' })).resolves.toEqual({
      absent: true
    });

    const faultDb = {
      query: async () => {
        throw Object.assign(new Error('arango gateway 503'), { errorNum: 503 });
      }
    };
    const store2 = createGraphLifecycleStore({ getDb: async () => faultDb });
    await expect(store2.rewriteEdgeEndpoints('g_HAS_SOURCE', { '@edge': 'g_HAS_SOURCE' })).rejects.toThrow(
      'arango gateway 503'
    );
  });

  test('adapter: the gharial cascade reads an already-gone graph as dropped:false, throws on a fault', async () => {
    const goneDb = {
      route: () => ({
        delete: async () => {
          const e = new Error('not found');
          e.statusCode = 404; // no errorNum — the isArangoNotFound status fallback
          throw e;
        }
      })
    };
    const store = createGraphLifecycleStore({ getDb: async () => goneDb });
    await expect(store.dropGraphCascade('OKF_demo_v1')).resolves.toEqual({ dropped: false });

    const faultDb = {
      route: () => ({
        delete: async () => {
          const e = new Error('boom');
          e.statusCode = 500;
          throw e;
        }
      })
    };
    const store2 = createGraphLifecycleStore({ getDb: async () => faultDb });
    await expect(store2.dropGraphCascade('OKF_demo_v1')).rejects.toThrow('boom');
  });

  test('factory: refuses a store missing a port op (assertPort at construction)', () => {
    const oneMember = { collectionExists: async () => false };
    expect(() =>
      createGraphLifecycleService(Object.assign({ store: oneMember, logger: fakeLogger(), withSpan, audit }, NAMES))
    ).toThrow();
    expect(() =>
      createGraphLifecycleService(Object.assign({ store: FULL_STORE, logger: fakeLogger(), withSpan, audit }, NAMES))
    ).not.toThrow();
  });

  test('domain: dropServingGraph refuses a non-OKF name before any store call (the free-form GRAPH guard)', async () => {
    const dropGraphCascade = jest.fn();
    const store = Object.assign({}, FULL_STORE, { dropGraphCascade });
    const svc = createGraphLifecycleService(Object.assign({ store, logger: fakeLogger(), withSpan, audit }, NAMES));
    await expect(svc.dropServingGraph('GRAPH')).rejects.toMatchObject({ code: 'INVALID_GRAPH_NAME', status: 400 });
    expect(dropGraphCascade).not.toHaveBeenCalled();
  });

  test('domain: graphExists probes _SOURCE then _ENTITY (the export the worker bridge re-arms)', async () => {
    const seen = [];
    const truthy = (hit) => async (name) => {
      seen.push(name);
      return name === hit;
    };
    const yesEntity = Object.assign({}, FULL_STORE, { collectionExists: truthy('g_ENTITY') });
    const svc1 = createGraphLifecycleService(
      Object.assign({ store: yesEntity, logger: fakeLogger(), withSpan, audit }, NAMES)
    );
    await expect(svc1.graphExists('g')).resolves.toBe(true);
    expect(seen).toEqual(['g_SOURCE', 'g_ENTITY']);

    const none = Object.assign({}, FULL_STORE, { collectionExists: async () => false });
    const svc2 = createGraphLifecycleService(
      Object.assign({ store: none, logger: fakeLogger(), withSpan, audit }, NAMES)
    );
    await expect(svc2.graphExists('g')).resolves.toBe(false);
    await expect(svc2.graphExists('')).resolves.toBe(false); // falsy name: false without probing
  });
});
