'use strict';

/**
 * #2476 — the hollow-suite gate. The generation loop's LLM leg rode the
 * DEFAULT 60s call budget; on a loaded endpoint the call timed out, the old
 * catch proceeded silently, and a 0-positive suite saved as an HTTP success
 * (stalled:false, calls:1) — the operator hunted an authorization problem
 * that did not exist. Pinned here: the 5x call budget (env-tunable default),
 * the abort-vs-stall distinction, the error-class naming, the instructive
 * guidance, and the failed-status stamp on a hollow suite.
 */

jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }
}));
jest.mock('axios');
jest.mock('../shared-lib/tracing', () => ({
  withSpan: jest.fn(async (name, fn) => fn({ setAttribute: jest.fn() }))
}));
jest.mock('../shared-lib/db-connection-service', () => {
  const mockDb = require('./mocks/arango-mock').createMockDb();
  return { getConnection: jest.fn(() => Promise.resolve(mockDb)), __mockDb: mockDb };
});
jest.mock('../services/frontmatter-service', () => ({
  ...jest.requireActual('../services/frontmatter-service'),
  readFrontmatterFromRepoDoc: jest.fn(),
  vllmChatCompletions: jest.fn(),
  teiEmbed: jest.fn()
}));
jest.mock('../services/repository-service', () => ({
  getById: jest.fn()
}));
<<<<<<< HEAD
jest.mock('../services/head-test-service', () => ({
  routingTest: jest.fn(),
  guardSuggestions: jest.fn(),
  latestRunPositives: jest.fn(async () => []),
  guardRemovals: jest.fn(),
  loadSiblings: jest.fn(async () => []),
  embedQueryBatch: jest.fn(async (queries) => ({
    vectors: queries.map(() => [0.1, 0.2, 0.3]),
    prefixed: true,
    model: 'test-model'
  })),
  embedQuery: jest.fn(async () => ({ vector: [0.1, 0.2, 0.3], prefixed: true, model: 'test-model' }))
}));

const nodeCrypto = require('node:crypto');
const svc = require('../services/head-suite-service');
=======
jest.mock('../src/domain/head-test/service', () => ({
  createHeadTest: () => ({
    routingTest: jest.fn(),
    guardSuggestions: jest.fn(),
    latestRunPositives: jest.fn(async () => []),
    guardRemovals: jest.fn(),
    loadSiblings: jest.fn(async () => []),
    embedQueryBatch: jest.fn(async (queries) => ({
      vectors: queries.map(() => [0.1, 0.2, 0.3]),
      prefixed: true,
      model: 'test-model'
    })),
    embedQuery: jest.fn(async () => ({ vector: [0.1, 0.2, 0.3], prefixed: true, model: 'test-model' }))
  })
}));

const nodeCrypto = require('node:crypto');
const svc = require('../src/host/composition').headSuiteService;
>>>>>>> origin/main
const modelCache = require('../services/vllm-model-cache');
const frontmatterService = require('../services/frontmatter-service');
const repositoryService = require('../services/repository-service');
const { __mockDb } = require('../shared-lib/db-connection-service');

const FM = {
  topic: ['cancer-screening'],
  entity: ['breast-cancer'],
  scope: 'healthcare',
  forbidden: ['mental-health', 'nutrition', 'exercise'],
  summary: 'Cancer screening guidance.',
  keyword: ['who']
};

function llmResponse(obj) {
  return { data: { choices: [{ message: { content: JSON.stringify(obj) } }] } };
}

// One call satisfies the ask: no siblings, every fallback class zeroed.
const TIGHT = { n_positive: 1, n_negative: 0, n_negative_random: 0, n_meta: 0, n_near_miss: 0 };

beforeEach(() => {
  jest.clearAllMocks();
  __mockDb._reset();
  delete process.env.OKF_LLM_CALL_BUDGET_MS;
  repositoryService.getById.mockResolvedValue({
    _key: 'me',
    name: 'NCD Information',
    version: 3,
    head: { version: 42 }
  });
  frontmatterService.readFrontmatterFromRepoDoc.mockResolvedValue(FM);
  __mockDb.query.mockImplementation(async (aql) => {
    if (String(aql).includes('r.head != null')) return { all: async () => [] };
    return { all: async () => [] };
  });
});

afterEach(() => {
  delete process.env.OKF_LLM_CALL_BUDGET_MS;
});

describe('#2476 — the generation call budget (5x the effective default)', () => {
  it('passes timeoutMs = 5 x the default call budget (60000 -> 300000)', async () => {
    const randSpy = jest.spyOn(nodeCrypto, 'randomInt').mockReturnValue(0);
    try {
      frontmatterService.vllmChatCompletions.mockResolvedValue(
        llmResponse({ positive: [{ query: 'breast cancer screening age', reason: 'hit' }], keywords: [] })
      );
      await svc.generateSuite('me', TIGHT, { actor: { user_id: 'u1' } });
      const opts = frontmatterService.vllmChatCompletions.mock.calls[0][1];
      expect(opts.timeoutMs).toBe(300000);
    } finally {
      randSpy.mockRestore();
    }
  });

  it('the grant stays RELATIVE to the env-tuned default (OKF_LLM_CALL_BUDGET_MS=120000 -> 600000)', async () => {
    process.env.OKF_LLM_CALL_BUDGET_MS = '120000';
    const randSpy = jest.spyOn(nodeCrypto, 'randomInt').mockReturnValue(0);
    try {
      frontmatterService.vllmChatCompletions.mockResolvedValue(
        llmResponse({ positive: [{ query: 'q1', reason: 'r' }], keywords: [] })
      );
      await svc.generateSuite('me', TIGHT, { actor: { user_id: 'u1' } });
      expect(frontmatterService.vllmChatCompletions.mock.calls[0][1].timeoutMs).toBe(600000);
    } finally {
      randSpy.mockRestore();
    }
  });

  it('vllm-model-cache.defaultCallBudget is env-tunable; explicit budgets still win', () => {
    expect(typeof modelCache.defaultCallBudget).toBe('function');
    process.env.OKF_LLM_CALL_BUDGET_MS = '120000';
    expect(modelCache.defaultCallBudget()).toBe(120000);
    expect(modelCache.callBudget(undefined)).toBe(120000);
    expect(modelCache.callBudget(5000)).toBe(5000);
    delete process.env.OKF_LLM_CALL_BUDGET_MS;
    expect(modelCache.defaultCallBudget()).toBe(60000);
    process.env.OKF_LLM_CALL_BUDGET_MS = 'garbage';
    expect(modelCache.defaultCallBudget()).toBe(60000);
    delete process.env.OKF_LLM_CALL_BUDGET_MS;
  });
});

describe('#2476 — abort != stall in the generation tally', () => {
  it('a timeout records aborted:true, error class "timeout", stalled:false, and calls counts the ATTEMPT', async () => {
    const err = new Error('timeout of 60000ms exceeded');
    err.code = 'ECONNABORTED';
    frontmatterService.vllmChatCompletions.mockRejectedValue(err);
    const suite = await svc.generateSuite('me', { ...TIGHT, n_positive: 8 }, { actor: { user_id: 'u1' } });
    const g = suite.payload.generation;
    expect(g.aborted).toBe(true);
    expect(g.stalled).toBe(false);
    expect(g.calls).toBe(1); // attempted — the throw still counts
    expect(String(g.error)).toMatch(/^timeout: /);
    expect(String(g.guidance)).toContain('Retry generation');
    expect(String(g.guidance)).toContain('Do NOT');
  });

  it('an HTTP-status failure names the class http_<status>', async () => {
    const err = new Error('Request failed with status code 503');
    err.response = { status: 503 };
    frontmatterService.vllmChatCompletions.mockRejectedValue(err);
    const suite = await svc.generateSuite('me', { ...TIGHT, n_positive: 8 }, { actor: { user_id: 'u1' } });
    expect(String(suite.payload.generation.error)).toMatch(/^http_503: /);
  });

  it('a connection failure names the class connection', async () => {
    const err = new Error('connect ECONNREFUSED 127.0.0.1:8000');
    err.code = 'ECONNREFUSED';
    frontmatterService.vllmChatCompletions.mockRejectedValue(err);
    const suite = await svc.generateSuite('me', { ...TIGHT, n_positive: 8 }, { actor: { user_id: 'u1' } });
    expect(String(suite.payload.generation.error)).toMatch(/^connection: /);
  });
});

describe('#2476 — the hollow-suite gate', () => {
  it('an abort with ZERO positives stamps generation.status "failed" — the doc can no longer read as success', async () => {
    const err = new Error('timeout of 60000ms exceeded');
    err.code = 'ECONNABORTED';
    frontmatterService.vllmChatCompletions.mockRejectedValue(err);
    const suite = await svc.generateSuite(
      'me',
      { n_positive: 50, n_negative: 15, n_negative_random: 4, n_meta: 3, n_near_miss: 4 },
      { actor: { user_id: 'u1' } }
    );
    const g = suite.payload.generation;
    // the issue's live shape: 0/50, stalled:false — now stamped FAILED
    expect(g.kept.positive).toBe(0);
    expect(g.aborted).toBe(true);
    expect(g.stalled).toBe(false);
    expect(g.status).toBe('failed');
  });

  it('a PARTIAL abort (positives survived) records the abort but does NOT stamp failed', async () => {
    frontmatterService.vllmChatCompletions
      .mockResolvedValueOnce(llmResponse({ positive: [{ query: 'kept positive one', reason: 'r' }], keywords: [] }))
      .mockRejectedValueOnce(new Error('timeout of 60000ms exceeded'));
    const suite = await svc.generateSuite(
      'me',
      { n_positive: 50, n_negative: 0, n_negative_random: 0, n_meta: 0, n_near_miss: 0 },
      { actor: { user_id: 'u1' } }
    );
    const g = suite.payload.generation;
    expect(g.aborted).toBe(true);
    expect(g.kept.positive).toBe(1);
    expect(g.status).toBeUndefined();
  });

  it('a clean generation carries no abort record (the tally shape is unchanged)', async () => {
    const randSpy = jest.spyOn(nodeCrypto, 'randomInt').mockReturnValue(0);
    try {
      frontmatterService.vllmChatCompletions.mockResolvedValue(
        llmResponse({ positive: [{ query: 'clean positive', reason: 'r' }], keywords: [] })
      );
      const suite = await svc.generateSuite('me', TIGHT, { actor: { user_id: 'u1' } });
      const g = suite.payload.generation;
      expect(g.aborted).toBe(false);
      expect(g).not.toHaveProperty('error');
      expect(g).not.toHaveProperty('guidance');
      expect(g).not.toHaveProperty('status');
      expect(g.stalled).toBe(false);
    } finally {
      randSpy.mockRestore();
    }
  });
});
