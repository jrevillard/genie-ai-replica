'use strict';

/**
 * #2478 — per-call POSITIVE diversity pivots + the bounded stall grace.
 * The old loop fed its per-call diversity seed to off_domain only; the
 * positive ask was byte-identical every call, an instruct model echoed
 * itself on narrow-topic heads, and the FIRST no-progress call ended
 * generation at ~half the ask. Pinned here: the positive class gets its own
 * rotating seed (the repository's material + earlier calls' keywords), and a
 * no-progress round retries with fresh anchors before the stall is declared.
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

const svc = require('../src/host/composition').headSuiteService;
>>>>>>> origin/main
const frontmatterService = require('../services/frontmatter-service');
const repositoryService = require('../services/repository-service');
const { __mockDb } = require('../shared-lib/db-connection-service');
const { logger } = require('../shared-lib/logger');

// A NARROW-TOPIC head is the echo scenario's habitat — but rich enough that
// the pivot rotation is observable (pool > pivots-per-call).
const FM = {
  topic: [
    'maternal-health',
    'antenatal-care',
    'skilled-birth',
    'immunization',
    'nutrition-women',
    'fp-methods',
    'postnatal-care',
    'danger-signs'
  ],
  entity: ['community-health-worker', 'rural-clinic', 'midwife'],
  scope: 'primary healthcare',
  forbidden: ['surgery', 'dental'],
  summary: 'Community maternal and child health guidance.',
  keyword: ['who']
};

function llmResponse(obj) {
  return { data: { choices: [{ message: { content: JSON.stringify(obj) } }] } };
}

const positives = (n, tag) =>
  Array.from({ length: n }, (_, i) => ({ query: tag + ' facet question number ' + (i + 1), reason: 'r' }));

// Positives-only ask: with every other class zeroed the prompts can differ
// ONLY through the new positive pivots.
const ASK = { n_positive: 40, n_negative: 0, n_negative_random: 0, n_meta: 0, n_near_miss: 0 };

const prompts = () => frontmatterService.vllmChatCompletions.mock.calls.map((c) => c[0][0].content);
const anchorsLine = (p) => {
  const m = p.match(/FACET ANCHORS[^\n]*/);
  return m ? m[0] : '';
};

beforeEach(() => {
  jest.clearAllMocks();
  __mockDb._reset();
  repositoryService.getById.mockResolvedValue({
    _key: 'me',
    name: 'Maternal Health',
    version: 3,
    head: { version: 42 }
  });
  frontmatterService.readFrontmatterFromRepoDoc.mockResolvedValue(FM);
  __mockDb.query.mockImplementation(async () => ({ all: async () => [] }));
});

describe('#2478 — the positive ask is seeded per call', () => {
  it('call 2 injects DIFFERENT facet anchors than call 1 (rotation over the repo material)', async () => {
    // GEN_BATCH=30 per call: call 1 satisfies 30 of 40, call 2 the rest.
    frontmatterService.vllmChatCompletions
      .mockResolvedValueOnce(llmResponse({ positive: positives(30, 'batch-one'), keywords: ['safemotherhood'] }))
      .mockResolvedValueOnce(llmResponse({ positive: positives(10, 'batch-two'), keywords: [] }));
    const suite = await svc.generateSuite('me', ASK, { actor: { user_id: 'u1' } });
    expect(suite.payload.generation.kept.positive).toBe(40);
    const [p1, p2] = prompts();
    expect(anchorsLine(p1)).toBeTruthy(); // the positive ask carries anchors at all
    expect(anchorsLine(p2)).toBeTruthy();
    expect(anchorsLine(p2)).not.toBe(anchorsLine(p1)); // and they ROTATE
  });

  it('the seed pool GROWS: call 2 anchors include keywords call 1 produced', async () => {
    frontmatterService.vllmChatCompletions
      .mockResolvedValueOnce(llmResponse({ positive: positives(30, 'one'), keywords: ['kangaroo-care'] }))
      .mockResolvedValueOnce(llmResponse({ positive: positives(10, 'two'), keywords: [] }));
    await svc.generateSuite('me', ASK, { actor: { user_id: 'u1' } });
    const [, p2] = prompts();
    expect(anchorsLine(p2)).toContain('kangaroo-care');
  });

  it('small pools rotate too: a pool of 6 (divides per=6) varies the anchors across calls', async () => {
    // The degenerate class: pool.length divides per, so a naive
    // (call * per) % pool.length pins start at 0 forever — byte-identical
    // anchors on every call, echo loop intact, grace retries wasted. The
    // stride must be coprime with the pool length. Keywords stay EMPTY so
    // the pool is exactly 6 and the variation is order-rotation alone.
    frontmatterService.readFrontmatterFromRepoDoc.mockResolvedValue({
      ...FM,
      topic: ['alpha', 'bravo', 'charlie', 'delta', 'echo'],
      entity: ['foxtrot']
    });
    frontmatterService.vllmChatCompletions
      .mockResolvedValueOnce(llmResponse({ positive: positives(30, 'one'), keywords: [] }))
      .mockResolvedValueOnce(llmResponse({ positive: positives(10, 'two'), keywords: [] }));
    await svc.generateSuite('me', ASK, { actor: { user_id: 'u1' } });
    const [p1, p2] = prompts();
    expect(anchorsLine(p1)).toContain('alpha');
    expect(anchorsLine(p2)).not.toBe(anchorsLine(p1));
  });

  it('the stride FALLBACK fires at pool = per+1 (7): the window moves onto the tail', async () => {
    // gcd(7, 7) != 1, so the primary stride (per+1 = 7) would pin start
    // at 0 forever — the fallback takes pool.length - 1 = 6, which is
    // always coprime with the length. The pool-6 test cannot reach this
    // branch; here the window visibly moves onto the LAST pool entry.
    frontmatterService.readFrontmatterFromRepoDoc.mockResolvedValue({
      ...FM,
      topic: ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'],
      entity: ['a7']
    });
    frontmatterService.vllmChatCompletions
      .mockResolvedValueOnce(llmResponse({ positive: positives(30, 'one'), keywords: [] }))
      .mockResolvedValueOnce(llmResponse({ positive: positives(10, 'two'), keywords: [] }));
    await svc.generateSuite('me', ASK, { actor: { user_id: 'u1' } });
    const [p1, p2] = prompts();
    expect(anchorsLine(p1)).not.toContain('a7'); // call 1: window [a1..a6]
    expect(anchorsLine(p2)).toContain('a7'); // call 2: window moved to [a7, a1..a5]
    expect(anchorsLine(p2)).not.toBe(anchorsLine(p1));
  });

  it('the pool dedup key is norm() — whitespace variants are ONE anchor', async () => {
    // norm() is the canonical normalizer every other dedup key in the
    // service uses; a hand-rolled toLowerCase() let internal-whitespace
    // variants through as distinct anchors, diluting the rotation.
    frontmatterService.readFrontmatterFromRepoDoc.mockResolvedValue({
      ...FM,
      topic: ['alpha beta', 'alpha  beta', 'gamma'],
      entity: []
    });
    frontmatterService.vllmChatCompletions
      .mockResolvedValueOnce(llmResponse({ positive: positives(30, 'one'), keywords: [] }))
      .mockResolvedValueOnce(llmResponse({ positive: positives(10, 'two'), keywords: [] }));
    await svc.generateSuite('me', ASK, { actor: { user_id: 'u1' } });
    const [p1] = prompts();
    expect(anchorsLine(p1)).toContain('alpha beta');
    expect(anchorsLine(p1)).not.toContain('alpha  beta'); // the variant is deduped
  });
});

describe('#2478 — the bounded stall grace', () => {
  it('a no-progress call retries with a fresh seed instead of ending generation', async () => {
    // ask 4: call 1 returns half, call 2 ECHOES exactly (no progress),
    // call 3 returns the rest. The old loop stalled at call 2.
    frontmatterService.vllmChatCompletions
      .mockResolvedValueOnce(llmResponse({ positive: positives(2, 'half'), keywords: ['echo-keyword'] }))
      .mockResolvedValueOnce(llmResponse({ positive: positives(2, 'half'), keywords: [] }))
      .mockResolvedValueOnce(llmResponse({ positive: positives(2, 'rest'), keywords: [] }));
    const suite = await svc.generateSuite('me', { ...ASK, n_positive: 4 }, { actor: { user_id: 'u1' } });
    const g = suite.payload.generation;
    expect(g.stalled).toBe(false);
    expect(g.kept.positive).toBe(4);
    expect(g.calls).toBe(3);
    // the retry prompt is NOT the echo of call 1 — fresh anchors
    const [p1, p2] = prompts();
    expect(anchorsLine(p2)).not.toBe(anchorsLine(p1));
  });

  it('the stall still declares once the grace is exhausted (the tally stays honest)', async () => {
    // a TRUE echo: the same normalized strings call 1 returned — dedup drops them all
    const echo = llmResponse({ positive: positives(2, 'half'), keywords: [] });
    frontmatterService.vllmChatCompletions
      .mockResolvedValueOnce(llmResponse({ positive: positives(2, 'half'), keywords: [] }))
      .mockResolvedValue(echo);
    const suite = await svc.generateSuite('me', { ...ASK, n_positive: 4 }, { actor: { user_id: 'u1' } });
    const g = suite.payload.generation;
    expect(g.stalled).toBe(true);
    expect(g.kept.positive).toBe(2); // the honest shortfall
    expect(g.calls).toBe(4); // 1 productive + 3 seeded retries (grace = 2)
    // the retry warn names the counter with the DECLARING warn's spelling —
    // a consumer keying one field must see both events
    const retries = logger.warn.mock.calls.filter((c) => c[0] === 'head-suite.generate.no_progress_retry');
    expect(retries.length).toBeGreaterThan(0);
    expect(retries.every((c) => 'stall_rounds' in c[1])).toBe(true);
  });

  it('a cap exit with unmet needs is flagged stalled (interleaved progress never silences it)', async () => {
    // one NEW positive every call — progress each round, the consecutive
    // echo grace never fires, and the loop exhausts MAX_CALLS (60) at 60
    // kept of the 100 asked. The tally must still say stalled:true.
    let n = 0;
    frontmatterService.vllmChatCompletions.mockImplementation(async () =>
      llmResponse({ positive: [{ query: 'dribble facet question ' + ++n, reason: 'r' }], keywords: [] })
    );
    const suite = await svc.generateSuite('me', { ...ASK, n_positive: 100 }, { actor: { user_id: 'u1' } });
    const g = suite.payload.generation;
    expect(g.calls).toBe(60);
    expect(g.kept.positive).toBe(60);
    expect(g.stalled).toBe(true);
    expect(logger.warn.mock.calls.some((c) => c[0] === 'head-suite.generate.call_cap_unmet')).toBe(true);
  });
});
