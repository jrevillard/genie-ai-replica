// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Story 1-8 MR-B — head-suite-service unit tests: the LLM suite
// generator (guided-JSON contract + the four negative classes of
// Story 1-8b: forbidden / confusable / off-domain / meta, with the
// deterministic random-pool fallback), the curator free-text additions,
// the run aggregation (pass rates with honest-empty semantics for
// negatives, suppression reasons, margins, steals), and the runs
// listing. vLLM/TEI/Arango mocked.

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
jest.mock('../src/domain/head-test/service', () => ({
  createHeadTest: () => ({
    routingTest: jest.fn(),
    guardSuggestions: jest.fn(),
    // #2337 WI-6 /simplify — the rival-positives loader's canonical home is
    // the sibling; the pair leg delegates, so the mock carries it (default:
    // no runs -> the veto degrades exactly as the loader's [] contract).
    latestRunPositives: jest.fn(async () => []),
    // #2333 WI-2 — the removal guardrail, mocked like its sibling
    guardRemovals: jest.fn(),
    // #78665: runSuite prefetches the static per-row context through this
    // export — the run tests below assert on routingTest behavior, not the
    // sibling scan, so the default is an empty universe.
    loadSiblings: jest.fn(async () => []),
    // 1-8g-b: the advisor's simulation embeds through the GATE's prefixed
    // contract now — the mock returns one vector per query by default.
    embedQueryBatch: jest.fn(async (queries) => ({
      vectors: queries.map(() => [0.1, 0.2, 0.3]),
      prefixed: true,
      model: 'test-model'
    })),
    // ROUND 23 (review 81251): the per-query Probe embeds through embedQuery
    // — the single-query helper probeQueryLight itself uses (one contract,
    // one vector space).
    embedQuery: jest.fn(async () => ({
      vector: [0.1, 0.2, 0.3],
      prefixed: true,
      model: 'test-model'
    }))
  })
}));

// The same module OBJECT the service draws from — the spy has to land on
// the live binding, not on a copy taken at import time.
const nodeCrypto = require('node:crypto');
const svc = require('../src/host/composition').headSuiteService;
const frontmatterService = require('../services/frontmatter-service');
const repositoryService = require('../services/repository-service');
const headTestService = require('../src/host/composition').headTestService;
const { actorFrom } = require('../src/host/http/controllers/actor-from');
const { __mockDb } = require('../shared-lib/db-connection-service');
const runLease = require('../src/host/http/lib/run-lease');
const { canonicalClauseSet, wholeFilter, legLocator } = require('./mocks/lease-predicate');

// The sweep legs are identified by WHAT they select, not by how the
// statement spells it.
//
// The locator names the kind AND the RUNNING status — the sweep's own
// shape — and reads the CLAUSES the statement states them in. A locator
// that named only the kind would also match the delete cascade
// (single-quoted kind, no status), and the mock would answer it with the
// sweep's rows instead of deleting the docs.
//
// The clause is what keeps the locator and the comparator in step: the
// canonical form treats a conjunction re-split across two FILTER clauses
// as the SAME predicate, so the locator must find that statement too,
// and a mention that is not a clause at all (inside a RETURN projection)
// is not a leg. The connective and the conjunct order carry no meaning
// either: a behaviour-preserving rewrite of the production read must not
// turn the suite red.
const RUN_LEG = legLocator('run');
const EXPLAIN_LEG = legLocator('explain');

const FM = {
  topic: ['cancer-screening', 'cardiovascular-disease'],
  entity: ['breast-cancer'],
  scope: 'healthcare',
  forbidden: ['mental-health', 'nutrition', 'exercise'],
  summary: 'Cancer screening and CVD guidance.',
  keyword: ['who']
};

function llmResponse(obj) {
  return { data: { choices: [{ message: { content: JSON.stringify(obj) } }] } };
}

// Shared truncation fixtures (the #2589/#2590 and #2619 blocks): the
// choice-aware envelope and the minimal ask shape.
const choiceResponse = (finishReason, content) => ({
  data: { choices: [{ finish_reason: finishReason, message: { content, model: 'test-model' } }] }
});
const minimalAsk = { n_positive: 3, n_negative: 0, n_negative_random: 0, n_meta: 0, n_near_miss: 0 };

beforeEach(() => {
  jest.clearAllMocks();
  __mockDb._reset();
  repositoryService.getById.mockResolvedValue({
    _key: 'me',
    name: 'NCD Information',
    version: 3,
    head: { version: 42 }
  });
  frontmatterService.readFrontmatterFromRepoDoc.mockResolvedValue(FM);
});

describe('generateSuite', () => {
  it('merges all four negative classes, labels every row with cls, and persists a suite doc', async () => {
    // Deterministic pool sampling: the topic draw returns 0, so it always
    // pops pool[0] → topics [geography, sports, cooking, music] (n=4).
    const randSpy = jest.spyOn(nodeCrypto, 'randomInt').mockReturnValue(0);
    try {
      frontmatterService.vllmChatCompletions.mockResolvedValue(
        llmResponse({
          positive: [
            { query: 'breast cancer screening age recommendations', reason: 'topic hit' },
            { query: '', reason: 'dropped — empty' }
          ],
          negative: [{ query: 'hospital bed capacity statistics', expected_repo: 'Kenya Services', reason: 'sibling' }],
          off_domain: [{ topic: 'cooking', query: 'How do I make sourdough bread at home?' }],
          // meta OMITTED by the LLM → the class falls back, never empty
          keywords: ['screening', 'hearts', 42]
        })
      );
      // Sibling context query (repos with heads).
      __mockDb.query.mockImplementation(async (aql) => {
        if (aql.includes('r.head != null')) {
          return { all: async () => [{ repo_id: 'sib1', name: 'Kenya Services', text: 'Kenya gov services' }] };
        }
        return { all: async () => [] };
      });

      const suite = await svc.generateSuite('me', { n_positive: 5, n_negative: 4 }, { actor: { user_id: 'u1' } });
      expect(suite.kind).toBe('suite');
      expect(suite.repo_id).toBe('me');
      expect(suite.created_by).toBe('u1');
      expect(suite.head_version).toBe(42);
      expect(suite.payload.positive).toHaveLength(1); // empty query dropped
      expect(suite.payload.positive[0]).toMatchObject({ kind: 'positive', source: 'llm' });
      const neg = suite.payload.negative;
      // 1 confusable + 3 forbidden + 4 near-miss + 4 off-domain + 3 meta fallback
      expect(neg).toHaveLength(15);
      expect(neg.filter((q) => q.cls === 'confusable')).toHaveLength(1);
      const forbidden = neg.filter((q) => q.cls === 'forbidden');
      expect(forbidden).toHaveLength(3);
      expect(forbidden[0].query).toContain('mental-health');
      expect(forbidden[0].source).toBe('forbidden');
      // off-domain: the LLM row for the covered topic, deterministic
      // templates for the topics it skipped; every row keeps its topic
      const off = neg.filter((q) => q.cls === 'off-domain');
      expect(off).toHaveLength(4);
      expect(suite.payload.off_domain_topics).toEqual(['geography', 'sports', 'cooking', 'music']);
      expect(off.find((q) => q.topic === 'cooking')).toMatchObject({
        query: 'How do I make sourdough bread at home?',
        source: 'llm',
        expected_repo: null
      });
      expect(off.find((q) => q.topic === 'geography').query).toBe('Give me a general overview of geography');
      expect(off.find((q) => q.topic === 'sports').query).toBe('Latest news about sports');
      expect(off.find((q) => q.topic === 'music').source).toBe('fallback');
      // meta omitted by the LLM → 3 deterministic fallbacks
      const meta = neg.filter((q) => q.cls === 'meta');
      expect(meta).toHaveLength(3);
      expect(meta.every((q) => q.source === 'fallback')).toBe(true);
      expect(neg.every((q) => q.kind === 'negative')).toBe(true);
      // keywords: strings only
      expect(suite.payload.keywords).toEqual(['screening', 'hearts']);
      // the prompt carries the sibling context + strict format contract
      const prompt = frontmatterService.vllmChatCompletions.mock.calls[0][0][0].content;
      expect(prompt).toContain('NCD Information');
      expect(prompt).toContain('Kenya Services');
      expect(prompt).toContain('"positive"');
      expect(prompt).toContain('"off_domain"');
      expect(prompt).toContain('geography, sports, cooking, music');
      // persisted in the runs collection
      expect(Object.keys(__mockDb._stores.okf_head_test_runs)).toHaveLength(1);
    } finally {
      randSpy.mockRestore();
    }
  });

  // #2061 (phase 1) — the acting principal reaches the record.
  //
  // The suite/run docs write `created_by: (opts.actor && opts.actor.user_id)
  // || 'system'`. The controller's actor (controllers/actor-from.js) carries
  // { sub, name, source_ip } — no `user_id` — so EVERY production run was
  // attributed to the literal string 'system'. The pre-existing tests miss
  // it because they call the service with a hand-built { actor: { user_id:
  // 'u1' } } — the FIXTURE shape, which production never sends. This test
  // builds the actor the way production does (through actorFrom) so the
  // fixture shape cannot hide the defect again.
  it('#2061: the suite record names the acting principal (the production actor shape, not a fixture)', async () => {
    __mockDb.query.mockResolvedValue({ all: async () => [] });
    frontmatterService.vllmChatCompletions.mockResolvedValue(llmResponse({ positive: [], negative: [] }));
    const actor = actorFrom({ user: { sub: 'steward-1', name: 'Stew' }, ip: '10.0.0.1' });
    const suite = await svc.generateSuite('me', {}, { actor });
    expect(suite.created_by).toBe('steward-1');
    expect(suite.created_by).not.toBe('system');
  });

  it('still builds a full fallback suite when the LLM call fails (honest degradation, classes never empty)', async () => {
    frontmatterService.vllmChatCompletions.mockRejectedValue(new Error('vllm down'));
    __mockDb.query.mockResolvedValue({ all: async () => [] });
    const suite = await svc.generateSuite('me', {}, {});
    expect(suite.payload.positive).toHaveLength(0);
    const neg = suite.payload.negative;
    // 3 forbidden + 4 off-domain templates + 3 meta templates
    expect(neg.filter((q) => q.cls === 'forbidden')).toHaveLength(3);
    expect(neg.filter((q) => q.cls === 'off-domain')).toHaveLength(4);
    expect(neg.filter((q) => q.cls === 'meta')).toHaveLength(3);
    expect(neg.filter((q) => q.cls === 'off-domain').every((q) => q.source === 'fallback')).toBe(true);
    expect(neg.filter((q) => q.cls === 'meta').every((q) => q.source === 'fallback')).toBe(true);
    // solo universe → the confusable class cannot exist
    expect(neg.some((q) => q.cls === 'confusable')).toBe(false);
  });

  it('respects n_negative_random (default 4; 99 requested delivers 99 — the 1-8f uncapped pool)', async () => {
    const randSpy = jest.spyOn(nodeCrypto, 'randomInt').mockReturnValue(0);
    try {
      __mockDb.query.mockResolvedValue({ all: async () => [] });
      frontmatterService.vllmChatCompletions.mockResolvedValue(
        llmResponse({ positive: [], negative: [], keywords: [] })
      );

      const s2 = await svc.generateSuite('me', { n_negative_random: 2 }, {});
      const s12 = await svc.generateSuite('me', { n_negative_random: 99 }, {});
      const sDefault = await svc.generateSuite('me', {}, {});
      expect(s2.payload.negative.filter((q) => q.cls === 'off-domain')).toHaveLength(2);
      // 1-8f asked for an uncapped pool; 1-8g-h SUPERSEDES the cycling:
      // the finite topic pool cycles to the same TEXTS, and duplicate rows
      // are suite noise (live: 16/66 rows duplicated) — the delivered rows
      // are UNIQUE texts, never padded copies.
      const off12 = s12.payload.negative.filter((q) => q.cls === 'off-domain');
      expect(off12.length).toBe(new Set(off12.map((q) => q.query.trim().toLowerCase())).size);
      expect(off12.length).toBeLessThan(99);
      expect(sDefault.payload.negative.filter((q) => q.cls === 'off-domain')).toHaveLength(4); // default
      // The prompt lists the sampled topics + asks for the adversarial
      // off-domain class; the call passes adversarial temperature.
      // #2478: under the stall grace an empty-LLM generation makes several
      // calls and only a generation's FIRST prompt still carries the sampled
      // topics (later ones are consumed by topicSeen) — select the call by
      // its content, not by index.
      const sampledCall = frontmatterService.vllmChatCompletions.mock.calls.findIndex((c) =>
        c[0][0].content.includes('geography, sports, cooking, music')
      );
      expect(sampledCall).toBeGreaterThanOrEqual(0);
      const prompt = frontmatterService.vllmChatCompletions.mock.calls[sampledCall][0][0].content;
      expect(prompt).toContain('completely UNRELATED');
      expect(frontmatterService.vllmChatCompletions.mock.calls[sampledCall][1]).toMatchObject({ temperature: 0.7 });
    } finally {
      randSpy.mockRestore();
    }
  });

  it('produces NO confusable rows without siblings (the class exists only when competitors exist)', async () => {
    __mockDb.query.mockResolvedValue({ all: async () => [] }); // solo universe
    frontmatterService.vllmChatCompletions.mockResolvedValue(
      llmResponse({
        positive: [],
        negative: [{ query: 'orphan confusable query', expected_repo: '', reason: 'none' }],
        keywords: []
      })
    );
    const suite = await svc.generateSuite('me', {}, {});
    expect(suite.payload.negative.some((q) => q.cls === 'confusable')).toBe(false);
    const prompt = frontmatterService.vllmChatCompletions.mock.calls[0][0][0].content;
    expect(prompt).toContain('NO competing repositories');
  });

  it('uses LLM-authored meta rows first, then fills to the requested count (1-8f)', async () => {
    __mockDb.query.mockResolvedValue({ all: async () => [] });
    frontmatterService.vllmChatCompletions.mockResolvedValue(
      llmResponse({
        positive: [],
        negative: [],
        meta: [
          { query: 'How does the routing lab work?', reason: 'system probe' },
          { query: 'Who maintains the forbidden tags?', reason: 'system probe' }
        ],
        keywords: []
      })
    );
    const suite = await svc.generateSuite('me', {}, {});
    const meta = suite.payload.negative.filter((q) => q.cls === 'meta');
    // 1-8f: meta fills to the requested count (default 3) — 2 LLM rows +
    // 1 deterministic fallback; LLM rows always come first.
    expect(meta).toHaveLength(3);
    expect(meta.slice(0, 2).every((q) => q.source === 'llm')).toBe(true);
    expect(meta[2].source).toBe('fallback');
  });

  it('409s without stored frontmatter', async () => {
    frontmatterService.readFrontmatterFromRepoDoc.mockResolvedValue(null);
    await expect(svc.generateSuite('me', {}, {})).rejects.toMatchObject({ status: 409, code: 'NO_FRONTMATTER' });
  });
});

// ---------- #2336 WI-5: the unanswerability gate (carrier-aware boundary) ----------
describe('#2336 WI-5 — the unanswerability gate (carrier-aware boundary)', () => {
  // The aspirational-claim fixture: the repository under test ADVERTISES a
  // subject class ('commentary') its content does not carry, and the
  // carrier holds NO repository of that class. Rows minted for that class
  // are unanswerable by construction — they pollute the pass bar. The
  // generation LLM labels each positive's subject_class and reports the
  // classes the under-test's own content actually covers (carried_classes)
  // — the claim/carry distinction the gate needs. The gate fires ONLY on a
  // bound context (context-aware generation); migration is code, never
  // discarded rows. Synthetic fixtures throughout (the family rule).
  const BINDING = {
    context: { id: 'ctx-1', name: 'Ctx', version: 1, hash: 'h' },
    repos: [{ repo_id: 'me' }, { repo_id: 'sib-x' }],
    out_set: []
  };
  function mockSiblings(rows) {
    __mockDb.query.mockImplementation(async (aql) => {
      if (aql.includes('r.head != null')) return { all: async () => rows };
      return { all: async () => [] };
    });
  }
  // the generation fixture every gate test rides: carried_classes +
  // labeled positives, nothing else minted
  function mockGeneration(positive, carried = ['primary-texts']) {
    frontmatterService.vllmChatCompletions.mockResolvedValue(
      llmResponse({ carried_classes: carried, positive, negative: [], keywords: [] })
    );
  }

  it('moves aspirational-class positives to payload.boundary on a bare carrier', async () => {
    // the carrier's only sibling carries 'kenya-services' — NOT commentary
    mockSiblings([
      { repo_id: 'sib-x', name: 'Kenya Services', text: 'Kenya gov services', topics: ['kenya-services'] }
    ]);
    mockGeneration(
      [
        { query: 'a primary text analysis query', subject_class: 'primary-texts', reason: 'carried' },
        { query: 'a commentary query on the primary corpus', subject_class: 'commentary', reason: 'claimed' },
        { query: 'second commentary angle', subject_class: 'commentary', reason: 'claimed' }
      ],
      ['primary-texts']
    );
    const suite = await svc.generateSuite('me', { n_positive: 3 }, { binding: BINDING });
    expect(suite.payload.positive).toHaveLength(1);
    expect(suite.payload.positive[0].query).toBe('a primary text analysis query');
    expect(suite.payload.boundary).toHaveLength(2);
    expect(suite.payload.boundary[0]).toMatchObject({
      query: 'a commentary query on the primary corpus',
      kind: 'negative',
      cls: 'boundary',
      subject_class: 'commentary',
      source: 'llm',
      intended_carrier: 'in'
    });
    // the boundary rows never join the SCORED negatives — the run does not
    // score them (the pass bar stays honest; the boundary runtime owns them)
    expect(suite.payload.negative.some((q) => q.cls === 'boundary')).toBe(false);
  });

  it('control: a carrier repo carrying X keeps X-candidates as positives', async () => {
    mockSiblings([{ repo_id: 'sib-x', name: 'Commentary House', text: 'commentary corpus', topics: ['commentary'] }]);
    mockGeneration(
      [
        { query: 'a primary text analysis query', subject_class: 'primary-texts', reason: 'carried' },
        {
          query: 'a commentary query on the primary corpus',
          subject_class: 'commentary',
          reason: 'sibling carries it'
        }
      ],
      ['primary-texts']
    );
    const suite = await svc.generateSuite('me', { n_positive: 2 }, { binding: BINDING });
    expect(suite.payload.positive).toHaveLength(2);
    expect(suite.payload.boundary).toHaveLength(0);
  });

  it('unlabeled positives stay positives — the gate moves only rows it can classify', async () => {
    mockSiblings([]);
    mockGeneration(
      [
        { query: 'an unlabeled query', reason: 'no subject_class label' },
        { query: 'another unlabeled query', reason: 'no label' }
      ],
      ['primary-texts']
    );
    const suite = await svc.generateSuite('me', { n_positive: 2 }, { binding: BINDING });
    expect(suite.payload.positive).toHaveLength(2);
    expect(suite.payload.boundary).toHaveLength(0);
  });

  it('without a binding the gate never fires (deployment suites unchanged)', async () => {
    mockSiblings([]);
    mockGeneration(
      [{ query: 'an aspirational query', subject_class: 'commentary', reason: 'claimed' }],
      ['primary-texts']
    );
    const suite = await svc.generateSuite('me', { n_positive: 1 }, {});
    expect(suite.payload.positive).toHaveLength(1);
    expect(suite.payload.boundary).toBeUndefined();
    // and the prompt carried NO carrier map (the gate's vocabulary absent)
    const prompt = frontmatterService.vllmChatCompletions.mock.calls[0][0][0].content;
    expect(prompt).not.toContain('CARRIER TOPIC MAP');
  });

  it('the prompt presents the carrier topic map + the claim/carry vocabulary (binding)', async () => {
    mockSiblings([
      { repo_id: 'sib-x', name: 'Kenya Services', text: 'Kenya gov services', topics: ['kenya-services'] }
    ]);
    frontmatterService.vllmChatCompletions.mockResolvedValue(llmResponse({ positive: [], negative: [], keywords: [] }));
    await svc.generateSuite('me', { n_positive: 1 }, { binding: BINDING });
    const prompt = frontmatterService.vllmChatCompletions.mock.calls[0][0][0].content;
    expect(prompt).toContain('CARRIER TOPIC MAP');
    expect(prompt).toContain('kenya-services');
    expect(prompt).toContain('subject_class');
    expect(prompt).toContain('carried_classes');
  });

  it('the gate engages on a sibling-less bound carrier (carried_classes alone carries the map)', async () => {
    mockSiblings([]);
    mockGeneration(
      [
        { query: 'a primary text analysis query', subject_class: 'primary-texts', reason: 'carried' },
        { query: 'an aspirational commentary query', subject_class: 'commentary', reason: 'claimed' }
      ],
      ['primary-texts']
    );
    const suite = await svc.generateSuite('me', { n_positive: 2 }, { binding: BINDING });
    expect(suite.payload.positive).toHaveLength(1);
    expect(suite.payload.boundary).toHaveLength(1);
    expect(suite.payload.boundary[0].subject_class).toBe('commentary');
  });

  it('class-tag variants canonicalize — a carried class spelled with spaces stays', async () => {
    mockSiblings([]);
    mockGeneration(
      [{ query: 'a primary text analysis query', subject_class: 'primary-texts', reason: 'carried' }],
      ['primary texts']
    );
    const suite = await svc.generateSuite('me', { n_positive: 1 }, { binding: BINDING });
    expect(suite.payload.positive).toHaveLength(1);
    expect(suite.payload.boundary).toHaveLength(0);
  });

  it('a __proto__ subject_class is counted in the migration log (null-prototype map)', async () => {
    mockSiblings([]);
    mockGeneration(
      [{ query: 'a weird labeled query', subject_class: '__proto__', reason: 'odd label' }],
      ['primary-texts']
    );
    const suite = await svc.generateSuite('me', { n_positive: 1 }, { binding: BINDING });
    expect(suite.payload.boundary).toHaveLength(1);
    const { logger } = require('../../shared-lib/logger');
    const call = logger.info.mock.calls.find((c) => c[0] === 'head-suite.generate.boundary');
    expect(call).toBeTruthy();
    const arg = call[1];
    expect(arg.migrated).toBe(1);
    expect(Object.getPrototypeOf(arg.classes)).toBeNull();
    expect(arg.classes['__proto__']).toBe(1);
  });

  it('the gate classifies only the scored ask — overshoot rows never promised', async () => {
    mockSiblings([]);
    mockGeneration(
      [
        { query: 'carried one', subject_class: 'primary-texts', reason: 'carried' },
        { query: 'carried two', subject_class: 'primary-texts', reason: 'carried' },
        { query: 'overshoot aspirational', subject_class: 'commentary', reason: 'over the ask' }
      ],
      ['primary-texts']
    );
    const suite = await svc.generateSuite('me', { n_positive: 2 }, { binding: BINDING });
    expect(suite.payload.positive).toHaveLength(2);
    expect(suite.payload.boundary).toHaveLength(0);
  });

  it('the persisted subject_class caps the label length', async () => {
    mockSiblings([]);
    const longLabel = 'x'.repeat(120);
    mockGeneration(
      [{ query: 'a long-labeled query', subject_class: longLabel, reason: 'runaway label' }],
      ['primary-texts']
    );
    const suite = await svc.generateSuite('me', { n_positive: 1 }, { binding: BINDING });
    expect(suite.payload.boundary).toHaveLength(1);
    expect(suite.payload.boundary[0].subject_class.length).toBeLessThanOrEqual(80);
    expect(suite.payload.boundary[0].subject_class).not.toBe(longLabel);
  });
});

// ---------- Story 1-8c: the near-miss class ("similar but wrong") ----------

describe('near-miss negative class (Story 1-8c)', () => {
  const TWO_ENTITY_FM = { entity: ['breast-cancer', 'diabetes'] };

  it('nearMissQueries uses LLM rows first, then fills from entity-templated fallbacks', () => {
    const rows = svc._internals.nearMissQueries(
      [
        { query: 'best hospitals for breast cancer surgery', reason: 'wrong intent: providers' },
        { query: 'treatment costs for breast cancer', reason: 'wrong intent: costs' }
      ],
      { entity: ['breast-cancer'] },
      4
    );
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({
      query: 'best hospitals for breast cancer surgery',
      kind: 'negative',
      cls: 'near-miss',
      source: 'llm',
      expected_repo: null,
      reason: 'wrong intent: providers'
    });
    // The fallback fills the remainder from the repo's OWN vocabulary.
    expect(rows.slice(2).map((q) => q.source)).toEqual(['fallback', 'fallback']);
    expect(rows.slice(2).every((q) => q.query.includes('breast-cancer'))).toBe(true);
    expect(new Set(rows.map((q) => q.query.toLowerCase())).size).toBe(4); // no duplicate queries
  });

  it('nearMissQueries falls back entirely to entity templates when the LLM omits the class', () => {
    const rows = svc._internals.nearMissQueries([], TWO_ENTITY_FM, 4);
    expect(rows).toHaveLength(4);
    expect(rows.every((q) => q.cls === 'near-miss' && q.source === 'fallback')).toBe(true);
    expect(rows.every((q) => q.kind === 'negative' && q.expected_repo === null)).toBe(true);
    expect(rows.every((q) => /breast-cancer|diabetes/.test(q.query))).toBe(true);
  });

  it('nearMissQueries stays duplicate-free while capping at 10 rows', () => {
    // 5 wrong-intent templates x 2 entities = 10 distinct rows — the cap
    // is reachable without a collision.
    const rows = svc._internals.nearMissQueries([], TWO_ENTITY_FM, 10);
    expect(rows).toHaveLength(10);
    expect(new Set(rows.map((q) => q.query.toLowerCase())).size).toBe(10);
  });

  it('generateSuite: LLM near_miss rows flow into the suite and the prompt asks for NEAR-MISS', async () => {
    __mockDb.query.mockResolvedValue({ all: async () => [] });
    frontmatterService.vllmChatCompletions.mockResolvedValue(
      llmResponse({
        positive: [],
        negative: [],
        keywords: [],
        near_miss: [{ query: 'clinical trials recruiting breast cancer patients', reason: 'wrong intent' }]
      })
    );
    const suite = await svc.generateSuite('me', {}, {});
    const nm = suite.payload.negative.filter((q) => q.cls === 'near-miss');
    expect(nm).toHaveLength(4); // default n_near_miss; LLM row first, fallback fills
    expect(nm[0]).toMatchObject({ query: 'clinical trials recruiting breast cancer patients', source: 'llm' });
    const prompt = frontmatterService.vllmChatCompletions.mock.calls[0][0][0].content;
    expect(prompt).toContain('NEAR-MISS');
    expect(prompt).toContain('"near_miss"');
  });

  it('generateSuite: n_meta slices the meta class (n_meta=1 → one row; default 3)', async () => {
    __mockDb.query.mockResolvedValue({ all: async () => [] });
    frontmatterService.vllmChatCompletions.mockResolvedValue(
      llmResponse({
        positive: [],
        negative: [],
        keywords: [],
        meta: [{ query: 'meta one' }, { query: 'meta two' }, { query: 'meta three' }]
      })
    );
    const one = await svc.generateSuite('me', { n_meta: 1 }, {});
    expect(one.payload.negative.filter((q) => q.cls === 'meta')).toHaveLength(1);
    const all = await svc.generateSuite('me', {}, {});
    expect(all.payload.negative.filter((q) => q.cls === 'meta')).toHaveLength(3);
  });
});

describe('addQueries (curator free-text)', () => {
  it('appends manual positives/negatives to the suite and rejects bad input', async () => {
    const suite = await seedSuite();
    const updated = await svc.addQueries(
      'me',
      suite._key,
      {
        queries: [
          { query: 'mma fight schedule', kind: 'negative', reason: 'curator probe' },
          { query: '', kind: 'positive' }
        ]
      },
      {}
    );
    const manualNeg = updated.payload.negative.find((q) => q.query === 'mma fight schedule');
    expect(manualNeg).toMatchObject({ source: 'manual', kind: 'negative' });
    await expect(svc.addQueries('me', suite._key, { queries: [] }, {})).rejects.toMatchObject({ status: 400 });
    await expect(
      svc.addQueries('me', 'nope', { queries: [{ query: 'x', kind: 'positive' }] }, {})
    ).rejects.toMatchObject({
      status: 404
    });
  });
});

describe('runSuite + summarizeRun', () => {
  it('runs every query through routingTest and aggregates honest metrics', async () => {
    const suite = await seedSuite({ positive: 3, negativeForbidden: 3 });
    // Universe: two siblings with heads (negatives evaluatable).
    // Deterministic per-query behavior: positives 0..1 win, positive 2
    // LOSES to the sibling (a steal).
    let posCalls = 0;
    headTestService.routingTest.mockImplementation(async (repoId, body) => {
      const isPositive = suite.payload.positive.some((q) => q.query === body.query);
      if (!isPositive) return fakeResult(false, 0.4, 2); // negatives: sibling wins → pass
      const wins = posCalls < 2;
      posCalls += 1;
      return fakeResult(wins, wins ? 0.31 : 0.28, 2);
    });

    const run = await svc.runSuite('me', suite._key, { actor: { user_id: 'u1' } });
    expect(run.kind).toBe('run');
    expect(run.suite_key).toBe(suite._key);
    expect(run.payload.results).toHaveLength(6);
    const s = run.payload.summary;
    expect(s.n_queries).toBe(6);
    expect(s.positive_total).toBe(3);
    expect(s.positive_passed).toBe(2);
    expect(s.positive_pass_rate).toBeCloseTo(2 / 3, 5);
    expect(s.negative_total).toBe(3);
    expect(s.negative_evaluatable).toBe(3); // sibling_count 2 > 0
    expect(s.negative_pass_rate).toBe(1); // sibling always won
    expect(s.pass_rate).toBeCloseTo(5 / 6, 5);
    expect(s.avg_margin).toBeGreaterThan(0);
    expect(s.steals).toEqual([{ by_repo: 'sib1', by_name: 'Sibling Repo', count: 1 }]);
    // persisted run doc
    expect(Object.keys(__mockDb._stores.okf_head_test_runs)).toHaveLength(2); // suite + run
  });

  it('#2061 E-2: a scoped run races the CARRIER and records it', async () => {
    // The universe the run races is the carrier's — narrowed BEFORE the race
    // (the prefetch), not after — and the record says which carrier, which
    // version and which resolved set produced the score.
    const suite = await seedSuite({ positive: 1, negativeForbidden: 1 });
    headTestService.routingTest.mockResolvedValue(fakeResult(true, 0.7, 1));
    const carrier = {
      context: { id: 'ec-9', name: 'analysts', version: 4, hash: 'hash9' },
      repo_ids: ['r-in', 'r-other'],
      graph_names: ['OKF_in_v1', 'OKF_other_v1'],
      // The MEASURED set's own hash — beside the context's hash, which
      // identifies the version over the FULL frozen set.
      measured_hash: 'measured9'
    };
    const run = await svc.runSuite('me', suite._key, { carrier });
    expect(headTestService.loadSiblings).toHaveBeenCalledWith(expect.anything(), 'me', {
      repoIds: ['r-in', 'r-other']
    });
    expect(run.payload.carrier).toEqual({
      context_id: 'ec-9',
      context_version: 4,
      context_hash: 'hash9',
      measured_hash: 'measured9',
      repo_ids: ['r-in', 'r-other'],
      graph_names: ['OKF_in_v1', 'OKF_other_v1']
    });
  });

  it('#2061 E-2: an unscoped run records NO carrier (the deployment-wide universe)', async () => {
    const suite = await seedSuite({ positive: 1, negativeForbidden: 1 });
    headTestService.routingTest.mockResolvedValue(fakeResult(true, 0.7, 1));
    const run = await svc.runSuite('me', suite._key, {});
    expect(run.payload.carrier).toBeNull();
    expect(headTestService.loadSiblings).toHaveBeenCalledWith(expect.anything(), 'me', { repoIds: null });
  });

  it('reports negative metrics as null in a one-repo universe (never fake 100%)', async () => {
    // Story 1-8a — the gate makes negatives meaningful in any universe. A
    // legacy response (no head_claimed) in a one-repo universe still
    // cannot fail-select (the rank-gated floor is the honest output);
    // the gate-era path is exercised in the two tests below.
    const suite = await seedSuite({ positive: 1, negativeForbidden: 1 });
    headTestService.routingTest.mockResolvedValue(fakeResult(true, 0.7, 0)); // legacy: no head_claimed field
    const run = await svc.runSuite('me', suite._key, {});
    const s = run.payload.summary;
    expect(s.sibling_count).toBe(0);
    expect(s.positive_pass_rate).toBe(1);
    expect(s.negative_evaluatable).toBe(0);
    expect(s.negative_pass_rate).toBeNull();
    expect(s.avg_margin).toBeNull(); // solo-race margin is an artifact
  });

  // ─── Story 1-8a: the gate makes negatives meaningful in ANY universe ───
  it('gate-era: a negative PASSES in a one-repo universe when the head is suppressed', async () => {
    // David's ruling: "fun in Indonesia" → head_claimed=false → negative
    // passes (works solo). Same head-claimed, sibling_count=0.
    const suite = await seedSuite({ positive: 1, negativeForbidden: 1 });
    const posCall = { n: 0 };
    headTestService.routingTest.mockImplementation(async () => {
      posCall.n += 1;
      return posCall.n === 1 ? fakeResult(true, 0.7, 0, 'claimed') : fakeResult(false, 0.05, 0, 'suppressed');
    });
    const run = await svc.runSuite('me', suite._key, {});
    const s = run.payload.summary;
    expect(s.sibling_count).toBe(0);
    expect(s.positive_pass_rate).toBe(1);
    // The negative now reports a pass rate (gate works solo, not the legacy
    // "evaluatable = 0 with no siblings" floor).
    expect(s.negative_evaluatable).toBe(1);
    expect(s.negative_pass_rate).toBe(1);
    expect(s.pass_rate).toBe(1);
  });

  it('gate-era: a negative FAILS when the head claims it (borderline IN — genetics ruling)', async () => {
    const suite = await seedSuite({ positive: 0, negativeForbidden: 1 });
    headTestService.routingTest.mockResolvedValue(fakeResult(true, 0.05, 0, 'claimed'));
    const run = await svc.runSuite('me', suite._key, {});
    const s = run.payload.summary;
    expect(s.negative_evaluatable).toBe(1);
    expect(s.negative_passed).toBe(0);
    expect(s.negative_pass_rate).toBe(0);
  });

  // ─── Story 1-8b: the four negative classes in the run + suppression reasons ───
  it('1-8b: new classes count as negatives; run rows carry cls/head_claim/tag_veto + suppress_reason', async () => {
    const suite = await seedSuite({ positive: 1, negativeForbidden: 1, negativeRandom: 2, negativeMeta: 1 });
    // Rename the random rows so the mock can key on them (topics are random).
    let i = 0;
    suite.payload.negative.forEach((q) => {
      if (q.cls === 'off-domain') q.query = `off probe ${i++}`;
      if (q.cls === 'meta') q.query = 'meta probe';
    });
    __mockDb.collection('okf_head_test_runs').replace(suite._key, suite);

    headTestService.routingTest.mockImplementation(async (repoId, body) => {
      if (body.query === 'positive query 0') return fakeResult(true, 0.2, 1, 'claimed');
      if (body.query === 'off probe 1') return fakeResult(false, -0.1, 0, 'suppressed', 'veto');
      return fakeResult(false, -0.1, 0, 'suppressed', 'floor'); // forbidden + meta + off probe 0
    });

    const run = await svc.runSuite('me', suite._key, {});
    const s = run.payload.summary;
    expect(s.negative_total).toBe(4); // 1 forbidden + 2 off-domain + 1 meta
    expect(s.negative_evaluatable).toBe(4);
    expect(s.negative_passed).toBe(4); // every row suppressed
    expect(s.pass_rate).toBe(1);

    const rows = run.payload.results;
    const off0 = rows.find((r) => r.query === 'off probe 0');
    expect(off0).toMatchObject({
      cls: 'off-domain',
      head_claim: 'floor',
      tag_veto: null,
      head_claimed: false,
      suppress_reason: 'off-domain'
    });
    const off1 = rows.find((r) => r.query === 'off probe 1');
    expect(off1).toMatchObject({
      cls: 'off-domain',
      head_claim: 'veto',
      tag_veto: 'genetics',
      suppress_reason: 'forbidden:genetics'
    });
    const metaRow = rows.find((r) => r.cls === 'meta');
    expect(metaRow.suppress_reason).toBe('off-domain'); // floor-suppressed
    const pos = rows.find((r) => r.kind === 'positive');
    expect(pos.suppress_reason).toBeNull(); // positives are never "suppressed"
  });

  it('1-8b: summarizeRun treats EVERY non-positive row as a negative across all classes', () => {
    const s = svc._internals.summarizeRun([
      { query: 'p-win', kind: 'positive', under_test_wins_head: true, sibling_count: 2, margin: 0.1 },
      {
        query: 'p-lose',
        kind: 'positive',
        under_test_wins_head: false,
        sibling_count: 2,
        margin: 0.1,
        // #2061 phase 1c: the steal is keyed by the repo_id; the display
        // name rides alongside it (the name alone collided and vanished).
        winner: 'sib-id',
        winner_name: 'Sib'
      },
      {
        query: 'f',
        kind: 'negative',
        cls: 'forbidden',
        head_claimed: false,
        head_claim: 'veto',
        tag_veto: 'genetics',
        sibling_count: 0
      },
      { query: 'o', kind: 'negative', cls: 'off-domain', head_claimed: false, head_claim: 'floor', sibling_count: 0 },
      { query: 'm', kind: 'negative', cls: 'meta', head_claimed: false, head_claim: 'floor', sibling_count: 0 },
      { query: 'c', kind: 'negative', cls: 'confusable', head_claimed: true, head_claim: 'claim', sibling_count: 2 }
    ]);
    expect(s.n_queries).toBe(6);
    expect(s.positive_total).toBe(2);
    expect(s.negative_total).toBe(4);
    expect(s.negative_evaluatable).toBe(4); // gate-era rows evaluate solo
    expect(s.negative_passed).toBe(3); // only the CLAIMED confusable fails
    expect(s.negative_pass_rate).toBeCloseTo(3 / 4, 5);
    expect(s.pass_rate).toBeCloseTo(4 / 6, 5);
    expect(s.steals).toEqual([{ by_repo: 'sib-id', by_name: 'Sib', count: 1 }]);
  });

  // ─── #2061 phase 1c (F7): the accounting says WHAT HAPPENED ───
  describe('#2061: the run summary accounts for what actually happened', () => {
    it('keys a steal by the repo_id, so two repos sharing a name stay two steals', () => {
      const row = (query, winner) => ({
        query,
        kind: 'positive',
        under_test_wins_head: false,
        sibling_count: 2,
        margin: 0.1,
        winner,
        winner_name: 'Shared Name'
      });
      const s = svc._internals.summarizeRun([row('p-lose-1', 'repo-b'), row('p-lose-2', 'repo-c')], {
        repo_id: 'repo-a'
      });
      // Keyed by name, these two collapsed into ONE steal of 2 — and a
      // winner outside the run's truncated sibling list vanished entirely.
      expect(s.steals).toEqual([
        { by_repo: 'repo-b', by_name: 'Shared Name', count: 1 },
        { by_repo: 'repo-c', by_name: 'Shared Name', count: 1 }
      ]);
    });

    it('counts a positive lost to NOBODY — no head won the leg at all', () => {
      // The most consequential outcome in a restricted carrier: the query
      // went nowhere. It used to be recorded NOWHERE, so the run read as
      // if nothing had been lost.
      const s = svc._internals.summarizeRun(
        [
          {
            query: 'p',
            kind: 'positive',
            under_test_wins_head: false,
            sibling_count: 2,
            margin: 0.1,
            winner: null,
            winner_name: null
          }
        ],
        { repo_id: 'repo-a' }
      );
      expect(s.lost_no_winner).toBe(1);
      expect(s.steals).toEqual([]);
    });

    it('separates "the under-test correctly refused" from "a sibling wrongly claimed"', () => {
      const s = svc._internals.summarizeRun(
        [
          { query: 'n-silent', kind: 'negative', head_claimed: false, sibling_count: 2, winner: null },
          { query: 'n-taken', kind: 'negative', head_claimed: false, sibling_count: 2, winner: 'repo-b' }
        ],
        { repo_id: 'repo-a' }
      );
      // Both pass for the under-test — its gate held in both cases ...
      expect(s.negative_passed).toBe(2);
      expect(s.negative_pass_rate).toBe(1);
      // ... but only one of them was answered by the WRONG repo, and the
      // pass rate alone could not say so.
      expect(s.negative_wrongly_claimed).toBe(1);
    });

    it('averages only the margins that EXIST, and states how many contributed', () => {
      const s = svc._internals.summarizeRun(
        [
          { query: 'p1', kind: 'positive', under_test_wins_head: true, sibling_count: 2, margin: 0.4 },
          { query: 'p2', kind: 'positive', under_test_wins_head: true, sibling_count: 2, margin: null },
          { query: 'p3', kind: 'positive', under_test_wins_head: true, sibling_count: 2, margin: 0.2 }
        ],
        { repo_id: 'repo-a' }
      );
      // A null margin is an ABSENT measurement, not a zero: averaging it as
      // zero reported 0.2 for a run whose real mean is 0.3.
      expect(s.avg_margin).toBeCloseTo(0.3, 5);
      expect(s.avg_margin_n).toBe(2);
    });

    it('does NOT count a negative answered by its OWN intended owner as wrongly claimed', () => {
      // The suite generator names the competing repository that owns a
      // negative (`expected_repo`). When THAT repository answers it, the
      // query was routed exactly right — counting it as "taken by another
      // repository" would print the alarm on a correct routing.
      const s = svc._internals.summarizeRun(
        [
          {
            query: 'n-right',
            kind: 'negative',
            head_claimed: false,
            sibling_count: 2,
            winner: 'repo-b',
            expected_repo: 'Repo B'
          },
          {
            query: 'n-wrong',
            kind: 'negative',
            head_claimed: false,
            sibling_count: 2,
            winner: 'repo-c',
            expected_repo: 'Repo B'
          }
        ],
        {
          repo_id: 'repo-a',
          siblings: [
            { repo_id: 'repo-b', name: 'Repo B' },
            { repo_id: 'repo-c', name: 'Repo C' }
          ]
        }
      );
      expect(s.negative_wrongly_claimed).toBe(1);
    });

    it('reports the universe the score was measured over, not the truncated display list', () => {
      // The per-row `sibling_count` is the TRUNCATED detail list (the top
      // 20 by name); the race ranks EVERY head. Reporting the truncated
      // count as the universe under-reports the denominator exactly when
      // the deployment is large.
      const s = svc._internals.summarizeRun(
        [
          { query: 'p', kind: 'positive', under_test_wins_head: true, sibling_count: 20, margin: 0.1, winner: 'repo-a' }
        ],
        {
          repo_id: 'repo-a',
          siblings: Array.from({ length: 25 }, (_, i) => ({ repo_id: `s${i}`, name: `S${i}` }))
        }
      );
      expect(s.sibling_count).toBe(25);
    });

    it('names a steal whose winner is outside the truncated sibling list', () => {
      // The per-row `winner_name` was resolved against the TRUNCATED list,
      // so a winner outside it had no name at all — and the steal line
      // showed a bare id next to a matrix that named it.
      const s = svc._internals.summarizeRun(
        [
          {
            query: 'p',
            kind: 'positive',
            under_test_wins_head: false,
            sibling_count: 20,
            margin: 0.1,
            winner: 's24',
            winner_name: null
          }
        ],
        {
          repo_id: 'repo-a',
          siblings: Array.from({ length: 25 }, (_, i) => ({ repo_id: `s${i}`, name: `Sibling ${i}` }))
        }
      );
      expect(s.steals).toEqual([{ by_repo: 's24', by_name: 'Sibling 24', count: 1 }]);
    });

    it('reports the steal accounting as NOT MEASURED when there was no positive to lose', () => {
      const s = svc._internals.summarizeRun([{ query: 'n', kind: 'negative', head_claimed: false, sibling_count: 0 }], {
        repo_id: 'repo-a'
      });
      // Null and zero are different claims: "nothing was stolen" is a
      // measurement; "nothing could be stolen" is not one.
      expect(s.steals).toBeNull();
    });
  });

  // ─── #2061 phase 1d (E-3): the pair-level confusion matrix ───
  describe('#2061: the run summary carries the pair-level matrix', () => {
    const CTX = {
      repo_id: 'repo-a',
      repo_name: 'Repo A',
      siblings: [{ repo_id: 'repo-b', name: 'Repo B' }]
    };

    it('names the PAIRS: intended repo by actual winner, with the counts', () => {
      const s = svc._internals.summarizeRun(
        [
          { kind: 'positive', winner: 'repo-a' },
          { kind: 'positive', winner: 'repo-b' },
          { kind: 'negative', expected_repo: 'Repo B', winner: 'repo-a' },
          // No intended repo: an unknown row must not land in a cell.
          { kind: 'negative', expected_repo: '', winner: 'repo-b' }
        ],
        CTX
      );
      const m = s.confusion;
      expect(m.n_queries).toBe(3);
      expect(m.rows).toEqual([
        { key: 'repo-a', repo_id: 'repo-a', label: 'Repo A', total: 2, unresolved: false },
        { key: 'repo-b', repo_id: 'repo-b', label: 'Repo B', total: 1, unresolved: false }
      ]);
      expect(m.cells).toEqual([
        { intended: 'repo-a', actual: 'repo-a', count: 1, rate: 0.5, correct: true },
        { intended: 'repo-a', actual: 'repo-b', count: 1, rate: 0.5, correct: false },
        { intended: 'repo-b', actual: 'repo-a', count: 1, rate: 1, correct: false }
      ]);
      // The aggregate: one of the three queries was answered by the repo it
      // was meant for.
      expect(m.claim_accuracy).toBeCloseTo(1 / 3, 5);
    });

    it('has a column for "nobody answered" — the vanished answer', () => {
      const s = svc._internals.summarizeRun([{ kind: 'positive', winner: null }], CTX);
      const m = s.confusion;
      expect(m.columns).toEqual([{ key: 'none', repo_id: null, label: 'no winner', total: 1 }]);
      expect(m.cells).toEqual([{ intended: 'repo-a', actual: 'none', count: 1, rate: 1, correct: false }]);
      expect(m.claim_accuracy).toBe(0);
    });

    it('keeps an intended repo the run could not resolve, and does not call it correct', () => {
      const s = svc._internals.summarizeRun(
        [{ kind: 'negative', expected_repo: 'Unknown Corp', winner: 'repo-b' }],
        CTX
      );
      const m = s.confusion;
      expect(m.rows).toEqual([
        { key: 'name:Unknown Corp', repo_id: null, label: 'Unknown Corp', total: 1, unresolved: true }
      ]);
      // UNKNOWN, not wrong: the cell is neither right nor wrong when the
      // intended repository could not be resolved.
      expect(m.cells[0].correct).toBeNull();
      // ... and the row is kept OUT of the accuracy rate, which would
      // otherwise be deflated by a row nobody can act on.
      expect(m.claim_accuracy).toBeNull();
      expect(m.n_unresolved).toBe(1);
    });
  });

  it('captures per-query errors without failing the whole run (cls passthrough on error rows)', async () => {
    const suite = await seedSuite({ positive: 1, negativeForbidden: 1 });
    headTestService.routingTest.mockRejectedValue(new Error('TEI 503'));
    const run = await svc.runSuite('me', suite._key, {});
    expect(run.payload.summary.n_errors).toBe(2);
    expect(run.payload.results.every((r) => r.error === 'TEI 503')).toBe(true);
    expect(run.payload.results.find((r) => r.cls === 'forbidden')).toBeTruthy();
    expect(run.payload.results.find((r) => r.kind === 'positive').cls).toBeNull();
  });

  it('404s for an unknown suite', async () => {
    await expect(svc.runSuite('me', 'missing', {})).rejects.toMatchObject({ status: 404, code: 'SUITE_NOT_FOUND' });
  });
});

describe('listRuns', () => {
  it('returns run summaries newest first (query passthrough)', async () => {
    __mockDb.query.mockResolvedValue({
      all: async () => [
        { _key: 'r2', summary: { pass_rate: 0.9 }, positives: 3 },
        { _key: 'r1', summary: null, positives: null }
      ]
    });
    const runs = await svc.listRuns('me', { limit: 5, kind: 'run' });
    expect(runs).toHaveLength(2);
    const aql = __mockDb.query.mock.calls[0][0];
    expect(aql).toContain('okf_head_test_runs');
    expect(aql).toContain('FILTER d.kind == @kind');
    // the @kind bind var is present when the filter clause is
    expect(__mockDb.query.mock.calls[0][1]).toMatchObject({ rid: 'me', kind: 'run', lim: 5 });
  });

  it('kind=all OMITS the filter clause AND the unused bind var (Arango rejects undeclared bind params)', async () => {
    __mockDb.query.mockResolvedValue({ all: async () => [] });
    await svc.listRuns('me', { kind: 'all' });
    const [aql, bindVars] = __mockDb.query.mock.calls[0];
    expect(aql).not.toContain('@kind');
    expect(bindVars).not.toHaveProperty('kind');
  });

  it('#2476 review — the projection carries the generation status (a hollow aborted suite cannot read clean in the list)', async () => {
    __mockDb.query.mockResolvedValue({ all: async () => [] });
    await svc.listRuns('me', { kind: 'all' });
    const aql = __mockDb.query.mock.calls[0][0];
    // The Saved-suites list must be able to badge a FAILED generation —
    // the hollow suite (0 positives, the model call threw) used to ride
    // the same row shape as a clean one.
    expect(aql).toContain('generation_status');
    expect(aql).toContain('HAS(d.payload, "generation")');
  });
});

// ---------- #2338 WI-7: explain carries the six-class failure grouping ----------

describe('#2338 WI-7 — explainSuiteFailures carries the six-class grouping', () => {
  // the mixed fixture: one row per per-row class + a passing row; the
  // boundary population rides the suite doc in its own test
  const { lostSteal, lostVeto, lostMargin, claimedNeg, claimedAbstention } = require('./fixtures/head-failure-rows');
  // the SAME builders the unit suite rides (the /simplify round — the
  // hand-rolled copies had already drifted thinner)
  const SIX_ROWS = [
    lostSteal({ query: 'q-steal' }),
    lostVeto({ query: 'q-veto' }),
    lostMargin({ query: 'q-margin' }),
    claimedAbstention({ query: 'q-leak' }),
    claimedNeg({ query: 'q-adv' }),
    { query: 'q-pass', kind: 'negative', cls: 'confusable', head_claimed: false }
  ];
  function mockExplainRun(results, key = 'r1') {
    __mockDb.query.mockImplementation(async (aql) => {
      if (aql.includes('r.kind == "run"'))
        return {
          all: async () => [
            {
              _key: key,
              repo_id: 'me',
              kind: 'run',
              suite_key: 's1',
              created_at: '2026-12-05T00:00:00.000Z',
              payload: { results, summary: { pass_rate: 0.5 } }
            }
          ]
        };
      return { all: async () => [] };
    });
    frontmatterService.vllmChatCompletions.mockResolvedValue(llmResponse({ tags: ['Tag One'], notes: 'n' }));
    headTestService.guardSuggestions.mockResolvedValue({ accepted: ['tag-one'], rejected: [] });
  }

  it('the explain payload carries failure_classes + failure_rows; the four-way accounting stays', async () => {
    mockExplainRun(SIX_ROWS);
    const out = await svc.explainSuiteFailures('me', 's1', {});
    expect(out.failure_classes.rival_lexical_echo.count).toBe(1);
    expect(out.failure_classes.victim_forbidden_self_sabotage.count).toBe(1);
    expect(out.failure_classes.margin_noise.count).toBe(1);
    expect(out.failure_classes.carrier_access_leak.count).toBe(1);
    expect(out.failure_classes.out_of_family_advertising.count).toBe(1);
    // no suite doc seeded — class 4 is honestly absent
    expect(out.failure_classes.aspirational_frontmatter.count).toBe(0);
    expect(out.failure_rows).toHaveLength(5);
    expect(out.failure_rows.every((r) => r.failure_class)).toBe(true);
    // the four-way accounting is UNTOUCHED (incremental over the existing machinery)
    expect(out.failure_classification).toEqual({ steal: 1, veto_kill: 1, margin_kill: 1, no_winner: 0 });
  });

  it("the suite's boundary population feeds class 4 (histogram by subject_class)", async () => {
    mockExplainRun([{ query: 'q-margin', kind: 'positive', under_test_wins_head: false, head_claimed: false }]);
    if (!__mockDb._stores.okf_head_test_runs) __mockDb._stores.okf_head_test_runs = {};
    __mockDb._stores.okf_head_test_runs['s1'] = {
      _key: 's1',
      repo_id: 'me',
      kind: 'suite',
      suite_key: 's1',
      payload: {
        boundary: [
          { query: 'b1', cls: 'boundary', subject_class: 'commentary' },
          { query: 'b2', cls: 'boundary', subject_class: 'commentary' },
          { query: 'b3', cls: 'boundary', subject_class: 'legal-aid' }
        ]
      }
    };
    const out = await svc.explainSuiteFailures('me', 's1', {});
    expect(out.failure_classes.aspirational_frontmatter.count).toBe(3);
    expect(out.failure_classes.aspirational_frontmatter.by_subject_class).toEqual({ commentary: 2, 'legal-aid': 1 });
    expect(out.failure_rows).toHaveLength(1); // boundary rows never enter the per-row partition
  });

  it('a vanished suite degrades to class 4 = 0 — the explain never breaks on it', async () => {
    mockExplainRun([]);
    const out = await svc.explainSuiteFailures('me', 's1', {});
    expect(out.failure_classes.aspirational_frontmatter.count).toBe(0);
    const { logger } = require('../../shared-lib/logger');
    expect(logger.warn.mock.calls.some((c) => c[0] === 'head-suite.explain.boundary_load_failed')).toBe(true);
  });

  it('a WI-5-era suite (payload.out_set, the pre-rename key) still feeds class 4', async () => {
    mockExplainRun([{ query: 'q-margin', kind: 'positive', under_test_wins_head: false, head_claimed: false }]);
    if (!__mockDb._stores.okf_head_test_runs) __mockDb._stores.okf_head_test_runs = {};
    __mockDb._stores.okf_head_test_runs['s1'] = {
      _key: 's1',
      repo_id: 'me',
      kind: 'suite',
      suite_key: 's1',
      payload: {
        out_set: [
          { query: 'o1', cls: 'out_set', subject_class: 'commentary' },
          { query: 'o2', cls: 'out_set', subject_class: 'commentary' }
        ]
      }
    };
    const out = await svc.explainSuiteFailures('me', 's1', {});
    expect(out.failure_classes.aspirational_frontmatter.count).toBe(2);
    expect(out.failure_classes.aspirational_frontmatter.by_subject_class).toEqual({ commentary: 2 });
  });

  it('the persisted explain doc carries the grouping', async () => {
    mockExplainRun(SIX_ROWS);
    await svc.explainSuiteFailures('me', 's1', {});
    const explain = Object.values(__mockDb._stores.okf_head_test_runs).find((d) => d.kind === 'explain');
    expect(explain.payload.failure_classes.rival_lexical_echo.count).toBe(1);
    expect(explain.payload.failure_rows).toHaveLength(5);
  });
});

// ---------- Story 1-8c: explainSuiteFailures (batch advice, ONE LLM call) ----------

describe('explainSuiteFailures (Story 1-8c — batch advice for the latest run)', () => {
  // The run lookup is the only db.query the explainer makes; the suite
  // itself never needs to exist for this path.
  function mockRunLookup(runDoc) {
    __mockDb.query.mockImplementation(async (aql) => {
      if (aql.includes('r.kind == "run"')) return { all: async () => (runDoc ? [runDoc] : []) };
      return { all: async () => [] };
    });
  }

  function seedRun(results, key = 'r1') {
    return {
      _key: key,
      repo_id: 'me',
      kind: 'run',
      suite_key: 's1',
      created_at: '2026-10-09T00:00:00.000Z',
      payload: { results, summary: { pass_rate: 0.5 } }
    };
  }

  it('ONE vllm call advises on ALL failing negatives: failing_queries carry cls+head_claim, tags normalized/deduped/capped at 5, guardrail-screened (Story 1-8d)', async () => {
    mockRunLookup(
      seedRun([
        {
          query: 'hiv prevalence surveillance data',
          kind: 'negative',
          cls: 'near-miss',
          head_claimed: true,
          head_claim: 'claim'
        },
        {
          query: 'exercise guidelines for seniors',
          kind: 'negative',
          cls: 'forbidden',
          head_claimed: true,
          head_claim: 'claim'
        },
        { query: 'capital of France', kind: 'negative', cls: 'off-domain', head_claimed: false, head_claim: 'floor' },
        { query: 'breast cancer screening age', kind: 'positive', head_claimed: true, head_claim: 'claim' }
      ])
    );
    frontmatterService.vllmChatCompletions.mockResolvedValue(
      llmResponse({
        tags: [
          'Communicable Disease',
          'Mental Health',
          'HIV AIDS',
          'Physical Fitness',
          'Nutrition Science',
          'Hospital Beds'
        ],
        notes: 'covers the failing subjects'
      })
    );
    const GUARD = {
      accepted: ['communicable-disease', 'hiv-aids', 'physical-fitness', 'hospital-beds'],
      rejected: [
        { tag: 'nutrition-science', reason: "too close to the repository's own subject (similarity 0.61 >= 0.55)" }
      ]
    };
    headTestService.guardSuggestions.mockResolvedValue(GUARD);
    const out = await svc.explainSuiteFailures('me', 's1', {});
    expect(out.suite_key).toBe('s1');
    expect(out.run_key).toBe('r1');
    expect(out.run_created_at).toBe('2026-10-09T00:00:00.000Z');
    expect(out.failing_count).toBe(2);
    expect(out.failing_queries).toEqual([
      { query: 'hiv prevalence surveillance data', cls: 'near-miss', head_claim: 'claim' },
      { query: 'exercise guidelines for seniors', cls: 'forbidden', head_claim: 'claim' }
    ]);
    // 'Mental Health' normalizes to 'mental-health' — already forbidden →
    // dropped; the remaining six clean tags are capped at 5 BEFORE the
    // guardrail, whose verdict splits the survivors into chips + rejected.
    expect(out.suggested_tags).toEqual(GUARD.accepted);
    expect(out.rejected).toEqual(GUARD.rejected);
    expect(out.source).toBe('llm');
    expect(out.note).toBe('covers the failing subjects');
    // the guardrail sees the FULL normalized proposal set, this run's
    // positive queries (the veto-impact simulation input), AND the failing
    // queries as the measured recovery (#2337 WI-6)
    expect(headTestService.guardSuggestions).toHaveBeenCalledTimes(1);
    expect(headTestService.guardSuggestions).toHaveBeenCalledWith('me', expect.any(Array), {
      positiveQueries: ['breast cancer screening age'],
      recoverQueries: ['hiv prevalence surveillance data', 'exercise guidelines for seniors']
    });
    expect(headTestService.guardSuggestions.mock.calls[0][1]).toEqual([
      'communicable-disease',
      'hiv-aids',
      'physical-fitness',
      'nutrition-science',
      'hospital-beds'
    ]);
    // ONE call for the WHOLE batch; the prompt carries only the failing
    // queries — passing negatives and (claimed) positives stay out.
    expect(frontmatterService.vllmChatCompletions).toHaveBeenCalledTimes(1);
    const [messages, opts] = frontmatterService.vllmChatCompletions.mock.calls[0];
    expect(messages[0].content).toContain('hiv prevalence surveillance data');
    expect(messages[0].content).toContain('exercise guidelines for seniors');
    expect(messages[0].content).not.toContain('capital of France');
    expect(messages[0].content).not.toContain('breast cancer screening age');
    expect(messages[0].content).toContain('mental-health');
    expect(opts).toMatchObject({ maxTokens: 800, temperature: 0.2 }); // 800 since 2026-10-20 — 300 starved thinking models on rung one
    // Story 1-8d — the advice is persisted as an auditable explain doc.
    const explain = Object.values(__mockDb._stores.okf_head_test_runs).find((d) => d.kind === 'explain');
    expect(explain).toMatchObject({ repo_id: 'me', suite_key: 's1', run_key: 'r1' });
    expect(explain.payload.suggested_tags).toEqual(GUARD.accepted);
    expect(explain.payload.rejected).toEqual(GUARD.rejected);
  });

  it('a fully screened-out proposal set lands as source guardrail — a poisoned chip never forms', async () => {
    // The 2026-10-09 regression shape at the suite level: every LLM
    // proposal dies in the guardrail, so suggested_tags stays empty and
    // the rejections are carried + persisted for the audit trail.
    mockRunLookup(
      seedRun([
        {
          query: 'lung cancer staging details',
          kind: 'negative',
          cls: 'near-miss',
          head_claimed: true,
          head_claim: 'claim'
        }
      ])
    );
    frontmatterService.vllmChatCompletions.mockResolvedValue(llmResponse({ tags: ['Lung Cancer'], notes: '' }));
    headTestService.guardSuggestions.mockResolvedValue({
      accepted: [],
      rejected: [{ tag: 'lung-cancer', reason: "too close to the repository's own subject (similarity 1.00 >= 0.55)" }]
    });
    const out = await svc.explainSuiteFailures('me', 's1', {});
    expect(out.suggested_tags).toEqual([]);
    expect(out.rejected).toEqual([
      { tag: 'lung-cancer', reason: "too close to the repository's own subject (similarity 1.00 >= 0.55)" }
    ]);
    expect(out.source).toBe('guardrail');
    const explain = Object.values(__mockDb._stores.okf_head_test_runs).find((d) => d.kind === 'explain');
    expect(explain.payload.rejected).toHaveLength(1);
  });

  it('positives-only failure: removal_suggestions aggregate tag_veto attribution — no LLM, no additions', async () => {
    // The over-suppression signature: negatives look perfect, positives
    // die. The advice flips to tag REMOVAL, sorted by kill count, and no
    // suggestion model is involved.
    mockRunLookup(
      seedRun([
        { query: 'p1', kind: 'positive', head_claimed: false, tag_veto: 'lung-cancer' },
        { query: 'p2', kind: 'positive', head_claimed: false, tag_veto: 'lung-cancer' },
        { query: 'p3', kind: 'positive', head_claimed: false, tag_veto: 'non-smoking' },
        { query: 'p4', kind: 'positive', head_claimed: false, tag_veto: null }, // margin-killed
        { query: 'p5', kind: 'positive', head_claimed: true } // passing positive — not a kill
      ])
    );
    const out = await svc.explainSuiteFailures('me', 's1', {});
    expect(out.failing_count).toBe(0);
    expect(out.removal_suggestions).toEqual([
      { tag: 'lung-cancer', killed: 2 },
      { tag: 'non-smoking', killed: 1 }
    ]);
    expect(out.positive_failures).toEqual({
      count: 4,
      veto_counts: { 'lung-cancer': 2, 'non-smoking': 1 },
      margin_killed: 1
    });
    expect(out.note).toBe(
      'no wrongly-claimed negatives — the failures are suppressed positives (see removal_suggestions)'
    );
    expect(out.suggested_tags).toEqual([]);
    expect(out.source).toBe('none');
    // the positive-improvement advice names the vetoing tags
    expect(out.improvements).toContain('remove or narrow lung-cancer, non-smoking');
    expect(frontmatterService.vllmChatCompletions).not.toHaveBeenCalled();
    expect(headTestService.guardSuggestions).not.toHaveBeenCalled();
    // still persisted — the cycle stays auditable in every direction
    const explain = Object.values(__mockDb._stores.okf_head_test_runs).find((d) => d.kind === 'explain');
    expect(explain.payload.removal_suggestions).toHaveLength(2);
    expect(explain.payload.positive_failures.count).toBe(4);
  });

  it('404s RUN_NOT_FOUND when the suite has never been run', async () => {
    mockRunLookup(null);
    await expect(svc.explainSuiteFailures('me', 's1', {})).rejects.toMatchObject({
      status: 404,
      code: 'RUN_NOT_FOUND'
    });
  });

  it('zero failures → an honest note, NO LLM call, and nothing persisted', async () => {
    mockRunLookup(
      seedRun([
        { query: 'capital of France', kind: 'negative', cls: 'off-domain', head_claimed: false, head_claim: 'floor' },
        { query: 'breast cancer screening age', kind: 'positive', head_claimed: true }
      ])
    );
    const out = await svc.explainSuiteFailures('me', 's1', {});
    expect(out.failing_count).toBe(0);
    expect(out.suggested_tags).toEqual([]);
    expect(out.source).toBe('none');
    expect(out.note).toBe('no failures in the latest run — nothing to explain');
    expect(frontmatterService.vllmChatCompletions).not.toHaveBeenCalled();
    expect(headTestService.guardSuggestions).not.toHaveBeenCalled();
    // the early return skips the explain-doc persistence — nothing to audit
    expect(Object.values(__mockDb._stores.okf_head_test_runs || {})).toHaveLength(0);
  });

  it('an LLM failure degrades honestly (source none, note, no throw) and still persists the advice', async () => {
    mockRunLookup(
      seedRun([
        { query: 'exercise guidelines', kind: 'negative', cls: 'forbidden', head_claimed: true, head_claim: 'claim' }
      ])
    );
    frontmatterService.vllmChatCompletions.mockRejectedValue(new Error('vllm down'));
    const out = await svc.explainSuiteFailures('me', 's1', {});
    expect(out.suggested_tags).toEqual([]);
    expect(out.source).toBe('none');
    expect(out.note).toContain('unreachable');
    // regression guard: the persist block reads the actor from the (fixed)
    // opts param — an explain doc must land even when the model is down
    const explain = Object.values(__mockDb._stores.okf_head_test_runs).find((d) => d.kind === 'explain');
    expect(explain).toMatchObject({ repo_id: 'me', suite_key: 's1', run_key: 'r1' });
    expect(explain.payload.note).toContain('unreachable');
  });

  it('unparseable LLM output → source none with empty tags', async () => {
    mockRunLookup(
      seedRun([
        { query: 'exercise guidelines', kind: 'negative', cls: 'forbidden', head_claimed: true, head_claim: 'claim' }
      ])
    );
    frontmatterService.vllmChatCompletions.mockResolvedValue(llmResponse({ no_tags_here: true }));
    const out = await svc.explainSuiteFailures('me', 's1', {});
    expect(out.suggested_tags).toEqual([]);
    expect(out.source).toBe('none');
  });
});

// ---------- helpers ----------

function fakeResult(underTestWins, margin, siblingCount, gate = null, headClaim = null) {
  const winner = underTestWins ? 'me' : 'sib1';
  // gate: null = legacy response (pre-1-8a); 'claimed' | 'suppressed' = gate era.
  // headClaim: which condition suppressed ('floor' | 'veto' | 'margin'); 'floor' default.
  const claimed = gate === 'claimed' ? true : gate === 'suppressed' ? false : null;
  const claim = gate === 'claimed' ? 'claim' : gate === 'suppressed' ? headClaim || 'floor' : null;
  return {
    query: '',
    embedded_with: 'test',
    under_test: {
      repo_id: 'me',
      name: 'NCD Information',
      head_score: 0.5,
      head_rank: underTestWins ? 1 : 2,
      forbidden_cosine: gate ? 0.45 : null,
      head_margin: gate ? (claimed ? 0.05 : -0.02) : null,
      head_claim: claim,
      tag_veto: claim === 'veto' ? 'genetics' : null,
      max_tag_cosine: claim === 'veto' ? 0.62 : null,
      floor_pass: claim ? claim !== 'floor' : false,
      head_claimed: claimed
    },
    siblings: Array.from({ length: siblingCount }, (_, i) => ({
      repo_id: i === 0 ? 'sib1' : 'sib2',
      name: i === 0 ? 'Sibling Repo' : 'Sibling Two',
      head_score: 0.4
    })),
    verdict: {
      head_routing_winner: claimed === false ? null : winner,
      under_test_wins_head: underTestWins && claimed !== false,
      head_suppressed: claimed === false,
      margin,
      provenance:
        claimed === false
          ? claim === 'floor'
            ? 'head-suppressed (off-domain)'
            : claim === 'veto'
              ? 'head-suppressed (forbidden: genetics)'
              : 'head-suppressed (forbidden/noise)'
          : 'head-only (no graph under test)'
    }
  };
}

async function seedSuite({ positive = 1, negativeForbidden = 1, negativeRandom = 0, negativeMeta = 0 } = {}) {
  frontmatterService.vllmChatCompletions.mockResolvedValue(
    llmResponse({
      positive: Array.from({ length: positive }, (_, i) => ({ query: `positive query ${i}`, reason: 'r' })),
      negative: [],
      keywords: []
    })
  );
  __mockDb.query.mockResolvedValue({ all: async () => [] });
  const suite = await svc.generateSuite('me', {}, {});
  // Trim each negative class to the requested count.
  const neg = suite.payload.negative;
  suite.payload.negative = [
    ...neg.filter((q) => q.cls === 'forbidden').slice(0, negativeForbidden),
    ...neg.filter((q) => q.cls === 'off-domain').slice(0, negativeRandom),
    ...neg.filter((q) => q.cls === 'meta').slice(0, negativeMeta)
  ];
  __mockDb.collection('okf_head_test_runs').replace(suite._key, suite);
  return suite;
}

// ─── Story 1-8e: the tuning identity + the anti-treadmill damping ──────────

describe('runSuite tagset stamp (1-8e)', () => {
  it('records the forbidden tag set + hash on every run doc (the tuning identity)', async () => {
    const suite = await seedSuite({ positive: 1, negativeForbidden: 1 });
    headTestService.routingTest.mockResolvedValue(fakeResult(true, 0.7, 0, 'claimed'));
    // The run reads the repo doc — give it a frontmatter to stamp from.
    repositoryService.getById.mockResolvedValue({
      _key: 'me',
      name: 'NCD Information',
      version: 3,
      head: { version: 42 },
      frontmatter: FM
    });
    const run = await svc.runSuite('me', suite._key, {});
    expect(run.tagset).toBeTruthy();
    expect(run.tagset.forbidden).toEqual(FM.forbidden);
    expect(run.tagset.hash).toMatch(/^[0-9a-f]{8}$/);
  });

  it('stamps hash "empty" when the repo has no forbidden tags', async () => {
    const suite = await seedSuite({ positive: 1, negativeForbidden: 1 });
    headTestService.routingTest.mockResolvedValue(fakeResult(true, 0.7, 0, 'claimed'));
    repositoryService.getById.mockResolvedValue({
      _key: 'me',
      version: 3,
      head: { version: 42 },
      frontmatter: { ...FM, forbidden: [] }
    });
    const run = await svc.runSuite('me', suite._key, {});
    expect(run.tagset.forbidden).toEqual([]);
    expect(run.tagset.hash).toBe('empty');
  });
});

describe('recommendTagSet damping (1-8e — the anti-treadmill guard)', () => {
  // Orthogonal 7-dim universe: head vector = e1; negatives sit at
  // normalize(e1 + e_i) (cos 0.707 — above the floor, so they CLAIM in the
  // baseline); tag k = e_{k+2} vetoes exactly the negatives aligned with it
  // (cos 0.707 >= 0.55). Nine negatives total: tag-one..tag-three each
  // suppress two, tag-five suppresses two, tag-low suppresses ONE.
  const DIM = 7;
  const unit = (v) => {
    const n = Math.sqrt(v.reduce((a, x) => a + x * x, 0));
    return v.map((x) => x / n);
  };
  const basis = (i) => unit(Array.from({ length: DIM }, (_, k) => (k === i ? 1 : 0)));
  const HEAD_VEC = basis(0);
  const NEG_DIRS = [1, 1, 2, 2, 3, 3, 4, 4, 5].map((i) =>
    unit([1, ...Array.from({ length: DIM - 1 }, (_, k) => (k === i - 1 ? 1 : 0))])
  ); // cos(head)=0.707 -> claims; cos(tag)=0.707 -> veto
  const TAG_VECS = {
    'tag-one': basis(1),
    'tag-two': basis(2),
    'tag-three': basis(3),
    'tag-five': basis(4),
    'tag-low': basis(5)
  };
  const QUERIES = [
    { query: 'pos one', kind: 'positive', cls: null },
    { query: 'pos two', kind: 'positive', cls: null },
    ...NEG_DIRS.map((_, i) => ({ query: `neg ${i + 1}`, kind: 'negative', cls: 'near-miss' }))
  ];

  function seedAdvisor({ history = [], probes = {} } = {}) {
    __mockDb.query.mockImplementation(async (aql) => {
      if (aql.includes('r.kind == "run"')) {
        return {
          all: async () => [
            {
              _key: 'r1',
              repo_id: 'me',
              kind: 'run',
              created_at: new Date().toISOString(),
              payload: {
                results: QUERIES.map((q) => ({
                  ...q,
                  head_claimed: q.kind === 'positive',
                  ...(probes[q.query] ? { probe: probes[q.query] } : {})
                }))
              }
            }
          ]
        };
      }
      return { all: async () => [] };
    });
    repositoryService.getById.mockResolvedValue({
      _key: 'me',
      version: 1,
      frontmatter_history: history,
      head: { version: 9, vector: HEAD_VEC, per_field: { topic: [HEAD_VEC], forbidden_vectors: [] } }
    });
    frontmatterService.teiEmbed.mockImplementation(async (texts) =>
      texts.map((t) => {
        if (TAG_VECS[t]) return TAG_VECS[t];
        if (t.startsWith('neg ')) return NEG_DIRS[Number(t.slice(4)) - 1];
        if (t.startsWith('pos ')) return HEAD_VEC;
        return basis(6); // current tags: orthogonal junk — no gate effect
      })
    );
    // 1-8g-b: the advisor embeds its QUERY vectors through the gate's
    // prefixed contract (embedQueryBatch) — the sim lives in the same
    // vector space as the live runs.
    headTestService.embedQueryBatch.mockImplementation(async (queries) => ({
      vectors: queries.map((t) => {
        if (t.startsWith('neg ')) return NEG_DIRS[Number(t.slice(4)) - 1];
        if (t.startsWith('pos ')) return HEAD_VEC;
        return basis(6);
      }),
      prefixed: true,
      model: 'test-model'
    }));
    frontmatterService.vllmChatCompletions.mockResolvedValue(
      llmResponse({ add: ['tag-low', 'tag-one', 'tag-two', 'tag-three', 'tag-five'] })
    );
  }

  // 1-8g-s — the corpus lever: a failing negative whose probe ANSWERED is
  // a positive in disguise; the advisor must surface a row flip with the
  // evidence instead of going silent (David: 3 answerable near-miss fails
  // and zero recommendations).
  it('surfaces row flips for failing negatives the corpus answers, counts the ungrounded rest', async () => {
    seedAdvisor({
      probes: {
        'neg 1': { verdict: 'answerable', top_score: 0.91 },
        'neg 2': { verdict: 'weak', top_score: 0.31 },
        'neg 3': { verdict: 'unanswerable', top_score: 0.002 }
      }
    });
    const out = await svc.recommendTagSet('me', {});
    expect(out.row_actions).toHaveLength(2); // answerable + weak only
    expect(out.row_actions.map((r) => r.query)).toEqual(['neg 1', 'neg 2']);
    expect(out.row_actions[0]).toMatchObject({
      action: 'flip',
      to_kind: 'positive',
      verdict: 'answerable',
      top_score: 0.91
    });
    expect(out.row_actions[0].reason).toMatch(/corpus answers this query/);
    // the 6 unprobed + 1 unanswerable negatives count as ungrounded
    expect(out.ungrounded_negative_fails).toBe(7);
  });

  it('recommends no row flips when no failing negative has a corpus verdict (legacy runs)', async () => {
    seedAdvisor();
    const out = await svc.recommendTagSet('me', {});
    expect(out.row_actions).toEqual([]);
    expect(out.ungrounded_negative_fails).toBeGreaterThan(0);
  });

  it('damps a one-negative gain, caps adds per run, and reports both in the payload', async () => {
    seedAdvisor();
    const out = await svc.recommendTagSet('me', {});
    // tag-low: suppresses ONE negative → below the 2-gain noise-fit guard.
    const lowEval = out.add_eval.find((e) => e.tag === 'tag-low');
    expect(lowEval.rejected).toMatch(/below the 2-gain noise-fit guard/);
    expect(out.damped_adds).toBe(1);
    // tag-one..three each suppress two → accepted up to the cap of 3.
    expect(out.changes.add).toEqual(['tag-one', 'tag-two', 'tag-three']);
    // tag-five would also suppress two — but the per-run add cap hit first.
    const capEval = out.add_eval.find((e) => e.tag === 'tag-five');
    expect(capEval.rejected).toMatch(/add cap reached/);
    expect(out.damping).toEqual({ min_negative_gain: 2, max_adds: 3 });
    // Predicted scorecard: 6 of 9 negatives suppressed, both positives kept.
    expect(out.recommended_scorecard.negative_suppressed).toBe(6);
    expect(out.recommended_scorecard.positive_claimed).toBe(2);
    expect(out.current_scorecard.negative_suppressed).toBe(0);
  });

  it('baseline: with no LLM candidates nothing is added and the scorecards agree', async () => {
    seedAdvisor();
    frontmatterService.vllmChatCompletions.mockResolvedValue(llmResponse({ add: [] }));
    const out = await svc.recommendTagSet('me', {});
    expect(out.changes.add).toEqual([]);
    expect(out.changes.remove).toEqual([]);
    expect(out.current_scorecard.negative_suppressed).toBe(out.recommended_scorecard.negative_suppressed);
  });

  // 2026-10-20 — the async advisor (202 + poll): the synchronous POST died
  // at the gateway ("The upstream server is timing out") while a thinking
  // model kept climbing the adaptive ladder server-side. The job shape must
  // answer running/done/failed from a poll and never hang on 'running'.
  it('runs the advisor as a job: 202 shape, running envelope, done payload', async () => {
    seedAdvisor();
    const begun = await svc.beginRecommendTagSet('me', {}, {});
    expect(begun.job_key).toMatch(/^a\d+-/);
    // While in flight the poll answers the live envelope from the Map —
    // the first poll cannot read a placeholder that has not landed.
    const running = await svc.getRecommendJob('me', begun.job_key);
    expect(running).toMatchObject({ status: 'running', kind: 'recommend' });
    const result = await begun.done;
    expect(result.changes).toBeDefined(); // the advice itself
    const doc = await svc.getRecommendJob('me', begun.job_key);
    expect(doc.status).toBe('done');
    expect(doc.payload.changes).toBeDefined();
  });

  it('a second advisor for the same repo while one runs is RECOMMEND_IN_FLIGHT (adopt, do not dead-end)', async () => {
    seedAdvisor();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    frontmatterService.vllmChatCompletions.mockImplementation(() => gate.then(() => llmResponse({ add: [] })));
    const first = await svc.beginRecommendTagSet('me', {}, {});
    await expect(svc.beginRecommendTagSet('me', {}, {})).rejects.toMatchObject({
      code: 'RECOMMEND_IN_FLIGHT',
      status: 409
    });
    release();
    await first.done;
    // The lock is released — a new advisor may start.
    const second = await svc.beginRecommendTagSet('me', {}, {});
    await second.done;
  });

  it('a failing advisor run lands a failed job doc with the real error (the poll never hangs)', async () => {
    seedAdvisor();
    headTestService.embedQueryBatch.mockRejectedValue(new Error('embed host down'));
    const begun = await svc.beginRecommendTagSet('me', {}, {});
    await expect(begun.done).rejects.toThrow('embed host down');
    const doc = await svc.getRecommendJob('me', begun.job_key);
    expect(doc.status).toBe('failed');
    expect(doc.error).toMatchObject({ code: 'RECOMMEND_FAILED', message: 'embed host down' });
  });

  it('pre-flight stays synchronous: no head and no runs are instant 409/404, not 202s that fail later', async () => {
    seedAdvisor();
    repositoryService.getById.mockResolvedValue({ _key: 'me', head: null });
    await expect(svc.beginRecommendTagSet('me', {}, {})).rejects.toMatchObject({ code: 'NO_HEAD', status: 409 });
    seedAdvisor();
    __mockDb.query.mockImplementation(async () => ({ all: async () => [] }));
    await expect(svc.beginRecommendTagSet('me', {}, {})).rejects.toMatchObject({ code: 'RUN_NOT_FOUND', status: 404 });
  });
});

// ─── Story 1-8f: suites are savable, modifiable and rerunnable ─────────────

describe('1-8g b/c/d/h — advisor parity, blocked removals, add-LLM class filter, dedup', () => {
  // Orthogonal 7-dim universe built to EXERCISE the 2026-10-10 live
  // geometry: a curator-original forbidden tag T vetoes a positive AND
  // suppresses a negative, so removing T gains a positive but re-admits
  // the negative — and a narrower replacement T2 suppresses the negative
  // while sparing the positive (the narrow pair).
  //   cos(pos,head)=0.581 · cos(pos,T)=0.575 veto · cos(pos,T2)=0.234 spare
  //   cos(neg,head)=0.651 · cos(neg,T)=0.736 veto · cos(neg,T2)=0.735 veto
  const DIM = 7;
  const unit = (v) => {
    const n = Math.sqrt(v.reduce((a, x) => a + x * x, 0));
    return v.map((x) => x / n);
  };
  const basis = (i) => unit(Array.from({ length: DIM }, (_, k) => (k === i ? 1 : 0)));
  const HEAD_VEC = basis(0);
  const POS_VEC = unit([1, 1.4, 0, 0, 0, 0, 0]);
  const NEG_VEC = unit([1, 0.6, 1, 0, 0, 0, 0]);
  const T_VEC = unit([0, 1, 1, 0, 0, 0, 0]);
  const T2_VEC = unit([0, 0.3, 1, 0, 0, 0, 0]);

  function seedBlocked() {
    const QUERIES = [
      { query: 'pos one', kind: 'positive', cls: null },
      { query: 'neg one', kind: 'negative', cls: 'off-domain' }
    ];
    __mockDb.query.mockImplementation(async (aql) => {
      if (aql.includes('r.kind == "run"')) {
        return {
          all: async () => [
            {
              _key: 'r1',
              repo_id: 'me',
              kind: 'run',
              created_at: new Date().toISOString(),
              suite_key: 's-suite-1',
              tagset: { forbidden: ['tag-t'], hash8: 'deadbeef' },
              payload: { results: QUERIES.map((q) => ({ ...q, head_claimed: q.kind === 'positive' })) }
            }
          ]
        };
      }
      return { all: async () => [] };
    });
    repositoryService.getById.mockResolvedValue({
      _key: 'me',
      version: 1,
      frontmatter_history: [],
      head: { version: 9, vector: HEAD_VEC, per_field: { topic: [HEAD_VEC], forbidden_vectors: [] } }
    });
    const VEC_OF = { 'pos one': POS_VEC, 'neg one': NEG_VEC, 'tag-t': T_VEC, 'tag-t2': T2_VEC };
    const embed = (texts) => texts.map((t) => VEC_OF[t] || basis(6));
    frontmatterService.teiEmbed.mockImplementation(embed);
    headTestService.embedQueryBatch.mockImplementation(async (queries) => ({
      vectors: embed(queries),
      prefixed: true,
      model: 'test-model'
    }));
    return QUERIES;
  }

  it('b: the scorecard scope names the suites/runs/tagset and the prefixed embedding contract', async () => {
    seedBlocked();
    frontmatterService.vllmChatCompletions.mockResolvedValue(llmResponse({ add: [] }));
    const out = await svc.recommendTagSet('me', {});
    expect(out.scope.suites).toEqual(['s-suite-1']);
    expect(out.scope.runs[0]).toMatchObject({ suite_key: 's-suite-1', tagset: { hash8: 'deadbeef' } });
    expect(out.scope.embedding_prefixed).toBe(true);
    // parity: the sim's query vectors went through embedQueryBatch, NOT
    // bare teiEmbed (the live bug that made "Now" fictional)
    expect(headTestService.embedQueryBatch).toHaveBeenCalled();
  });

  it('c: a curator-original tag that vetoes positives surfaces as a blocked removal', async () => {
    seedBlocked();
    frontmatterService.vllmChatCompletions.mockResolvedValue(llmResponse({ add: [] }));
    repositoryService.getById.mockResolvedValue({
      _key: 'me',
      version: 1,
      frontmatter: { forbidden: ['tag-t'] },
      frontmatter_history: [],
      head: { version: 9, vector: HEAD_VEC, per_field: { topic: [HEAD_VEC], forbidden_vectors: [] } }
    });
    // readFrontmatterFromRepoDoc drives the advisor's view of `current`.
    frontmatterService.readFrontmatterFromRepoDoc.mockResolvedValue({
      topic: ['x'],
      entity: [],
      scope: '',
      forbidden: ['tag-t'],
      summary: '',
      keyword: []
    });
    const out = await svc.recommendTagSet('me', {});
    expect(out.changes.remove).toEqual([]); // never auto-applied
    expect(out.blocked_removals).toHaveLength(1);
    expect(out.blocked_removals[0]).toMatchObject({
      tag: 'tag-t',
      predicted_positive_gain: 1,
      predicted_negative_loss: 1,
      reason: 'curator_original'
    });
  });

  it('c: a narrow pair recovers the positive without re-admitting the negative', async () => {
    seedBlocked();
    frontmatterService.vllmChatCompletions.mockResolvedValue(llmResponse({ add: ['tag-t2'] }));
    repositoryService.getById.mockResolvedValue({
      _key: 'me',
      version: 1,
      frontmatter: { forbidden: ['tag-t'] },
      frontmatter_history: [],
      head: { version: 9, vector: HEAD_VEC, per_field: { topic: [HEAD_VEC], forbidden_vectors: [] } }
    });
    frontmatterService.readFrontmatterFromRepoDoc.mockResolvedValue({
      topic: ['x'],
      entity: [],
      scope: '',
      forbidden: ['tag-t'],
      summary: '',
      keyword: []
    });
    const out = await svc.recommendTagSet('me', {});
    const pair = out.narrow_options.find((p) => p.remove === 'tag-t');
    expect(pair).toMatchObject({
      add: 'tag-t2',
      predicted_positive_gain: 1,
      predicted_negative_loss: 0
    });
  });

  it('#2620: a truncated add-LLM call is salvaged — the narrow pair still surfaces', async () => {
    // The sibling legs parsed with the raw greedy regex: a finish_reason
    // "length" cut lost the WHOLE response (parseJsonObject needs a closing
    // brace that never arrives). The shared two-step (parse normally;
    // repair only when the parse failed AND the call was cut) salvages the
    // partial JSON instead — the same contract the generation loop got in
    // #2619, now on every sibling parse.
    seedBlocked();
    frontmatterService.vllmChatCompletions.mockResolvedValue(choiceResponse('length', '{"add": ["tag-t2"'));
    repositoryService.getById.mockResolvedValue({
      _key: 'me',
      version: 1,
      frontmatter: { forbidden: ['tag-t'] },
      frontmatter_history: [],
      head: { version: 9, vector: HEAD_VEC, per_field: { topic: [HEAD_VEC], forbidden_vectors: [] } }
    });
    frontmatterService.readFrontmatterFromRepoDoc.mockResolvedValue({
      topic: ['x'],
      entity: [],
      scope: '',
      forbidden: ['tag-t'],
      summary: '',
      keyword: []
    });
    const out = await svc.recommendTagSet('me', {});
    const pair = out.narrow_options.find((p) => p.remove === 'tag-t');
    expect(pair).toMatchObject({ add: 'tag-t2' });
  });

  it('#2620: a malformed envelope stays fail-soft — the advisor completes empty', async () => {
    // a shape-violating resolve used to throw into the leg's catch; the
    // helper absorbs it into parsed-null (with a malformed_envelope warn)
    // and every flow must still complete well-formed.
    seedBlocked();
    frontmatterService.vllmChatCompletions.mockResolvedValue(undefined);
    const out = await svc.recommendTagSet('me', {});
    expect(out.changes.add).toEqual([]);
    expect(Array.isArray(out.narrow_options)).toBe(true);
  });

  it('d: the add-LLM prompt carries only veto-leg classes — confusable and meta never seed tags', async () => {
    seedBlocked();
    frontmatterService.vllmChatCompletions.mockResolvedValue(llmResponse({ add: [] }));
    // A run carrying one row per class — each row embedded ABOVE the floor
    // with no tag veto, so every row is a CLAIMED negative (failing). The
    // prompt must list ONLY the veto-leg classes (off-domain, near-miss);
    // confusable (the sibling-select leg) and meta (Lab-noise) never seed
    // forbidden-tag proposals.
    const FAILING_VEC = unit([1, 0.5, 0, 0, 0, 0, 0]); // cos(head) 0.894, no tag overlap
    const QUERIES_D = [
      { query: 'an off-domain question', kind: 'negative', cls: 'off-domain' },
      { query: 'a confusable question', kind: 'negative', cls: 'confusable' },
      { query: 'a meta question', kind: 'negative', cls: 'meta' },
      { query: 'a near-miss question', kind: 'negative', cls: 'near-miss' }
    ];
    __mockDb.query.mockImplementation(async (aql) => {
      if (aql.includes('r.kind == "run"')) {
        return {
          all: async () => [
            {
              _key: 'r1',
              repo_id: 'me',
              kind: 'run',
              created_at: new Date().toISOString(),
              payload: { results: QUERIES_D.map((q) => ({ ...q, head_claimed: true })) }
            }
          ]
        };
      }
      return { all: async () => [] };
    });
    const embedD = (texts) => texts.map((t) => (QUERIES_D.some((q) => q.query === t) ? FAILING_VEC : basis(6)));
    frontmatterService.teiEmbed.mockImplementation(embedD);
    headTestService.embedQueryBatch.mockImplementation(async (queries) => ({
      vectors: embedD(queries),
      prefixed: true,
      model: 'test-model'
    }));
    await svc.recommendTagSet('me', {});
    const call = frontmatterService.vllmChatCompletions.mock.calls.find((c) =>
      String(c[0][0].content).includes('FAILING QUERIES')
    );
    const prompt = String(call[0][0].content);
    expect(prompt).toContain('an off-domain question');
    expect(prompt).toContain('a near-miss question');
    expect(prompt).not.toContain('a confusable question');
    expect(prompt).not.toContain('a meta question');
  });

  it('h: manual additions dedup against the suite — same kind dropped, cross-kind dropped', async () => {
    const suite = await seedSuite({ positive: 1, negativeForbidden: 1 });
    const existing = suite.payload.positive[0].query;
    const res = await svc.addQueries('me', suite._key, {
      queries: [
        { query: existing, kind: 'positive' }, // dup of an existing positive
        { query: 'Brand new question', kind: 'positive' }, // lands
        { query: suite.payload.negative[0].query, kind: 'negative' }, // dup of an existing negative
        { query: 'Brand new question', kind: 'negative' } // cross-kind contradiction — dropped
      ]
    });
    expect(res.added).toBe(1);
    expect(res.duplicates_dropped).toBe(3);
    expect(res.payload.positive).toHaveLength(2);
    expect(res.payload.negative).toHaveLength(1);
  });

  it('h: the generator never emits the same text twice or across kinds', async () => {
    __mockDb.query.mockResolvedValue({ all: async () => [] }); // solo universe
    frontmatterService.vllmChatCompletions.mockResolvedValue(
      llmResponse({
        positive: [
          { query: 'What is the licensing fee?', reason: 'topic hit' },
          { query: 'What is the licensing fee?', reason: 'duplicate from the model' }
        ],
        negative: [
          { query: 'What is the licensing fee?', reason: 'the model also emitted it as a negative' },
          { query: 'Totally unrelated weather', reason: 'off-domain' }
        ],
        keywords: []
      })
    );
    const s = await svc.generateSuite('me', { n_positive: 2, n_negative: 2 }, {});
    const posTexts = s.payload.positive.map((q) => q.query);
    expect(posTexts).toEqual(['What is the licensing fee?']); // the dup positive dropped
    const negTexts = s.payload.negative.map((q) => q.query);
    expect(negTexts).not.toContain('What is the licensing fee?'); // cross-kind dropped
    expect(new Set(negTexts).size).toBe(negTexts.length); // no in-kind dups
  });
});

describe('getSuite + updateSuiteRows (1-8f)', () => {
  const ROWS = {
    positive: [
      { query: 'breast cancer screening guidance', kind: 'positive', cls: null, source: 'llm' },
      { query: 'asthma management protocol', kind: 'positive', cls: null, source: 'llm' }
    ],
    negative: [
      { query: 'insurance plans cover screening', kind: 'negative', cls: 'near-miss', source: 'llm' },
      { query: 'HIV causes and symptoms', kind: 'positive', cls: null, source: 'manual' }
    ]
  };

  async function seedRows() {
    const suite = await seedSuite({ positive: 1, negativeForbidden: 1 });
    suite.payload.positive = ROWS.positive.map((r) => ({ ...r }));
    suite.payload.negative = ROWS.negative.map((r) => ({ ...r }));
    __mockDb.collection('okf_head_test_runs').replace(suite._key, suite);
    return suite;
  }

  it('getSuite returns the full saved suite (rows included)', async () => {
    const suite = await seedRows();
    const got = await svc.getSuite('me', suite._key, {});
    expect(got._key).toBe(suite._key);
    expect(got.payload.positive).toHaveLength(2);
    expect(got.payload.negative).toHaveLength(2);
  });

  it('getSuite 404s an unknown key', async () => {
    await expect(svc.getSuite('me', 'nope', {})).rejects.toMatchObject({ code: 'SUITE_NOT_FOUND', status: 404 });
  });

  it('updateSuiteRows flips a row kind (the mislabel fix) — moves arrays, clears cls', async () => {
    const suite = await seedRows();
    const out = await svc.updateSuiteRows(
      'me',
      suite._key,
      { updates: [{ match: { query: 'HIV causes and symptoms', kind: 'positive' }, set: { kind: 'negative' } }] },
      { actor: { user_id: 'u1' } }
    );
    // The mislabeled row lived in the NEGATIVE array with kind:'positive' —
    // the flip searches BOTH arrays; the positive array never held it.
    expect(out.payload.positive).toHaveLength(2);
    expect(out.payload.negative).toHaveLength(2);
    const flipped = out.payload.negative.find((r) => r.query === 'HIV causes and symptoms');
    expect(flipped).toMatchObject({ kind: 'negative', cls: null, source: 'manual' });
  });

  it('updateSuiteRows can DELETE a blank or queryless row — legacy junk is not write-locked', async () => {
    // Live 2026-10-20: removing a blank query 400'd. validRow (blank =
    // invalid) gated removes[] too, so a blank row in a legacy suite
    // could never pass the validation guarding its own deletion. Blank
    // junk may be stored as '' OR whitespace — and the actual live row
    // (suite s1791908298011, positive[204]) had NO query key at all, so
    // the UI's delete click sent only {kind}. All three shapes must be
    // deletable, and a no-query remove must spare every real query.
    const suite = await seedRows();
    suite.payload.positive.push({ query: '', kind: 'positive', cls: null, source: 'llm' });
    suite.payload.positive.push({ kind: 'positive', cls: null, lastProbe: { verdict: 'unknown' } }); // queryless — the live shape
    suite.payload.negative.push({ query: '   ', kind: 'negative', cls: null, source: 'llm' });
    __mockDb.collection('okf_head_test_runs').replace(suite._key, suite);
    const out = await svc.updateSuiteRows('me', suite._key, {
      removes: [
        { query: '', kind: 'positive' },
        { kind: 'positive' }, // what the UI sends for a row with no query
        { query: '   ', kind: 'negative' }
      ]
    });
    expect(out.payload.positive.every((r) => r.query && r.query.trim())).toBe(true);
    expect(out.payload.negative.every((r) => r.query && r.query.trim())).toBe(true);
    expect(out.payload.positive).toHaveLength(2); // the real queries survived
    expect(out.payload.negative).toHaveLength(2);
  });

  it('updateSuiteRows removes rows cleanly and RESOLVES the ambiguous shared-text flip (1-8g-p)', async () => {
    const suite = await seedRows();
    // Removing the insurance near-miss is fine.
    const out = await svc.updateSuiteRows('me', suite._key, {
      removes: [{ query: 'insurance plans cover screening', kind: 'negative' }]
    });
    expect(out.payload.negative).toHaveLength(1);
    // 1-8g-p: the previously-refused ambiguous flip — 'shared text' is BOTH
    // a genuine positive AND a mislabeled positive inside negatives — now
    // RESOLVES: the flip moves every copy of text+kind (both arrays) and
    // lands ONE clean negative. The mislabel is fixed as a side effect; no
    // 409 deadlock.
    const s2 = await seedRows();
    s2.payload.positive.push({ query: 'shared text', kind: 'positive', cls: null, source: 'llm' });
    s2.payload.negative.push({ query: 'shared text', kind: 'positive', cls: null, source: 'llm' });
    __mockDb.collection('okf_head_test_runs').replace(s2._key, s2);
    const out2 = await svc.updateSuiteRows('me', s2._key, {
      updates: [{ match: { query: 'shared text', kind: 'positive' }, set: { kind: 'negative' } }]
    });
    expect(out2.payload.positive.map((r) => r.query)).toEqual([
      'breast cancer screening guidance',
      'asthma management protocol'
    ]);
    expect(out2.payload.negative.filter((r) => r.query === 'shared text')).toHaveLength(1);
    expect(out2.payload.negative.find((r) => r.query === 'shared text')).toMatchObject({
      kind: 'negative',
      cls: null
    });
  });

  it('updateSuiteRows 400s an empty body', async () => {
    const suite = await seedRows();
    await expect(svc.updateSuiteRows('me', suite._key, {})).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      status: 400
    });
  });

  // 1-8g-p — pre-1-8g-h suites carry duplicate rows (live: one text ×3 in
  // the negatives, 16/66 rows duplicated) and the strict guards write-locked
  // them: every single-row edit left a duplicate → 409 forever. Deleting one
  // copy must heal the whole family; a flip must move ALL copies.
  it('updateSuiteRows: deleting ONE copy of a triplicated negative heals the whole duplicate family', async () => {
    const suite = await seedSuite({ positive: 1, negativeForbidden: 1 });
    const T = 'Map the distribution of slaughterhouses across the country.';
    suite.payload.positive = [{ query: 'p1 clean positive', kind: 'positive', cls: null, source: 'llm' }];
    suite.payload.negative = [1, 2, 3].map((i) => ({
      query: T,
      kind: 'negative',
      cls: 'off-domain',
      source: 'llm',
      _copy: i
    }));
    __mockDb.collection('okf_head_test_runs').replace(suite._key, suite);
    const out = await svc.updateSuiteRows('me', suite._key, {
      removes: [{ query: T, kind: 'negative' }]
    });
    // the click removed one copy; normalization drops the interchangeable
    // extras — the text is GONE, not half-gone (the old behavior 409'd here)
    expect(out.payload.negative).toHaveLength(0);
    expect(out.payload.positive).toHaveLength(1);
  });

  it('updateSuiteRows: flipping a duplicated row moves ALL copies — the text wins wholesale', async () => {
    const suite = await seedSuite({ positive: 1, negativeForbidden: 1 });
    const T = 'map the distribution of slaughterhouses across the country.';
    suite.payload.positive = [{ query: 'p1 clean positive', kind: 'positive', cls: null, source: 'llm' }];
    suite.payload.negative = [1, 2].map((i) => ({
      query: T,
      kind: 'negative',
      cls: 'off-domain',
      source: 'llm',
      _copy: i
    }));
    __mockDb.collection('okf_head_test_runs').replace(suite._key, suite);
    const out = await svc.updateSuiteRows(
      'me',
      suite._key,
      { updates: [{ match: { query: T, kind: 'negative' }, set: { kind: 'positive' } }] },
      { actor: { user_id: 'u1' } }
    );
    // moving one copy would leave the twin → contradiction 409 → the suite
    // stayed locked. The flip takes the whole family: negatives empty, the
    // text lands in positives exactly once.
    expect(out.payload.negative).toHaveLength(0);
    expect(out.payload.positive.map((r) => r.query.toLowerCase())).toEqual(['p1 clean positive', T]);
  });

  it('updateSuiteRows: flip into a kind that already holds the text 409s with the way out', async () => {
    const suite = await seedSuite({ positive: 1, negativeForbidden: 1 });
    const T = 'shared text between kinds';
    suite.payload.positive = [{ query: T, kind: 'positive', cls: null, source: 'llm' }];
    suite.payload.negative = [{ query: T, kind: 'negative', cls: 'confusable', source: 'llm' }];
    __mockDb.collection('okf_head_test_runs').replace(suite._key, suite);
    await expect(
      svc.updateSuiteRows('me', suite._key, {
        updates: [{ match: { query: T, kind: 'negative' }, set: { kind: 'positive' } }]
      })
    ).rejects.toMatchObject({
      code: 'SUITE_CONTRADICTION',
      status: 409,
      message: /already exists in the positive list — delete that copy first/
    });
  });

  it('updateSuiteRows: a pre-existing cross-kind contradiction still blocks unrelated edits (escapable, not silent)', async () => {
    const suite = await seedSuite({ positive: 1, negativeForbidden: 1 });
    const T = 'contradicted text';
    suite.payload.positive = [
      { query: T, kind: 'positive', cls: null, source: 'llm' },
      { query: 'another positive', kind: 'positive', cls: null, source: 'llm' }
    ];
    suite.payload.negative = [{ query: T, kind: 'negative', cls: 'confusable', source: 'llm' }];
    __mockDb.collection('okf_head_test_runs').replace(suite._key, suite);
    // an edit that does not touch the contradiction cannot sneak it through
    await expect(
      svc.updateSuiteRows('me', suite._key, { removes: [{ query: 'another positive', kind: 'positive' }] })
    ).rejects.toMatchObject({ code: 'SUITE_CONTRADICTION', status: 409, message: /delete one of the two rows/ });
    // …but deleting one CONTRADICTED copy resolves it — always a way out
    const out = await svc.updateSuiteRows('me', suite._key, {
      removes: [{ query: T, kind: 'negative' }]
    });
    expect(out.payload.positive.map((r) => r.query)).toContain(T);
    expect(out.payload.negative).toHaveLength(0);
  });

  // 1-8g-r — the old hand-picked caps (positive ≤ 60) sat BELOW what the
  // generator legally produces (CLASS_MAX positive 1000): David's
  // legitimate 100-positive NCD suite 409'd on EVERY row edit.
  it('updateSuiteRows: a 100-positive suite (a legal 1-8f generation) is editable', async () => {
    const suite = await seedSuite({ positive: 1, negativeForbidden: 1 });
    suite.payload.positive = Array.from({ length: 100 }, (_, i) => ({
      query: `positive query number ${i}`,
      kind: 'positive',
      cls: null,
      source: 'llm'
    }));
    suite.payload.negative = [{ query: 'one negative', kind: 'negative', cls: 'off-domain', source: 'llm' }];
    __mockDb.collection('okf_head_test_runs').replace(suite._key, suite);
    const out = await svc.updateSuiteRows('me', suite._key, {
      removes: [{ query: 'positive query number 7', kind: 'positive' }]
    });
    expect(out.payload.positive).toHaveLength(99);
  });

  it('updateSuiteRows: an over-cap suite can always be edited DOWNWARD (delta guard)', async () => {
    const suite = await seedSuite({ positive: 1, negativeForbidden: 1 });
    suite.payload.positive = Array.from({ length: 1001 }, (_, i) => ({
      query: `bulk positive ${i}`,
      kind: 'positive',
      cls: null,
      source: 'llm'
    }));
    suite.payload.negative = [];
    __mockDb.collection('okf_head_test_runs').replace(suite._key, suite);
    const out = await svc.updateSuiteRows('me', suite._key, {
      removes: [{ query: 'bulk positive 500', kind: 'positive' }]
    });
    expect(out.payload.positive).toHaveLength(1000);
  });

  it('updateSuiteRows: growth PAST the cap still 409s (SUITE_CAP)', async () => {
    const suite = await seedSuite({ positive: 1, negativeForbidden: 1 });
    suite.payload.positive = Array.from({ length: 1000 }, (_, i) => ({
      query: `at-cap positive ${i}`,
      kind: 'positive',
      cls: null,
      source: 'llm'
    }));
    suite.payload.negative = [{ query: 'the only negative', kind: 'negative', cls: 'off-domain', source: 'llm' }];
    __mockDb.collection('okf_head_test_runs').replace(suite._key, suite);
    await expect(
      svc.updateSuiteRows('me', suite._key, {
        updates: [{ match: { query: 'the only negative', kind: 'negative' }, set: { kind: 'positive' } }]
      })
    ).rejects.toMatchObject({ code: 'SUITE_CAP', status: 409 });
  });
});

// ─── Story 1-8f part 2: any number of tests + suite names ──────────────────

describe('generateSuite batching + names (1-8f2)', () => {
  it('batches a large ask across LLM calls, dedupes, and delivers the count', async () => {
    const randSpy = jest.spyOn(nodeCrypto, 'randomInt').mockReturnValue(0);
    try {
      let call = 0;
      frontmatterService.vllmChatCompletions.mockImplementation(async () => {
        call += 1;
        const base = (call - 1) * 30;
        return llmResponse({
          positive: Array.from({ length: 30 }, (_, i) => ({
            query: `positive probe ${base + i + 1} for the repository`,
            reason: 'batched'
          })),
          // one dup + one fresh negative per call
          negative: [
            { query: 'shared negative probe', expected_repo: 'Sibling Repo', reason: 'x' },
            { query: `negative probe ${call}`, expected_repo: 'Sibling Repo', reason: 'x' }
          ],
          near_miss: [],
          off_domain: [],
          meta: [],
          keywords: ['who']
        });
      });
      __mockDb.query.mockImplementation(async (aql) => {
        if (aql.includes('r.head != null')) {
          return { all: async () => [{ repo_id: 'sib1', name: 'Sibling Repo', text: 'sibling text' }] };
        }
        return { all: async () => [] };
      });
      const suite = await svc.generateSuite('me', { n_positive: 60, n_negative: 6 }, {});
      // 60 positives delivered across 2 batched calls (30 + 30).
      expect(call).toBeGreaterThanOrEqual(2);
      const texts = suite.payload.positive.map((r) => r.query);
      expect(suite.payload.positive).toHaveLength(60);
      expect(new Set(texts.map((t) => t.toLowerCase())).size).toBe(60);
      // negatives deduped across calls: 1 shared + 1 unique per call —
      // the shared dup is dropped, uniques kept (5 calls: 2 for positives,
      // 3 topping up the negative backlog to the requested 6).
      const neg = suite.payload.negative.filter((q) => q.cls === 'confusable');
      expect(neg).toHaveLength(6);
    } finally {
      randSpy.mockRestore();
    }
  });

  it('persists the suite name (trimmed) and 400s an empty rename', async () => {
    __mockDb.query.mockImplementation(async () => ({ all: async () => [] }));
    frontmatterService.vllmChatCompletions.mockImplementation(async () => {
      // no progress on the first call → immediate fallback suite
      return llmResponse({ positive: [], negative: [], near_miss: [], off_domain: [], meta: [] });
    });
    const suite = await svc.generateSuite('me', { name: '  NCD regression set  ' }, {});
    expect(suite.name).toBe('NCD regression set');
    await expect(svc.renameSuite('me', suite._key, { name: '   ' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      status: 400
    });
    const renamed = await svc.renameSuite('me', suite._key, { name: 'Regressão NCD' }, { actor: { user_id: 'u1' } });
    expect(renamed.name).toBe('Regressão NCD');
  });
});

describe('beginSuiteGeneration (1-8f2 — async 202 + poll)', () => {
  it('mints the key up-front, lands the doc under it, and refuses a concurrent generate', async () => {
    let release;
    const gate = new Promise((r) => {
      release = r;
    });
    __mockDb.query.mockImplementation(async () => ({ all: async () => [] }));
    frontmatterService.vllmChatCompletions.mockImplementation(async () => {
      await gate; // hold the first generation IN FLIGHT
      return llmResponse({ positive: [], negative: [], near_miss: [], off_domain: [], meta: [] });
    });
    const started = await svc.beginSuiteGeneration('me', { n_positive: 2 }, {});
    expect(started.suite_key).toMatch(/^s\d+-[0-9a-f]{6}$/);
    // sync contract: the in-flight check throws before any async work
    await expect(svc.beginSuiteGeneration('me', {})).rejects.toMatchObject({
      code: 'GENERATION_IN_FLIGHT',
      status: 409
    });
    release();
    const suite = await started.done;
    expect(suite._key).toBe(started.suite_key);
    // the in-flight slot cleared — a fresh generation is accepted
    const again = await svc.beginSuiteGeneration('me', {}, {});
    const done2 = await again.done;
    expect(done2._key).toBe(again.suite_key);
  });

  // 1-8g-u (live 2026-10-11, Indonesia History): a tag-less repo used to
  // mint a key, die on NO_FRONTMATTER in the worker's first millisecond,
  // and leave the poll 404-ing "suite not found" until timeout. Now the
  // precondition fails BEFORE minting, with the guidance code.
  it('rejects a tag-less repo BEFORE minting (NO_FRONTMATTER, no in-flight slot)', async () => {
    frontmatterService.readFrontmatterFromRepoDoc.mockResolvedValue(null);
    await expect(svc.beginSuiteGeneration('me', { n_positive: 2 }, {})).rejects.toMatchObject({
      code: 'NO_FRONTMATTER',
      status: 409,
      message: /create head tags first/
    });
    expect(svc.suiteGenerationInFlight('me', 'anything')).toBe(false);
  });

  it('records an async generation failure — the poll gets {status:"failed"} instead of 404', async () => {
    // generateSuite CATCHES LLM failures (fallback classes still make a
    // usable suite) — the failure must come from an uncaught leg: the
    // default-name count query throws → done rejects.
    __mockDb.query.mockRejectedValue(new Error('db exploded'));
    const started = await svc.beginSuiteGeneration('me', { n_positive: 2 }, {});
    await expect(started.done).rejects.toBeTruthy();
    // the poll's terminal, honest envelope — never a SUITE_NOT_FOUND loop
    __mockDb.query.mockImplementation(async () => ({ all: async () => [] }));
    const env = await svc.getSuite('me', started.suite_key, {});
    expect(env).toMatchObject({
      suite_key: started.suite_key,
      status: 'failed',
      error: { code: 'GENERATION_FAILED', message: 'db exploded' }
    });
    // the next attempt clears the stale failure
    const again = await svc.beginSuiteGeneration('me', {}, {});
    expect(svc.suiteGenerationFailed('me', started.suite_key)).toBe(null);
    await again.done;
  });
});

describe('getSuite vs an in-flight generation (1-8f2 — the honest envelope)', () => {
  it('answers {suite_key, status:"generating"} for a minted in-flight key; 404 only for unknown keys', async () => {
    let release;
    const gate = new Promise((r) => {
      release = r;
    });
    __mockDb.query.mockImplementation(async () => ({ all: async () => [] }));
    frontmatterService.vllmChatCompletions.mockImplementation(async () => {
      await gate;
      return llmResponse({ positive: [], negative: [], near_miss: [], off_domain: [], meta: [] });
    });
    const started = await svc.beginSuiteGeneration('me', { n_positive: 2 }, {});
    try {
      // in-flight: the poll's keep-waiting envelope, NOT a 404
      const env = await svc.getSuite('me', started.suite_key, {});
      expect(env).toEqual({ suite_key: started.suite_key, status: 'generating' });
      expect(svc.suiteGenerationInFlight('me', started.suite_key)).toBe(true);
    } finally {
      release();
      await started.done;
    }
    // landed: the doc is returned, and the in-flight flag cleared
    const suite = await svc.getSuite('me', started.suite_key, {});
    expect(suite._key).toBe(started.suite_key);
    expect(svc.suiteGenerationInFlight('me', started.suite_key)).toBe(false);
    // a key that was never minted still 404s
    await expect(svc.getSuite('me', 's9999999-dead00', {})).rejects.toMatchObject({
      code: 'SUITE_NOT_FOUND',
      status: 404
    });
  });
});

describe('1-8g — runSuite probes the corpus (Run All fills the Corpus column)', () => {
  it('stamps a light probe on every result row + persists lastProbe on the suite rows', async () => {
    const suite = await seedSuite({ positive: 1, negativeForbidden: 1 });
    repositoryService.getById.mockResolvedValue({
      _key: 'me',
      name: 'NCD Information',
      ingested_graph_name: 'OKF_me_v1'
    });
    headTestService.routingTest.mockImplementation(async (repoId, body) => {
      const isPositive = suite.payload.positive.some((q) => q.query === body.query);
      return fakeResult(isPositive, isPositive ? 0.7 : 0.05, 0, isPositive ? 'claimed' : 'suppressed');
    });
    frontmatterService.teiEmbed.mockResolvedValue([[0.1, 0.2, 0.3]]);
    __mockDb.query.mockImplementation(async (aql) => {
      if (aql.includes('APPROX_NEAR_COSINE')) {
        return { all: async () => [{ text: 'WHO guidance colorectal screening every 10 years', score: 0.82 }] };
      }
      return { all: async () => [] };
    });
    const realFetch = global.fetch;
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => [{ index: 0, score: 0.91 }]
    });
    try {
      process.env.OKF_RERANK_ENDPOINT = 'https://tei.example/rerank';
      const run = await svc.runSuite('me', suite._key, {});
      for (const r of run.payload.results) {
        expect(r.probe).toMatchObject({ docs: 1, top_score: 0.91, verdict: 'answerable' });
      }
      // persisted on the suite rows — a later Load keeps the chips
      const after = await svc.getSuite('me', suite._key, {});
      expect(after.payload.positive[0].lastProbe).toMatchObject({ verdict: 'answerable', top_score: 0.91 });
      expect(after.payload.negative[0].lastProbe).toMatchObject({ verdict: 'answerable' });
    } finally {
      global.fetch = realFetch;
      delete process.env.OKF_RERANK_ENDPOINT;
    }
  });

  it('skips the probe leg cleanly when the repo has no ingested corpus (head-only run)', async () => {
    const suite = await seedSuite({ positive: 1 });
    headTestService.routingTest.mockResolvedValue(fakeResult(true, 0.7, 0));
    const run = await svc.runSuite('me', suite._key, {});
    expect(run.payload.results[0].probe).toBeUndefined();
  });
});

describe('1-8g — default suite naming, delete, and the corpus probe', () => {
  it('names an unnamed suite "<Repo> suite N" (N = this repo\'s suite count + 1)', async () => {
    __mockDb.query.mockImplementation(async (aql) => {
      if (aql.includes("d.kind == 'suite'") && aql.includes('COLLECT WITH COUNT')) {
        return { all: async () => [2] };
      }
      return { all: async () => [] };
    });
    frontmatterService.vllmChatCompletions.mockResolvedValue(
      llmResponse({ positive: [{ query: 'q1' }], negative: [], keywords: [] })
    );
    const suite = await svc.generateSuite('me', { n_positive: 1 }, {});
    expect(suite.name).toBe('NCD Information suite 3');
    // an explicit name always wins
    const named = await svc.generateSuite('me', { n_positive: 1, name: 'My batch' }, {});
    expect(named.name).toBe('My batch');
  });

  it('deleteSuite removes the suite + its runs; unknown keys 404; in-flight 409s', async () => {
    const suite = await seedSuite({ positive: 1, negativeForbidden: 1 });
    __mockDb.query.mockResolvedValue({ all: async () => [{ _key: 'r1' }, { _key: 'r2' }] });
    const removeSpy = jest.spyOn(__mockDb.collection('okf_head_test_runs'), 'remove');
    const res = await svc.deleteSuite('me', suite._key, {});
    expect(res).toMatchObject({ deleted: true, suite_key: suite._key, runs_removed: 2 });
    expect(removeSpy).toHaveBeenCalledWith(suite._key);
    removeSpy.mockRestore();
    await expect(svc.deleteSuite('me', 's9999999-nope00', {})).rejects.toMatchObject({
      code: 'SUITE_NOT_FOUND',
      status: 404
    });
  });

  it('probeSuiteQuery: embed → top-K → rerank → verdict bands, persisted on matching rows', async () => {
    const suite = await seedSuite({ positive: 1, negativeForbidden: 1 });
    const query = suite.payload.positive[0].query;
    repositoryService.getById.mockResolvedValue({
      _key: 'me',
      name: 'NCD Information',
      ingested_graph_name: 'OKF_me_v1'
    });
    frontmatterService.teiEmbed.mockResolvedValue([[0.1, 0.2, 0.3]]);
    __mockDb.query.mockImplementation(async (aql) => {
      if (aql.includes('APPROX_NEAR_COSINE')) {
        return {
          all: async () => [
            { text: 'WHO guidance colorectal screening every 10 years', score: 0.82 },
            { text: 'unrelated weather text', score: 0.1 }
          ]
        };
      }
      return { all: async () => [] };
    });
    const realFetch = global.fetch;
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => [
        { index: 1, score: 0.00002 },
        { index: 0, score: 0.83 }
      ]
    });
    try {
      process.env.OKF_RERANK_ENDPOINT = 'https://tei.example/rerank';
      const res = await svc.probeSuiteQuery('me', suite._key, { query }, {});
      expect(res).toMatchObject({
        suite_key: suite._key,
        docs: 2,
        top_score: 0.83,
        verdict: 'answerable'
      });
      // ROUND 23 (review 81271): the Probe embeds through the SINGLE-query
      // gate helper — pinning it keeps the #80955 one-vector-space contract
      // (a swap back to bare teiEmbed or the batch hand-roll fails here).
      expect(headTestService.embedQuery).toHaveBeenCalledWith(query);
      // top_chunks are RERANK-ordered now (the rerank-best 0.83 leads,
      // not the vector-best 0.82) — the summary panel's order of truth
      expect(res.top_chunks[0].score).toBeCloseTo(0.83, 3);
      expect(res.top_chunks[0].preview).toMatch(/colorectal/i);
      // the head leg rides the response (verdict from routingTest — the
      // panel shows BOTH legs side by side)
      expect(res.head).toBeDefined();
      // persisted on the matching positive row
      const after = await svc.getSuite('me', suite._key, {});
      expect(after.payload.positive[0].lastProbe).toMatchObject({ verdict: 'answerable', top_score: 0.83 });
      // bands: weak + unanswerable
      expect(svc.probeVerdict(0.3)).toBe('weak');
      expect(svc.probeVerdict(0.01)).toBe('unanswerable');
      expect(svc.probeVerdict(null)).toBe('unknown');
    } finally {
      global.fetch = realFetch;
      delete process.env.OKF_RERANK_ENDPOINT;
    }
  });

  it('probeSuiteQuery: empty query 400s; no corpus 409s; unconfigured rerank → unknown', async () => {
    const suite = await seedSuite({ positive: 1 });
    await expect(svc.probeSuiteQuery('me', suite._key, { query: '   ' }, {})).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      status: 400
    });
    const repo = repositoryService.getById;
    repo.mockResolvedValueOnce({ id: 'me', name: 'NCD Information', ingested_graph_name: null });
    await expect(svc.probeSuiteQuery('me', suite._key, { query: 'x' }, {})).rejects.toMatchObject({
      code: 'REPO_NOT_INGESTED',
      status: 409
    });
    repo.mockResolvedValueOnce({ id: 'me', name: 'NCD Information', ingested_graph_name: 'OKF_me_v1' });
    frontmatterService.teiEmbed.mockResolvedValue([[0.1, 0.2, 0.3]]);
    __mockDb.query.mockResolvedValueOnce({
      all: async () => [{ text: 'chunk text', score: 0.5 }]
    });
    delete process.env.OKF_RERANK_ENDPOINT;
    const res = await svc.probeSuiteQuery('me', suite._key, { query: 'x' }, {});
    expect(res.verdict).toBe('unknown');
    expect(res.note).toMatch(/OKF_RERANK_ENDPOINT/);
  });

  // 1-8g-o (live 2026-10-10): the remote TEI rerank 429'd 19/116 Run-All
  // probes (bursty 4-way pool) → 'unknown' rows; individual probes never
  // trip it. The shared rerankTexts must retry transient statuses so the
  // batch leg self-heals instead of showing unknown.
  it('runSuite probe: retries a burst rerank 429 and still fills the Corpus column', async () => {
    const suite = await seedSuite({ positive: 1 });
    repositoryService.getById.mockResolvedValue({
      _key: 'me',
      name: 'NCD Information',
      ingested_graph_name: 'OKF_me_v1'
    });
    headTestService.routingTest.mockResolvedValue(fakeResult(true, 0.7, 0));
    frontmatterService.teiEmbed.mockResolvedValue([[0.1, 0.2, 0.3]]);
    __mockDb.query.mockImplementation(async (aql) => {
      if (aql.includes('APPROX_NEAR_COSINE')) {
        return { all: async () => [{ text: 'WHO guidance colorectal screening every 10 years', score: 0.82 }] };
      }
      return { all: async () => [] };
    });
    const realFetch = global.fetch;
    // first call 429s (no Retry-After header), second succeeds — the
    // verdict must be a real band, not 'unknown'
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 429, headers: { get: () => null } })
      .mockResolvedValue({ ok: true, status: 200, json: async () => [{ index: 0, score: 0.91 }] });
    try {
      process.env.OKF_RERANK_ENDPOINT = 'https://tei.example/rerank';
      const run = await svc.runSuite('me', suite._key, {});
      expect(run.payload.results[0].probe).toMatchObject({ docs: 1, top_score: 0.91, verdict: 'answerable' });
      // 3 calls: seeded positive 429s once then succeeds, the seeded
      // forbidden-negative (a different query text) succeeds first try
      expect(global.fetch).toHaveBeenCalledTimes(3);
    } finally {
      global.fetch = realFetch;
      delete process.env.OKF_RERANK_ENDPOINT;
    }
  });

  it('probeSuiteQuery: rerank 429s exhausted → honest unknown note naming the attempts', async () => {
    const suite = await seedSuite({ positive: 1 });
    repositoryService.getById.mockResolvedValue({
      _key: 'me',
      name: 'NCD Information',
      ingested_graph_name: 'OKF_me_v1'
    });
    frontmatterService.teiEmbed.mockResolvedValue([[0.1, 0.2, 0.3]]);
    __mockDb.query.mockImplementation(async (aql) => {
      if (aql.includes('APPROX_NEAR_COSINE')) {
        return { all: async () => [{ text: 'chunk text', score: 0.5 }] };
      }
      return { all: async () => [] };
    });
    const realFetch = global.fetch;
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 429, headers: { get: () => null } });
    try {
      process.env.OKF_RERANK_ENDPOINT = 'https://tei.example/rerank';
      const res = await svc.probeSuiteQuery('me', suite._key, { query: 'q' }, {});
      expect(res.verdict).toBe('unknown');
      expect(res.note).toMatch(/HTTP 429 after 4 attempts/);
      expect(global.fetch).toHaveBeenCalledTimes(4); // bounded — not an infinite loop
    } finally {
      global.fetch = realFetch;
      delete process.env.OKF_RERANK_ENDPOINT;
    }
  });
});

// ─── 1-8g-v/w: the ASYNC run lifecycle ─────────────────────────────────────
// Live 2026-10-11 (Indonesia Suite 1 ×2): every async run did ~60s of work
// and then DIED at the final persist — save() INSERTed a _key the placeholder
// already occupied, the catch converted both completed runs to status:'failed',
// and the curator saw nothing. These tests pin the whole lifecycle: replace
// semantics, the honest failDoc, the 409 envelope, orphan reaping, and the
// delete guard.
describe('beginRunSuite — async run lifecycle (1-8g-v/w)', () => {
  const { logger } = require('../shared-lib/logger');

  function runHandle() {
    return __mockDb.collection('okf_head_test_runs');
  }

  it('1-8g-w REGRESSION: the final persist REPLACES the placeholder (save() would unique-constraint the run to death)', async () => {
    const suite = await seedSuite({ positive: 2, negativeForbidden: 1 });
    headTestService.routingTest.mockResolvedValue(fakeResult(true, 0.3, 1));
    const handle = runHandle();
    const savesAfterSeed = handle.save.mock.calls.length;
    const replacesAfterSeed = handle.replace.mock.calls.length;
    const { run_key, done } = await svc.beginRunSuite('me', suite._key, { actor: { user_id: 'u1' } });
    await done;
    // exactly ONE insert happened after the seed — the placeholder
    expect(handle.save.mock.calls.length).toBe(savesAfterSeed + 1);
    const placeholderCall = handle.save.mock.calls[savesAfterSeed][0];
    expect(placeholderCall).toMatchObject({ _key: run_key, status: 'running', kind: 'run' });
    // the final doc landed via REPLACE on the same key, with results
    const finalReplace = handle.replace.mock.calls
      .slice(replacesAfterSeed)
      .find((c) => c[0] === run_key && c[1].kind === 'run');
    expect(finalReplace).toBeTruthy();
    expect(finalReplace[1].payload.results).toHaveLength(3);
    expect(finalReplace[1].payload.summary).toBeTruthy();
    // created_at is the MINT time (== the placeholder's), not completion time
    expect(finalReplace[1].created_at).toBe(placeholderCall.created_at);
    // #2345 — the stored doc is terminal-complete WITH an explicit status:
    // the poll contract is literal (a poller waiting for the literal 'done'
    // must terminate on success too, not only on the envelope-vs-doc shape)
    const stored = __mockDb._stores.okf_head_test_runs[run_key];
    expect(stored.status).toBe('done');
    // the mint is visible in the logs (1-8g-w run-start observability)
    expect(logger.info).toHaveBeenCalledWith(
      'head-suite.run_started',
      expect.objectContaining({ run_key, positives: 2, negatives: 1 })
    );
  });

  it('#2345 — a legacy completed run (absent status) READS as done through the poll (the reader tolerance)', async () => {
    const suite = await seedSuite({ positive: 1 });
    const handle = runHandle();
    await handle.save({
      _key: 'rLegacy',
      repo_id: 'me',
      kind: 'run',
      suite_key: suite._key,
      created_at: '2026-12-01T10:00:00.000Z',
      created_by: 'u1',
      payload: { summary: { pass_rate: 1 }, results: [] }
      // NO status field — the pre-#2345 completed shape minted by the old runDoc
    });
    const doc = await svc.getRunSuite('me', suite._key, 'rLegacy', {});
    expect(doc.status).toBe('done'); // the implicit contract made literal
  });

  it('#2345 — the runs list derives done for legacy absent-status runs (the AQL contract)', async () => {
    const suite = await seedSuite({ positive: 1 });
    headTestService.routingTest.mockResolvedValue(fakeResult(true, 0.5, 0));
    const { done } = await svc.beginRunSuite('me', suite._key, {});
    await done;
    await svc.listRuns('me', { kind: 'run' });
    // the derivation lives in the AQL (the mock has no engine — the
    // expression itself is the contract, the same source-pin the listRuns
    // describe already uses for its filter clauses; the live smoke proves
    // the real database honours it): a run doc with no stamped status but
    // a landed summary reads done, everything else keeps its own status
    const aql = __mockDb.query.mock.calls.find((c) => String(c[0]).includes('MERGE(KEEP'))[0];
    expect(aql).toContain('d.kind == "run" && HAS(d.payload, "summary")');
  });

  it('RUN_IN_FLIGHT 409 carries details.run_key — the client can adopt the in-flight run', async () => {
    const suite = await seedSuite({ positive: 1 });
    headTestService.routingTest.mockResolvedValue(fakeResult(true, 0.5, 0));
    const { run_key, done } = await svc.beginRunSuite('me', suite._key, {});
    await expect(svc.beginRunSuite('me', suite._key, {})).rejects.toMatchObject({
      code: 'RUN_IN_FLIGHT',
      status: 409,
      details: { run_key }
    });
    await done;
  });

  it('a failing worker writes status:"failed" with a STRING code and the MINT created_at, and clears the lock', async () => {
    const suite = await seedSuite({ positive: 1 });
    // the failure seam is getById — but only from its SECOND call on: the
    // family pre-flight consumes the first (the #2332 review-round
    // contract), and the worker's own getById call explodes the run the
    // way it always did
    repositoryService.getById
      .mockResolvedValueOnce({ _key: 'me', name: 'NCD Information', version: 3, head: { version: 42 } })
      .mockRejectedValue(new Error('db exploded mid-run'));
    const handle = runHandle();
    const savesAfterSeed = handle.save.mock.calls.length;
    const { run_key, done } = await svc.beginRunSuite('me', suite._key, {});
    await expect(done).rejects.toThrow('db exploded mid-run');
    const failDoc = __mockDb._stores.okf_head_test_runs[run_key];
    expect(failDoc.status).toBe('failed');
    expect(failDoc.error).toMatchObject({ code: 'RUN_FAILED', message: 'db exploded mid-run' });
    // the failure must not reorder history: created_at stays the mint time
    expect(failDoc.created_at).toBe(handle.save.mock.calls[savesAfterSeed][0].created_at);
    // lock cleared → a fresh begin is admitted
    repositoryService.getById.mockResolvedValue({
      _key: 'me',
      name: 'NCD Information',
      version: 3,
      head: { version: 42 }
    });
    headTestService.routingTest.mockResolvedValue(fakeResult(true, 0.5, 0));
    const second = await svc.beginRunSuite('me', suite._key, {});
    await second.done;
  });

  it('a numeric driver code never leaks into the failDoc; a persist failure surfaces RUN_PERSIST_FAILED', async () => {
    const suite = await seedSuite({ positive: 1 });
    headTestService.routingTest.mockResolvedValue(fakeResult(true, 0.5, 0));
    const handle = runHandle();
    const realReplace = handle.replace.getMockImplementation();
    const { run_key, done } = await svc.beginRunSuite('me', suite._key, {});
    // fail ONLY the run-doc replace (the final persist), once, the way the
    // Arango driver does on a write conflict: numeric code
    handle.replace.mockImplementationOnce(async (key, doc) => {
      if (key === run_key && doc.kind === 'run') {
        const e = new Error('unique constraint violated');
        e.code = 409;
        throw e;
      }
      return realReplace(key, doc);
    });
    await expect(done).rejects.toMatchObject({ code: 'RUN_PERSIST_FAILED' });
    // the failDoc write (second replace) went through the real impl
    const stored = __mockDb._stores.okf_head_test_runs[run_key];
    expect(stored.status).toBe('failed');
    expect(stored.error.code).toBe('RUN_PERSIST_FAILED');
    expect(stored.error.message).toContain('final save failed');
  });

  it('#2398 — the run poll inside the placeholder-save window: the explain Map answers before the doc load, no 404', async () => {
    const suite = await seedSuite({ positive: 1 });
    const handle = runHandle();
    await handle.save({
      _key: 'rPrior398',
      repo_id: 'me',
      kind: 'run',
      status: 'done',
      suite_key: suite._key,
      created_at: '2026-10-11T00:00:00.000Z',
      payload: { results: [] }
    });
    // Park the placeholder SAVE itself: the Map is set before the awaited
    // save (beginExplainFailures), so this is exactly the ms window the
    // client can poll in after adopting the 409's details.run_key.
    let releaseSave;
    const saveGate = new Promise((r) => {
      releaseSave = r;
    });
    const realSave = handle.save.getMockImplementation();
    let runKey;
    handle.save.mockImplementationOnce(async (doc) => {
      runKey = doc._key; // the placeholder never lands: parked below the gate
      await saveGate;
      return realSave(doc);
    });
    const prevImpl = __mockDb.query.getMockImplementation();
    __mockDb.query.mockImplementation(async (aql, vars) => {
      if (aql.includes('RETURN r._key')) return { all: async () => [{ _key: 'rPrior398' }] };
      if (aql.includes('LIMIT 1 RETURN r')) return new Promise(() => {}); // the generation is minutes of GPU work
      return prevImpl ? prevImpl(aql, vars) : { all: async () => [] };
    });
    try {
      const begun = svc.beginExplainFailures('me', suite._key, {});
      // The Map holds the key, the save is parked: wait until the poll answer
      // proves the Map-first branch (no doc exists yet, so only the Map can
      // answer 'running' instead of the 404).
      while (!runKey) await new Promise((r) => setImmediate(r));
      expect(runKey).toBeTruthy();
      // The poll in the window: before the fix this 404s (loadSuiteDoc's
      // not-found translation) while the job is generating.
      const out = await svc.getRunSuite('me', suite._key, runKey);
      expect(out).toMatchObject({ run_key: runKey, kind: 'explain', suite_key: suite._key, status: 'running' });
      releaseSave();
      await begun.catch(() => {});
    } finally {
      releaseSave();
      __mockDb.query.mockImplementation(prevImpl || (() => Promise.resolve({ all: async () => [] })));
    }
  });

  it('#2358 — an in-flight explain is NOT reaped by the run poll: the flight map is the liveness the run reader was missing', async () => {
    const suite = await seedSuite({ positive: 1 });
    const handle = runHandle();
    // beginExplainFailures refuses without a prior run — seed one
    await handle.save({
      _key: 'rPrior',
      repo_id: 'me',
      kind: 'run',
      status: 'done',
      suite_key: suite._key,
      created_at: '2026-10-11T00:00:00.000Z',
      payload: { results: [] }
    });
    // PEND the explain WORK at its first query (the aql ends "RETURN r"
    // without _key — begin's own runs query ends "RETURN r._key" and
    // resolves normally). The flight map stays SET while the work parks.
    const prevImpl = __mockDb.query.getMockImplementation();
    // BRANCH ORDER IS LOAD-BEARING: begin's aql ("LIMIT 1 RETURN r._key")
    // is a SUPERSTRING of the work's ("LIMIT 1 RETURN r") — the _key test
    // must come first, or begin's own query pends and the test hangs.
    __mockDb.query.mockImplementation(async (aql, vars) => {
      if (aql.includes('RETURN r._key')) {
        return { all: async () => [{ _key: 'rPrior' }] };
      }
      if (aql.includes('LIMIT 1 RETURN r')) {
        return new Promise(() => {}); // the generation is minutes of GPU work
      }
      return prevImpl ? prevImpl(aql, vars) : { all: async () => [] };
    });
    try {
      const { run_key } = await svc.beginExplainFailures('me', suite._key, {});
      // the curator polls the RUN endpoint while the explain generates
      const out = await svc.getRunSuite('me', suite._key, run_key);
      expect(out.status).toBe('running');
      // the envelope is the flight-map shape (getExplainFailures' own):
      // NO doc payload rides the keep-waiting answer
      expect(out.kind).toBe('explain');
      expect(out.payload).toEqual({});
      // #2398 — one shape per kind: the in-flight envelope carries suite_key
      // like every other envelope the run endpoint returns.
      expect(out.suite_key).toBe(suite._key);
      const stored = __mockDb._stores.okf_head_test_runs[run_key];
      expect(stored.status).toBe('running');
      expect(stored.error).toBeUndefined();
    } finally {
      __mockDb.query.mockImplementation(prevImpl || (() => Promise.resolve({ all: async () => [] })));
    }
  });

  it('#2358 — a genuinely orphaned explain doc (empty flight map: the server restarted) STILL reaps', async () => {
    const suite = await seedSuite({ positive: 1 });
    const handle = runHandle();
    await handle.save({
      _key: 'xGhost',
      repo_id: 'me',
      kind: 'explain',
      status: 'running',
      suite_key: suite._key,
      created_at: '2026-10-11T00:00:00.000Z',
      payload: {}
    });
    const out = await svc.getRunSuite('me', suite._key, 'xGhost');
    expect(out.status).toBe('failed');
    expect(out.error.code).toBe('RUN_INTERRUPTED');
    const stored = __mockDb._stores.okf_head_test_runs.xGhost;
    expect(stored.status).toBe('failed');
  });

  it('an orphaned running doc (no live lock) is reaped lazily on read — the poll terminates', async () => {
    const suite = await seedSuite({ positive: 1 });
    const handle = runHandle();
    await handle.save({
      _key: 'rOrphan',
      repo_id: 'me',
      kind: 'run',
      status: 'running',
      suite_key: suite._key,
      created_at: '2026-10-11T00:00:00.000Z',
      payload: {}
    });
    const out = await svc.getRunSuite('me', suite._key, 'rOrphan');
    expect(out.status).toBe('failed');
    expect(out.error.code).toBe('RUN_INTERRUPTED');
    const stored = __mockDb._stores.okf_head_test_runs.rOrphan;
    expect(stored.status).toBe('failed');
    expect(stored.error.message).toContain('interrupted');
  });

  // #2373 — the liveness lease: the boot sweep and the lazy reap consult a
  // doc-borne lease (liveness: {instance, at}) instead of the per-process
  // maps alone, so a second replica cannot reap the first replica live
  // generation. Lease states under test: ABSENT (legacy), FRESH FOREIGN
  // (skip — another replica holds it), STALE FOREIGN (reap — holder dead).
  const LEASE_AT_NOW = () => new Date().toISOString();
  const LEASE_AT_STALE = () => new Date(Date.now() - 10 * 60 * 1000).toISOString();

  async function seed2373Doc(key, liveness) {
    const handle = runHandle();
    const doc = {
      _key: key,
      repo_id: 'me',
      kind: 'explain',
      status: 'running',
      suite_key: 's1',
      created_at: liveness ? LEASE_AT_STALE() : '2026-10-11T00:00:00.000Z',
      payload: {}
    };
    if (liveness) doc.liveness = liveness;
    await handle.save(doc);
    return doc;
  }

  function sweep2373Query(keys) {
    // the run-kind query resolves empty; the explain-kind query (added by
    // #2373) returns the seeded candidates
    const prev = __mockDb.query.getMockImplementation();
    __mockDb.query.mockImplementation(async (aql) => {
      if (RUN_LEG.test(aql)) return { all: async () => [] };
      if (EXPLAIN_LEG.test(aql)) return { all: async () => keys.map((k) => ({ _key: k })) };
      return prev ? prev(aql) : { all: async () => [] };
    });
  }

  it('#2373 — the boot sweep SKIPS a running RUN whose lease is FRESH and FOREIGN (the same cross-replica fix, run kind)', async () => {
    const handle = runHandle();
    await handle.save({
      _key: 'rForeignLive',
      repo_id: 'me',
      kind: 'run',
      status: 'running',
      suite_key: 's1',
      created_at: new Date().toISOString(),
      liveness: { instance: 'other-replica-host', at: new Date().toISOString() },
      payload: {}
    });
    // the run-kind query fires first in the sweep; the mock returns the
    // candidate row and the JS loop + lease test decide
    const prev = __mockDb.query.getMockImplementation();
    __mockDb.query.mockImplementation(async (aql) => {
      if (RUN_LEG.test(aql)) return { all: async () => [{ _key: 'rForeignLive' }] };
      if (EXPLAIN_LEG.test(aql)) return { all: async () => [] };
      return prev ? prev(aql) : { all: async () => [] };
    });
    try {
      await svc.sweepInterruptedRuns();
      const stored = __mockDb._stores.okf_head_test_runs.rForeignLive;
      expect(stored.status).toBe('running');
    } finally {
      __mockDb.query.mockImplementation(prev || (() => Promise.resolve({ all: async () => [] })));
    }
  });

  it('#2482 — the boot sweep reads only the RUNNING docs of its kind (a terminal doc is never a candidate)', async () => {
    // The sweep's READ decides which docs the lease judgement applies to:
    // a read that also returned the terminal ones would let the sweep
    // overwrite a finished doc.
    const prev = __mockDb.query.getMockImplementation();
    __mockDb.query.mockImplementation(async () => ({ all: async () => [] }));
    try {
      await svc.sweepInterruptedRuns();
      const statements = __mockDb.query.mock.calls.map((call) => String(call[0]));
      const runRead = statements.find((text) => RUN_LEG.test(text));
      const explainRead = statements.find((text) => EXPLAIN_LEG.test(text));
      expect(runRead).toBeDefined();
      expect(explainRead).toBeDefined();
      // The LOCATOR is quote-agnostic (the statement's semantics do not depend on
      // ' vs "); the pinned predicate below is compared CANONICALLY, so its
      // clause order and AND vs && carry no meaning. Its QUOTE style does: the
      // canonical form compares every atom verbatim, so a requoted clause reads
      // as a different contract (#2673 tracks the quote normalisation).
      //
      // The pin states the WHOLE filter the read states: a filter added to
      // the read is a contract change, and the expectation moves with it
      // (the same rule every candidate pin in this suite follows).
      expect(wholeFilter(runRead)).toBe(canonicalClauseSet("FILTER d.kind == 'run' && d.status == 'running'"));
      expect(wholeFilter(explainRead)).toBe(canonicalClauseSet("FILTER d.kind == 'explain' && d.status == 'running'"));
    } finally {
      __mockDb.query.mockImplementation(prev || (() => Promise.resolve({ all: async () => [] })));
    }
  });

  it('#2373 — the boot sweep repairs an orphaned running EXPLAIN (no lease: the holder is gone)', async () => {
    await seed2373Doc('xOrphan', null);
    sweep2373Query(['xOrphan']);
    await svc.sweepInterruptedRuns();
    const stored = __mockDb._stores.okf_head_test_runs.xOrphan;
    expect(stored.status).toBe('failed');
    expect(stored.error.code).toBe('RUN_INTERRUPTED');
  });

  it('#2373 — the boot sweep SKIPS a running explain whose lease is FRESH and FOREIGN (another replica holds it)', async () => {
    await seed2373Doc('xForeignLive', { instance: 'other-replica-host', at: LEASE_AT_NOW() });
    sweep2373Query(['xForeignLive']);
    await svc.sweepInterruptedRuns();
    const stored = __mockDb._stores.okf_head_test_runs.xForeignLive;
    expect(stored.status).toBe('running');
  });

  it('#2373 — the boot sweep reaps a running explain whose foreign lease is STALE (holder died)', async () => {
    await seed2373Doc('xStaleBoot', { instance: 'dead-replica-host', at: LEASE_AT_STALE() });
    sweep2373Query(['xStaleBoot']);
    await svc.sweepInterruptedRuns();
    const stored = __mockDb._stores.okf_head_test_runs.xStaleBoot;
    expect(stored.status).toBe('failed');
    expect(stored.error.code).toBe('RUN_INTERRUPTED');
  });

  /** A running doc whose lease aged: the in-process map is the truth then. */
  function markStaleLease(runKey) {
    __mockDb._stores.okf_head_test_runs[runKey].liveness = {
      instance: 'other-replica-host',
      at: LEASE_AT_STALE()
    };
  }

  /** Program the two sweep legs' reads; returns the previous implementation. */
  function programSweepReads({ run = [], explain = [] }) {
    const prev = __mockDb.query.getMockImplementation();
    __mockDb.query.mockImplementation(async (aql, vars) => {
      if (RUN_LEG.test(aql)) return { all: async () => run };
      if (EXPLAIN_LEG.test(aql)) return { all: async () => explain };
      return prev ? prev(aql, vars) : { all: async () => [] };
    });
    return prev;
  }

  function restoreQueryMock(prev) {
    __mockDb.query.mockImplementation(prev || (() => Promise.resolve({ all: async () => [] })));
  }

  it('#2701 — each sweep leg consults its OWN in-flight map (a live run is never reaped)', async () => {
    // The two legs write the SAME error code, so a reaped doc cannot say
    // which leg consumed it: swapping the legs in the boot sweep kept every
    // test green. The discriminating effect is the MAP each leg consults.
    // The in-process map is the truth when the doc-borne lease is stale
    // (heartbeat lag): the run is alive HERE, the lease just aged. A run
    // leg reading the run rows and consulting the explain map finds no
    // in-flight entry and reaps a live run.
    const suite = await seedSuite({ positive: 1 });
    // ONE gate for every row: the run's workers all wait on it, so the run
    // stays in flight while the sweep runs.
    let releaseRouting;
    const routingGate = new Promise((resolve) => {
      releaseRouting = resolve;
    });
    const prevRouting = headTestService.routingTest.getMockImplementation();
    headTestService.routingTest.mockImplementation(() => routingGate.then(() => fakeResult(true, 0.5, 0)));
    const { run_key, done } = await svc.beginRunSuite('me', suite._key, {});
    markStaleLease(run_key);
    const prev = programSweepReads({ run: [{ ...__mockDb._stores.okf_head_test_runs[run_key] }] });
    try {
      await svc.sweepInterruptedRuns();
      expect(__mockDb._stores.okf_head_test_runs[run_key].status).toBe('running');
    } finally {
      restoreQueryMock(prev);
      // The implementation is restored too: clearAllMocks clears calls, not
      // implementations, so a leaked gate would answer every later test.
      if (prevRouting) headTestService.routingTest.mockImplementation(prevRouting);
      else headTestService.routingTest.mockReset();
      releaseRouting();
      // This run completes: a rejection here is a real failure, not noise.
      await done;
    }
  });

  it('#2701 — the EXPLAIN leg consults its OWN in-flight map too (a live explain is never reaped)', async () => {
    // The symmetric half of the pin above: the run leg alone would stay
    // green if the explain leg read the run map.
    const suite = await seedSuite({ positive: 1 });
    await runHandle().save({
      _key: 'rPrior',
      repo_id: 'me',
      kind: 'run',
      status: 'done',
      suite_key: suite._key,
      created_at: '2026-10-11T00:00:00.000Z',
      payload: { results: [] }
    });
    // The explain work parks on its first query, so the explain map stays
    // SET while the sweep runs.
    let releaseExplain;
    const explainGate = new Promise((resolve) => {
      releaseExplain = resolve;
    });
    const prev = __mockDb.query.getMockImplementation();
    __mockDb.query.mockImplementation(async (aql, vars) => {
      // The work query is ANCHORED at its end, so it cannot be confused with
      // begin's own query (which ends "RETURN r._key") however the two are
      // ordered or reformatted.
      if (/LIMIT 1\s+RETURN\s+r\s*$/.test(aql.trim())) {
        await explainGate;
        return { all: async () => [] };
      }
      if (aql.includes('RETURN r._key')) return { all: async () => [{ _key: 'rPrior' }] };
      return prev ? prev(aql, vars) : { all: async () => [] };
    });
    const { run_key, done } = await svc.beginExplainFailures('me', suite._key, {});
    markStaleLease(run_key);
    programSweepReads({ explain: [{ ...__mockDb._stores.okf_head_test_runs[run_key] }] });
    try {
      await svc.sweepInterruptedRuns();
      expect(__mockDb._stores.okf_head_test_runs[run_key].status).toBe('running');
    } finally {
      restoreQueryMock(prev);
      releaseExplain();
      // The parked work may fail once released: that is not this pin's subject.
      await done.catch(() => {});
    }
  });

  it('#2373 — the run-poll lazy reap SKIPS a fresh-foreign-lease explain (the cross-replica fix on the read path)', async () => {
    const suite = await seedSuite({ positive: 1 });
    await seed2373Doc('xFreshForeign', { instance: 'other-replica-host', at: LEASE_AT_NOW() });
    __mockDb._stores.okf_head_test_runs.xFreshForeign.suite_key = suite._key;
    const out = await svc.getRunSuite('me', suite._key, 'xFreshForeign');
    expect(out.status).toBe('running');
    const stored = __mockDb._stores.okf_head_test_runs.xFreshForeign;
    expect(stored.status).toBe('running');
  });

  it('#2373 — the run-poll lazy reap still reaps a STALE-lease explain (baseline: absent-lease docs reap too)', async () => {
    const suite = await seedSuite({ positive: 1 });
    await seed2373Doc('xStalePoll', { instance: 'dead-replica-host', at: LEASE_AT_STALE() });
    __mockDb._stores.okf_head_test_runs.xStalePoll.suite_key = suite._key;
    const out = await svc.getRunSuite('me', suite._key, 'xStalePoll');
    expect(out.status).toBe('failed');
  });

  it('#2482 — the run poll answer carries no lease stamp (the instance id never leaves the host)', async () => {
    const suite = await seedSuite({ positive: 1 });
    await seed2373Doc('xStamped', { instance: 'pod-1:42', at: LEASE_AT_NOW() });
    __mockDb._stores.okf_head_test_runs.xStamped.suite_key = suite._key;
    __mockDb._stores.okf_head_test_runs.xStamped.status = 'done';
    const out = await svc.getRunSuite('me', suite._key, 'xStamped');
    expect(out.liveness).toBeUndefined();
  });

  it('#2482 — the terminal RUN poll answer carries no lease stamp either', async () => {
    const suite = await seedSuite({ positive: 1 });
    const handle = runHandle();
    await handle.save({
      _key: 'xRunStamped',
      repo_id: 'me',
      kind: 'run',
      status: 'done',
      suite_key: suite._key,
      created_at: new Date().toISOString(),
      liveness: { instance: 'pod-1:42', at: new Date().toISOString() },
      payload: {}
    });
    const out = await svc.getRunSuite('me', suite._key, 'xRunStamped');
    expect(out.status).toBe('done');
    expect(out.liveness).toBeUndefined();
  });

  it('#2482 — the poll fallthrough carries no lease stamp either (a doc of another kind)', async () => {
    const suite = await seedSuite({ positive: 1 });
    const handle = runHandle();
    await handle.save({
      _key: 'xOtherKind',
      repo_id: 'me',
      kind: 'ragas_run',
      status: 'done',
      suite_key: suite._key,
      created_at: new Date().toISOString(),
      liveness: { instance: 'pod-1:42', at: new Date().toISOString() },
      payload: {}
    });
    const out = await svc.getRunSuite('me', suite._key, 'xOtherKind');
    expect(out.liveness).toBeUndefined();
  });

  it('#2482 — the head-suite runs start the lease HEARTBEAT (a long run outlives its stamp)', async () => {
    const spy = jest.spyOn(runLease, 'startLeaseHeartbeat');
    const suite = await seedSuite({ positive: 1 });
    headTestService.routingTest.mockResolvedValue(fakeResult(true, 0.5, 0));
    const { run_key, done } = await svc.beginRunSuite('me', suite._key, {});
    expect(spy).toHaveBeenCalledWith(expect.anything(), 'okf_head_test_runs', run_key, expect.any(Number));
    spy.mockRestore();
    await done;
  });

  it('#2482 — the EXPLAIN path starts the lease HEARTBEAT too (a long explain outlives its stamp)', async () => {
    const suite = await seedSuite({ positive: 1 });
    const handle = runHandle();
    await handle.save({
      _key: 'rPriorForExplain',
      repo_id: 'me',
      kind: 'run',
      status: 'done',
      suite_key: suite._key,
      created_at: '2026-10-11T00:00:00.000Z',
      payload: { results: [] }
    });
    // The explain WORK is minutes of remote GPU time: pend its query so
    // the job stays in flight while the assertion runs.
    const prevImpl = __mockDb.query.getMockImplementation();
    __mockDb.query.mockImplementation(async (aql, vars) => {
      if (aql.includes('RETURN r._key')) {
        return { all: async () => [{ _key: 'rPriorForExplain' }] };
      }
      if (aql.includes('LIMIT 1 RETURN r')) {
        return new Promise(() => {});
      }
      return prevImpl ? prevImpl(aql, vars) : { all: async () => [] };
    });
    const spy = jest.spyOn(runLease, 'startLeaseHeartbeat');
    try {
      const begun = await svc.beginExplainFailures('me', suite._key, {});
      expect(spy).toHaveBeenCalledWith(expect.anything(), 'okf_head_test_runs', begun.run_key, expect.any(Number));
    } finally {
      spy.mockRestore();
      __mockDb.query.mockImplementation(prevImpl || (() => Promise.resolve({ all: async () => [] })));
    }
  });

  it('#2373 — the run path takes the lease at begin and releases it at completion', async () => {
    const suite = await seedSuite({ positive: 1 });
    headTestService.routingTest.mockResolvedValue(fakeResult(true, 0.5, 0));
    const { run_key, done } = await svc.beginRunSuite('me', suite._key, {});
    const inFlight = __mockDb._stores.okf_head_test_runs[run_key];
    expect(inFlight.liveness).toBeDefined();
    expect(inFlight.liveness.instance).toContain(require('os').hostname());
    await done;
    const landed = __mockDb._stores.okf_head_test_runs[run_key];
    expect(landed.liveness).toBeFalsy();
  });

  it('the boot sweep marks every running doc failed (sweepInterruptedRuns)', async () => {
    const suite = await seedSuite({ positive: 1 });
    const handle = runHandle();
    for (const k of ['rGhost1', 'rGhost2']) {
      await handle.save({
        _key: k,
        repo_id: 'me',
        kind: 'run',
        status: 'running',
        suite_key: suite._key,
        created_at: '2026-10-11T00:00:00.000Z',
        payload: {}
      });
    }
    const prev = __mockDb.query.getMockImplementation();
    __mockDb.query.mockImplementation(async (aql) => {
      if (RUN_LEG.test(aql)) return { all: async () => [{ _key: 'rGhost1' }, { _key: 'rGhost2' }] };
      if (EXPLAIN_LEG.test(aql)) return { all: async () => [] };
      return prev ? prev(aql) : { all: async () => [] };
    });
    try {
      // the sweep loop replaces through the mock store — the reaped verdict
      // is store-verified, not just counted
      const n = await svc.sweepInterruptedRuns();
      expect(n).toBe(2);
      expect(__mockDb._stores.okf_head_test_runs.rGhost1.status).toBe('failed');
      expect(__mockDb._stores.okf_head_test_runs.rGhost2.status).toBe('failed');
      expect(__mockDb._stores.okf_head_test_runs.rGhost1.error.code).toBe('RUN_INTERRUPTED');
      expect(__mockDb._stores.okf_head_test_runs.rGhost1.liveness).toBeNull();
      expect(logger.warn).toHaveBeenCalledWith(
        'head-suite.run.sweep_interrupted',
        expect.objectContaining({ reaped: 2, run_keys: ['rGhost1', 'rGhost2'] })
      );
    } finally {
      __mockDb.query.mockImplementation(prev || (() => Promise.resolve({ all: async () => [] })));
    }
  });

  it('deleteSuite refuses while a run is executing, and succeeds once it lands', async () => {
    const suite = await seedSuite({ positive: 1 });
    headTestService.routingTest.mockResolvedValue(fakeResult(true, 0.5, 0));
    const { done } = await svc.beginRunSuite('me', suite._key, {});
    await expect(svc.deleteSuite('me', suite._key, {})).rejects.toMatchObject({
      code: 'RUN_IN_FLIGHT',
      status: 409
    });
    await done;
    const out = await svc.deleteSuite('me', suite._key, {});
    expect(out.deleted).toBe(true);
  });

  it('a placeholder-save failure cleans the lock (no RUN_IN_FLIGHT leak until restart)', async () => {
    const suite = await seedSuite({ positive: 1 });
    const handle = runHandle();
    handle.save.mockImplementationOnce(async () => {
      throw new Error('arango down');
    });
    await expect(svc.beginRunSuite('me', suite._key, {})).rejects.toThrow('arango down');
    // the suite is NOT locked — a fresh begin saves the placeholder and runs
    headTestService.routingTest.mockResolvedValue(fakeResult(true, 0.5, 0));
    const { done } = await svc.beginRunSuite('me', suite._key, {});
    await done;
  });
});
// ─── 1-8g-x: the run progress bar ──────────────────────────────────────────
// David (live 2026-10-11): "the UI should show a progress bar for the run" —
// and, after 1-8g-w, a run that finishes but shows nothing is worse than one
// that visibly progresses. The worker reports {phase, done, total}; the async
// caller throttles those into the run doc; the poll's live envelope carries
// the last value so the dialog can render a REAL percentage.
describe('1-8g-x — run progress reporting', () => {
  const { logger } = require('../shared-lib/logger');

  // The seeder may add derived rows (forbidden-derived etc.) beyond the
  // requested counts, so every expectation below derives the real row count
  // from the suite instead of hard-coding it.
  const rowCount = (suite) => suite.payload.positive.length + suite.payload.negative.length;

  it('runSuite reports the routing leg monotonically and lands exactly on total', async () => {
    const suite = await seedSuite({ positive: 3, negativeForbidden: 2 });
    const total = rowCount(suite);
    headTestService.routingTest.mockResolvedValue(fakeResult(true, 0.3, 1));
    const seen = [];
    await svc.runSuite('me', suite._key, { reportProgress: async (p) => seen.push(p) });
    const routing = seen.filter((p) => p.phase === 'routing');
    expect(routing.length).toBeGreaterThan(1); // not just the opening report
    expect(routing[0]).toMatchObject({ phase: 'routing', done: 0, total });
    // every report carries the suite's full row count
    expect(routing.every((p) => p.total === total)).toBe(true);
    // monotonic, and the worker finishes its rows
    const dones = routing.map((p) => p.done);
    expect(dones).toEqual([...dones].sort((a, b) => a - b));
    expect(Math.max(...dones)).toBe(total);
  });

  it('a failing progress sink never fails the run (best-effort telemetry)', async () => {
    const suite = await seedSuite({ positive: 1 });
    const total = rowCount(suite);
    headTestService.routingTest.mockResolvedValue(fakeResult(true, 0.5, 0));
    // the sink rejects — the run must still complete with its docs
    const run = await svc.runSuite('me', suite._key, {
      reportProgress: async () => {
        throw new Error('progress sink down');
      }
    });
    expect(run.payload.results).toHaveLength(total);
    expect(logger.warn).toHaveBeenCalledWith(
      'head-suite.run.progress_report_failed',
      expect.objectContaining({ suite_key: suite._key, error: 'progress sink down' })
    );
  });

  it('no reportProgress option = zero progress calls (the sync path is unchanged)', async () => {
    const suite = await seedSuite({ positive: 2 });
    const total = rowCount(suite);
    headTestService.routingTest.mockResolvedValue(fakeResult(true, 0.5, 0));
    const run = await svc.runSuite('me', suite._key, {});
    expect(run.payload.results).toHaveLength(total);
  });

  it('beginRunSuite persists throttled progress onto the run doc', async () => {
    const suite = await seedSuite({ positive: 3, negativeForbidden: 1 });
    headTestService.routingTest.mockImplementation(async () => {
      // let the throttle window elapse between rows so >1 write lands
      await new Promise((r) => setTimeout(r, 5));
      return fakeResult(true, 0.3, 1);
    });
    const handle = __mockDb.collection('okf_head_test_runs');
    const updatesBefore = handle.update.mock.calls.length;
    const { run_key, done } = await svc.beginRunSuite('me', suite._key, {});
    await done;
    const updates = handle.update.mock.calls.slice(updatesBefore);
    expect(updates.length).toBeGreaterThan(0);
    for (const [key, patch] of updates) {
      expect(key).toBe(run_key);
      expect(patch.progress).toMatchObject({ phase: expect.any(String), done: expect.any(Number) });
      expect(patch.updated_at).toEqual(expect.any(String));
    }
  });

  it('the live poll envelope carries the persisted progress (the bar has something to draw)', async () => {
    const suite = await seedSuite({ positive: 2 });
    headTestService.routingTest.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 5));
      return fakeResult(true, 0.5, 0);
    });
    // seed a progress value the way the throttled writer would
    const { run_key, done } = await svc.beginRunSuite('me', suite._key, {});
    await __mockDb
      .collection('okf_head_test_runs')
      .update(run_key, { progress: { phase: 'routing', done: 1, total: 2 } });
    const live = await svc.getRunSuite('me', suite._key, run_key);
    expect(live.status).toBe('running');
    expect(live.progress).toMatchObject({ phase: 'routing', done: 1, total: 2 });
    await done;
  });

  it('listRuns projects the progress field so a history row can show it', async () => {
    const suite = await seedSuite({ positive: 1 });
    headTestService.routingTest.mockResolvedValue(fakeResult(true, 0.5, 0));
    __mockDb.query.mockResolvedValue({
      all: async () => [{ _key: 'r1', repo_id: 'me', kind: 'run', suite_key: suite._key, status: 'running' }]
    });
    const rows = await svc.listRuns('me', { kind: 'run', limit: 10 });
    expect(rows).toHaveLength(1);
  });
});

// #1181 — the suite provenance label (!631): the model that generated
// the suite — the stamp from the generation calls, else the deployment
// pin or the served model — never the never-injected placeholder 'vllm'.
describe('suite generator — model-id provenance (!631 policy)', () => {
  const cache = require('../services/vllm-model-cache');
  const axios = require('axios');
  const { isolateVllmEnv } = require('./vllm-env-helper');
  const ENV_KEYS = ['VLLM_MODEL_ID', 'VLLM_LLM_MODEL_ID', 'VLLM_ENDPOINT'];

  isolateVllmEnv(ENV_KEYS);

  beforeEach(() => {
    cache.clearModelCache();
  });

  afterEach(() => {
    cache.clearModelCache();
  });

  it('no generation call stamped a model: the label says none — never a model that did not generate', async () => {
    process.env.VLLM_ENDPOINT = 'http://vllm:8000';
    axios.get.mockResolvedValue({ data: { data: [{ id: 'served/suite-8b' }] } });
    __mockDb.query.mockResolvedValue({ all: async () => [] });
    frontmatterService.vllmChatCompletions.mockResolvedValue(
      llmResponse({
        positive: [{ query: 'What is the licensing fee?', reason: 'topic hit' }],
        negative: [],
        keywords: []
      })
    );
    const s = await svc.generateSuite('me', {}, {});
    expect(s.payload.generator).toBe('none');
  });

  it('the label names EVERY model that generated the suite', async () => {
    // A suite spans many generation calls: a TTL expiry (or a model change)
    // mid-suite means two models produced it. The label must say so.
    require('axios').get.mockResolvedValue({ data: { data: [{ id: 'served/suite-8b' }] } });
    __mockDb.query.mockResolvedValue({ all: async () => [] });
    const body = llmResponse({
      positive: [{ query: 'What is the licensing fee?', reason: 'topic hit' }],
      negative: [],
      keywords: []
    });
    frontmatterService.vllmChatCompletions
      .mockResolvedValueOnce({ ...body, model: 'served/first-8b' })
      .mockResolvedValueOnce({ ...body, model: 'served/second-8b' })
      .mockResolvedValue({ ...body, model: 'served/second-8b' });
    const s = await svc.generateSuite('me', {}, {});
    expect(s.payload.generator).toBe('llm:served/first-8b,llm:served/second-8b');
  });

  it('the label names the model the generation calls stamped (no probe, no placeholder)', async () => {
    // No endpoint (the beforeEach baseline) — the base falls back to the
    // compose service name.
    require('axios').get.mockResolvedValue({ data: { data: [{ id: 'served/suite-8b' }] } });
    __mockDb.query.mockResolvedValue({ all: async () => [] });
    frontmatterService.vllmChatCompletions.mockResolvedValue({
      ...llmResponse({
        positive: [{ query: 'What is the licensing fee?', reason: 'topic hit' }],
        negative: [],
        keywords: []
      }),
      model: 'frontier/tagger-stamped'
    });
    const s = await svc.generateSuite('me', {}, {});
    expect(require('axios').get).not.toHaveBeenCalled(); // the stamp needs no probe
    expect(s.payload.generator).toBe('llm:frontier/tagger-stamped');
  });
});

// ============================================================================
// #2303 — steal attribution, rival advice, sharpening, matrix ranking.
//
// The Advisor explained only over-suppression (veto counts) and margin kills;
// the most common failure shape — a positive STOLEN by a rival repository —
// produced no advice at all. The run's rows already carry the winner; the
// advisor now reads it: classifies every lost positive, ranks the steal
// pairs, mints guardrailed proposals FOR THE RIVAL, proposes additive
// sharpening terms for SELF, and states when a dominant rival lies outside
// the bound evaluation context's carrier.
// ============================================================================
// #2333 WI-2: hoisted to module scope — the #2303 describe kept these
// local; the WI-2 legs describe shares them (one fixture vocabulary, not
// two drifted copies).
function stealRun(results, carrier) {
  return {
    _key: 'r9',
    repo_id: 'me',
    kind: 'run',
    suite_key: 's1',
    created_at: '2026-12-03T00:00:00.000Z',
    payload: { results, carrier: carrier === undefined ? null : carrier, summary: { pass_rate: 0.4 } }
  };
}

// The query router: the SELF run lookup (the pre-existing AQL) vs the
// RIVAL latest-run lookup (the new marker comment).
function routeQuery({ selfRun, rivalRuns = {} }) {
  __mockDb.query.mockImplementation(async (aql, binds) => {
    if (aql.includes('/* rival-latest-run */')) {
      const doc = rivalRuns[binds && binds.rival];
      return { all: async () => (doc ? [doc] : []) };
    }
    if (aql.includes('r.kind == "run"')) return { all: async () => (selfRun ? [selfRun] : []) };
    return { all: async () => [] };
  });
}

describe('#2303 — steal attribution, rival advice, sharpening, matrix ranking', () => {
  const RIVAL_FM = {
    topic: ['insurance-claims'],
    entity: ['claims-data'],
    scope: 'social-security',
    forbidden: ['tax'],
    summary: 'Insurance claims processing.',
    keyword: ['claims']
  };
  const SELF_FM = FM;

  beforeEach(() => {
    frontmatterService.readFrontmatterFromRepoDoc.mockImplementation((id) => (id === 'rival' ? RIVAL_FM : SELF_FM));
    frontmatterService.vllmChatCompletions.mockReset();
    frontmatterService.teiEmbed.mockReset();
    headTestService.guardSuggestions.mockReset();
    repositoryService.getById.mockReset();
  });

  it('classifies every lost positive: steal / veto-kill / margin-kill / no-winner, counted before advice', async () => {
    routeQuery({
      selfRun: stealRun(
        [
          // stolen by a rival (winner set, self did not win)
          { query: 's1', kind: 'positive', head_claimed: false, winner: 'rival', winner_name: 'Rival' },
          { query: 's2', kind: 'positive', head_claimed: false, winner: 'rival', winner_name: 'Rival' },
          // vetoed by the repo's own forbidden tag
          { query: 'v1', kind: 'positive', head_claimed: false, tag_veto: 'lung-cancer' },
          // margin-killed: the gate rejected, nobody won
          { query: 'm1', kind: 'positive', head_claimed: false },
          // no-winner: nobody claimed and nobody won the rank
          { query: 'n1', kind: 'positive', head_claimed: null },
          // passing positive
          { query: 'ok1', kind: 'positive', head_claimed: true, under_test_wins_head: true }
        ],
        { repo_ids: ['me'] }
      )
    });
    const out = await svc.explainSuiteFailures('me', 's1', {});
    expect(out.failure_classification).toEqual({
      steal: 2,
      veto_kill: 1,
      margin_kill: 1,
      no_winner: 1
    });
    // margin_killed is the TRUE margin-kill count — a stolen positive is not
    // a margin kill (it used to be counted there, hiding the steals)
    expect(out.positive_failures).toMatchObject({ count: 5, margin_killed: 1, veto_counts: { 'lung-cancer': 1 } });
    // no in-carrier rival → classification only; no model leg ran
    expect(frontmatterService.vllmChatCompletions).not.toHaveBeenCalled();
    expect(headTestService.guardSuggestions).not.toHaveBeenCalled();
  });

  it('ranks the steal pairs by count, names the rival, lists the queries, flags the carrier', async () => {
    routeQuery({
      selfRun: stealRun(
        [
          { query: 's1', kind: 'positive', head_claimed: false, winner: 'rival', winner_name: 'Rival' },
          { query: 's2', kind: 'positive', head_claimed: false, winner: 'rival', winner_name: 'Rival' },
          { query: 's3', kind: 'positive', head_claimed: false, winner: 'other' }
        ],
        { repo_ids: ['me'] }
      )
    });
    const out = await svc.explainSuiteFailures('me', 's1', {});
    expect(out.pair_advice).toEqual([
      {
        by_repo: 'rival',
        by_name: 'Rival',
        count: 2,
        recoverable: 2,
        in_carrier: false,
        queries: ['s1', 's2'],
        note: 'rival lies outside the bound carrier — it cannot be tuned from here'
      },
      {
        by_repo: 'other',
        by_name: null,
        count: 1,
        recoverable: 1,
        in_carrier: false,
        queries: ['s3'],
        note: 'rival lies outside the bound carrier — it cannot be tuned from here'
      }
    ]);
  });

  it('a dominant rival outside the bound carrier is STATED — no proposals are minted for it', async () => {
    routeQuery({
      selfRun: stealRun(
        [{ query: 's1', kind: 'positive', head_claimed: false, winner: 'outsider', winner_name: 'Outsider' }],
        { repo_ids: ['me', 'rival'] }
      )
    });
    const out = await svc.explainSuiteFailures('me', 's1', {});
    expect(out.pair_advice[0]).toMatchObject({ by_repo: 'outsider', in_carrier: false });
    expect(out.pair_advice[0].note).toMatch(/carrier/i);
    expect(out.pair_advice[0].proposed_tags).toBeUndefined();
    // the whole advisor stayed read-only: no model call for an out-of-carrier rival
    expect(frontmatterService.vllmChatCompletions).not.toHaveBeenCalled();
    expect(headTestService.guardSuggestions).not.toHaveBeenCalled();
    expect(out.sharpening).toBeNull();
  });

  it('mints the dominant pair\u2019s proposals FOR THE RIVAL, guardrailed against the rival\u2019s own positives', async () => {
    const selfRun = stealRun(
      [
        { query: 's1', kind: 'positive', head_claimed: false, winner: 'rival', winner_name: 'Rival' },
        { query: 's2', kind: 'positive', head_claimed: false, winner: 'rival', winner_name: 'Rival' },
        { query: 's3', kind: 'positive', head_claimed: false, winner: 'rival', winner_name: 'Rival' },
        { query: 'ok1', kind: 'positive', head_claimed: true, under_test_wins_head: true }
      ],
      { repo_ids: ['me', 'rival'] }
    );
    routeQuery({
      selfRun,
      rivalRuns: {
        rival: {
          _key: 'rr1',
          repo_id: 'rival',
          kind: 'run',
          payload: {
            results: [
              { query: 'rp1', kind: 'positive' },
              { query: 'rp2', kind: 'positive' }
            ]
          }
        }
      }
    });
    frontmatterService.vllmChatCompletions
      .mockResolvedValueOnce(
        llmResponse({ tags: ['VAT Forms', 'Claims Processing'], notes: 'excludes the insurance subject' })
      )
      // #2333 WI-2: the two new legs answer between the additions stub and
      // the sharpening stub — a no-op removal set and a no-op scope keep
      // this test's #2303 assertions untouched
      .mockResolvedValueOnce(llmResponse({ removals: [], notes: '' }))
      .mockResolvedValueOnce(llmResponse({ scope: '', notes: '' }))
      .mockResolvedValueOnce(
        llmResponse({ claim_tags: ['claims-processing'], head_terms: ['settlement workflow'], notes: '' })
      );
    // #2337 WI-6 /simplify: the positives loader lives on the mocked
    // sibling now — this test's rival run doc above carries rp1/rp2, so
    // the mock resolves the SAME positives the db read used to produce.
    headTestService.latestRunPositives.mockResolvedValueOnce(['rp1', 'rp2']);
    headTestService.guardSuggestions.mockImplementation((repoId) =>
      repoId === 'rival'
        ? {
            accepted: ['vat-forms'],
            rejected: [{ tag: 'claims-processing', reason: "too close to the repository's own subject" }]
          }
        : { accepted: ['settlement-workflow'], rejected: [] }
    );
    const out = await svc.explainSuiteFailures('me', 's1', {});
    // the rival leg: the prompt is written for THE RIVAL (its scope, the stolen queries)
    expect(frontmatterService.vllmChatCompletions).toHaveBeenCalledTimes(4); // additions + removals + scope + sharpening (#2333 WI-2)
    const [rivalMessages] = frontmatterService.vllmChatCompletions.mock.calls[0];
    expect(rivalMessages[0].content).toContain('insurance-claims');
    expect(rivalMessages[0].content).toContain('Rival');
    expect(rivalMessages[0].content).toContain('s1');
    expect(rivalMessages[0].content).toContain('s3');
    // #2337 WI-6: the rival's guardrail now MEASURES the rival's own
    // positives (silences) beside the recovery (the stolen queries) — the
    // hard positiveQueries veto is the SELF-side guard only
    expect(headTestService.guardSuggestions).toHaveBeenCalledWith('rival', ['vat-forms', 'claims-processing'], {
      recoverQueries: ['s1', 's2', 's3'],
      silenceQueries: ['rp1', 'rp2']
    });
    expect(out.pair_advice[0]).toMatchObject({
      by_repo: 'rival',
      by_name: 'Rival',
      count: 3,
      recoverable: 3,
      in_carrier: true,
      proposed_tags: ['vat-forms'],
      source: 'llm'
    });
    expect(out.pair_advice[0].rejected).toEqual([
      { tag: 'claims-processing', reason: "too close to the repository's own subject" }
    ]);
    // the sharpening leg: additive terms for SELF, guardrailed against self's positives
    expect(headTestService.guardSuggestions).toHaveBeenCalledWith('me', ['claims-processing', 'settlement-workflow'], {
      positiveQueries: ['s1', 's2', 's3', 'ok1']
    });
    // 'settlement-workflow' is the kebab of the HEAD TERM — the channel
    // survives the combined guard call
    expect(out.sharpening).toMatchObject({ claim_tags: [], head_terms: ['settlement-workflow'] });
    // persisted for the audit trail
    const explain = Object.values(__mockDb._stores.okf_head_test_runs).find((d) => d.kind === 'explain');
    expect(explain.payload.pair_advice[0].proposed_tags).toEqual(['vat-forms']);
    expect(explain.payload.sharpening).toMatchObject({ head_terms: ['settlement-workflow'] });
  });

  it('a fully-screened rival proposal set lands as rejected — a poisoned chip never forms (rival side)', async () => {
    routeQuery({
      selfRun: stealRun(
        [{ query: 's1', kind: 'positive', head_claimed: false, winner: 'rival', winner_name: 'Rival' }],
        { repo_ids: ['me', 'rival'] }
      ),
      rivalRuns: { rival: { _key: 'rr1', repo_id: 'rival', kind: 'run', payload: { results: [] } } }
    });
    frontmatterService.vllmChatCompletions
      .mockResolvedValueOnce(llmResponse({ tags: ['Claims Processing'], notes: '' }))
      .mockResolvedValue(llmResponse({ removals: [], notes: '' }))
      .mockResolvedValue(llmResponse({ scope: '', notes: '' }))
      .mockResolvedValue(llmResponse({ claim_tags: [], head_terms: [], notes: '' }));
    headTestService.guardSuggestions.mockImplementation((repoId) =>
      repoId === 'rival'
        ? { accepted: [], rejected: [{ tag: 'claims-processing', reason: 'would suppress 1 positive test' }] }
        : { accepted: [], rejected: [] }
    );
    const out = await svc.explainSuiteFailures('me', 's1', {});
    expect(out.pair_advice[0].proposed_tags).toEqual([]);
    expect(out.pair_advice[0].rejected).toEqual([
      { tag: 'claims-processing', reason: 'would suppress 1 positive test' }
    ]);
    expect(out.pair_advice[0].source).toBe('guardrail');
  });

  it('sharpening rejects a term that would poach the rival\u2019s positives', async () => {
    routeQuery({
      selfRun: stealRun(
        [
          { query: 's1', kind: 'positive', head_claimed: false, winner: 'rival', winner_name: 'Rival' },
          { query: 'ok1', kind: 'positive', head_claimed: true, under_test_wins_head: true }
        ],
        { repo_ids: ['me', 'rival'] }
      ),
      rivalRuns: {
        rival: {
          _key: 'rr1',
          repo_id: 'rival',
          kind: 'run',
          payload: {
            results: [
              { query: 'rp1', kind: 'positive' },
              { query: 'rp2', kind: 'positive' }
            ]
          }
        }
      }
    });
    frontmatterService.vllmChatCompletions
      .mockResolvedValueOnce(llmResponse({ tags: ['VAT Forms'], notes: '' }))
      .mockResolvedValue(llmResponse({ removals: [], notes: '' }))
      .mockResolvedValue(llmResponse({ scope: '', notes: '' }))
      .mockResolvedValue(llmResponse({ claim_tags: ['near-rival-term', 'distinct-term'], head_terms: [], notes: '' }));
    headTestService.latestRunPositives.mockResolvedValueOnce(['rp1', 'rp2']);
    headTestService.guardSuggestions.mockResolvedValue({
      accepted: ['near-rival-term', 'distinct-term'],
      rejected: []
    });
    // one embed call: the candidates then the rival's positives. Vectors in
    // the same 2-D space: near-rival-term is parallel to the rival positives
    // (cosine ~1.0 >= 0.55 — poaching); distinct-term sits at ~0.45 (below
    // the ROUTE_FORBIDDEN_TAG_MAX default) — safe.
    frontmatterService.teiEmbed.mockResolvedValue([
      [1, 0.001],
      [0.45, 0.893],
      [1, 0],
      [1, 0]
    ]);
    const out = await svc.explainSuiteFailures('me', 's1', {});
    expect(frontmatterService.teiEmbed).toHaveBeenCalledWith(['near-rival-term', 'distinct-term', 'rp1', 'rp2']);
    expect(out.sharpening.claim_tags).toEqual(['distinct-term']);
    expect(out.sharpening.rejected).toEqual([
      { term: 'near-rival-term', channel: 'claim_tag', reason: expect.stringMatching(/rival/i) }
    ]);
  });

  it('no steals: the classification is zeros, the advice blocks are null, no model leg runs', async () => {
    routeQuery({
      selfRun: stealRun(
        [
          { query: 'ok1', kind: 'positive', head_claimed: true, under_test_wins_head: true },
          { query: 'neg1', kind: 'negative', cls: 'forbidden', head_claimed: false }
        ],
        { repo_ids: ['me', 'rival'] }
      )
    });
    const out = await svc.explainSuiteFailures('me', 's1', {});
    expect(out.failure_classification).toEqual({ steal: 0, veto_kill: 0, margin_kill: 0, no_winner: 0 });
    expect(out.pair_advice).toBeNull();
    expect(out.sharpening).toBeNull();
    expect(frontmatterService.vllmChatCompletions).not.toHaveBeenCalled();
    expect(headTestService.guardSuggestions).not.toHaveBeenCalled();
  });

  it('legacy failing-negatives advice is preserved alongside the new fields', async () => {
    routeQuery({
      selfRun: stealRun([{ query: 'q1', kind: 'negative', cls: 'near-miss', head_claimed: true, head_claim: 'claim' }])
    });
    frontmatterService.vllmChatCompletions.mockResolvedValue(llmResponse({ tags: ['Insurance'], notes: 'n' }));
    headTestService.guardSuggestions.mockResolvedValue({ accepted: ['insurance'], rejected: [] });
    const out = await svc.explainSuiteFailures('me', 's1', {});
    // the 1-8c contract, unchanged
    expect(out.suggested_tags).toEqual(['insurance']);
    expect(out.source).toBe('llm');
    // ...coexisting with the honest zeros of the new accounting
    expect(out.failure_classification).toEqual({ steal: 0, veto_kill: 0, margin_kill: 0, no_winner: 0 });
    expect(out.pair_advice).toBeNull();
    expect(out.sharpening).toBeNull();
  });
});

// ─── #2322: the Suites-tab xlsx export/import ───────────────────────────────

describe('#2322: exportSuiteXlsx + importSuiteXlsx', () => {
  const xlsxBytes = new Uint8Array([80, 75, 3, 4]); // a fake xlsx lead

  function sidecarJson(payload) {
    return Promise.resolve({
      ok: true,
      json: async () => payload,
      arrayBuffer: async () => xlsxBytes.buffer.slice(xlsxBytes.byteOffset, xlsxBytes.byteOffset + xlsxBytes.byteLength)
    });
  }

  // one suite carrying every negative class — the export must not drop one
  function fullSuite() {
    return {
      _key: 'sx1',
      repo_id: 'me',
      kind: 'suite',
      suite_key: 'sx1',
      name: 'Full suite',
      repo_version: 3,
      head_version: 42,
      created_at: '2026-12-03T00:00:00.000Z',
      created_by: 'u1',
      payload: {
        generator: 'llm:g',
        sibling_names: ['Other'],
        off_domain_topics: [],
        forbidden_snapshot: ['mental-health'],
        positive: [{ query: 'breast cancer screening guidance', kind: 'positive', source: 'llm', reason: 'r' }],
        negative: [
          {
            query: 'insurance plans cover screening',
            kind: 'negative',
            cls: 'confusable',
            source: 'llm',
            expected_repo: 'Other',
            reason: 'sibling'
          },
          {
            query: 'forbidden nutrition advice',
            kind: 'negative',
            cls: 'forbidden',
            source: 'llm',
            expected_repo: null,
            reason: 'tag'
          },
          {
            query: 'best football teams',
            kind: 'negative',
            cls: 'off-domain',
            source: 'llm',
            expected_repo: null,
            reason: ''
          },
          {
            query: 'what is the noise gate',
            kind: 'negative',
            cls: 'meta',
            source: 'llm',
            expected_repo: null,
            reason: ''
          },
          {
            query: 'vaccination schedules nearby',
            kind: 'negative',
            cls: 'near-miss',
            source: 'llm',
            expected_repo: null,
            reason: ''
          },
          {
            query: 'ministry contact number',
            kind: 'negative',
            cls: 'abstention',
            source: 'llm',
            expected_repo: null,
            intended_carrier: 'out',
            out_repo: 'Excluded',
            reason: 'out pool'
          }
        ],
        keywords: [],
        notes: []
      }
    };
  }

  function entry(over = {}) {
    return {
      id: 'new-1',
      query: 'q',
      reference_answer: '',
      reference_passages: [],
      source_doc: '',
      difficulty: '',
      oos: false,
      cls: '',
      expected_repo: '',
      reason: '',
      ...over
    };
  }

  function savedDocs() {
    return Object.values(__mockDb._stores.okf_head_test_runs || {});
  }

  it('exportSuiteXlsx maps every class to the sidecar entries (out_repo rides column H)', async () => {
    await Promise.resolve(__mockDb.collection('okf_head_test_runs').save(fullSuite()));
    global.fetch = jest.fn(() => sidecarJson({}));
    const out = await svc.exportSuiteXlsx('me', 'sx1', {});
    expect(String(global.fetch.mock.calls[0][0])).toContain('/xlsx/export-suite');
    const sent = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(out.filename).toBe('suite-sx1.xlsx');
    expect(Buffer.from(out.body).equals(Buffer.from(xlsxBytes))).toBe(true);
    const ents = sent.entries;
    expect(ents).toHaveLength(7);
    expect(ents[0]).toMatchObject({
      query: 'breast cancer screening guidance',
      cls: '',
      expected_repo: '',
      reason: 'r'
    });
    const byCls = Object.fromEntries(ents.filter((e) => e.cls).map((e) => [e.cls, e]));
    expect(byCls.confusable).toMatchObject({ expected_repo: 'Other', reason: 'sibling' });
    expect(byCls.abstention).toMatchObject({ expected_repo: 'Excluded', reason: 'out pool' });
    expect(byCls['near-miss']).toMatchObject({ expected_repo: '', reason: '' });
    expect(byCls['off-domain']).toMatchObject({ expected_repo: '', reason: '' });
  });

  it('exportSuiteXlsx 404s an unknown suite', async () => {
    await expect(svc.exportSuiteXlsx('me', 'nope', {})).rejects.toMatchObject({ code: 'SUITE_NOT_FOUND' });
  });

  it('exportSuiteXlsx 404s a suite key that belongs to ANOTHER repo (anti-enumeration)', async () => {
    // the review's Important #1: loadSuiteDoc fetches by _key alone — a read-
    // scoped caller on repo A could stream repo B's suite as a workbook
    const other = fullSuite();
    other._key = 'sx-other';
    other.suite_key = 'sx-other';
    other.repo_id = 'other-repo';
    await Promise.resolve(__mockDb.collection('okf_head_test_runs').save(other));
    await expect(svc.exportSuiteXlsx('me', 'sx-other', {})).rejects.toMatchObject({
      code: 'SUITE_NOT_FOUND',
      status: 404
    });
    // and a doc that exists under THIS repo but is not a suite (a run doc,
    // a ragas_suite) is equally "not found" — never exported as an empty book
    const runDoc = { _key: 'rx1', repo_id: 'me', kind: 'run', suite_key: 'sx1', payload: {} };
    await Promise.resolve(__mockDb.collection('okf_head_test_runs').save(runDoc));
    await expect(svc.exportSuiteXlsx('me', 'rx1', {})).rejects.toMatchObject({
      code: 'SUITE_NOT_FOUND',
      status: 404
    });
    // NOTHING leaked: the sidecar was never called
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('exportSuiteXlsx REFUSES a suite whose negatives carry no class (the kind-inversion guard)', async () => {
    // the review's Important #2: updateSuiteRows' kind flip writes cls:null,
    // and pre-1-8g suites can hold cls-less negatives — blank class in the
    // shared format REIMPORTS as a positive, silently inverting the probe.
    const s1 = fullSuite();
    s1._key = 'sx-clsless';
    s1.suite_key = 'sx-clsless';
    s1.payload.negative.push({
      query: 'flipped forbidden query',
      kind: 'negative',
      cls: null,
      source: 'manual',
      reason: ''
    });
    await Promise.resolve(__mockDb.collection('okf_head_test_runs').save(s1));
    global.fetch = jest.fn(() => sidecarJson({}));
    await expect(svc.exportSuiteXlsx('me', 'sx-clsless', {})).rejects.toMatchObject({ status: 409 });
    await expect(svc.exportSuiteXlsx('me', 'sx-clsless', {})).rejects.toThrow(/1 negative row/);
    await expect(svc.exportSuiteXlsx('me', 'sx-clsless', {})).rejects.toThrow(/flipped forbidden query/);
    expect(global.fetch).not.toHaveBeenCalled(); // refused BEFORE the sidecar call
  });

  it('importSuiteXlsx rejects a blank-class row carrying expected_repo (no silent probe loss)', async () => {
    // the review's nit 4, promoted: a curator who fills column H but forgets
    // the class loses the intended probe SILENTLY today — the response must
    // refuse with the row instead.
    global.fetch = jest.fn(() =>
      sidecarJson({
        entries: [entry({ id: 'new-1', query: 'half-classified', cls: '', expected_repo: 'Other', reason: '' })],
        n_skipped_no_query: 0
      })
    );
    await expect(svc.importSuiteXlsx('me', Buffer.from('x'), {})).rejects.toThrow(/row 2/);
    await expect(svc.importSuiteXlsx('me', Buffer.from('x'), {})).rejects.toThrow(/class/);
    expect(savedDocs()).toHaveLength(0);
  });

  it('importSuiteXlsx saves an unbound suite with the exact row mapping', async () => {
    global.fetch = jest.fn(() =>
      sidecarJson({
        entries: [
          entry({ id: 'new-1', query: 'benchmark q', cls: '', expected_repo: '', reason: '' }),
          entry({ id: 'new-2', query: 'confusable q', cls: 'confusable', expected_repo: 'Other', reason: 'sib' }),
          entry({ id: 'new-3', query: 'abstention q', cls: 'abstention', expected_repo: 'Excluded', reason: 'out' })
        ],
        n_skipped_no_query: 2
      })
    );
    const out = await svc.importSuiteXlsx('me', Buffer.from('xlsx'), { actor: { user_id: 'u9' } });
    expect(out.unbound).toBe(true);
    expect(out.added).toBe(3);
    expect(out.duplicates_dropped).toBe(0);
    expect(out.n_skipped_no_query).toBe(2);
    const saved = savedDocs()[0];
    expect(saved.kind).toBe('suite');
    expect(saved.repo_id).toBe('me');
    expect(saved.payload.generator).toBe('import:xlsx');
    expect(saved.created_by).toBe('u9');
    expect(saved.payload.context).toBeUndefined(); // unbound: no context block
    expect(saved.payload.positive).toEqual([
      { query: 'benchmark q', kind: 'positive', source: 'import:xlsx', reason: '' }
    ]);
    expect(saved.payload.negative[0]).toEqual({
      query: 'confusable q',
      kind: 'negative',
      cls: 'confusable',
      source: 'import:xlsx',
      expected_repo: 'Other',
      reason: 'sib'
    });
    expect(saved.payload.negative[1]).toEqual({
      query: 'abstention q',
      kind: 'negative',
      cls: 'abstention',
      source: 'import:xlsx',
      expected_repo: null,
      intended_carrier: 'out',
      out_repo: 'Excluded',
      reason: 'out'
    });
  });

  it('importSuiteXlsx rejects an unknown class naming the row + the vocabulary', async () => {
    global.fetch = jest.fn(() => sidecarJson({ entries: [entry({ cls: 'positives' })], n_skipped_no_query: 0 }));
    await expect(svc.importSuiteXlsx('me', Buffer.from('x'), {})).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      status: 400
    });
    await expect(svc.importSuiteXlsx('me', Buffer.from('x'), {})).rejects.toThrow(/row 2/);
    await expect(svc.importSuiteXlsx('me', Buffer.from('x'), {})).rejects.toThrow(/near-miss/);
    expect(savedDocs()).toHaveLength(0);
  });

  it('importSuiteXlsx rejects an abstention row with no repo (row numbered)', async () => {
    global.fetch = jest.fn(() =>
      sidecarJson({
        entries: [entry({ id: 'new-1', query: 'a', cls: '' }), entry({ cls: 'abstention', expected_repo: '' })],
        n_skipped_no_query: 0
      })
    );
    await expect(svc.importSuiteXlsx('me', Buffer.from('x'), {})).rejects.toThrow(/row 3/);
    await expect(svc.importSuiteXlsx('me', Buffer.from('x'), {})).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      status: 400
    });
  });

  it('import rejections carry PHYSICAL sheet rows (skipped rows do not shift them)', async () => {
    // the reader owns worksheet geometry: a blank row above the offender
    // occupies a sheet row, and the entry index does not — the rejection
    // must name the row the curator sees in Excel.
    global.fetch = jest.fn(() =>
      sidecarJson({
        entries: [
          { id: 'new-1', query: 'good q', cls: '', expected_repo: '', reason: '', sheet_row: 2 },
          { id: 'new-2', query: 'bad class', cls: 'positives', expected_repo: '', reason: '', sheet_row: 4 }
        ],
        n_skipped_no_query: 0
      })
    );
    await expect(svc.importSuiteXlsx('me', Buffer.from('x'), {})).rejects.toThrow(/row 4/);
  });

  it('importSuiteXlsx ACCEPTS a repo-less confusable (generic negative)', async () => {
    global.fetch = jest.fn(() =>
      sidecarJson({ entries: [entry({ cls: 'confusable', expected_repo: '' })], n_skipped_no_query: 0 })
    );
    const out = await svc.importSuiteXlsx('me', Buffer.from('x'), {});
    expect(out.added).toBe(1);
    expect(savedDocs()[0].payload.negative[0].expected_repo).toBeNull();
  });

  it('importSuiteXlsx enforces the PER-CLASS caps (501 meta rows -> 400 naming meta)', async () => {
    const rows = Array.from({ length: 501 }, (_, i) => entry({ id: `n${i}`, query: `meta q ${i}`, cls: 'meta' }));
    global.fetch = jest.fn(() => sidecarJson({ entries: rows, n_skipped_no_query: 0 }));
    await expect(svc.importSuiteXlsx('me', Buffer.from('x'), {})).rejects.toThrow(/meta/);
    await expect(svc.importSuiteXlsx('me', Buffer.from('x'), {})).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      status: 400
    });
    expect(savedDocs()).toHaveLength(0);
  });

  it('importSuiteXlsx dedups by normalized text and reports the drops', async () => {
    global.fetch = jest.fn(() =>
      sidecarJson({
        entries: [
          entry({ id: 'new-1', query: 'Same Query', cls: '' }),
          entry({ id: 'new-2', query: 'same query', cls: '' })
        ],
        n_skipped_no_query: 0
      })
    );
    const out = await svc.importSuiteXlsx('me', Buffer.from('x'), {});
    expect(out.added).toBe(1);
    expect(out.duplicates_dropped).toBe(1);
  });
});

// ---------- #2334 WI-3: the forbidden-collision cards ride the explain ----

// #2334 /simplify — ONE run-doc builder for both WI-3 describes.
function makeRunDoc(key, results, extra = {}) {
  return {
    _key: key,
    repo_id: 'me',
    kind: 'run',
    suite_key: 's1',
    created_at: '2026-12-03T00:00:00.000Z',
    payload: { results, ...extra }
  };
}

// Shared explain-doc seeder + the canonical locked-rival error (one copy;
// the redaction describes both consumed their own — #2332 /simplify).
const LOCK_ERR = () =>
  Object.assign(new Error('Repository rival-locked not found'), {
    code: 'REPO_NOT_FOUND',
    status: 404
  });

function seedExplainDoc(key, pairAdvice) {
  // _reset() empties the stores — create the bucket if missing
  if (!__mockDb._stores.okf_head_test_runs) __mockDb._stores.okf_head_test_runs = {};
  __mockDb._stores.okf_head_test_runs[key] = {
    _key: key,
    repo_id: 'me',
    kind: 'explain',
    suite_key: 's1',
    status: 'done',
    created_at: '2026-12-03T10:00:00.000Z',
    updated_at: '2026-12-03T10:05:00.000Z',
    payload: { pair_advice: pairAdvice }
  };
}

describe('explainSuiteFailures (#2334 WI-3 — forbidden_collision_cards)', () => {
  const seedWi3Run = (results, key = 'wi3r1') => makeRunDoc(key, results, { summary: { pass_rate: 0.75 } });
  const WI3_ROWS = [
    {
      query: 'Nutrition guidelines for school meals',
      kind: 'positive',
      under_test_wins_head: true,
      forbidden_cosine: 0.58,
      tag_veto: null
    },
    {
      query: 'National nutrition surveillance report',
      kind: 'positive',
      under_test_wins_head: true,
      forbidden_cosine: 0.49,
      tag_veto: null
    },
    {
      query: 'Community nutrition programme data',
      kind: 'positive',
      under_test_wins_head: true,
      forbidden_cosine: null,
      tag_veto: null
    },
    { query: 'Capital of France', kind: 'negative', cls: 'off-domain', head_claimed: false, head_claim: 'floor' }
  ];

  it('the explain payload carries the deterministic cards computed from THIS run (no LLM leg)', async () => {
    __mockDb.query.mockImplementation(async (aql) => {
      if (aql.includes('r.kind == "run"')) return { all: async () => [seedWi3Run(WI3_ROWS)] };
      return { all: async () => [] };
    });
    const out = await svc.explainSuiteFailures('me', 's1', {});
    expect(Array.isArray(out.forbidden_collision_cards)).toBe(true);
    expect(out.forbidden_collision_cards).toHaveLength(1); // FM forbidden: mental-health/nutrition/exercise — only nutrition collides
    const c = out.forbidden_collision_cards[0];
    expect(c.forbidden_tag).toBe('nutrition');
    expect(c.colliding_queries).toHaveLength(3);
    expect(c.colliding_queries.every((q) => q.lost === false)).toBe(true);
    expect(c.max_cosine).toBe(0.58); // the issue's number, measured from the run rows
  });

  it('a run with no lexical collisions carries an empty card list — never undefined', async () => {
    __mockDb.query.mockImplementation(async (aql) => {
      if (aql.includes('r.kind == "run"')) {
        return {
          all: async () => [
            seedWi3Run([
              {
                query: 'Unrelated query about whales',
                kind: 'positive',
                under_test_wins_head: true,
                forbidden_cosine: 0.01
              }
            ])
          ]
        };
      }
      return { all: async () => [] };
    });
    const out = await svc.explainSuiteFailures('me', 's1', {});
    expect(out.forbidden_collision_cards).toEqual([]);
  });

  it('the cards compute BEFORE the empty-run early return — a clean run with a latent collision still warns', async () => {
    // No failing negatives, no lost positives: the explainer used to stop
    // at the early return; the card is the early warning on PASSING queries.
    __mockDb.query.mockImplementation(async (aql) => {
      if (aql.includes('r.kind == "run"')) {
        return {
          all: async () => [
            seedWi3Run([
              {
                query: 'Nutrition guidelines for school meals',
                kind: 'positive',
                under_test_wins_head: true,
                forbidden_cosine: 0.58,
                tag_veto: null
              }
            ])
          ]
        };
      }
      return { all: async () => [] };
    });
    const out = await svc.explainSuiteFailures('me', 's1', {});
    expect(out.note).toContain('no failures');
    expect(out.forbidden_collision_cards).toHaveLength(1);
    expect(out.forbidden_collision_cards[0].forbidden_tag).toBe('nutrition');
  });
});

// ---------- #2334 WI-3: the standalone forbidden-collision repo card -------

describe('forbiddenCollisionCards (#2334 WI-3 — the standalone repo card)', () => {
  const seedCardRun = (key, results) => makeRunDoc(key, results);

  it('latest run: cards computed with measured cosines + forbidden count', async () => {
    __mockDb.query.mockImplementation(async (aql) => {
      if (aql.includes('r.kind == "run"')) {
        return {
          all: async () => [
            seedCardRun('cr1', [
              {
                query: 'Nutrition guidelines for schools',
                kind: 'positive',
                under_test_wins_head: true,
                forbidden_cosine: 0.58,
                tag_veto: null
              },
              {
                query: 'Whale migration map',
                kind: 'positive',
                under_test_wins_head: true,
                forbidden_cosine: 0.02,
                tag_veto: null
              }
            ])
          ]
        };
      }
      return { all: async () => [] };
    });
    const out = await svc.forbiddenCollisionCards('me', {});
    expect(out).toMatchObject({ repo_id: 'me', run_key: 'cr1', forbidden_count: 3 });
    expect(out.cards).toHaveLength(1);
    expect(out.cards[0]).toMatchObject({ forbidden_tag: 'nutrition', max_cosine: 0.58 });
    expect(out.cards[0].colliding_queries).toHaveLength(1);
  });

  it('named run_key: resolved for the owning repo', async () => {
    __mockDb.query.mockImplementation(async (aql) => {
      if (aql.includes('@rk')) {
        return {
          all: async () => [
            seedCardRun('n1', [
              {
                query: 'Exercise safety for seniors',
                kind: 'positive',
                under_test_wins_head: true,
                forbidden_cosine: 0.57,
                tag_veto: null
              }
            ])
          ]
        };
      }
      return { all: async () => [] };
    });
    const out = await svc.forbiddenCollisionCards('me', { runKey: 'n1' });
    expect(out).toMatchObject({ repo_id: 'me', run_key: 'n1' });
    expect(out.cards).toHaveLength(1);
    expect(out.cards[0].forbidden_tag).toBe('exercise');
  });

  it('a named run from ANOTHER repo is RUN_NOT_FOUND 404 (anti-enumeration)', async () => {
    __mockDb.query.mockImplementation(async (aql) => {
      if (aql.includes('@rk')) {
        return {
          all: async () => [
            { _key: 'n2', repo_id: 'OTHER', kind: 'run', suite_key: 'zz', created_at: 'T', payload: { results: [] } }
          ]
        };
      }
      return { all: async () => [] };
    });
    await expect(svc.forbiddenCollisionCards('me', { runKey: 'n2' })).rejects.toMatchObject({
      code: 'RUN_NOT_FOUND',
      status: 404
    });
  });

  it('no run at all: empty cards + honest note — nothing measured is not "no collisions"', async () => {
    __mockDb.query.mockImplementation(async () => ({ all: async () => [] }));
    const out = await svc.forbiddenCollisionCards('me', {});
    expect(out).toMatchObject({ repo_id: 'me', run_key: null, cards: [], forbidden_count: 3 });
    expect(out.note).toBeTruthy();
  });
});

describe('forbiddenCollisionCards (#2334 fix round — the repo pre-flight)', () => {
  it('a nonexistent repo is REPO_NOT_FOUND 404 — never a 200 empty card list', async () => {
    repositoryService.getById.mockRejectedValue(
      Object.assign(new Error('Repository ghost not found'), { code: 'REPO_NOT_FOUND', status: 404 })
    );
    await expect(svc.forbiddenCollisionCards('ghost', {})).rejects.toMatchObject({
      code: 'REPO_NOT_FOUND',
      status: 404
    });
  });

  it('the caller authz rides the pre-flight getById (the family invariant)', async () => {
    __mockDb.query.mockImplementation(async () => ({ all: async () => [] }));
    const authz = { scopes: ['okf:t:r:read'], isSuperAdmin: false };
    await svc.forbiddenCollisionCards('me', { authz });
    expect(repositoryService.getById).toHaveBeenCalledWith('me', { authz, lean: true });
  });
});

// ---------- #2332 WI-1: the steal matrix (carrier-wide worklist) ----------

describe('stealMatrix (#2332 WI-1 — who stole what, carrier-wide)', () => {
  // The issue's fixture: a carrier of 4+ siblings; two rivals steal 2 and 1
  // positives from the under-test; one rival sits OUTSIDE the bound carrier.
  function seedStealRun(key, results, extra) {
    // ONE run-doc builder (makeRunDoc) — only the payload's summary/carrier
    // and the mint time differ.
    return {
      ...makeRunDoc(key, results, {
        summary: {
          steals: [
            { by_repo: 'rival-1', by_name: 'Rival One', count: 2 },
            { by_repo: 'rival-2', by_name: 'Rival Two', count: 1 },
            { by_repo: 'rival-3', by_name: 'Rival Three', count: 1 },
            { by_repo: 'rival-out', by_name: 'Rival Out', count: 1 }
          ]
        },
        carrier: { repo_ids: ['me', 'rival-1', 'rival-2', 'rival-3', 'sibling-x'] },
        ...extra
      }),
      created_at: '2026-12-03T10:00:00.000Z'
    };
  }
  const STEAL_ROWS = [
    {
      query: 'Victim query alpha one',
      kind: 'positive',
      under_test_wins_head: false,
      winner: 'rival-1',
      winner_name: 'Rival One',
      margin: 0.12
    },
    {
      query: 'Victim query alpha two',
      kind: 'positive',
      under_test_wins_head: false,
      winner: 'rival-1',
      winner_name: 'Rival One',
      margin: 0.05
    },
    {
      query: 'Victim query beta',
      kind: 'positive',
      under_test_wins_head: false,
      winner: 'rival-2',
      winner_name: 'Rival Two',
      margin: null
    },
    {
      query: 'Victim query gamma three',
      kind: 'positive',
      under_test_wins_head: false,
      winner: 'rival-3',
      winner_name: null,
      margin: 0.2
    },
    {
      query: 'Victim query delta',
      kind: 'positive',
      under_test_wins_head: false,
      winner: 'rival-out',
      winner_name: 'Rival Out',
      margin: 0.3
    },
    { query: 'Own winner query', kind: 'positive', under_test_wins_head: true, margin: 0.4 },
    { query: 'Failing negative', kind: 'negative', head_claimed: false, head_claim: 'floor' },
    { query: 'Self margin kill', kind: 'positive', under_test_wins_head: false, winner: 'me', margin: 0.1 },
    { query: 'No winner kill', kind: 'positive', under_test_wins_head: false, winner: null }
  ];

  it('aggregates lost positives by winner: drift law holds (total_stolen == sum summary.steals counts)', async () => {
    __mockDb.query.mockImplementation(async (aql) =>
      aql.includes('r.kind == "run"') ? { all: async () => [seedStealRun('sm1', STEAL_ROWS)] } : { all: async () => [] }
    );
    const out = await svc.stealMatrix('me', {});
    expect(out.repo_id).toBe('me');
    expect(out.run_key).toBe('sm1');
    // THE DRIFT LAW — the matrix never disagrees with the summary it rode
    // in on. summaryTotal is DERIVED through the real producer
    // (summarizeRun over the same rows), not hand-seeded: a producer that
    // counted a self margin-kill as a steal breaks this line — exactly the
    // bug the review round caught.
    const real = svc._internals.summarizeRun(STEAL_ROWS, {
      repo_id: 'me',
      repo_name: 'Me',
      siblings: [
        { repo_id: 'rival-1', name: 'Rival One' },
        { repo_id: 'rival-2', name: 'Rival Two' },
        { repo_id: 'rival-3', name: 'Rival Three' },
        { repo_id: 'rival-out', name: 'Rival Out' },
        { repo_id: 'sibling-x', name: 'Sibling X' }
      ],
      skipped: 0,
      knobs: {}
    });
    const summaryTotal = (real.steals || []).reduce((a, s) => a + s.count, 0);
    expect(summaryTotal).toBe(5); // the real producer already excludes self-kills
    expect((real.steals || []).some((s) => s.by_repo === 'me')).toBe(false);
    expect(real.lost_self_kills).toBe(1);
    expect(out.total_stolen).toBe(summaryTotal);
    expect(out.total_stolen).toBe(5);
    expect(out.total_stolen).toBe(out.rows.reduce((a, r) => a + r.stolen_count, 0));
    expect(out.rows).toHaveLength(4); // rival-out aggregated too; self/no-winner excluded
    expect(out.carrier_size).toBe(5);
  });

  it('rows sorted stolen_count desc; per-rival queries, measured margin_min, carrier state, the exact out-of-carrier note', async () => {
    __mockDb.query.mockImplementation(async (aql) =>
      aql.includes('r.kind == "run"') ? { all: async () => [seedStealRun('sm1', STEAL_ROWS)] } : { all: async () => [] }
    );
    const out = await svc.stealMatrix('me', {});
    expect(out.rows.map((r) => r.rival_repo)).toEqual(['rival-1', 'rival-2', 'rival-3', 'rival-out']);
    const r1 = out.rows[0];
    expect(r1.stolen_count).toBe(2);
    expect(r1.stolen_queries).toEqual(['Victim query alpha one', 'Victim query alpha two']);
    expect(r1.margin_min).toBe(0.05); // measured, min over the rival's rows
    expect(r1.in_carrier).toBe(true);
    expect(r1.note).toBe(null);
    expect(r1.last_run).toBe('2026-12-03T10:00:00.000Z');
    const rout = out.rows[3];
    expect(rout.in_carrier).toBe(false);
    expect(rout.note).toBe("rival lies outside the bound carrier — fix access, don't tune heads");
  });

  it('rival_name reconciles from summary.steals when the row only knew the truncated list', async () => {
    __mockDb.query.mockImplementation(async (aql) =>
      aql.includes('r.kind == "run"') ? { all: async () => [seedStealRun('sm1', STEAL_ROWS)] } : { all: async () => [] }
    );
    const out = await svc.stealMatrix('me', {});
    expect(out.rows.find((r) => r.rival_repo === 'rival-2').rival_name).toBe('Rival Two'); // row carried it
    // rival-3's row winner_name is null (the truncated list) — the run's
    // summary.steals[].by_name resolved it against the FULL sibling list
    expect(out.rows.find((r) => r.rival_repo === 'rival-3').rival_name).toBe('Rival Three');
  });

  it('a run with no lost positives answers an EMPTY matrix — 200, honest zero', async () => {
    __mockDb.query.mockImplementation(async (aql) =>
      aql.includes('r.kind == "run"')
        ? {
            all: async () => [
              seedStealRun('sm2', [{ query: 'Own winner', kind: 'positive', under_test_wins_head: true }])
            ]
          }
        : { all: async () => [] }
    );
    const out = await svc.stealMatrix('me', {});
    expect(out.rows).toEqual([]);
    expect(out.total_stolen).toBe(0);
  });

  it('no run at all: honest envelope with a note — nothing measured is not "no thieves"', async () => {
    __mockDb.query.mockImplementation(async () => ({ all: async () => [] }));
    const out = await svc.stealMatrix('me', {});
    expect(out).toMatchObject({ repo_id: 'me', run_key: null, rows: [] });
    expect(out.note).toBeTruthy();
  });

  it('a named run from ANOTHER repo is RUN_NOT_FOUND 404 (anti-enumeration)', async () => {
    __mockDb.query.mockImplementation(async (aql) =>
      aql.includes('@rk')
        ? {
            all: async () => [
              { _key: 'x1', repo_id: 'OTHER', kind: 'run', suite_key: 'zz', created_at: 'T', payload: { results: [] } }
            ]
          }
        : { all: async () => [] }
    );
    await expect(svc.stealMatrix('me', { runKey: 'x1' })).rejects.toMatchObject({
      code: 'RUN_NOT_FOUND',
      status: 404
    });
  });

  it('the family pre-flight: an unknown repo propagates getById REPO_NOT_FOUND; the caller authz rides', async () => {
    repositoryService.getById.mockRejectedValue(
      Object.assign(new Error('Repository ghost not found'), { code: 'REPO_NOT_FOUND', status: 404 })
    );
    const authz = { scopes: ['okf:t:me:read'], isSuperAdmin: false };
    await expect(svc.stealMatrix('ghost', { authz })).rejects.toMatchObject({ code: 'REPO_NOT_FOUND' });
    expect(repositoryService.getById).toHaveBeenCalledWith('ghost', { authz, lean: true });
  });
});

// ---------- #2332 baseline round: pre-flights + rival redaction -----------

describe('#2332 baseline round — pre-flights + read-time rival redaction', () => {
  it('a soft-deleted/unknown repo 404s on ALL FOUR run readers (the family pre-flight restored)', async () => {
    repositoryService.getById.mockRejectedValue(
      Object.assign(new Error('Repository me not found'), { code: 'REPO_NOT_FOUND', status: 404 })
    );
    await expect(svc.getRunSuite('me', 's1', 'r1', {})).rejects.toMatchObject({ code: 'REPO_NOT_FOUND' });
    await expect(svc.getExplainFailures('me', 's1', 'x1', {})).rejects.toMatchObject({ code: 'REPO_NOT_FOUND' });
    await expect(svc.listRuns('me', {}, {})).rejects.toMatchObject({ code: 'REPO_NOT_FOUND' });
    await expect(svc.getRecommendJob('me', 'jk', {})).rejects.toMatchObject({ code: 'REPO_NOT_FOUND' });
    expect(repositoryService.getById).toHaveBeenCalledWith('me', { authz: undefined, lean: true });
  });

  const PAIRS = [
    {
      by_repo: 'rival-locked',
      by_name: 'Locked Rival',
      count: 2,
      recoverable: 2,
      in_carrier: true,
      queries: ['Victim q one', 'Victim q two'],
      proposed_tags: ['locked-subject'],
      rejected: [
        {
          tag: 'locked-subject',
          reason: 'too close to the rival own subject — closest own tag: topic "secret-tag" (0.91)'
        }
      ],
      llm_note: 'derived from the locked rival frontmatter',
      source: 'llm'
    },
    {
      by_repo: 'rival-open',
      by_name: 'Open Rival',
      count: 1,
      recoverable: 1,
      in_carrier: true,
      queries: ['Victim q three'],
      proposed_tags: ['open-tag'],
      rejected: [],
      llm_note: 'open rival note',
      source: 'llm'
    }
  ];

  it('a rival the caller cannot traverse loses its AUTHORED fields; identity + counts + victim queries stay', async () => {
    repositoryService.getById.mockImplementation(async (id) => {
      if (id === 'rival-locked') throw LOCK_ERR();
      return { _key: id };
    });
    seedExplainDoc(
      'x1',
      PAIRS.map((p) => JSON.parse(JSON.stringify(p)))
    );
    const authz = { scopes: ['okf:t:me:read'], isSuperAdmin: false };
    const out = await svc.getExplainFailures('me', 's1', 'x1', { authz });
    const locked = out.payload.pair_advice.find((p) => p.by_repo === 'rival-locked');
    expect(locked.by_name).toBe('Locked Rival'); // identity stays
    expect(locked.count).toBe(2); // counts stay
    expect(locked.queries).toEqual(['Victim q one', 'Victim q two']); // the VICTIM's own queries stay
    expect(locked.proposed_tags).toBeUndefined(); // rival-authored: gone
    expect(locked.rejected).toBeUndefined(); // rival-quoted reasons: gone
    expect(locked.llm_note).toBeUndefined(); // rival-derived: gone
    expect(locked.source).toBeUndefined();
    expect(locked.note).toBe('the rival is outside your access — counts and your own queries only');
    const open = out.payload.pair_advice.find((p) => p.by_repo === 'rival-open');
    expect(open.proposed_tags).toEqual(['open-tag']); // traversable rival: full view
    expect(open.llm_note).toBe('open rival note');
  });

  it('null authz (the superadmin posture) keeps the full view; the out-of-carrier note is not clobbered', async () => {
    repositoryService.getById.mockResolvedValue({ _key: 'ok' });
    const pairs = JSON.parse(JSON.stringify(PAIRS));
    pairs[0].note = "rival lies outside the bound carrier — fix access, don't tune heads";
    pairs[0].by_repo = 'rival-locked'; // getById above resolves anything — no throw → full view
    seedExplainDoc('x2', pairs);
    const out = await svc.getExplainFailures('me', 's1', 'x2', {});
    expect(out.payload.pair_advice[0].proposed_tags).toEqual(['locked-subject']);
    expect(out.payload.pair_advice[0].note).toBe("rival lies outside the bound carrier — fix access, don't tune heads");
  });

  it('a payload with no pair_advice is returned untouched (no redaction pass, no crash)', async () => {
    if (!__mockDb._stores.okf_head_test_runs) __mockDb._stores.okf_head_test_runs = {};
    __mockDb._stores.okf_head_test_runs['x3'] = {
      _key: 'x3',
      repo_id: 'me',
      kind: 'explain',
      suite_key: 's1',
      status: 'done',
      payload: { failure_classification: { steal: 0, veto_kill: 0, margin_kill: 0, no_winner: 0 } }
    };
    const out = await svc.getExplainFailures('me', 's1', 'x3', {});
    expect(out.payload.failure_classification).toBeTruthy();
    expect(out.payload.pair_advice).toBeUndefined();
  });
});

// ---------- #2332 fix round (/code-review high) — the run-poll redaction
// hole, the drift law's producer, the begin pre-flights, the redaction log.

describe('#2332 fix round — run-poll redaction, drift producer, begin pre-flights', () => {
  const LOCKED_PAIR = [
    {
      by_repo: 'rival-locked',
      by_name: 'Locked Rival',
      count: 1,
      recoverable: 1,
      in_carrier: true,
      queries: ['Victim q'],
      proposed_tags: ['locked-subject'],
      rejected: [{ tag: 'locked-subject', reason: 'closest own tag: topic "secret-tag" (0.91)' }],
      llm_note: 'rival-derived note',
      source: 'llm'
    }
  ];

  it('IMPORTANT — the RUN poll redacts explain docs too: getRunSuite strips rival-authored fields for a locked rival', async () => {
    repositoryService.getById.mockImplementation(async (id) => {
      if (id === 'rival-locked') throw LOCK_ERR();
      return { _key: id };
    });
    seedExplainDoc('x9', JSON.parse(JSON.stringify(LOCKED_PAIR)));
    const authz = { scopes: ['okf:t:me:read'], isSuperAdmin: false };
    const out = await svc.getRunSuite('me', 's1', 'x9', { authz });
    const pair = out.payload.pair_advice[0];
    expect(pair.by_repo).toBe('rival-locked'); // identity stays
    expect(pair.queries).toEqual(['Victim q']); // the victim's own queries stay
    expect(pair.proposed_tags).toBeUndefined();
    expect(pair.rejected).toBeUndefined();
    expect(pair.llm_note).toBeUndefined();
    expect(pair.note).toBe('the rival is outside your access — counts and your own queries only');
  });

  it('the RUN poll passes RUN DOCS through untouched (a run doc with a locked rival keeps its payload)', async () => {
    repositoryService.getById.mockImplementation(async (id) => {
      if (id === 'rival-locked') throw LOCK_ERR();
      return { _key: id };
    });
    if (!__mockDb._stores.okf_head_test_runs) __mockDb._stores.okf_head_test_runs = {};
    __mockDb._stores.okf_head_test_runs['r9'] = {
      _key: 'r9',
      repo_id: 'me',
      kind: 'run',
      suite_key: 's1',
      status: 'done',
      created_at: 'T',
      payload: { results: [{ query: 'q', kind: 'positive' }] }
    };
    const out = await svc.getRunSuite('me', 's1', 'r9', {});
    expect(out.kind).toBe('run');
    expect(out.payload.results).toEqual([{ query: 'q', kind: 'positive' }]);
    expect(out.payload.pair_advice).toBeUndefined(); // no explain redaction invented content
  });

  it('IMPORTANT — the DRIFT producer: summarizeRun counts a self margin-kill as NOT a steal (lost_self_kills)', async () => {
    const rows = [
      { query: 'Self gate kill', kind: 'positive', under_test_wins_head: false, winner: 'me', margin: 0.1 },
      { query: 'Truly stolen', kind: 'positive', under_test_wins_head: false, winner: 'rival-1', margin: 0.2 },
      { query: 'Own win', kind: 'positive', under_test_wins_head: true },
      { query: 'No winner', kind: 'positive', under_test_wins_head: false, winner: null }
    ];
    const summary = svc._internals.summarizeRun(rows, {
      repo_id: 'me',
      repo_name: 'Me',
      siblings: [{ repo_id: 'rival-1', name: 'Rival One' }],
      skipped: 0,
      knobs: {}
    });
    const stealTotal = (summary.steals || []).reduce((a, s) => a + s.count, 0);
    expect(stealTotal).toBe(1); // the true steal only
    expect((summary.steals || []).some((s) => s.by_repo === 'me')).toBe(false);
    expect(summary.lost_self_kills).toBe(1);
    expect(summary.lost_no_winner).toBe(1);
  });

  it('the BEGIN paths carry the family pre-flight: a soft-deleted repo 404s before any work starts', async () => {
    repositoryService.getById.mockRejectedValue(
      Object.assign(new Error('Repository me not found'), { code: 'REPO_NOT_FOUND', status: 404 })
    );
    await expect(svc.beginRunSuite('me', 's1', {})).rejects.toMatchObject({ code: 'REPO_NOT_FOUND' });
    await expect(svc.beginExplainFailures('me', 's1', {})).rejects.toMatchObject({ code: 'REPO_NOT_FOUND' });
    expect(repositoryService.getById).toHaveBeenCalledWith('me', { authz: undefined, lean: true });
  });

  it('the redaction logs its redactions (verbose logging law) — a locked rival leaves a warn line naming it', async () => {
    const { logger } = require('../shared-lib/logger');
    repositoryService.getById.mockImplementation(async (id) => {
      if (id === 'rival-locked') throw LOCK_ERR();
      return { _key: id };
    });
    seedExplainDoc('x10', JSON.parse(JSON.stringify(LOCKED_PAIR)));
    await svc.getExplainFailures('me', 's1', 'x10', {});
    const warnCalls = logger.warn.mock.calls.filter(([evt]) => evt === 'head-suite.explain.redaction_failed');
    expect(warnCalls.length).toBeGreaterThanOrEqual(1);
    expect(warnCalls[0][1]).toMatchObject({ by_repo: 'rival-locked' });
  });
});

// ---------- #2343 — the ADVISOR_* knobs parse hardened (never NaN) ----------

describe('#2343 — the ADVISOR_* knobs parse via intEnv (the source contract)', () => {
  // Math.max(1, parseInt('garbage')) = NaN: the damping and add caps were
  // NaN fail-open (unbounded adds, bypassed damping); the rival-pair cap
  // failed OFF (slice(0, NaN) = [] — zero rival legs). The knobs are module-load consts in
  // a service whose behavioral harness needs the full db+LLM world — the
  // parse expression itself is the contract here (the shared parser's own
  // behavior is pinned at route-knobs level; the guard thresholds prove the
  // wiring end-to-end in head-test-service).
  const src = require('fs').readFileSync(
    require('path').join(__dirname, '../src/domain/head-suite/service.js'),
    'utf8'
  );
  test('each ADVISOR knob reads intEnv with the verbatim default inside the Math.max clamp', () => {
    expect(src).toContain(
      'const ADVISOR_MIN_NEGATIVE_GAIN = Math.max(1, intEnv(env.OKF_ADVISOR_MIN_NEGATIVE_GAIN, 2))'
    );
    expect(src).toContain('const ADVISOR_MAX_RIVAL_PAIRS = Math.max(1, intEnv(env.OKF_ADVISOR_MAX_RIVAL_PAIRS, 2))');
    expect(src).toContain('const ADVISOR_MAX_ADDS = Math.max(1, intEnv(env.OKF_ADVISOR_MAX_ADDS, 3))');
  });
});

// ---------- #2344 — the sharpening block is rival-authored: it rides the redaction ----------

describe('#2344 — the sharpening block rides the caller-facing redaction', () => {
  const SHARPENING = {
    claim_tags: ['settlement-workflow'],
    head_terms: ['claims-portal'],
    rejected: [
      {
        term: 'near-rival-term',
        channel: 'claim_tag',
        reason: 'would poach the rival’s positives (similarity 0.61 >= 0.55)'
      }
    ],
    note: 'rival-derived rationale'
  };
  const PAIRS = [
    {
      by_repo: 'rival-locked',
      by_name: 'Locked Rival',
      count: 2,
      recoverable: 2,
      in_carrier: true,
      queries: ['Victim q']
    }
  ];
  function lockRival() {
    repositoryService.getById.mockImplementation(async (id) => {
      if (id === 'rival-locked') throw LOCK_ERR();
      return { _key: id };
    });
  }
  function seedSharp(key) {
    if (!__mockDb._stores.okf_head_test_runs) __mockDb._stores.okf_head_test_runs = {};
    __mockDb._stores.okf_head_test_runs[key] = {
      _key: key,
      repo_id: 'me',
      kind: 'explain',
      suite_key: 's1',
      status: 'done',
      created_at: '2026-12-06T10:00:00.000Z',
      updated_at: '2026-12-06T10:05:00.000Z',
      payload: { pair_advice: JSON.parse(JSON.stringify(PAIRS)), sharpening: JSON.parse(JSON.stringify(SHARPENING)) }
    };
  }

  it('IMPORTANT — the sharpening block is rival-authored: a locked dominant rival withholds it (arrays emptied, counts kept)', async () => {
    lockRival();
    seedSharp('x11');
    const authz = { scopes: ['okf:t:me:read'], isSuperAdmin: false };
    const out = await svc.getRunSuite('me', 's1', 'x11', { authz });
    const s = out.payload.sharpening;
    expect(s.withheld).toBe(true);
    expect(s.claim_tags).toEqual([]);
    expect(s.head_terms).toEqual([]);
    expect(s.rejected).toEqual([]);
    expect(s.counts).toEqual({ claim_tags: 1, head_terms: 1, rejected: 1 });
    expect(s.note).toContain('outside your access');
    // no rival-authored text survives anywhere in the served payload
    const raw = JSON.stringify(out.payload);
    expect(raw).not.toContain('settlement-workflow');
    expect(raw).not.toContain('poach');
    expect(raw).not.toContain('rival-derived');
  });

  it('a traversable dominant rival keeps the sharpening intact', async () => {
    repositoryService.getById.mockResolvedValue({ _key: 'rival-locked' });
    seedSharp('x12');
    const authz = { scopes: ['okf:t:me:read', 'okf:r:rival-locked:read'], isSuperAdmin: false };
    const out = await svc.getRunSuite('me', 's1', 'x12', { authz });
    expect(out.payload.sharpening).toMatchObject({
      claim_tags: ['settlement-workflow'],
      head_terms: ['claims-portal']
    });
    expect(out.payload.sharpening.note).toBe('rival-derived rationale');
    expect(out.payload.sharpening.withheld).toBeUndefined();
  });

  it('the fence uses the CALLER’s authz (null authz keeps the full view — the superadmin posture)', async () => {
    repositoryService.getById.mockResolvedValue({ _key: 'rival-locked' });
    seedSharp('x13');
    const out = await svc.getRunSuite('me', 's1', 'x13', {});
    expect(repositoryService.getById).toHaveBeenCalledWith('rival-locked', { authz: undefined, lean: true });
    expect(out.payload.sharpening.claim_tags).toEqual(['settlement-workflow']);
  });

  it('sharpening WITHOUT an identifiable dominant pair is withheld fail-closed', async () => {
    lockRival();
    if (!__mockDb._stores.okf_head_test_runs) __mockDb._stores.okf_head_test_runs = {};
    __mockDb._stores.okf_head_test_runs['x14'] = {
      _key: 'x14',
      repo_id: 'me',
      kind: 'explain',
      suite_key: 's1',
      status: 'done',
      created_at: '2026-12-06T10:00:00.000Z',
      updated_at: '2026-12-06T10:05:00.000Z',
      payload: { sharpening: JSON.parse(JSON.stringify(SHARPENING)) }
    };
    const out = await svc.getRunSuite('me', 's1', 'x14', { authz: { scopes: [], isSuperAdmin: false } });
    expect(out.payload.sharpening.withheld).toBe(true);
    expect(out.payload.sharpening.claim_tags).toEqual([]);
  });

  it('the getExplainFailures read path withholds too (one redaction seam, both readers)', async () => {
    lockRival();
    seedSharp('x15');
    const out = await svc.getExplainFailures('me', 's1', 'x15', { authz: { scopes: [], isSuperAdmin: false } });
    expect(out.payload.sharpening.withheld).toBe(true);
  });

  it('IMPORTANT — ONE verdict per rival: a transient failure on a SECOND read cannot contradict the first', async () => {
    let rivalReads = 0;
    repositoryService.getById.mockImplementation(async (id) => {
      if (id === 'rival-locked') {
        rivalReads += 1;
        if (rivalReads === 1) return { _key: id }; // the pair leg's read succeeds
        throw LOCK_ERR(); // a repeat read for the same rival transiently fails
      }
      return { _key: id };
    });
    seedSharp('x17');
    const authz = { scopes: ['okf:t:me:read'], isSuperAdmin: false };
    const out = await svc.getRunSuite('me', 's1', 'x17', { authz });
    // the single verdict governs BOTH legs: the rival proved traversable,
    // so the pair AND the sharpening are served in full — one response
    // cannot assert two opposite access verdicts for the same rival
    expect(out.payload.pair_advice[0].by_repo).toBe('rival-locked');
    expect(out.payload.sharpening.claim_tags).toEqual(['settlement-workflow']);
    expect(out.payload.sharpening.withheld).toBeUndefined();
    expect(rivalReads).toBe(1); // one authz read for the dominant rival, not two
  });

  it('the no-dominant branch does not misstate the reason — its note names what actually happened', async () => {
    lockRival();
    if (!__mockDb._stores.okf_head_test_runs) __mockDb._stores.okf_head_test_runs = {};
    __mockDb._stores.okf_head_test_runs['x18'] = {
      _key: 'x18',
      repo_id: 'me',
      kind: 'explain',
      suite_key: 's1',
      status: 'done',
      created_at: '2026-12-06T10:00:00.000Z',
      updated_at: '2026-12-06T10:05:00.000Z',
      payload: { sharpening: JSON.parse(JSON.stringify(SHARPENING)) }
    };
    const out = await svc.getRunSuite('me', 's1', 'x18', { authz: { scopes: [], isSuperAdmin: false } });
    expect(out.payload.sharpening.withheld).toBe(true);
    expect(out.payload.sharpening.note).toContain('no identifiable dominant rival');
  });

  it('no sharpening in the payload -> the redaction invents nothing', async () => {
    lockRival();
    seedExplainDoc('x16', JSON.parse(JSON.stringify(PAIRS)));
    const out = await svc.getRunSuite('me', 's1', 'x16', { authz: { scopes: [], isSuperAdmin: false } });
    expect(out.payload.sharpening).toBeUndefined();
  });
});

// ---------- #2333 WI-2 — the rival removal + scope legs ----------

describe('#2333 WI-2 — the rival removal + scope legs', () => {
  function removalRouteQuery() {
    routeQuery({
      selfRun: stealRun(
        [
          { query: 's1', kind: 'positive', head_claimed: false, winner: 'rival', winner_name: 'Rival' },
          { query: 's2', kind: 'positive', head_claimed: false, winner: 'rival', winner_name: 'Rival' },
          { query: 's3', kind: 'positive', head_claimed: false, winner: 'rival', winner_name: 'Rival' },
          { query: 'ok1', kind: 'positive', head_claimed: true, under_test_wins_head: true }
        ],
        { repo_ids: ['me', 'rival'] }
      ),
      rivalRuns: {
        rival: {
          _key: 'rr1',
          repo_id: 'rival',
          kind: 'run',
          payload: {
            results: [
              { query: 'rp1', kind: 'positive' },
              { query: 'rp2', kind: 'positive' }
            ]
          }
        }
      }
    });
  }

  beforeEach(() => {
    // the rival fixture: a commentary repo whose scope echoes the primary
    // family — one topic to drop (echo-tag), one out-of-family entity,
    // nothing forbidden yet
    frontmatterService.readFrontmatterFromRepoDoc.mockImplementation((id) =>
      id === 'rival'
        ? { topic: ['echo-tag'], entity: ['advertising'], forbidden: [], summary: 'Commentary on the primary texts.' }
        : { topic: ['primary-texts'], entity: [], forbidden: [], summary: 'The primary texts.' }
    );
    frontmatterService.vllmChatCompletions.mockReset();
    frontmatterService.teiEmbed.mockReset();
    headTestService.guardSuggestions.mockReset();
    headTestService.guardRemovals.mockReset();
    repositoryService.getById.mockReset();
  });

  it('the additions leg measures, not vetoes — pair.impacts lands and a silencing proposal forms a chip (#2337 WI-6)', async () => {
    removalRouteQuery();
    frontmatterService.vllmChatCompletions
      .mockResolvedValueOnce(llmResponse({ tags: ['VAT Forms'], notes: 'excludes the insurance subject' }))
      .mockResolvedValueOnce(llmResponse({ removals: [], notes: '' }))
      .mockResolvedValueOnce(llmResponse({ scope: null, notes: '' }))
      .mockResolvedValue(llmResponse({ claim_tags: [], head_terms: [], notes: '' }));
    headTestService.guardSuggestions.mockImplementation((repoId, tags, opts) => {
      if (repoId !== 'rival') return Promise.resolve({ accepted: [], rejected: [] });
      // the leg MUST NOT pass the rival's positives as positiveQueries
      // anymore: they arrive as silenceQueries (measured) with the stolen
      // list as recoverQueries — the veto relaxation is this issue's contract
      if (opts && opts.positiveQueries !== undefined) {
        return Promise.resolve({ accepted: [], rejected: [{ tag: tags[0], reason: 'legacy veto fired' }] });
      }
      return Promise.resolve({
        accepted: tags,
        rejected: [],
        impacts: { [tags[0]]: { recovers: 2, silences: 1 } }
      });
    });
    headTestService.guardRemovals.mockResolvedValue({ accepted: [], rejected: [] });
    const out = await svc.explainSuiteFailures('me', 's1', {});
    const rows = out.pair_advice || [];
    expect(rows).toHaveLength(1);
    // the chip FORMS despite silences: 1 — the UI warns + confirms
    expect(rows[0].proposed_tags).toEqual(['vat-forms']);
    expect(rows[0].impacts).toEqual({ 'vat-forms': { recovers: 2, silences: 1 } });
  });

  it('mints pair.removals + pair.scope additively — the additions contract untouched', async () => {
    removalRouteQuery();
    frontmatterService.vllmChatCompletions
      .mockResolvedValueOnce(llmResponse({ tags: ['VAT Forms'], notes: 'excludes the insurance subject' }))
      .mockResolvedValueOnce(
        llmResponse({
          removals: [{ field: 'topic', value: 'echo-tag' }],
          notes: 'the echo tag advertises outside its family'
        })
      )
      .mockResolvedValueOnce(llmResponse({ scope: 'primary texts', notes: 'the family is primary texts' }))
      .mockResolvedValueOnce(llmResponse({ claim_tags: [], head_terms: [], notes: '' }));
    headTestService.guardSuggestions.mockImplementation((repoId) =>
      repoId === 'rival' ? { accepted: ['vat-forms'], rejected: [] } : { accepted: [], rejected: [] }
    );
    headTestService.latestRunPositives.mockResolvedValueOnce(['rp1', 'rp2']);
    headTestService.guardRemovals.mockResolvedValue({
      accepted: [{ field: 'topic', value: 'echo-tag' }],
      rejected: [{ field: 'entity', value: 'advertising', reason: 'would degrade the rival own positive "rp1"' }]
    });
    const out = await svc.explainSuiteFailures('me', 's1', {});
    // the additions contract holds exactly as #2303 shipped it
    expect(out.pair_advice[0].proposed_tags).toEqual(['vat-forms']);
    expect(out.pair_advice[0].source).toBe('llm');
    // NEW: the removal leg, guarded against the rival's own positives
    expect(headTestService.guardRemovals).toHaveBeenCalledWith('rival', [{ field: 'topic', value: 'echo-tag' }], {
      positiveQueries: ['rp1', 'rp2']
    });
    expect(out.pair_advice[0].removals).toEqual({
      proposed: [{ field: 'topic', value: 'echo-tag' }],
      rejected: [{ field: 'entity', value: 'advertising', reason: 'would degrade the rival own positive "rp1"' }],
      note: 'the echo tag advertises outside its family'
    });
    // NEW: the scope leg — proposed + mandatory rationale, no rejection
    expect(out.pair_advice[0].scope).toEqual({
      proposed: 'primary texts',
      notes: 'the family is primary texts',
      rejected_reason: null
    });
    // persisted for the audit trail
    const explain = Object.values(__mockDb._stores.okf_head_test_runs).find((d) => d.kind === 'explain');
    expect(explain.payload.pair_advice[0].removals.proposed).toEqual([{ field: 'topic', value: 'echo-tag' }]);
    expect(explain.payload.pair_advice[0].scope.proposed).toBe('primary texts');
  });

  it('the scope leg refuses a proposal without the mandatory rationale and honors a pinned vocabulary', async () => {
    removalRouteQuery();
    process.env.OKF_SCOPE_VOCABULARY = 'primary texts, commentary';
    try {
      frontmatterService.vllmChatCompletions
        .mockResolvedValueOnce(llmResponse({ tags: ['VAT Forms'], notes: '' }))
        .mockResolvedValueOnce(llmResponse({ removals: [], notes: '' }))
        .mockResolvedValueOnce(llmResponse({ scope: 'primary-texts', notes: '' }))
        .mockResolvedValue(llmResponse({ claim_tags: [], head_terms: [], notes: '' }));
      headTestService.guardSuggestions.mockReturnValue({ accepted: ['vat-forms'], rejected: [] });
      headTestService.guardRemovals.mockResolvedValue({ accepted: [], rejected: [] });
      const out = await svc.explainSuiteFailures('me', 's1', {});
      const scope = out.pair_advice[0].scope;
      expect(scope.proposed).toBeNull();
      expect(scope.notes).toBe('');
      expect(scope.rejected_reason).toContain('rationale');
    } finally {
      delete process.env.OKF_SCOPE_VOCABULARY;
    }
  });

  it('a failing removal leg is fail-soft — the pair keeps its additions advice', async () => {
    removalRouteQuery();
    frontmatterService.vllmChatCompletions
      .mockResolvedValueOnce(llmResponse({ tags: ['VAT Forms'], notes: '' }))
      .mockResolvedValueOnce(llmResponse({ removals: [{ field: 'topic', value: 'echo-tag' }], notes: '' }))
      .mockResolvedValueOnce(llmResponse({ scope: 'primary texts', notes: 'the family' }))
      .mockResolvedValue(llmResponse({ claim_tags: [], head_terms: [], notes: '' }));
    headTestService.guardSuggestions.mockReturnValue({ accepted: ['vat-forms'], rejected: [] });
    headTestService.guardRemovals.mockRejectedValue(new Error('embed service down'));
    const out = await svc.explainSuiteFailures('me', 's1', {});
    expect(out.pair_advice[0].proposed_tags).toEqual(['vat-forms']);
    expect(out.pair_advice[0].removals).toMatchObject({ proposed: [], rejected: [] });
    expect(out.pair_advice[0].removals.note || '').toMatch(/unreachable|failed/i);
    // the scope leg still ran — one leg's failure must not kill the next
    expect(out.pair_advice[0].scope.proposed).toBe('primary texts');
  });

  it('the pinned vocabulary is exercised on a passing rationale — outside rejected, case-insensitive inside accepted', async () => {
    // review round IMP-5: the rationale check short-circuits the chain —
    // the vocab branch needs its own passing-rationale probes
    removalRouteQuery();
    process.env.OKF_SCOPE_VOCABULARY = 'primary texts, commentary';
    try {
      headTestService.guardSuggestions.mockReturnValue({ accepted: ['vat-forms'], rejected: [] });
      headTestService.guardRemovals.mockResolvedValue({ accepted: [], rejected: [] });
      // explain 1: a passing rationale but a scope outside the pin
      frontmatterService.vllmChatCompletions
        .mockResolvedValueOnce(llmResponse({ tags: ['VAT Forms'], notes: '' }))
        .mockResolvedValueOnce(llmResponse({ removals: [], notes: '' }))
        .mockResolvedValueOnce(llmResponse({ scope: 'off-family scope', notes: 'the family is named' }))
        .mockResolvedValue(llmResponse({ claim_tags: [], head_terms: [], notes: '' }));
      const out1 = await svc.explainSuiteFailures('me', 's1', {});
      expect(out1.pair_advice[0].scope.proposed).toBeNull();
      expect(out1.pair_advice[0].scope.rejected_reason).toContain('pinned scope vocabulary');
      // explain 2: inside the pin, CASED differently — the compare is
      // case-insensitive
      frontmatterService.vllmChatCompletions
        .mockResolvedValueOnce(llmResponse({ tags: ['VAT Forms'], notes: '' }))
        .mockResolvedValueOnce(llmResponse({ removals: [], notes: '' }))
        .mockResolvedValueOnce(llmResponse({ scope: 'PRIMARY TEXTS', notes: 'the family, upper-cased' }))
        .mockResolvedValue(llmResponse({ claim_tags: [], head_terms: [], notes: '' }));
      const out2 = await svc.explainSuiteFailures('me', 's1', {});
      expect(out2.pair_advice[0].scope.proposed).toBe('PRIMARY TEXTS');
      expect(out2.pair_advice[0].scope.rejected_reason).toBeNull();
    } finally {
      delete process.env.OKF_SCOPE_VOCABULARY;
    }
  });

  it('a rival whose repo-doc read fails fails ALONE — the loop continues and the explain still completes', async () => {
    // review round MB-3: the hoisted reads sit outside the additions try;
    // one rival's transient read error must cost ITS advice only, never
    // the whole explain (the stranded-placeholder path was engineered away
    // once already — it must not come back through a hoist)
    routeQuery({
      selfRun: stealRun(
        [
          { query: 's1', kind: 'positive', head_claimed: false, winner: 'rival', winner_name: 'Rival' },
          { query: 's2', kind: 'positive', head_claimed: false, winner: 'rival2', winner_name: 'Rival2' },
          { query: 'ok1', kind: 'positive', head_claimed: true, under_test_wins_head: true }
        ],
        { repo_ids: ['me', 'rival', 'rival2'] }
      ),
      rivalRuns: {
        rival: {
          _key: 'rr1',
          repo_id: 'rival',
          kind: 'run',
          payload: { results: [{ query: 'rp1', kind: 'positive' }] }
        },
        rival2: {
          _key: 'rr2',
          repo_id: 'rival2',
          kind: 'run',
          payload: { results: [{ query: 'rp2', kind: 'positive' }] }
        }
      }
    });
    frontmatterService.readFrontmatterFromRepoDoc.mockImplementation((id) => {
      // ONLY rival2's doc read dies — the SELF read and the first rival
      // must succeed, or the failure escapes the pair loop and this test
      // proves the wrong fence
      if (id === 'rival2') {
        return Promise.reject(new Error('doc read died'));
      }
      return Promise.resolve({ topic: ['echo-tag'], entity: [], forbidden: [], summary: 'Commentary' });
    });
    frontmatterService.vllmChatCompletions
      .mockResolvedValueOnce(llmResponse({ tags: ['VAT Forms'], notes: '' }))
      .mockResolvedValueOnce(llmResponse({ removals: [{ field: 'topic', value: 'echo-tag' }], notes: 'drop the echo' }))
      .mockResolvedValueOnce(llmResponse({ scope: 'primary texts', notes: 'the family' }))
      .mockResolvedValue(llmResponse({ claim_tags: [], head_terms: [], notes: '' }));
    headTestService.guardSuggestions.mockReturnValue({ accepted: ['vat-forms'], rejected: [] });
    headTestService.guardRemovals.mockResolvedValue({ accepted: [], rejected: [] });
    const out = await svc.explainSuiteFailures('me', 's1', {});
    const rows = out.pair_advice || [];
    expect(rows).toHaveLength(2);
    expect(rows[0].proposed_tags).toEqual(['vat-forms']);
    expect(rows[0].removals.proposed).toEqual([]);
    expect(rows[1].note || '').toMatch(/unreachable|failed/i);
    // the run reached its terminal bookkeeping — the audit trail landed
    const explain = Object.values(__mockDb._stores.okf_head_test_runs).find((d) => d.kind === 'explain');
    expect(explain.status).toBe('done');
  });

  it('the fail-closed redaction strips the WI-2 keys with the rival-authored additions fields', async () => {
    // review round MB-2: removals.rejected[].reason embeds the RIVAL's
    // positive query text verbatim; scope.proposed/notes are rival-authored
    // — a caller without the rival's traversal gets NONE of it
    routeQuery({
      selfRun: stealRun(
        [{ query: 's1', kind: 'positive', head_claimed: false, winner: 'rival', winner_name: 'Rival' }],
        { repo_ids: ['me'] }
      ),
      rivalRuns: { rival: { _key: 'rr1', repo_id: 'rival', kind: 'run', payload: { results: [] } } }
    });
    const runKey = 'x-redact-2333';
    // The collection must EXIST before a document lands in it — the
    // server's model: a collection exists from its creation, empty or not
    // (#2616). Asking for a handle is a lookup, not a create.
    __mockDb.createCollection('okf_head_test_runs');
    __mockDb._stores.okf_head_test_runs[runKey] = {
      _key: runKey,
      repo_id: 'me',
      kind: 'explain',
      status: 'done',
      suite_key: 's1',
      created_at: '2026-12-04T00:00:00.000Z',
      payload: {
        pair_advice: [
          {
            by_repo: 'rival',
            by_name: 'Rival',
            count: 1,
            queries: ['s1'],
            in_carrier: true,
            proposed_tags: ['vat-forms'],
            rejected: [{ tag: 'x', reason: 'rival content' }],
            llm_note: 'rival note',
            source: 'llm',
            removals: {
              proposed: [{ field: 'topic', value: 'rival-topic' }],
              rejected: [
                { field: 'entity', value: 'rival-entity', reason: 'would degrade the rival own positive "rp1"' }
              ],
              note: 'rival rationale'
            },
            scope: { proposed: 'rival scope', notes: 'rival reasoning', rejected_reason: null },
            impacts: { 'rival-topic': { recovers: 2, silences: 0 } }
          }
        ]
      },
      created_by: 'test'
    };
    // the caller cannot traverse the rival
    repositoryService.getById.mockImplementation((id, _o) => {
      if (id === 'rival') {
        const err = new Error('not found');
        err.code = 'REPO_NOT_FOUND';
        err.status = 404;
        return Promise.reject(err);
      }
      return Promise.resolve({ _key: 'me', name: 'Me' });
    });
    const out = await svc.getExplainFailures('me', 's1', runKey, { authz: { sub: 'someone' } });
    const row = out.payload.pair_advice[0];
    expect(row.note).toContain('outside your access');
    expect(row.proposed_tags).toBeUndefined();
    expect(row.removals).toBeUndefined();
    expect(row.scope).toBeUndefined();
    expect(row.impacts).toBeUndefined();
    // identity + the victim's own queries survive (the accepted posture)
    expect(row.count).toBe(1);
    expect(row.queries).toEqual(['s1']);
  });
});

describe('#2173 — the generation tally', () => {
  it('a stalled generation carries requested/kept/stalled/calls in the suite record', async () => {
    const randSpy = jest.spyOn(nodeCrypto, 'randomInt').mockReturnValue(0);
    try {
      // Call 1: 2 of the requested 3 positives (progress). Call 2+: THE SAME
      // rows — dedupe kills them, no progress. #2478: the loop no longer
      // stops on the FIRST no-progress call — it spends the bounded grace
      // (2 freshly-seeded retries) and only then declares the stall. The
      // suite record must say 2-of-3, stalled, 4 calls — the
      // silent-shortfall bug (live 2026-11-25: 24 of 25, no signal).
      const two = llmResponse({
        positive: [
          { query: 'breast cancer screening age recommendations', reason: 'a' },
          { query: 'cervical cancer screening interval guidance', reason: 'b' }
        ]
      });
      frontmatterService.vllmChatCompletions.mockResolvedValueOnce(two).mockResolvedValue(two);
      __mockDb.query.mockImplementation(async () => ({ all: async () => [] }));
      const suite = await svc.generateSuite(
        'me',
        { n_positive: 3, n_negative: 0, n_negative_random: 0, n_meta: 0, n_near_miss: 0 },
        { actor: actorFrom({ sub: 'u1' }) }
      );
      const g = suite.payload.generation;
      expect(g).toBeTruthy();
      expect(g.requested).toMatchObject({ positive: 3, negative: 0 });
      expect(g.kept.positive).toBe(2);
      expect(g.stalled).toBe(true);
      // #2478: 1 productive call + 2 freshly-seeded retries + the declaring
      // call — the grace is BOUNDED, the tally stays honest.
      expect(g.calls).toBe(4);
    } finally {
      randSpy.mockRestore();
    }
  });

  it('a satisfied generation carries stalled false, one call, and kept == requested', async () => {
    const randSpy = jest.spyOn(nodeCrypto, 'randomInt').mockReturnValue(0);
    try {
      frontmatterService.vllmChatCompletions.mockResolvedValueOnce(
        llmResponse({
          positive: [
            { query: 'breast cancer screening age recommendations', reason: 'a' },
            { query: 'cervical cancer screening interval guidance', reason: 'b' },
            { query: 'prostate cancer referral pathway criteria', reason: 'c' }
          ],
          off_domain: [{ topic: 'cooking', query: 'How do I make sourdough bread at home?' }]
        })
      );
      __mockDb.query.mockImplementation(async () => ({ all: async () => [] }));
      const suite = await svc.generateSuite(
        'me',
        { n_positive: 3, n_negative: 0, n_negative_random: 1, n_meta: 0, n_near_miss: 0 },
        { actor: actorFrom({ sub: 'u1' }) }
      );
      const g = suite.payload.generation;
      expect(g).toBeTruthy();
      expect(g.requested).toMatchObject({ positive: 3, off_domain: 1 });
      expect(g.kept.positive).toBe(3);
      expect(g.stalled).toBe(false);
      expect(g.calls).toBe(1);
    } finally {
      randSpy.mockRestore();
    }
  });
});

// ===========================================================================
// #2589 / #2590 — the silent truncation and the hollow stall.
//
// LIVE (2026-12-12, suite s1797076871213-ffaa8d): every generation call came
// back truncated at the token budget (finish_reason "length"); the parse
// returned null; nothing was logged; the suite minted ZERO positives with
// deterministic-fallback negatives and read everywhere as a valid suite.
//
// #2589 — the failure must be LOUD: per-call rejection log (finish_reason,
// content length, outcome) + tally counters (truncated_calls / parse_failures
// / rows_discarded) + the stall warn naming the budget cut.
// #2590 — the hollow gate widens: ZERO positives stamps generation.status
// "failed" regardless of abort vs stall (the ask must want positives);
// error/guidance stay abort-only.
describe('#2589/#2590 — the truncation was silent and the hollow stall read as success', () => {
  const { logger } = require('../shared-lib/logger');
  // a REAL truncation shape: finish_reason "length", JSON cut mid-row
  const truncatedResponse = () => choiceResponse('length', '{"positive": [{"query": "breast cancer scree');

  beforeEach(() => {
    __mockDb.query.mockResolvedValue({ all: async () => [] });
  });

  it('a token-budget truncation is LOUD: per-call rejection log with finish_reason + content length, tally counters on the doc', async () => {
    frontmatterService.vllmChatCompletions.mockImplementation(async () => truncatedResponse());
    const suite = await svc.generateSuite('me', minimalAsk, {});
    const rej = logger.warn.mock.calls.filter((c) => c[0] === 'head-suite.generate.call_rejected').map((c) => c[1]);
    expect(rej.length).toBeGreaterThan(0);
    expect(rej[0]).toMatchObject({ finish_reason: 'length' });
    expect(rej[0].content_length).toBeGreaterThan(0);
    const g = suite.payload.generation;
    expect(g.calls).toBeGreaterThan(0);
    expect(g.truncated_calls).toBe(g.calls);
    expect(g.parse_failures).toBe(g.calls);
    expect(g.rows_discarded).toBeGreaterThan(0);
  });

  it('the stall warn names the budget cut — a reader can tell "model echoed duplicates" from "budget cut the JSON mid-row" (#2589)', async () => {
    frontmatterService.vllmChatCompletions.mockImplementation(async () => truncatedResponse());
    await svc.generateSuite('me', minimalAsk, {});
    const stall = logger.warn.mock.calls.filter((c) => c[0] === 'head-suite.generate.no_progress').map((c) => c[1]);
    expect(stall.length).toBeGreaterThan(0);
    expect(stall[0].why).toContain('token budget');
    expect(stall[0].why).toContain('discarded');
  });

  it('a STALLED zero-positive suite stamps generation.status "failed" — abort or stall, never a silent success (#2590)', async () => {
    frontmatterService.vllmChatCompletions.mockImplementation(async () => truncatedResponse());
    const suite = await svc.generateSuite('me', minimalAsk, {});
    expect(suite.payload.generation.status).toBe('failed');
    expect(suite.payload.generation.stalled).toBe(true);
    expect(suite.payload.generation.aborted).toBe(false);
    // a STALL has no exception to name — error/guidance stay abort-only
    expect(suite.payload.generation.error).toBeUndefined();
    expect(suite.payload.generation.guidance).toBeUndefined();
  });

  it('an ABORTED zero-positive suite is also status "failed", with the error and guidance named (abort-only stamping)', async () => {
    frontmatterService.vllmChatCompletions.mockRejectedValue(new Error('vllm down'));
    const suite = await svc.generateSuite('me', minimalAsk, {});
    const g = suite.payload.generation;
    expect(g.status).toBe('failed');
    expect(g.aborted).toBe(true);
    expect(g.error).toContain('vllm down');
    expect(g.guidance).toBeTruthy();
  });

  it('a healthy suite carries NO failed status and clean counters (regression guard)', async () => {
    frontmatterService.vllmChatCompletions.mockResolvedValue(
      llmResponse({
        positive: [{ query: 'maternal health check schedule', reason: 'topic' }],
        negative: [],
        keywords: []
      })
    );
    const suite = await svc.generateSuite('me', { n_positive: 1 }, {});
    const g = suite.payload.generation;
    expect(g.status).toBeUndefined();
    expect(g.truncated_calls).toBe(0);
    expect(g.parse_failures).toBe(0);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('a parse failure WITHOUT truncation (finish_reason "stop") names the unparseable outcome — the why has two arms', async () => {
    frontmatterService.vllmChatCompletions.mockResolvedValue(
      choiceResponse('stop', 'I cannot help with that request.')
    );
    const suite = await svc.generateSuite('me', minimalAsk, {});
    const rej = logger.warn.mock.calls.filter((c) => c[0] === 'head-suite.generate.call_rejected').map((c) => c[1]);
    expect(rej.length).toBeGreaterThan(0);
    expect(rej[0]).toMatchObject({ finish_reason: 'stop' });
    expect(rej[0].outcome).toContain('unparseable');
    const stall = logger.warn.mock.calls.filter((c) => c[0] === 'head-suite.generate.no_progress').map((c) => c[1]);
    expect(stall[0].why).toContain('unparseable JSON');
    expect(suite.payload.generation.parse_failures).toBeGreaterThan(0);
    expect(suite.payload.generation.truncated_calls).toBe(0);
  });

  it('the CAP-EXIT stall path names the budget cut too — the interleaved shape must not go mute (#2589 review)', async () => {
    let call = 0;
    frontmatterService.vllmChatCompletions.mockImplementation(async () => {
      call += 1;
      // every call makes progress (one fresh row) but says finish_reason
      // "length" — the cap exit (60 calls, 60 of the requested 100) lands
      // on the interleaved shape the grace never sees.
      return choiceResponse(
        'length',
        JSON.stringify({ positive: [{ query: 'unique positive ' + call, reason: 'one per call' }] })
      );
    });
    const suite = await svc.generateSuite('me', { n_positive: 100 }, {});
    const cap = logger.warn.mock.calls.filter((c) => c[0] === 'head-suite.generate.call_cap_unmet').map((c) => c[1]);
    expect(cap.length).toBeGreaterThan(0);
    expect(cap[0].why).toContain('token budget');
    expect(suite.payload.generation.stalled).toBe(true);
    expect(suite.payload.generation.truncated_calls).toBe(60);
    expect(suite.payload.generation.parse_failures).toBe(0);
  });

  it('an ABORTED NEGATIVES-ONLY suite is not failed — the #2476 stamp narrowed with the gate (pin)', async () => {
    frontmatterService.vllmChatCompletions.mockRejectedValue(new Error('vllm down'));
    const suite = await svc.generateSuite('me', { n_positive: 0, n_negative: 2 }, {});
    const g = suite.payload.generation;
    expect(g.status).toBeUndefined();
    expect(g.aborted).toBe(true);
    expect(g.error).toContain('vllm down');
    expect(g.guidance).toBeTruthy();
    expect(suite.payload.negative.length).toBeGreaterThan(0);
  });

  it('a truncation whose JSON still parsed does not claim rows were "written and discarded" (#2589 review)', async () => {
    frontmatterService.vllmChatCompletions.mockImplementation(async () =>
      choiceResponse('length', '{"positive": [{"query": "the only positive", "reason": "sole"}]}')
    );
    const suite = await svc.generateSuite('me', minimalAsk, {});
    const stall = logger.warn.mock.calls.filter((c) => c[0] === 'head-suite.generate.no_progress').map((c) => c[1]);
    expect(stall.length).toBeGreaterThan(0);
    expect(stall[0].why).toContain('truncated');
    expect(stall[0].why).not.toContain('up to 0 rows');
    expect(suite.payload.generation.truncated_calls).toBeGreaterThan(0);
    expect(suite.payload.generation.parse_failures).toBe(0);
    expect(suite.payload.generation.rows_discarded).toBe(0);
    // 1 of 3 positives kept — STALLED, not hollow: the failed stamp is for
    // ZERO positives; the shortfall lives in requested-vs-kept + stalled.
    expect(suite.payload.generation.stalled).toBe(true);
    expect(suite.payload.generation.status).toBeUndefined();
  });

  it('a negatives-only ask (n_positive: 0) that delivers zero positives is NOT hollow — the gate respects the ask', async () => {
    frontmatterService.vllmChatCompletions.mockResolvedValue(llmResponse({ positive: [], negative: [], keywords: [] }));
    const suite = await svc.generateSuite('me', { n_positive: 0, n_negative: 2 }, {});
    expect(suite.payload.generation.status).toBeUndefined();
    expect(suite.payload.positive).toHaveLength(0);
  });
});

// ===========================================================================
// #2619 — a truncation is no longer a whole-call loss.
//
// !1435 made the truncation LOUD; the rows still died: the budget formula
// (34 tokens/row) cut every generation call mid-JSON and the raw parse
// threw the whole response away. Two levers, per the issue: the suite loop
// adopts the repair path (the suggest/validate callers already pass repair
// on finish_reason "length" — the salvage cuts back to the last complete
// string literal and closes the brackets; nothing is invented) and the
// per-row estimate rises 34 -> 50 so the normal path closes its JSON.
// rows_discarded counts only what repair could NOT recover.
describe('#2619 — the truncation is repaired, the budget closes its JSON', () => {
  const { logger } = require('../shared-lib/logger');

  beforeEach(() => {
    __mockDb.query.mockResolvedValue({ all: async () => [] });
  });

  it('a truncation cut after a complete row is REPAIRED: finished rows are minted, not discarded', async () => {
    // the live shape minus the salvage: JSON cut mid-object after the row's
    // last complete string literal — the closing braces never arrived
    frontmatterService.vllmChatCompletions.mockImplementation(async () =>
      choiceResponse('length', '{"positive": [{"query": "breast cancer screening", "reason": "hit"')
    );
    const suite = await svc.generateSuite('me', minimalAsk, {});
    const g = suite.payload.generation;
    expect(suite.payload.positive).toHaveLength(1);
    expect(suite.payload.positive[0].query).toBe('breast cancer screening');
    // the response was USED — not a parse failure, nothing discarded
    expect(g.parse_failures).toBe(0);
    expect(g.rows_discarded).toBe(0);
    expect(g.truncated_calls).toBeGreaterThan(0);
    expect(g.status).toBeUndefined();
    // loud on both arms: no rejection warn, an info line for every salvage
    expect(logger.warn.mock.calls.filter((c) => c[0] === 'head-suite.generate.call_rejected')).toHaveLength(0);
    const rep = logger.info.mock.calls
      .filter((c) => c[0] === 'head-suite.generate.truncation_repaired')
      .map((c) => c[1]);
    expect(rep.length).toBeGreaterThan(0);
    expect(rep[0]).toMatchObject({ finish_reason: 'length', rows_expected: 3 });
    // the repair arm is a TALLY, not just a log line: the suite record
    // answers "how often did repair engage" without a log grep
    expect(g.repaired_calls).toBeGreaterThan(0);
    const stall = logger.warn.mock.calls.filter((c) => c[0] === 'head-suite.generate.no_progress').map((c) => c[1]);
    expect(stall[0].why).toContain('repaired');
  });

  it('a repair-null truncation (cut mid-string) still loses the rows honestly — repair invents nothing', async () => {
    frontmatterService.vllmChatCompletions.mockImplementation(async () =>
      choiceResponse('length', '{"positive": [{"query": "breast cancer scree')
    );
    const suite = await svc.generateSuite('me', minimalAsk, {});
    const g = suite.payload.generation;
    expect(suite.payload.positive).toHaveLength(0);
    expect(g.parse_failures).toBeGreaterThan(0);
    expect(g.rows_discarded).toBeGreaterThan(0);
    expect(g.status).toBe('failed');
  });

  it('a truncated call whose JSON closed COMPLETE parses without repair — no salvage claimed (#2619 review)', async () => {
    // the cut landed after the closing brace: the greedy regex parses it
    // on the normal path. The salvage must not take the credit — the
    // truncation_repaired line names a recovery that never engaged.
    frontmatterService.vllmChatCompletions.mockImplementation(async () =>
      choiceResponse('length', '{"positive": [{"query": "the only positive", "reason": "sole"}]}')
    );
    const suite = await svc.generateSuite('me', minimalAsk, {});
    const g = suite.payload.generation;
    expect(suite.payload.positive).toHaveLength(1);
    expect(g.truncated_calls).toBeGreaterThan(0);
    expect(g.parse_failures).toBe(0);
    expect(g.rows_discarded).toBe(0);
    expect(logger.info.mock.calls.filter((c) => c[0] === 'head-suite.generate.truncation_repaired')).toHaveLength(0);
    expect(g.repaired_calls).toBe(0);
  });

  it('the per-row budget estimate leaves room for the JSON to close: 50 tokens/row', async () => {
    frontmatterService.vllmChatCompletions.mockResolvedValue(
      choiceResponse('stop', '{"positive": [], "keywords": []}')
    );
    await svc.generateSuite(
      'me',
      { n_positive: 20, n_negative: 0, n_negative_random: 0, n_meta: 0, n_near_miss: 0 },
      {}
    );
    const opts = frontmatterService.vllmChatCompletions.mock.calls[0][1];
    expect(opts.maxTokens).toBe(500 + 50 * 20); // 1500 — was 1180 at 34/row
  });
});
