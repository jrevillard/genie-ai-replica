'use strict';

// The evaluation-context domain seam tests (MR 4k of the hexagonal
// carry-over, #2711). Only factory-introduced contracts live here: the
// store-port assertion, the ONE EvalContextError identity, the injected
// SHA-256 hasher (node:crypto stays a shim tool - the domain imports
// nothing), the strict absence mapping, the revision-conflict mapping,
// and the injected id mint. The behavioural suites
// (evaluation-context-*.test.js) drive the real hexagon at the legacy
// path and stay untouched.

const { createEvaluationContextService } = require('../../src/domain/evaluation-context/service');
const domain = require('../../src/domain/evaluation-context/service');

function fakeLogger() {
  return { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
}
const withSpan = async (name, fn) => fn({ setAttribute: jest.fn() });

const FULL_STORE = {
  saveDoc: async () => {},
  getDoc: async () => null,
  replaceDoc: async () => {},
  removeDoc: async () => {},
  listDocs: async () => [],
  headVersions: async () => new Map(),
  fetchRepoDocs: async () => [],
  fetchBoundSuites: async () => []
};

function makeDeps(over) {
  return Object.assign(
    {
      store: Object.assign({}, FULL_STORE),
      resolveGraphSet: async () => ({ repos: [], graph_names: [], scope_mode: 'open', generated_at: 't' }),
      deriveReadAuthz: () => ({ authorizedRepoIds: null, scopeMode: 'open' }),
      baseWithinMode: () => [],
      callerMayTraverseRepo: () => true,
      servingRepos: async () => [],
      keycloakAccess: {},
      parseOkfScope: () => null,
      writeAudit: async () => null,
      logger: fakeLogger(),
      withSpan,
      runPool: async (items, n, fn) => Promise.all(items.map(fn)),
      sha256Hex: (s) => 'digest:' + s.length,
      mintId: () => 'fixed-uuid'
    },
    over
  );
}

test('the factory asserts the full store port', () => {
  const deps = makeDeps();
  delete deps.store.removeDoc;
  expect(() => createEvaluationContextService(deps)).toThrow(/removeDoc/);
});

test('EvalContextError is ONE class identity through the domain and the factory', () => {
  const svc = createEvaluationContextService(makeDeps());
  expect(domain.EvalContextError).toBe(svc.EvalContextError);
  const err = new domain.EvalContextError('X', 'boom', 400);
  expect(err).toBeInstanceOf(domain.EvalContextError);
  expect(err).toBeInstanceOf(svc.EvalContextError);
  expect(err.code).toBe('X');
  expect(err.status).toBe(400);
});

test('repoSetHash and headVersionHash hash through the injected sha256Hex', () => {
  const sha256Hex = jest.fn((s) => 'digest:' + s.length);
  const svc = createEvaluationContextService(makeDeps({ sha256Hex }));
  const repos = [
    { repo_id: 'r2', graph_name: 'b' },
    { repo_id: 'r1', graph_name: 'a' }
  ];
  expect(svc.repoSetHash(repos)).toBe('digest:9');
  expect(sha256Hex).toHaveBeenCalledWith('r1:a\nr2:b');
  const heads = [
    { repo_id: 'r1', head_version: 3 },
    { repo_id: 'r2', head_version: null }
  ];
  svc.headVersionHash(heads);
  expect(sha256Hex).toHaveBeenCalledWith('r1:3\nr2:');
});

test('a null getDoc maps to CONTEXT_NOT_FOUND 404', async () => {
  const svc = createEvaluationContextService(makeDeps());
  await expect(svc.getContext('nope')).rejects.toMatchObject({ code: 'CONTEXT_NOT_FOUND', status: 404 });
});

test('a STORE_CONFLICT replace maps to CONTEXT_MODIFIED 409', async () => {
  const stored = {
    _key: 'ec-1',
    name: 'n',
    scopes: [],
    principal_refs: [],
    version: 2,
    _rev: '_r1',
    resolved: { repos: [], graph_names: [] }
  };
  const store = Object.assign({}, FULL_STORE, {
    getDoc: async (id) => (id === 'ec-1' ? stored : null),
    replaceDoc: async () => {
      const e = new Error('revision conflict');
      e.code = 'STORE_CONFLICT';
      throw e;
    }
  });
  const svc = createEvaluationContextService(makeDeps({ store }));
  await expect(svc.refreshContext('ec-1', {})).rejects.toMatchObject({ code: 'CONTEXT_MODIFIED', status: 409 });
});

test('createContext mints the document key through the injected mintId', async () => {
  const saved = [];
  const store = Object.assign({}, FULL_STORE, {
    saveDoc: async (doc) => {
      saved.push(doc);
    }
  });
  const mintId = jest.fn(() => 'uuid-7');
  const svc = createEvaluationContextService(makeDeps({ store, mintId }));
  const doc = await svc.createContext({ name: 'ctx-a' }, { actor: { user_id: 'op-1' } });
  expect(mintId).toHaveBeenCalled();
  expect(doc._key).toBe('ec-uuid-7');
  expect(saved[0]._key).toBe('ec-uuid-7');
});
