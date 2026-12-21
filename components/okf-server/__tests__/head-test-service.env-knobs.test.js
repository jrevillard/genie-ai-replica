'use strict';

/**
 * #2343 — garbage env degrades to the default, never NaN fail-open.
 *
 * The guard thresholds are MODULE-LOAD consts in head-test-service.js, so
 * the only honest test of a garbage env value is a FRESH module registry
 * with the env preset — and that harness lives in its OWN file: jest runs
 * each test file in its own registry, so the resetModules here cannot
 * poison the host suite's lazy requires (a describe inside
 * head-test-service.test.js left the later tests un-programmed mocks —
 * seen live in the RED round).
 *
 * SIBLING_LIMIT is pinned by source contract: the mock db has no AQL
 * engine, so the parse expression itself is the contract (the same
 * pattern the listRuns derivation uses); the PARSERS' behavior is pinned
 * at route-knobs level, and the guard pair here proves the wiring
 * end-to-end.
 */
jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }
}));
jest.mock('../shared-lib/tracing', () => ({
  withSpan: jest.fn(async (name, fn) => fn({ setAttribute: jest.fn() }))
}));
jest.mock('../shared-lib/metrics', () => ({
  getMeter: () => ({ createCounter: () => ({ add: jest.fn() }) })
}));
jest.mock('../shared-lib/db-connection-service', () => {
  const mockDb = require('./mocks/arango-mock').createMockDb();
  return { getConnection: jest.fn(() => Promise.resolve(mockDb)), __mockDb: mockDb };
});
jest.mock('../src/domain/frontmatter/service', () => ({
  ...jest.requireActual('../src/domain/frontmatter/service'),
  createFrontmatterService: () => {
    const actual = jest.requireActual('../src/domain/frontmatter/service');
    return {
      ...actual,
      teiEmbed: jest.fn(),
      buildVectorOrHead: jest.fn(),
      buildVectorizedHead: jest.fn(),
      readFrontmatterFromRepoDoc: jest.fn(),
      vllmChatCompletions: jest.fn()
    };
  }
}));
jest.mock('../src/domain/repository/service', () => ({
  createRepositoryService: () => ({
    getById: jest.fn()
  })
}));

const GDIM = 8;
const unit = (dim, i) => {
  const v = new Array(dim).fill(0);
  if (i >= 0 && i < dim) v[i] = 1;
  return v;
};
function makeHead(fields) {
  const { topic, forbidden, vector, forbiddenVectors } = fields;
  return {
    vector,
    version: 42,
    computed_at: '2026-10-07T00:00:00.000Z',
    per_field: { topic, forbidden, forbidden_vectors: forbiddenVectors || [] }
  };
}

describe('#2343 — garbage env degrades to the default (never NaN fail-open)', () => {
  function freshSvc(env) {
    jest.resetModules();
    Object.assign(process.env, env);
    return require('../src/host/composition').headTestService;
  }
  function freshGuardWiring() {
    const repositoryService = require('../src/host/composition').repoService;
    const frontmatterService = require('../src/host/composition').frontmatterService;
    const head = makeHead({
      vector: unit(GDIM, 0),
      topic: unit(GDIM, 0), // the repo's own subject ('lung-cancer' at 1.0)
      forbidden: unit(GDIM, 3),
      forbiddenVectors: [{ tag: 'mental-health', vector: unit(GDIM, 3) }]
    });
    head.dim = GDIM;
    head.per_field.entity = unit(GDIM, 1);
    head.per_field.keyword = unit(GDIM, 2);
    repositoryService.getById.mockResolvedValue({
      _key: 'me',
      name: 'NCD Information',
      lifecycle_state: 'publish',
      head,
      frontmatter: { updated_at: '2026-10-07T00:00:00.000Z' }
    });
    frontmatterService.teiEmbed.mockImplementation(async (texts) =>
      texts.map((t) => {
        if (t === 'lung-cancer') return unit(GDIM, 0);
        if (t === 'hiv-aids') return unit(GDIM, 3);
        return unit(GDIM, 4); // orthogonal
      })
    );
  }
  afterEach(() => {
    delete process.env.OKF_GUARD_SELF_SUBJECT;
    delete process.env.OKF_GUARD_DUPLICATE_FORBIDDEN;
    delete process.env.OKF_HEAD_TEST_SIBLING_LIMIT;
    jest.resetModules();
  });

  test('a garbage OKF_GUARD_SELF_SUBJECT still vetoes the self-subject candidate at the DEFAULT', async () => {
    // pre-#2343: parseFloat('garbage') = NaN; NaN >= x is always false, so
    // the self-subject veto silently disabled — the exact fail-open the
    // epsilon comment warns about
    const fresh = freshSvc({ OKF_GUARD_SELF_SUBJECT: 'garbage' });
    freshGuardWiring();
    const out = await fresh.guardSuggestions('me', ['lung-cancer', 'vaccination-programs'], {});
    expect(out.rejected).toEqual([
      { tag: 'lung-cancer', reason: "too close to the repository's own subject (similarity 1.00 >= 0.55)" }
    ]);
    expect(out.accepted).toEqual(['vaccination-programs']);
  });

  test('a garbage OKF_GUARD_DUPLICATE_FORBIDDEN still rejects the near-duplicate at the DEFAULT', async () => {
    const fresh = freshSvc({ OKF_GUARD_DUPLICATE_FORBIDDEN: 'also-garbage' });
    freshGuardWiring();
    const out = await fresh.guardSuggestions('me', ['hiv-aids'], {});
    expect(out.rejected).toEqual([{ tag: 'hiv-aids', reason: 'already covered by an existing forbidden tag' }]);
    expect(out.accepted).toEqual([]);
  });

  test('SIBLING_LIMIT parses via intEnv (the source contract — the mock has no knob surface)', () => {
    // L17: the const rides the DOMAIN closure over the injected live env —
    // the parse expression is still the contract, now spelled env.
    const src = require('fs').readFileSync(
      require('path').join(__dirname, '../src/domain/head-test/service.js'),
      'utf8'
    );
    expect(src).toContain('const SIBLING_LIMIT = intEnv(env.OKF_HEAD_TEST_SIBLING_LIMIT, 20)');
  });
});
