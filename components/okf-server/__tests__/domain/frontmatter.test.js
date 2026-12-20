'use strict';

// The frontmatter domain seam tests (MR 4n of the hexagonal carry-over,
// #2711). Only factory-introduced contracts live here: the store-port
// assertion, the ONE FrontmatterError identity, the #2619 JSON salvage
// gate, the pure combine/coverage helpers, the suggest pipeline shape
// (forbidden screening + ceiling caps + flagged suggestions), the async
// suggest job lifecycle, the repo-doc write/read seams, the TEI chunking +
// credential scoping and the vectorized head build. The behavioural suites
// (frontmatter-service.test.js, frontmatter-head-coverage.test.js, the
// head-suite/ragas families) drive the real hexagon at the legacy path and
// stay untouched.

const { createFrontmatterService } = require('../../src/domain/frontmatter/service');
const domain = require('../../src/domain/frontmatter/service');
const { createFrontmatterStore } = require('../../src/adapters/arangodb/frontmatter-store');
const { createTeiEmbed } = require('../../src/adapters/http/tei-embed');

function fakeLogger() {
  return { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
}
const withSpan = async (name, fn) => fn({ setAttribute: jest.fn() });

const STORE_OPS = [
  'listCollectionNames',
  'createCollection',
  'collectionIndexes',
  'ensureIndex',
  'getRepoById',
  'sampleConceptsByLabel',
  'sampleConceptBodies',
  'updateRepoField',
  'readRepoFrontmatter',
  'queryRetiredFrontmatterRows'
];
const FULL_STORE = {};
for (const op of STORE_OPS) FULL_STORE[op] = jest.fn(async () => []);

function fakeModelCache() {
  return {
    deploymentVllmBase: () => 'http://vllm:8000',
    deploymentKey: () => 'dep-key',
    envPin: () => null,
    getServedWindow: async () => ({ window: 8192, stale: false }),
    resolveCallModel: async (arg = {}) => ({
      model: arg.model || 'test/served-model',
      apiKey: arg.ownKey !== undefined ? arg.ownKey : null,
      remainingMs: Number.isFinite(arg.budgetMs) ? arg.budgetMs : 60000
    })
  };
}

const CHAT_CONTENT = JSON.stringify({
  topic: ['non-communicable-disease', 'primary-care'],
  entity: ['who'],
  scope: 'health',
  forbidden: ['urban-finance'],
  summary: 'NCD management guidance.',
  keyword: ['hypertension']
});

function cannedChat(content, finishReason) {
  return {
    data: {
      choices: [{ message: { content: content || CHAT_CONTENT }, finish_reason: finishReason || 'stop' }],
      usage: { total_tokens: 42 }
    },
    model: 'test/served-model',
    host: 'http://vllm:8000'
  };
}

function makeDeps(over) {
  return Object.assign(
    {
      store: Object.assign({}, FULL_STORE),
      postEmbed: async (url, body) => ({ data: { data: body.inputs.map(() => [0.1, 0.2, 0.3, 0.4]) } }),
      withSpan,
      logger: fakeLogger(),
      modelCache: fakeModelCache(),
      resolveModelOverride: async () => null,
      openAiChatUrl: (host) => host + '/v1/chat/completions',
      adaptiveChatCompletion: async () => cannedChat(),
      isRetriableUpstreamError: () => false,
      createJobRegistry: (opts) =>
        require('../../src/host/jobs/job-registry').createJobRegistry({ ...opts, mintSuffix: () => 't0' }),
      TAG_LIMITS: { topic: 8, entity: 20, keyword: 20, forbidden: 12, tagLength: 64 },
      env: {},
      teiEmbedHost: 'http://tei:80',
      embeddingDim: 4,
      validateBatchSize: 4,
      suggestPerLabelRows: 4,
      sampleN: 400,
      promptChars: 20000,
      validateSamplePct: 0.1,
      inconsistencyThreshold: 0.3
    },
    over
  );
}

const REPO_ROW = { _key: 'repo-ncd', repo_id: 'repo-ncd', name: 'NCD corpus' };
const GROUPS = [
  {
    label: 'Health',
    total: 12,
    sample: [
      {
        concept_id: 'c1',
        title: 'Diabetes care',
        type: 'topic',
        tags: ['diabetes'],
        labels: ['Health'],
        summary: 'NCD care'
      },
      { concept_id: 'c2', title: 'BP screening', type: 'topic', tags: ['hypertension'], labels: [], summary: 'BP' }
    ]
  },
  {
    label: 'Politics',
    total: 5,
    sample: [
      {
        concept_id: 'c3',
        title: 'Health policy',
        type: 'topic',
        tags: ['policy'],
        labels: ['Politics'],
        summary: 'Policy'
      }
    ]
  }
];

function seededStore(over) {
  const base = Object.assign(
    {},
    FULL_STORE,
    {
      getRepoById: async () => [REPO_ROW],
      sampleConceptsByLabel: async () => GROUPS
    },
    over
  );
  // every op a jest.fn — the seams assert calls (toHaveBeenCalledWith)
  for (const k of Object.keys(base)) if (!jest.isMockFunction(base[k])) base[k] = jest.fn(base[k]);
  return base;
}

function pollJob(svc, id) {
  let final = null;
  return (async () => {
    for (let i = 0; i < 200; i += 1) {
      final = await svc.getSuggestJob(id);
      if (final && (final.status === 'done' || final.status === 'failed')) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    return final;
  })();
}

test('the factory asserts the full store port', () => {
  const deps = makeDeps();
  delete deps.store.queryRetiredFrontmatterRows;
  expect(() => createFrontmatterService(deps)).toThrow(/queryRetiredFrontmatterRows/);
});

test('FrontmatterError is ONE class identity through the domain and the factory', () => {
  const svc = createFrontmatterService(makeDeps());
  expect(domain.FrontmatterError).toBe(svc.FrontmatterError);
  const err = new domain.FrontmatterError('BAD', 'boom', 502);
  expect(err).toBeInstanceOf(domain.FrontmatterError);
  expect(err).toBeInstanceOf(svc.FrontmatterError);
  expect(err.code).toBe('BAD');
  expect(err.status).toBe(502);
});

describe('the #2619 JSON salvage', () => {
  test('extractJson parses a complete object greedily; repair never engages without the flag', () => {
    const svc = createFrontmatterService(makeDeps());
    expect(svc.extractJson('pre {"topic":["a"]} post')).toEqual({ topic: ['a'] });
    // A truncated object fails WITHOUT repair even when a salvage would find values.
    expect(svc.extractJson('{"topic":["a","brok')).toBeNull();
    // With repair the prefix is cut back to the last complete string and closed.
    expect(svc.extractJson('{"topic":["a","brok', { repair: true })).toEqual({ topic: ['a'] });
  });

  test('parseLlmJson only repairs on a genuine length cut and reports whether it engaged', () => {
    const svc = createFrontmatterService(makeDeps());
    expect(svc.parseLlmJson('{"topic":["a"]}', 'stop')).toEqual({ parsed: { topic: ['a'] }, repaired: false });
    expect(svc.parseLlmJson('{"topic":["a","br', 'length')).toEqual({ parsed: { topic: ['a'] }, repaired: true });
    expect(svc.parseLlmJson('{"topic":["a","br', 'stop')).toEqual({ parsed: null, repaired: false });
    expect(svc.parseLlmJson(null, 'length')).toEqual({ parsed: null, repaired: false });
  });
});

describe('the pure helpers', () => {
  test('frontmatterToHeadText renders the sections in order', () => {
    const svc = createFrontmatterService(makeDeps());
    const text = svc.frontmatterToHeadText({
      topic: ['a', 'b'],
      entity: ['who'],
      scope: 'health',
      forbidden: ['x'],
      summary: 'S.',
      keyword: ['k']
    });
    expect(text).toBe('Topics: a, b. Entities: who. Scope: health. Not about: x. Summary: S.. Keywords: k.');
    expect(svc.frontmatterToHeadText({})).toBe('');
  });

  test('combinePerFieldVectors averages the present fields by weight and never includes forbidden', () => {
    const svc = createFrontmatterService(makeDeps());
    const v = svc.combinePerFieldVectors({ topic: [1, 0], entity: [0, 1] });
    // topic weight 1.0, entity weight 0.7 → normalized blend
    expect(v[0]).toBeCloseTo(1 / 1.7, 5);
    expect(v[1]).toBeCloseTo(0.7 / 1.7, 5);
    // forbidden-only (never in the combine list) → null
    expect(svc.combinePerFieldVectors({ forbidden: [1, 1] })).toBeNull();
    // no present field at all → null
    expect(svc.combinePerFieldVectors({})).toBeNull();
  });

  test('screenForbiddenAgainstCorpus drops tags colliding with a well-attended label and keeps the rest', () => {
    const { screenForbiddenAgainstCorpus } = domain._internals;
    const histogram = [
      { label: 'Politics', count: 133 },
      { label: 'Culture', count: 99 },
      { label: 'Kingdoms', count: 1 }
    ];
    // 'Kingdoms' sits below MIN_FORBIDDEN_LABEL_COUNT — not demonstrable corpus presence.
    const { kept, rejected } = screenForbiddenAgainstCorpus(
      ['modern-politics', 'bali-beach-tourism', 'Kingdoms'],
      histogram
    );
    expect(kept).toEqual(['bali-beach-tourism', 'Kingdoms']);
    expect(rejected).toEqual([{ value: 'modern-politics', label: 'Politics', label_count: 133 }]);
  });

  test('buildSuggestContext hands the flat per-label quota and honest coverage counters', () => {
    const { buildSuggestContext } = domain._internals;
    const { concepts, histogram, coverage } = buildSuggestContext(GROUPS, 20000, 4);
    expect(coverage.concepts_total).toBe(17);
    expect(coverage.concepts_sampled).toBe(concepts.length);
    expect(histogram.map((h) => h.label)).toEqual(['Health', 'Politics']);
    expect(concepts.length).toBe(3);
    const labels = new Set(concepts.map((c) => c._sample_label));
    expect([...labels].sort()).toEqual(['Health', 'Politics']);
  });
});

describe('suggestTags', () => {
  test('the happy path samples, screens forbidden, caps by TAG_LIMITS and flags suggestions', async () => {
    const store = seededStore();
    const chat = jest.fn(async () => cannedChat(CHAT_CONTENT));
    const svc = createFrontmatterService(makeDeps({ store, adaptiveChatCompletion: chat }));
    const out = await svc.suggestTags('repo-ncd');
    expect(store.getRepoById).toHaveBeenCalledWith('repo-ncd');
    expect(out.topic).toEqual(['non-communicable-disease', 'primary-care']);
    expect(out.entity).toEqual(['who']);
    expect(out.scope).toBe('health');
    // forbidden survives screening (no 'urban-finance' label in the corpus)
    expect(out.forbidden).toEqual(['urban-finance']);
    // the routing-gate contract: flagged suggestions + the plain array
    expect(out.forbidden_suggestions).toEqual([{ value: 'urban-finance', suggested: true }]);
    expect(out.coverage.concepts_total).toBe(17);
    expect(out.over_ceiling).toEqual([]);
    expect(chat).toHaveBeenCalledTimes(1);
    // the chat wire rides the injected adaptive primitive: maxTokens 1500, no override
    expect(chat.mock.calls[0][0].body.max_tokens).toBe(1500);
    expect(chat.mock.calls[0][0].disableThinking).toBe(false);
    expect(Number.isFinite(chat.mock.calls[0][0].timeoutMs)).toBe(true);
  });

  test('a caller-provided sampleN caps the suggestion sample (#3005)', async () => {
    const store = seededStore();
    const svc = createFrontmatterService(makeDeps({ store }));
    await svc.suggestTags('repo-ncd', { sampleN: 2 });
    expect(store.sampleConceptsByLabel).toHaveBeenCalledWith('repo-ncd', 2);
  });

  test('sampleN is the TOTAL row budget of the prompt, not a per-label cap (#3035)', async () => {
    const groups = ['A', 'B', 'C'].map((label) => ({
      label,
      total: 4,
      sample: Array.from({ length: 4 }, (_, i) => ({
        concept_id: `${label}-${i}`,
        title: `${label} concept ${i}`,
        type: 'topic',
        tags: [],
        labels: [label],
        summary: 's'
      }))
    }));
    const store = seededStore({ sampleConceptsByLabel: async () => groups });
    const chat = jest.fn(async () => cannedChat(CHAT_CONTENT));
    const svc = createFrontmatterService(makeDeps({ store, adaptiveChatCompletion: chat }));
    const capped = await svc.suggestTags('repo-ncd', { sampleN: 5 });
    expect(capped.coverage.concepts_sampled).toBe(5);
    expect(capped.coverage.label_count).toBe(3);
    // the prompt is where the selected rows are observable; the partial round
    // rotates its start, so the loss is not always the tail label
    const prompt = chat.mock.calls[0][0].body.messages[0].content;
    const rowsOf = (label) => (prompt.match(new RegExp(`- ${label}-\\d`, 'g')) || []).length;
    expect({ A: rowsOf('A'), B: rowsOf('B'), C: rowsOf('C') }).toEqual({ A: 1, B: 2, C: 2 });
    const full = await svc.suggestTags('repo-ncd');
    expect(full.coverage.concepts_sampled).toBe(12); // 3 labels x 4 rows, under the default 400
  });

  test('the routing-floor policy is shared with every writer of a tag set (#3032)', () => {
    const svc = createFrontmatterService(makeDeps());
    expect(svc.routingFloorVerdict({ topic: ['a', 'b', 'c'], forbidden: ['x'] })).toEqual({
      topicCount: 3,
      forbiddenCount: 1,
      ok: true
    });
    // an empty or blank entry is not a tag: it routes nothing
    expect(svc.routingFloorVerdict({ topic: ['a', '', ' '], forbidden: [] })).toEqual({
      topicCount: 1,
      forbiddenCount: 0,
      ok: false
    });
  });

  test('a null options argument is treated as no options', async () => {
    const store = seededStore();
    const svc = createFrontmatterService(makeDeps({ store }));
    await expect(svc.suggestTags('repo-ncd', null)).resolves.toMatchObject({ topic: expect.any(Array) });
    expect(store.sampleConceptsByLabel).toHaveBeenCalledWith('repo-ncd', 4);
  });

  test('an unusable sampleN option falls back to the deployment value (#3005)', async () => {
    const store = seededStore();
    const svc = createFrontmatterService(makeDeps({ store }));
    await svc.suggestTags('repo-ncd', { sampleN: 0 });
    expect(store.sampleConceptsByLabel).toHaveBeenCalledWith('repo-ncd', 4);
  });

  test('an unparseable deployment sampleN falls back to 400 instead of sampling nothing (#3035)', async () => {
    // OKF_FRONTMATTER_SAMPLE_N=abc arrives as NaN: a NaN row budget admits no
    // row and suggestTags would answer a misleading NO_CONCEPTS.
    const svc = createFrontmatterService(makeDeps({ store: seededStore(), sampleN: NaN }));
    const out = await svc.suggestTags('repo-ncd');
    expect(out.coverage.concepts_sampled).toBeGreaterThan(0);
  });

  test('a retry never re-grants the full timeout: the transport clock fits the remaining phase budget (#3015)', async () => {
    jest.useFakeTimers();
    try {
      const chat = jest
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error('503'), { response: { status: 503 } }))
        .mockResolvedValueOnce(cannedChat());
      const svc = createFrontmatterService(
        makeDeps({ store: seededStore(), adaptiveChatCompletion: chat, isRetriableUpstreamError: () => true })
      );
      const p = svc.suggestTags('repo-ncd', { llmTimeoutMs: 5000 });
      await jest.advanceTimersByTimeAsync(2000);
      await p;
      expect(chat).toHaveBeenCalledTimes(2);
      const retry = chat.mock.calls[1][0];
      expect(retry.timeoutMs).toBeLessThan(5000);
      expect(retry.timeoutMs).toBe(retry.budgetMs);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a suggested forbidden tag the corpus contains is dropped and reported', async () => {
    const store = seededStore();
    const content = JSON.stringify({
      topic: ['health'],
      entity: [],
      scope: 'health',
      forbidden: ['politics', 'modern-politics'],
      summary: 's',
      keyword: []
    });
    const svc = createFrontmatterService(makeDeps({ store, adaptiveChatCompletion: async () => cannedChat(content) }));
    const out = await svc.suggestTags('repo-ncd');
    expect(out.forbidden).toEqual([]);
    expect(out.forbidden_rejected).toHaveLength(2);
    expect(out.forbidden_rejected[0].corpus_label).toBe('Politics');
    expect(out.forbidden_rejected[0].reason).toMatch(/forbidding this would veto valid queries/);
  });

  test('a repo with no concepts is refused at 400 with the curator directive', async () => {
    const store = seededStore({ sampleConceptsByLabel: async () => [] });
    const svc = createFrontmatterService(makeDeps({ store }));
    await expect(svc.suggestTags('repo-ncd')).rejects.toMatchObject({ code: 'NO_CONCEPTS', status: 400 });
  });

  test('an unknown repo is refused at 404', async () => {
    const store = seededStore({ getRepoById: async () => null });
    const svc = createFrontmatterService(makeDeps({ store }));
    await expect(svc.suggestTags('nope')).rejects.toMatchObject({ code: 'REPO_NOT_FOUND', status: 404 });
  });

  test('an unparseable LLM answer is a 502 LLM_PARSE', async () => {
    const svc = createFrontmatterService(
      makeDeps({ store: seededStore(), adaptiveChatCompletion: async () => cannedChat('not json at all', 'stop') })
    );
    await expect(svc.suggestTags('repo-ncd')).rejects.toMatchObject({ code: 'LLM_PARSE', status: 502 });
  });

  test('a length-cut answer is salvaged and the truncation is logged, not fatal', async () => {
    const logger = fakeLogger();
    const content = JSON.stringify({
      topic: ['health'],
      entity: [],
      scope: 'health',
      forbidden: [],
      summary: 's',
      keyword: []
    }).slice(0, -2);
    const svc = createFrontmatterService(
      makeDeps({ store: seededStore(), adaptiveChatCompletion: async () => cannedChat(content, 'length'), logger })
    );
    const out = await svc.suggestTags('repo-ncd');
    expect(out.topic).toEqual(['health']);
    expect(logger.warn).toHaveBeenCalledWith(
      'frontmatter.suggest.truncated',
      expect.objectContaining({ repo_id: 'repo-ncd' })
    );
  });

  test('over-ceiling suggestions are capped with the dropped values reported', async () => {
    const store = seededStore();
    const many = Array.from({ length: 10 }, (_, i) => 'topic-' + i);
    const content = JSON.stringify({
      topic: many,
      entity: [],
      scope: 'health',
      forbidden: [],
      summary: 's',
      keyword: []
    });
    const svc = createFrontmatterService(makeDeps({ store, adaptiveChatCompletion: async () => cannedChat(content) }));
    const out = await svc.suggestTags('repo-ncd');
    expect(out.topic).toHaveLength(8);
    expect(out.over_ceiling).toEqual([expect.objectContaining({ field: 'topic', limit: 8, kept: 8, dropped: 2 })]);
  });
});

describe('the suggest job lifecycle', () => {
  test('startSuggestTags runs async, lands the suggestion + validation and finishes done', async () => {
    const store = seededStore();
    const svc = createFrontmatterService(makeDeps({ store, adaptiveChatCompletion: async () => cannedChat() }));
    const job = svc.startSuggestTags('repo-ncd');
    expect(job.status).toBe('running');
    expect(job.job_id).toMatch(/^sg/);
    const final = await pollJob(svc, job.job_id);
    expect(final.status).toBe('done');
    expect(final.suggested.topic).toEqual(['non-communicable-disease', 'primary-care']);
    expect(final.validation).toEqual({ validated: true, inconsistencies: [] });
    expect(typeof final.finished_at).toBe('string');
  });

  test('a failed suggest lands status failed with the error on the job', async () => {
    const store = seededStore({ sampleConceptsByLabel: async () => [] });
    const svc = createFrontmatterService(makeDeps({ store }));
    const job = svc.startSuggestTags('repo-ncd');
    const final = await pollJob(svc, job.job_id);
    expect(final.status).toBe('failed');
    expect(final.error).toMatch(/concept/i);
  });
});

describe('the repo-doc seams', () => {
  test('writeFrontmatterToRepoDoc writes the canonical shape through updateRepoField', async () => {
    const store = seededStore();
    const svc = createFrontmatterService(makeDeps({ store }));
    const written = await svc.writeFrontmatterToRepoDoc(
      'repo-ncd',
      {
        topic: ['a'],
        entity: [],
        scope: 'health',
        forbidden: ['x'],
        summary: 's',
        keyword: [],
        _approved: [{ field: 'topic', value: 'a', approved_at: 't', approved_by: 'u' }]
      },
      { version: 7, actor: { user_id: 'curator' } }
    );
    expect(store.updateRepoField).toHaveBeenCalledWith(
      'repo-ncd',
      'frontmatter',
      expect.objectContaining({
        topic: ['a'],
        forbidden: ['x'],
        _approved: [{ field: 'topic', value: 'a', approved_at: 't', approved_by: 'u' }],
        version: 7,
        updated_by: 'curator'
      })
    );
    expect(written.updated_at).toMatch(/T/);
  });

  test('readFrontmatterFromRepoDoc returns the doc field or null', async () => {
    const fm = { topic: ['a'], version: 3 };
    const svc = createFrontmatterService(makeDeps({ store: seededStore({ readRepoFrontmatter: async () => [fm] }) }));
    await expect(svc.readFrontmatterFromRepoDoc('repo-ncd')).resolves.toBe(fm);
    const empty = createFrontmatterService(makeDeps({ store: seededStore({ readRepoFrontmatter: async () => null }) }));
    await expect(empty.readFrontmatterFromRepoDoc('repo-ncd')).resolves.toBeNull();
  });

  test('getFrontmatter expands the doc field to the legacy per-row shape', async () => {
    const fm = {
      topic: ['a', 'b'],
      forbidden: ['x'],
      scope: 'health',
      _approved: [{ field: 'topic', value: 'a', approved_at: 't1', approved_by: 'u1' }],
      updated_at: 'at',
      updated_by: 'by',
      version: 9
    };
    const svc = createFrontmatterService(makeDeps({ store: seededStore({ readRepoFrontmatter: async () => [fm] }) }));
    const rows = await svc.getFrontmatter('repo-ncd');
    const topicA = rows.find((r) => r.field === 'topic' && r.value === 'a');
    expect(topicA).toMatchObject({ _key: 'topic:a', repo_id: '', approved_at: 't1', version: 9, weight: 1.0 });
    expect(rows.filter((r) => r.field === 'topic')).toHaveLength(2);
    expect(rows.find((r) => r.field === 'scope').value).toBe('health');
  });

  test('getFrontmatter falls through to the retired collection when the doc field is empty', async () => {
    const legacyRows = [{ field: 'topic', value: 'legacy' }];
    const store = seededStore({
      readRepoFrontmatter: async () => null,
      listCollectionNames: async () => ['okf_repo_frontmatter'],
      queryRetiredFrontmatterRows: async () => legacyRows
    });
    const svc = createFrontmatterService(makeDeps({ store }));
    const rows = await svc.getFrontmatter('repo-ncd');
    expect(store.queryRetiredFrontmatterRows).toHaveBeenCalled();
    expect(rows).toBe(legacyRows);
  });
});

describe('teiEmbed', () => {
  test('batches above the 32-input client cap into chunked calls', async () => {
    const postEmbed = jest.fn(async (url, body) => ({ data: { data: body.inputs.map(() => [1, 0, 0, 0]) } }));
    const svc = createFrontmatterService(makeDeps({ postEmbed }));
    const inputs = Array.from({ length: 33 }, (_, i) => 'tag-' + i);
    const vectors = await svc.teiEmbed(inputs);
    expect(postEmbed).toHaveBeenCalledTimes(2);
    expect(vectors).toHaveLength(33);
  });

  test('an empty list is a clean no-op', async () => {
    const postEmbed = jest.fn();
    const svc = createFrontmatterService(makeDeps({ postEmbed }));
    await expect(svc.teiEmbed([])).resolves.toEqual([]);
    expect(postEmbed).not.toHaveBeenCalled();
  });

  test('credential scoping: explicit TEI creds win anywhere, the deployment bearer only on its own host', async () => {
    const mk = (env, teiEmbedHost) => {
      const seen = [];
      const svc = createFrontmatterService(
        makeDeps({
          env,
          teiEmbedHost,
          postEmbed: async (url, body, opts) => {
            seen.push(opts.headers);
            return { data: { data: [[1, 0, 0, 0]] } };
          }
        })
      );
      return { seen, run: () => svc.teiEmbed(['x']) };
    };
    // explicit HF_TOKEN → that credential on ANY host
    const hf = mk({ HF_TOKEN: 'hf-token' }, 'https://third-party.example');
    await hf.run();
    expect(hf.seen[0].Authorization).toBe('Bearer hf-token');
    // third-party host WITHOUT explicit creds → NO deployment bearer
    const third = mk({}, 'https://third-party.example');
    await third.run();
    expect(third.seen[0].Authorization).toBeUndefined();
    // deployment-own host (origin of deploymentVllmBase) → the deployment key
    const own = mk({}, 'http://vllm:8000');
    await own.run();
    expect(own.seen[0].Authorization).toBe('Bearer dep-key');
    expect(typeof hf.seen[0]['Content-Type']).toBe('string');
  });

  test('an unexpected embed shape is EMBED_BAD_SHAPE at 502', async () => {
    const svc = createFrontmatterService(makeDeps({ postEmbed: async () => ({ data: { garbage: true } }) }));
    await expect(svc.teiEmbed(['x'])).rejects.toMatchObject({ code: 'EMBED_BAD_SHAPE', status: 502 });
  });
});

describe('buildVectorizedHead', () => {
  test('embeds the fields, averages per-field, stamps forbidden_vectors and writes the head', async () => {
    const store = seededStore();
    const svc = createFrontmatterService(makeDeps({ store }));
    const head = await svc.buildVectorizedHead('repo-ncd', {
      topic: ['a', 'b'],
      entity: [],
      scope: 'health',
      forbidden: ['x'],
      summary: 'S.',
      keyword: []
    });
    expect(head.dim).toBe(4);
    expect(head.vector).toHaveLength(4);
    expect(head.per_field.forbidden_vectors).toEqual([{ tag: 'x', vector: [0.1, 0.2, 0.3, 0.4] }]);
    expect(head.model).toBe('tei-embed'); // env.EMBEDDING_MODEL_ID unset fallback
    expect(head.computed_by).toBe('auto-publish');
    expect(store.updateRepoField).toHaveBeenCalledWith('repo-ncd', 'head', head);
    expect(head.text).toMatch(/^Topics: a, b\./);
  });

  test('buildVectorizedHead fails fast when the embedding budget is exhausted', async () => {
    const postEmbed = jest.fn();
    const svc = createFrontmatterService(
      makeDeps({
        postEmbed,
        adaptiveChatCompletion: async () => cannedChat(),
        store: seededStore({ updateRepoField: jest.fn(async () => ({})) })
      })
    );
    await expect(svc.buildVectorizedHead('repo-ncd', { topic: ['a'] }, { budgetMs: 0 })).rejects.toMatchObject({
      code: 'EMBED_BUDGET_EXHAUSTED',
      status: 503
    });
    expect(postEmbed).not.toHaveBeenCalled();
  });

  test('a wrong-dim vector is EMBED_DIM_MISMATCH at 502', async () => {
    const svc = createFrontmatterService(
      makeDeps({ postEmbed: async (url, body) => ({ data: { data: body.inputs.map(() => [1, 2]) } }) })
    );
    await expect(svc.buildVectorizedHead('repo-ncd', { topic: ['a'] })).rejects.toMatchObject({
      code: 'EMBED_DIM_MISMATCH',
      status: 502
    });
  });

  test('an empty frontmatter is refused at 400', async () => {
    const svc = createFrontmatterService(makeDeps());
    await expect(svc.buildVectorizedHead('repo-ncd', null)).rejects.toMatchObject({ code: 'EMPTY', status: 400 });
  });

  test('a head with no vectorizable field is refused at 400', async () => {
    const svc = createFrontmatterService(makeDeps());
    await expect(
      svc.buildVectorizedHead('repo-ncd', { topic: [], entity: [], scope: '', forbidden: [], summary: '', keyword: [] })
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 400 });
  });
});

describe('validateFrontmatter', () => {
  function validationChat(results) {
    const rows =
      typeof results === 'string'
        ? [{ index: 1, match: results, reason: 'checked against the concept bodies' }]
        : results;
    return jest.fn(async () => cannedChat(JSON.stringify({ results: rows })));
  }
  const BODY_STORE = (bodies = ['Hypertension is managed with diet and exercise.']) =>
    seededStore({
      sampleConceptBodies: jest.fn(async () =>
        bodies.map((body) =>
          typeof body === 'string' ? { body: body.slice(0, 1500), truncated: body.length > 1500 } : body
        )
      )
    });

  test('samples concept-meta bodies and flags a positive tag the corpus contradicts', async () => {
    const store = BODY_STORE();
    const chat = validationChat('no');
    const svc = createFrontmatterService(makeDeps({ store, adaptiveChatCompletion: chat }));
    const out = await svc.validateFrontmatter('repo-ncd', { topic: ['urban-finance'] });
    expect(store.sampleConceptBodies).toHaveBeenCalledWith('repo-ncd', 20);
    expect(chat).toHaveBeenCalledTimes(1);
    const prompt = chat.mock.calls[0][0].body.messages[0].content;
    expect(prompt).toContain('urban-finance');
    expect(prompt).toContain('[chunk 1]');
    expect(prompt).toContain('Hypertension is managed with diet and exercise.');
    expect(out).toEqual({
      validated: false,
      inconsistencies: [expect.objectContaining({ tag: 'urban-finance', match_ratio: 0 })]
    });
  });

  test('a positive tag matching the corpus validates clean', async () => {
    const chat = validationChat('yes');
    const svc = createFrontmatterService(makeDeps({ store: BODY_STORE(), adaptiveChatCompletion: chat }));
    const out = await svc.validateFrontmatter('repo-ncd', { topic: ['health'] });
    expect(chat).toHaveBeenCalledTimes(1);
    expect(out).toEqual({ validated: true, inconsistencies: [] });
  });

  test('a positive tag supported by one sampled body is not flagged inconsistent', async () => {
    const bodies = ['Body one', 'Body two', 'Body three', 'Body four', 'Body five'];
    const chat = validationChat([
      { index: 1, match: 'yes', reason: 'supports the tag' },
      { index: 2, match: 'no', reason: 'no mention' },
      { index: 3, match: 'no', reason: 'no mention' },
      { index: 4, match: 'no', reason: 'no mention' },
      { index: 5, match: 'no', reason: 'no mention' }
    ]);
    const svc = createFrontmatterService(
      makeDeps({ store: BODY_STORE(bodies), adaptiveChatCompletion: chat, validateSamplePct: 0.1 })
    );
    const out = await svc.validateFrontmatter('repo-ncd', { entity: ['who'] });
    expect(out).toEqual({ validated: true, inconsistencies: [] });
  });

  test('a small repo samples and numbers every body in the prompt', async () => {
    const bodies = ['Body one', 'Body two', 'Body three', 'Body four', 'Body five'];
    const chat = validationChat('yes');
    const svc = createFrontmatterService(
      makeDeps({ store: BODY_STORE(bodies), adaptiveChatCompletion: chat, validateSamplePct: 0.1 })
    );
    await svc.validateFrontmatter('repo-ncd', { topic: ['health'] });
    const prompt = chat.mock.calls[0][0].body.messages[0].content;
    for (const body of bodies) expect(prompt).toContain(body);
    expect(prompt).toContain('[chunk 5]');
  });

  test('a large body sample fits the prompt budget and keeps every numbered chunk', async () => {
    const bodies = Array.from({ length: 20 }, (_, i) => `body-${i + 1}-` + 'x'.repeat(5000));
    const chat = validationChat('yes');
    const svc = createFrontmatterService(makeDeps({ store: BODY_STORE(bodies), adaptiveChatCompletion: chat }));
    await svc.validateFrontmatter('repo-ncd', { topic: ['health'] });
    const prompt = chat.mock.calls[0][0].body.messages[0].content;
    expect((prompt.match(/\[chunk \d+\]/g) || []).length).toBe(20);
    expect(prompt).toContain('[chunk 20]');
    expect(chat.mock.calls[0][0].body.max_tokens).toBeGreaterThanOrEqual(800);
    const sectionStart = prompt.indexOf('CHUNKS:\n') + 'CHUNKS:\n'.length;
    const section = prompt.slice(sectionStart, prompt.indexOf('\n\nOutput ONLY'));
    expect(section.length).toBeLessThanOrEqual(22000);
    const blocks = section.split('\n\n---\n\n');
    expect(blocks).toHaveLength(20);
    const bodyLengths = blocks.map((block) => block.split('\n').slice(1).join('\n').length);
    expect(new Set(bodyLengths).size).toBe(1);
  });

  test('a partial validation answer is unvalidated, never an inconsistency', async () => {
    const bodies = Array.from({ length: 20 }, (_, i) => `Body ${i + 1}`);
    const results = Array.from({ length: 14 }, (_, i) => ({
      index: i + 1,
      match: i < 5 ? 'yes' : 'no',
      reason: 'checked'
    }));
    const svc = createFrontmatterService(
      makeDeps({ store: BODY_STORE(bodies), adaptiveChatCompletion: validationChat(results) })
    );
    const out = await svc.validateFrontmatter('repo-ncd', { forbidden: ['health'] });
    expect(out).toEqual({
      validated: false,
      inconsistencies: [],
      unvalidated: [expect.objectContaining({ tag: 'health', reason: 'partial_answer' })]
    });
  });

  test('validation match answers are case-insensitive', async () => {
    const svc = createFrontmatterService(
      makeDeps({
        store: BODY_STORE(),
        adaptiveChatCompletion: validationChat([{ index: 1, match: 'Yes', reason: 'supports' }])
      })
    );
    const out = await svc.validateFrontmatter('repo-ncd', { topic: ['health'] });
    expect(out).toEqual({ validated: true, inconsistencies: [] });
  });

  test('invalid match values do not count as negative votes', async () => {
    const svc = createFrontmatterService(
      makeDeps({
        store: BODY_STORE(),
        adaptiveChatCompletion: validationChat([{ index: 1, match: 'maybe', reason: 'unsure' }])
      })
    );
    const out = await svc.validateFrontmatter('repo-ncd', { topic: ['health'] });
    expect(out).toEqual({
      validated: false,
      inconsistencies: [],
      unvalidated: [expect.objectContaining({ tag: 'health', reason: 'parse_failed' })]
    });
  });

  test('default validation budget gives a normal tag set headroom', async () => {
    const chat = validationChat('yes');
    const svc = createFrontmatterService(makeDeps({ store: BODY_STORE(), adaptiveChatCompletion: chat }));
    const out = await svc.validateFrontmatter('repo-ncd', {
      topic: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']
    });
    expect(chat).toHaveBeenCalledTimes(8);
    for (const call of chat.mock.calls) expect(call[0].timeoutMs).toBeGreaterThan(20000);
    expect(out).toEqual({ validated: true, inconsistencies: [] });
  });

  test('never exceeds batchSize concurrent tag-validation calls', async () => {
    let active = 0;
    let peak = 0;
    const chat = jest.fn(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active -= 1;
      return cannedChat(JSON.stringify({ results: [{ index: 1, match: 'yes', reason: 'ok' }] }));
    });
    const svc = createFrontmatterService(
      makeDeps({ store: BODY_STORE(), adaptiveChatCompletion: chat, validateBatchSize: 2 })
    );
    const out = await svc.validateFrontmatter('repo-ncd', { topic: ['a', 'b', 'c', 'd'] });
    expect(chat).toHaveBeenCalledTimes(4);
    expect(peak).toBeLessThanOrEqual(2);
    expect(out).toEqual({ validated: true, inconsistencies: [] });
  });

  test('a truncated body sample never flags a positive tag inconsistent', async () => {
    const bodies = Array.from({ length: 20 }, (_, i) => `concept-${i + 1}-` + 'x'.repeat(5000));
    const results = Array.from({ length: 20 }, (_, i) => ({
      index: i + 1,
      match: 'no',
      reason: 'not in the visible excerpt'
    }));
    const svc = createFrontmatterService(
      makeDeps({ store: BODY_STORE(bodies), adaptiveChatCompletion: validationChat(results) })
    );
    const out = await svc.validateFrontmatter('repo-ncd', { topic: ['hypertension'] });
    expect(out).toEqual({
      validated: false,
      inconsistencies: [],
      unvalidated: [expect.objectContaining({ tag: 'hypertension', reason: 'truncated_sample' })]
    });
  });

  test('validation fits a 2048-token served model window', async () => {
    const bodies = Array.from({ length: 20 }, (_, i) => `body-${i + 1}-` + 'x'.repeat(1000));
    const chat = validationChat('yes');
    const modelCache = { ...fakeModelCache(), getServedWindow: async () => ({ window: 2048, stale: false }) };
    const svc = createFrontmatterService(
      makeDeps({ store: BODY_STORE(bodies), adaptiveChatCompletion: chat, modelCache })
    );
    await svc.validateFrontmatter('repo-ncd', { topic: ['health'] });
    const call = chat.mock.calls[0][0];
    const prompt = call.body.messages[0].content;
    const section = prompt.slice(prompt.indexOf('CHUNKS:\n') + 'CHUNKS:\n'.length, prompt.indexOf('\n\nOutput ONLY'));
    // ASCII text is budgeted conservatively at 3 chars/token: section tokens
    // plus output plus the 256-token instruction reservation fit the window.
    expect(Math.ceil(section.length / 3) + call.body.max_tokens).toBeLessThanOrEqual(2048 - 256);
    expect(call.body.max_tokens).toBeLessThanOrEqual(1024);
  });

  test('an unknown served window fails closed as unvalidated instead of guessing 2048', async () => {
    const chat = jest.fn();
    const modelCache = {
      ...fakeModelCache(),
      getServedWindow: async () => ({ window: null, stale: false, error: new Error('no max_model_len') })
    };
    const svc = createFrontmatterService(
      makeDeps({ store: BODY_STORE(), adaptiveChatCompletion: chat, modelCache, env: {} })
    );
    const out = await svc.validateFrontmatter('repo-ncd', { topic: ['health'] });
    expect(chat).not.toHaveBeenCalled();
    expect(out).toEqual({
      validated: false,
      inconsistencies: [],
      unvalidated: [expect.objectContaining({ tag: 'health', reason: 'window_unknown' })]
    });
  });

  test('DATAPREP_MAX_MODEL_LEN is the explicit window override when discovery has no max_model_len', async () => {
    const chat = validationChat('yes');
    const getServedWindow = jest.fn(async () => ({ window: null, stale: false }));
    const modelCache = { ...fakeModelCache(), getServedWindow };
    const svc = createFrontmatterService(
      makeDeps({
        store: BODY_STORE(),
        adaptiveChatCompletion: chat,
        modelCache,
        env: { DATAPREP_MAX_MODEL_LEN: '8192' }
      })
    );
    const out = await svc.validateFrontmatter('repo-ncd', { topic: ['health'] });
    expect(getServedWindow).not.toHaveBeenCalled();
    expect(out).toEqual({ validated: true, inconsistencies: [] });
  });

  test('an override on the deployment endpoint probes the override model window before falling back', async () => {
    const bodies = Array.from({ length: 20 }, (_, i) => `concept-${i + 1}-` + 'x'.repeat(500));
    const results = Array.from({ length: 20 }, (_, i) => ({ index: i + 1, match: 'yes', reason: 'ok' }));
    const chat = validationChat(results);
    const getServedWindow = jest.fn(async () => ({ window: 1024, stale: false }));
    const modelCache = { ...fakeModelCache(), getServedWindow, deploymentVllmBase: () => 'http://vllm:8000' };
    const svc = createFrontmatterService(
      makeDeps({
        store: BODY_STORE(bodies),
        adaptiveChatCompletion: chat,
        modelCache,
        env: { DATAPREP_MAX_MODEL_LEN: '65536' },
        resolveModelOverride: async () => ({
          provider: 'openai',
          base_url: 'http://vllm:8000',
          model: 'smaller-model',
          api_key: 'override-key'
        })
      })
    );
    const out = await svc.validateFrontmatter('repo-ncd', { topic: ['health'] });
    expect(getServedWindow).toHaveBeenCalledWith(
      'http://vllm:8000',
      expect.objectContaining({ model: 'smaller-model', apiKey: 'override-key' })
    );
    const call = chat.mock.calls[0][0];
    expect(Math.ceil(call.body.messages[0].content.length / 3) + call.body.max_tokens).toBeLessThanOrEqual(1024);
    expect(out).toEqual({ validated: true, inconsistencies: [] });
  });

  test('truncated rows stay in the sample when fewer than five complete bodies exist', async () => {
    const bodies = [
      { body: 'x'.repeat(1500), truncated: true },
      { body: 'Complete body text about hypertension.', truncated: false }
    ];
    const results = [
      { index: 1, match: 'no', reason: 'absent' },
      { index: 2, match: 'no', reason: 'absent' }
    ];
    const chat = validationChat(results);
    const svc = createFrontmatterService(makeDeps({ store: BODY_STORE(bodies), adaptiveChatCompletion: chat }));
    const out = await svc.validateFrontmatter('repo-ncd', { topic: ['urban-finance'] });
    expect(out.validated).toBe(false);
    expect(out.inconsistencies).toEqual([]);
    expect(out.unvalidated).toEqual([expect.objectContaining({ tag: 'urban-finance', reason: 'truncated_sample' })]);
  });

  test('twenty 500-character bodies keep the configured sample count', async () => {
    const bodies = Array.from({ length: 20 }, (_, i) => `concept-${i + 1}-` + 'x'.repeat(500));
    const results = Array.from({ length: 20 }, (_, i) => ({ index: i + 1, match: 'no', reason: 'absent' }));
    const chat = validationChat(results);
    const svc = createFrontmatterService(makeDeps({ store: BODY_STORE(bodies), adaptiveChatCompletion: chat }));
    const out = await svc.validateFrontmatter('repo-ncd', { topic: ['urban-finance'] });
    const prompt = chat.mock.calls[0][0].body.messages[0].content;
    expect((prompt.match(/\[chunk \d+\]/g) || []).length).toBe(20);
    expect(out.validated).toBe(false);
    expect(out.inconsistencies).toEqual([expect.objectContaining({ tag: 'urban-finance' })]);
  });

  test('twenty 1000-character bodies fit the token budget and flag an absent positive tag', async () => {
    const bodies = Array.from({ length: 20 }, (_, i) => `concept-${i + 1}-` + 'x'.repeat(1000));
    const results = Array.from({ length: 20 }, (_, i) => ({ index: i + 1, match: 'no', reason: 'not present' }));
    const svc = createFrontmatterService(
      makeDeps({ store: BODY_STORE(bodies), adaptiveChatCompletion: validationChat(results) })
    );
    const out = await svc.validateFrontmatter('repo-ncd', { topic: ['urban-finance'] });
    expect(out.validated).toBe(false);
    expect(out.inconsistencies).toEqual([expect.objectContaining({ tag: 'urban-finance' })]);
    expect(out.unvalidated).toBeUndefined();
  });

  test('twenty 1500-character bodies keep all 20 chunks instead of shrinking the sample', async () => {
    const bodies = Array.from({ length: 20 }, (_, i) => `concept-${i + 1}-` + 'x'.repeat(1500));
    const results = Array.from({ length: 20 }, (_, i) => ({ index: i + 1, match: 'no', reason: 'not present' }));
    const chat = validationChat(results);
    const svc = createFrontmatterService(makeDeps({ store: BODY_STORE(bodies), adaptiveChatCompletion: chat }));
    const out = await svc.validateFrontmatter('repo-ncd', { topic: ['urban-finance'] });
    const prompt = chat.mock.calls[0][0].body.messages[0].content;
    expect((prompt.match(/\[chunk \d+\]/g) || []).length).toBe(20);
    expect(out.validated).toBe(false);
    expect(out.inconsistencies).toEqual([]);
    expect(out.unvalidated).toEqual([expect.objectContaining({ tag: 'urban-finance', reason: 'truncated_sample' })]);
  });

  test('validation prompts include concept metadata so metadata-only tags can match', async () => {
    const bodies = [
      {
        body: 'General guidance without the acronym.',
        truncated: false,
        title: 'WHO guidance',
        tags: ['who'],
        labels: ['Health'],
        summary: 'World Health Organization note'
      }
    ];
    const chat = jest.fn(async (arg) => {
      const prompt = arg.body.messages[0].content;
      expect(prompt).toContain('WHO guidance');
      expect(prompt).toContain('who');
      expect(prompt).toContain('World Health Organization note');
      return cannedChat(JSON.stringify({ results: [{ index: 1, match: 'yes', reason: 'metadata matches' }] }));
    });
    const svc = createFrontmatterService(makeDeps({ store: BODY_STORE(bodies), adaptiveChatCompletion: chat }));
    const out = await svc.validateFrontmatter('repo-ncd', { entity: ['who'] });
    expect(out).toEqual({ validated: true, inconsistencies: [] });
  });

  test('an override on the deployment endpoint still honors DATAPREP_MAX_MODEL_LEN', async () => {
    const getServedWindow = jest.fn(async () => ({ window: null, stale: false }));
    const chat = validationChat('yes');
    const modelCache = { ...fakeModelCache(), getServedWindow, deploymentVllmBase: () => 'http://vllm:8000' };
    const svc = createFrontmatterService(
      makeDeps({
        store: BODY_STORE(),
        adaptiveChatCompletion: chat,
        modelCache,
        env: { DATAPREP_MAX_MODEL_LEN: '8192' },
        resolveModelOverride: async () => ({
          provider: 'openai',
          base_url: 'http://vllm:8000/',
          model: 'same-endpoint-model',
          api_key: 'override-key'
        })
      })
    );
    const out = await svc.validateFrontmatter('repo-ncd', { topic: ['health'] });
    expect(getServedWindow).toHaveBeenCalledWith(
      'http://vllm:8000',
      expect.objectContaining({ model: 'same-endpoint-model', apiKey: 'override-key' })
    );
    expect(out).toEqual({ validated: true, inconsistencies: [] });
  });

  test('an active model override ignores DATAPREP_MAX_MODEL_LEN and probes the override window', async () => {
    const bodies = Array.from({ length: 20 }, (_, i) => `body-${i + 1}-` + 'x'.repeat(500));
    const results = Array.from({ length: 20 }, (_, i) => ({ index: i + 1, match: 'yes', reason: 'ok' }));
    const chat = validationChat(results);
    const getServedWindow = jest.fn(async () => ({ window: 1024, stale: false }));
    const modelCache = { ...fakeModelCache(), getServedWindow };
    const svc = createFrontmatterService(
      makeDeps({
        store: BODY_STORE(bodies),
        adaptiveChatCompletion: chat,
        modelCache,
        env: { DATAPREP_MAX_MODEL_LEN: '65536' },
        resolveModelOverride: async () => ({
          provider: 'openai',
          base_url: 'https://override.example/v1',
          model: 'small-model',
          api_key: 'override-key'
        })
      })
    );
    const out = await svc.validateFrontmatter('repo-ncd', { topic: ['health'] });
    expect(getServedWindow).toHaveBeenCalledWith(
      'https://override.example/v1',
      expect.objectContaining({ model: 'small-model', apiKey: 'override-key' })
    );
    const call = chat.mock.calls[0][0];
    expect(Math.ceil(call.body.messages[0].content.length / 3) + call.body.max_tokens).toBeLessThanOrEqual(1024);
    expect(out).toEqual({ validated: true, inconsistencies: [] });
  });

  test('a malformed DATAPREP_MAX_MODEL_LEN is ignored by the shared window rule', async () => {
    const getServedWindow = jest.fn(async () => ({ window: 8192, stale: false }));
    const chat = validationChat('yes');
    const modelCache = { ...fakeModelCache(), getServedWindow };
    const svc = createFrontmatterService(
      makeDeps({
        store: BODY_STORE(),
        adaptiveChatCompletion: chat,
        modelCache,
        env: { DATAPREP_MAX_MODEL_LEN: '1e15' }
      })
    );
    const out = await svc.validateFrontmatter('repo-ncd', { topic: ['health'] });
    expect(getServedWindow).toHaveBeenCalled();
    expect(out).toEqual({ validated: true, inconsistencies: [] });
  });

  test('validation budgets sample text conservatively for non-Latin scripts', async () => {
    const bodies = Array.from({ length: 20 }, (_, i) => `概念${i + 1}` + '汉'.repeat(500));
    const results = Array.from({ length: 20 }, (_, i) => ({ index: i + 1, match: 'yes', reason: 'ok' }));
    const chat = validationChat(results);
    const modelCache = { ...fakeModelCache(), getServedWindow: async () => ({ window: 2048, stale: false }) };
    const svc = createFrontmatterService(
      makeDeps({ store: BODY_STORE(bodies), adaptiveChatCompletion: chat, modelCache })
    );
    await svc.validateFrontmatter('repo-ncd', { topic: ['health'] });
    const call = chat.mock.calls[0][0];
    const prompt = call.body.messages[0].content;
    const section = prompt.slice(prompt.indexOf('CHUNKS:\n') + 'CHUNKS:\n'.length, prompt.indexOf('\n\nOutput ONLY'));
    let ascii = 0;
    let other = 0;
    for (const ch of section) {
      if (ch.codePointAt(0) <= 0x7f) ascii += 1;
      else other += 1;
    }
    const estimatedTokens = Math.ceil(ascii / 3) + other * 2;
    expect(estimatedTokens + call.body.max_tokens).toBeLessThanOrEqual(2048 - 256);
  });

  test('the window probe timeouts are capped by the remaining validation deadline', async () => {
    const now = 1000000;
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const getServedWindow = jest.fn(async () => ({ window: 8192, stale: false }));
      const resolveCallModel = jest.fn(async (arg) => ({
        model: 'served',
        apiKey: null,
        remainingMs: arg.budgetMs
      }));
      const modelCache = { ...fakeModelCache(), getServedWindow, resolveCallModel };
      const svc = createFrontmatterService(
        makeDeps({ store: BODY_STORE(), adaptiveChatCompletion: validationChat('yes'), modelCache })
      );
      await svc.validateFrontmatter('repo-ncd', { topic: ['health'] }, { maxDurationMs: 1000 });
      expect(resolveCallModel.mock.calls[0][0].budgetMs).toBeLessThanOrEqual(500);
      expect(getServedWindow.mock.calls[0][1].timeoutMs).toBeLessThanOrEqual(500);
    } finally {
      spy.mockRestore();
    }
  });

  test('validation calls disable the adaptive max_tokens budget ladder', async () => {
    const chat = validationChat('yes');
    const svc = createFrontmatterService(makeDeps({ store: BODY_STORE(), adaptiveChatCompletion: chat }));
    await svc.validateFrontmatter('repo-ncd', { topic: ['health'] });
    expect(chat.mock.calls[0][0].disableBudgetLadder).toBe(true);
  });

  test('typical bodies that fit the excerpt are not treated as truncated', async () => {
    const bodies = Array.from({ length: 20 }, (_, i) => `concept-${i + 1}-` + 'x'.repeat(500));
    const results = Array.from({ length: 20 }, (_, i) => ({ index: i + 1, match: 'no', reason: 'not present' }));
    const chat = validationChat(results);
    const svc = createFrontmatterService(makeDeps({ store: BODY_STORE(bodies), adaptiveChatCompletion: chat }));
    const positive = await svc.validateFrontmatter('repo-ncd', { topic: ['urban-finance'] });
    expect(positive.validated).toBe(false);
    expect(positive.inconsistencies).toEqual([expect.objectContaining({ tag: 'urban-finance' })]);
    expect(positive.unvalidated).toBeUndefined();
    const forbidden = await svc.validateFrontmatter('repo-ncd', { forbidden: ['travel'] });
    expect(forbidden).toEqual({ validated: true, inconsistencies: [] });
  });

  test('the validation deadline includes pre-work such as the window probe', async () => {
    let now = 1000000;
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const bodies = ['Hypertension is managed with diet and exercise.'];
      const chat = jest.fn();
      const modelCache = {
        ...fakeModelCache(),
        getServedWindow: async () => {
          now += 3000;
          return { window: 8192, stale: false };
        }
      };
      const svc = createFrontmatterService(
        makeDeps({ store: BODY_STORE(bodies), adaptiveChatCompletion: chat, modelCache })
      );
      const out = await svc.validateFrontmatter('repo-ncd', { topic: ['health'] }, { maxDurationMs: 3000 });
      expect(chat).not.toHaveBeenCalled();
      expect(out).toEqual({
        validated: false,
        inconsistencies: [],
        unvalidated: [expect.objectContaining({ reason: 'validation_budget_exhausted', skipped_tags: 1 })]
      });
    } finally {
      spy.mockRestore();
    }
  });

  test('a small served window reduces the sampled chunk count instead of overflowing', async () => {
    const bodies = Array.from({ length: 20 }, (_, i) => `body-${i + 1}-` + 'x'.repeat(1000));
    const results = Array.from({ length: 20 }, (_, i) => ({ index: i + 1, match: 'yes', reason: 'ok' }));
    const chat = validationChat(results);
    const modelCache = { ...fakeModelCache(), getServedWindow: async () => ({ window: 1024, stale: false }) };
    const svc = createFrontmatterService(
      makeDeps({ store: BODY_STORE(bodies), adaptiveChatCompletion: chat, modelCache })
    );
    const out = await svc.validateFrontmatter('repo-ncd', { topic: ['health'] });
    const call = chat.mock.calls[0][0];
    const prompt = call.body.messages[0].content;
    expect(Math.ceil(prompt.length / 3) + call.body.max_tokens).toBeLessThanOrEqual(1024);
    const chunkCount = (prompt.match(/\[chunk \d+\]/g) || []).length;
    expect(chunkCount).toBeGreaterThan(0);
    expect(chunkCount).toBeLessThan(20);
    expect(out).toEqual({ validated: true, inconsistencies: [] });
  });

  test('a served window with no room for a sample fails closed as unvalidated', async () => {
    const chat = jest.fn();
    const modelCache = { ...fakeModelCache(), getServedWindow: async () => ({ window: 512, stale: false }) };
    const svc = createFrontmatterService(makeDeps({ store: BODY_STORE(), adaptiveChatCompletion: chat, modelCache }));
    const out = await svc.validateFrontmatter('repo-ncd', { topic: ['health'] });
    expect(chat).not.toHaveBeenCalled();
    expect(out).toEqual({
      validated: false,
      inconsistencies: [],
      unvalidated: [expect.objectContaining({ tag: 'health', reason: 'window_too_small' })]
    });
  });

  test('the window probe follows the active model override base, model and credential', async () => {
    const getServedWindow = jest.fn(async () => ({ window: 4096, stale: false }));
    const resolveCallModel = jest.fn(async (arg) => ({
      model: arg.model || 'served-model',
      apiKey: arg.ownKey !== undefined ? arg.ownKey : 'dep-key',
      remainingMs: 1500
    }));
    const modelCache = { ...fakeModelCache(), getServedWindow, resolveCallModel };
    const svc = createFrontmatterService(
      makeDeps({
        store: BODY_STORE(),
        adaptiveChatCompletion: validationChat('yes'),
        modelCache,
        resolveModelOverride: async () => ({
          provider: 'openai',
          base_url: 'https://override.example/v1/',
          model: 'override-model',
          api_key: 'override-key'
        })
      })
    );
    await svc.validateFrontmatter('repo-ncd', { topic: ['health'] });
    expect(resolveCallModel).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: 'https://override.example/v1',
        ownKey: 'override-key',
        model: 'override-model'
      })
    );
    expect(getServedWindow).toHaveBeenCalledWith(
      'https://override.example/v1',
      expect.objectContaining({
        apiKey: 'override-key',
        model: 'override-model'
      })
    );
    expect(getServedWindow.mock.calls[0][1].model).toBe('override-model');
  });

  test('a store-truncated body sample is unvalidated even when perBody exceeds 1500', async () => {
    const bodies = [
      { body: 'x'.repeat(1500), truncated: true },
      { body: 'y'.repeat(1500), truncated: true }
    ];
    const chat = validationChat([
      { index: 1, match: 'no', reason: 'not visible' },
      { index: 2, match: 'no', reason: 'not visible' }
    ]);
    const svc = createFrontmatterService(makeDeps({ store: BODY_STORE(bodies), adaptiveChatCompletion: chat }));
    const out = await svc.validateFrontmatter('repo-ncd', { topic: ['hypertension'] });
    expect(out).toEqual({
      validated: false,
      inconsistencies: [],
      unvalidated: [expect.objectContaining({ tag: 'hypertension', reason: 'truncated_sample' })]
    });
  });

  test('a truncated body sample makes a forbidden tag unvalidated instead of clean', async () => {
    const bodies = [
      { body: 'x'.repeat(1500), truncated: true },
      { body: 'y'.repeat(1500), truncated: true }
    ];
    const chat = validationChat([
      { index: 1, match: 'no', reason: 'not visible' },
      { index: 2, match: 'no', reason: 'not visible' }
    ]);
    const svc = createFrontmatterService(makeDeps({ store: BODY_STORE(bodies), adaptiveChatCompletion: chat }));
    const out = await svc.validateFrontmatter('repo-ncd', { forbidden: ['travel'] });
    expect(out).toEqual({
      validated: false,
      inconsistencies: [],
      unvalidated: [expect.objectContaining({ tag: 'travel', reason: 'truncated_sample' })]
    });
  });

  test('the done log counts skipped tags as unvalidated, not as one entry', async () => {
    const logger = fakeLogger();
    const svc = createFrontmatterService(
      makeDeps({ store: BODY_STORE(), adaptiveChatCompletion: validationChat('yes'), logger })
    );
    const out = await svc.validateFrontmatter('repo-ncd', { topic: ['a', 'b'] }, { maxDurationMs: 0 });
    expect(out.validated).toBe(false);
    const done = logger.info.mock.calls.find((c) => c[0] === 'frontmatter.validate.done');
    expect(done).toBeTruthy();
    expect(done[1].unvalidated_tags).toBe(2);
    expect(done[1].skipped_tags).toBe(2);
  });

  test('when no tag receives a verdict the result is not validated', async () => {
    const chat = jest.fn(async () => {
      throw new Error('vllm unavailable');
    });
    const svc = createFrontmatterService(makeDeps({ store: BODY_STORE(), adaptiveChatCompletion: chat }));
    const out = await svc.validateFrontmatter('repo-ncd', { topic: ['health'] });
    expect(out.validated).toBe(false);
    expect(out.inconsistencies).toEqual([]);
    expect(out.unvalidated).toEqual([expect.objectContaining({ tag: 'health', reason: 'validation_error' })]);
  });

  test('numeric-string chunk indices are accepted', async () => {
    const svc = createFrontmatterService(
      makeDeps({
        store: BODY_STORE(),
        adaptiveChatCompletion: validationChat([{ index: '1', match: 'yes', reason: 'supports' }])
      })
    );
    const out = await svc.validateFrontmatter('repo-ncd', { topic: ['health'] });
    expect(out).toEqual({ validated: true, inconsistencies: [] });
  });

  test('fast batches reclaim unused deadline time for later batches', async () => {
    let now = 1000000;
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const seenTimeouts = [];
    try {
      const chat = jest.fn(async (arg) => {
        seenTimeouts.push(arg.timeoutMs);
        now += 1000;
        return cannedChat(JSON.stringify({ results: [{ index: 1, match: 'yes', reason: 'ok' }] }));
      });
      const svc = createFrontmatterService(
        makeDeps({ store: BODY_STORE(), adaptiveChatCompletion: chat, validateBatchSize: 1 })
      );
      const out = await svc.validateFrontmatter('repo-ncd', { topic: ['a', 'b', 'c'] }, { maxDurationMs: 9000 });
      expect(seenTimeouts).toEqual([3000, 4000, 7000]);
      expect(out).toEqual({ validated: true, inconsistencies: [] });
    } finally {
      spy.mockRestore();
    }
  });

  test('no tags skips the body sample entirely', async () => {
    const store = BODY_STORE();
    const chat = jest.fn();
    const svc = createFrontmatterService(makeDeps({ store, adaptiveChatCompletion: chat }));
    const out = await svc.validateFrontmatter('repo-ncd', {});
    expect(store.sampleConceptBodies).not.toHaveBeenCalled();
    expect(chat).not.toHaveBeenCalled();
    expect(out).toEqual({ validated: true, inconsistencies: [] });
  });

  test('a non-numeric sampleN falls back to the default fetch count', async () => {
    const store = BODY_STORE();
    const svc = createFrontmatterService(
      makeDeps({ store, sampleN: NaN, adaptiveChatCompletion: validationChat('yes') })
    );
    await svc.validateFrontmatter('repo-ncd', { topic: ['health'] });
    expect(store.sampleConceptBodies).toHaveBeenCalledWith('repo-ncd', 20);
  });

  test('an unparseable validation answer is surfaced as unvalidated', async () => {
    const svc = createFrontmatterService(makeDeps({ store: BODY_STORE(), adaptiveChatCompletion: validationChat([]) }));
    const out = await svc.validateFrontmatter('repo-ncd', { topic: ['health'] });
    expect(out.validated).toBe(false);
    expect(out.inconsistencies).toEqual([]);
    expect(out.unvalidated).toEqual([expect.objectContaining({ tag: 'health', reason: 'parse_failed' })]);
  });

  test('one failing tag call does not abort the rest of the batch', async () => {
    const chat = jest.fn(async (arg) => {
      const prompt = arg.body.messages[0].content;
      if (prompt.includes('"b"')) throw new Error('transient upstream failure');
      return cannedChat(JSON.stringify({ results: [{ index: 1, match: 'yes', reason: 'ok' }] }));
    });
    const svc = createFrontmatterService(
      makeDeps({ store: BODY_STORE(), adaptiveChatCompletion: chat, validateBatchSize: 2 })
    );
    const out = await svc.validateFrontmatter('repo-ncd', { topic: ['a', 'b'] });
    expect(chat).toHaveBeenCalledTimes(2);
    expect(out.validated).toBe(false);
    expect(out.inconsistencies).toEqual([]);
    expect(out.unvalidated).toEqual([expect.objectContaining({ tag: 'b', reason: 'validation_error' })]);
  });

  test('a non-numeric batch size falls back to the default instead of spinning', async () => {
    const times = [0, 0, 0, 100000, 100000];
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => times.shift() ?? 100000);
    try {
      const chat = validationChat('yes');
      const svc = createFrontmatterService(
        makeDeps({ store: BODY_STORE(), adaptiveChatCompletion: chat, validateBatchSize: NaN })
      );
      const out = await svc.validateFrontmatter('repo-ncd', { topic: ['a'] });
      expect(chat).toHaveBeenCalledTimes(1);
      expect(out).toEqual({ validated: true, inconsistencies: [] });
    } finally {
      spy.mockRestore();
    }
  });

  test('a fractional batch size below one falls back to the default', async () => {
    const chat = validationChat('yes');
    const svc = createFrontmatterService(
      makeDeps({ store: BODY_STORE(), adaptiveChatCompletion: chat, validateBatchSize: 0.5 })
    );
    const out = await svc.validateFrontmatter('repo-ncd', { topic: ['a'] });
    expect(chat).toHaveBeenCalledTimes(1);
    expect(out).toEqual({ validated: true, inconsistencies: [] });
  });

  test('a forbidden tag the corpus matches is flagged inconsistent', async () => {
    const svc = createFrontmatterService(
      makeDeps({ store: BODY_STORE(), adaptiveChatCompletion: validationChat('yes') })
    );
    const out = await svc.validateFrontmatter('repo-ncd', { forbidden: ['health'] });
    expect(out).toEqual({
      validated: false,
      inconsistencies: [expect.objectContaining({ tag: 'health', match_ratio: 1 })]
    });
  });

  test('a forbidden tag absent from the corpus validates clean', async () => {
    const chat = validationChat('no');
    const svc = createFrontmatterService(makeDeps({ store: BODY_STORE(), adaptiveChatCompletion: chat }));
    const out = await svc.validateFrontmatter('repo-ncd', { forbidden: ['travel'] });
    expect(chat).toHaveBeenCalledTimes(1);
    expect(out).toEqual({ validated: true, inconsistencies: [] });
  });

  test('stops starting new batches once the validation deadline is spent', async () => {
    let now = 1000000;
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const chat = jest.fn(async () => {
        now += 20000;
        return cannedChat(JSON.stringify({ results: [{ index: 1, match: 'yes', reason: 'ok' }] }));
      });
      const svc = createFrontmatterService(
        makeDeps({ store: BODY_STORE(), adaptiveChatCompletion: chat, validateBatchSize: 1 })
      );
      const out = await svc.validateFrontmatter('repo-ncd', { topic: ['a', 'b'] }, { maxDurationMs: 10000 });
      expect(chat).toHaveBeenCalledTimes(1);
      expect(chat.mock.calls[0][0].timeoutMs).toBeLessThanOrEqual(5000);
      expect(out).toEqual({
        validated: false,
        inconsistencies: [],
        unvalidated: [expect.objectContaining({ reason: 'validation_budget_exhausted', skipped_tags: 1 })]
      });
    } finally {
      spy.mockRestore();
    }
  });

  test('a repo with no concept bodies returns clean without an LLM call', async () => {
    const store = seededStore({ sampleConceptBodies: jest.fn(async () => []) });
    const chat = jest.fn();
    const svc = createFrontmatterService(makeDeps({ store, adaptiveChatCompletion: chat }));
    const out = await svc.validateFrontmatter('repo-ncd', { topic: ['a'] });
    expect(store.sampleConceptBodies).toHaveBeenCalledWith('repo-ncd', 20);
    expect(out).toEqual({ validated: true, inconsistencies: [] });
    expect(chat).not.toHaveBeenCalled();
  });
});

describe('the adapters', () => {
  test('the arangodb adapter asserts the port and rides getDb per call', async () => {
    const getDb = jest.fn(async () => ({
      listCollections: async () => [{ name: 'x' }],
      createCollection: async () => {},
      collection: () => ({ indexes: async () => [], ensureIndex: async () => {} }),
      query: async () => ({ all: async () => [] })
    }));
    const store = createFrontmatterStore({ getDb });
    for (const op of STORE_OPS) expect(typeof store[op]).toBe('function');
    await store.getRepoById('r');
    expect(getDb).toHaveBeenCalled();
  });

  test('the tei adapter posts to /embed and returns the response', async () => {
    const axiosImpl = { post: jest.fn(async () => ({ data: { data: [[1]] } })) };
    const tei = createTeiEmbed({ axiosImpl });
    const resp = await tei.postEmbed(
      'http://tei:80/embed',
      { inputs: ['x'], truncate: true },
      { headers: {}, timeout: 30000 }
    );
    expect(axiosImpl.post).toHaveBeenCalledWith(
      'http://tei:80/embed',
      { inputs: ['x'], truncate: true },
      { headers: {}, timeout: 30000 }
    );
    expect(resp.data.data).toEqual([[1]]);
  });
});
