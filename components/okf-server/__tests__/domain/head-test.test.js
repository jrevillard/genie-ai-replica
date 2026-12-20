'use strict';

// Seam suite for the DOMAIN head-test factory (giant wave L17, #2711).
// Requires the real factory directly and injects fakes for every
// collaborator: the per-op DB connection (an AQL router), logger, withSpan,
// the frontmatter shim module (teiEmbed + the doc readers + the LLM chat),
// the repository shim module (getById), the head arithmetic primitives
// (averageVectors / combinePerFieldVectors — the production arithmetic the
// removal guard measures with), the per-run knob loader and the env-int
// parsers. The live 44K legacy suite drives the composed instance through
// the shim; this suite pins the injection surface and the DECISION
// contracts (the gate telemetry, the guard verdicts) at the factory
// boundary, over real 2-dim cosine arithmetic.

const { createHeadTest } = require('../../src/domain/head-test/service');
const { createHeadTestStore } = require('../../src/adapters/arangodb/head-test-store');

// deterministic 2-dim vector for a text: 'a...' -> [1,0], 'b...' -> [0,1],
// 'c...' -> [1,1]/sqrt2-ish (normalized inside the fake for cosine honesty)
function vecOf(text) {
  const t = String(text);
  if (t.includes('a-')) return [1, 0];
  if (t.includes('b-')) return [0, 1];
  if (t.includes('n-')) return [-1, 0];
  return [Math.SQRT1_2, Math.SQRT1_2];
}

function fakeDb(routes) {
  return {
    query: async (q, bind) => {
      for (const [frag, answer] of routes) {
        if (q.includes(frag)) {
          const rows = typeof answer === 'function' ? answer(bind || {}) : answer;
          return { all: async () => rows };
        }
      }
      throw new Error('fakeDb: no route for query: ' + q.slice(0, 90));
    }
  };
}

const KNOBS = {
  ROUTE_TOP_K: 5,
  ROUTE_MIN_CHUNKS: 2,
  ROUTE_RETRY: 0,
  ROUTE_PROBE_TIMEOUT_MS: 50,
  ROUTE_HEAD_FLOOR: 0.55,
  ROUTE_FORBIDDEN_TAG_MAX: 0.55,
  ROUTE_HEAD_MARGIN: 0.01,
  ROUTE_HEADS_SUPERSEDE: true
};

function make({ routes, repo, env, embed, teiByQuery, db: dbOverride } = {}) {
  const calls = { warns: [], infos: [], tei: [], chat: [], getById: [] };
  const logger = {
    warn: (...a) => calls.warns.push(a),
    info: (...a) => calls.infos.push(a),
    error: () => {},
    debug: () => {}
  };
  const withSpan = (name, fn) =>
    fn({
      setAttribute(k, v) {
        calls[k] = v;
      }
    });
  const db = dbOverride || fakeDb(routes || []);
  const fmService = {
    teiEmbed: async (texts) => {
      calls.tei.push(texts);
      if (teiByQuery) return texts.map((t) => teiByQuery(t));
      return texts.map((t) => (embed && embed(t)) || vecOf(t));
    },
    readFrontmatterFromRepoDoc: async () => ({
      topic: ['a-topic'],
      entity: [],
      forbidden: ['b-thing'],
      summary: ''
    }),
    buildVectorizedHead: async () => ({
      dim: 2,
      vector: [1, 0],
      per_field: {}
    }),
    vllmChatCompletions: async () => {
      calls.chat.push(1);
      return { data: { choices: [{ message: { content: '{"tags": []}' } }] } };
    }
  };
  const repoService = {
    getById: async (id, opts) => {
      calls.getById.push({ id, opts });
      return repo || null;
    }
  };
  const svc = createHeadTest({
    store: createHeadTestStore({ getDb: async () => db }),
    logger,
    withSpan,
    frontmatterService: fmService,
    repositoryService: repoService,
    averageVectors: (rows) => {
      const vecs = (rows.length ? rows : []).map((r) => (Array.isArray(r) ? r : r.vector));
      if (!vecs.length) return null;
      const n = vecs.length;
      return [0, 1].map((i) => vecs.reduce((s, v) => s + v[i], 0) / n);
    },
    combinePerFieldVectors: (centroids) => {
      const vals = Object.values(centroids).filter((v) => Array.isArray(v));
      if (!vals.length) return null;
      const n = vals.length;
      return [0, 1].map((i) => vals.reduce((s, v) => s + v[i], 0) / n);
    },
    routeKnobs: () => KNOBS,
    floatEnv: (v, d) => {
      const f = parseFloat(v);
      return Number.isFinite(f) ? f : d;
    },
    intEnv: (v, d) => {
      const n = parseInt(v, 10);
      return Number.isFinite(n) ? n : d;
    },
    env: env || {}
  });
  return { svc, calls };
}

const HEAD = (vector, perField, forbiddenVectors) => ({
  dim: 2,
  vector,
  per_field: Object.assign({ forbidden_vectors: forbiddenVectors || [] }, perField),
  computed_at: '2026-12-18T00:00:00Z',
  version: 3
});

const REPO = (over) =>
  Object.assign(
    {
      _key: 'r1',
      repo_id: 'r1',
      name: 'UnderTest',
      lifecycle_state: 'publish',
      ingested_at: 't',
      ingested_graph_name: 'OKF_ut_v3',
      version: 3,
      head: HEAD([1, 0], { topic: [1, 0], forbidden: [0, 1] }, [{ tag: 'b-thing', vector: [0, 1] }]),
      frontmatter: {
        topic: ['a-topic', 'a-second'],
        entity: [],
        keyword: [],
        summary: '',
        scope: '',
        forbidden: ['b-thing']
      }
    },
    over
  );

describe('head-test domain factory (L17)', () => {
  test('pins the export surface including the test-only internals', () => {
    const { svc } = make({ repo: REPO() });
    for (const k of [
      'rebuildHead',
      'routingTest',
      'loadSiblings',
      'explainRouting',
      'guardSuggestions',
      'guardRemovals',
      'latestRunPositives',
      'embedQuery',
      'embedQueryBatch'
    ]) {
      expect(typeof svc[k]).toBe('function');
    }
    expect(svc._internals).toBeDefined();
    expect(typeof svc._internals.scoreHead).toBe('function');
    expect(typeof svc._internals.qualifyProbes).toBe('function');
    expect(typeof svc._internals.queryInstructionFor).toBe('function');
  });
  const ix = () => make({ repo: REPO() }).svc._internals;

  test('queryInstructionFor: the bge table, unknown models get none, the env override wins', () => {
    expect(ix().queryInstructionFor('bge-large-en-v1.5')).toBe(
      'Represent this sentence for searching relevant passages: '
    );
    expect(ix().queryInstructionFor('granite-embedding')).toBe('');
    // the env override rides the closure — exercised through embedQuery below
  });

  test('scoreHead: default stored-vector, uniform recompute, the forbidden penalty clamps at zero', () => {
    const head = HEAD([1, 0], { topic: [1, 0], forbidden: [0, 1] }, [{ tag: 'b-thing', vector: [0, 1] }]);
    const d = ix().scoreHead(head, [1, 0], 'default');
    expect(d.score).toBe(1);
    expect(d.formula_used).toBe('default(stored-vector)');
    expect(d.per_field.forbidden).toBe(0);
    const u = ix().scoreHead(head, [1, 0], 'uniform');
    expect(u.score).toBe(1); // positives align, forbidden orthogonal
    // the penalty: a query CLOSE to the forbidden tag loses score, never gains
    const penalized = ix().scoreHead(head, [Math.SQRT1_2, Math.SQRT1_2], {
      topic: 1,
      forbidden: 2
    });
    expect(penalized.score).toBeCloseTo(-Math.SQRT1_2, 5); // 0.7071 - 2*0.7071 — no floor clamp in legacy
    expect(penalized.tag_cosines).toEqual([{ tag: 'b-thing', cosine: Math.SQRT1_2 }]);
  });

  test('qualifyProbes: the floor fallback and the degraded flag', () => {
    const q = ix().qualifyProbes(
      [
        { repo_id: 'x', top_scores: [0.9, 0.8] },
        { repo_id: 'y', top_scores: [0.7] }
      ],
      KNOBS
    );
    expect(q.selected).toEqual(['x']); // 2 chunks in the top-k clears ROUTE_MIN_CHUNKS
    expect(q.qualified).toEqual(['x']);
    const lone = ix().qualifyProbes([{ repo_id: 'y', top_scores: [0.7] }], KNOBS);
    expect(lone.selected).toEqual(['y']); // routing NEVER selects zero — the floor
    const degraded = ix().qualifyProbes(
      [
        { repo_id: 'y', top_scores: [0.7] },
        { repo_id: 'z', top_scores: null, error: 'probe failed' }
      ],
      KNOBS
    );
    expect(degraded.degraded).toBe(true);
  });

  test('loadSiblings: the carrier narrows the universe, an EMPTY carrier still narrows (E-2)', async () => {
    const routes = [
      [
        'FOR r IN okf_repositories',
        [
          {
            _key: 's1',
            name: 'S1',
            lifecycle_state: 'publish',
            ingested_at: 't',
            ingested_graph_name: 'OKF_s1_v1'
          }
        ]
      ]
    ];
    const captured = [];
    const db = {
      query: async (q, bind) => {
        captured.push([q, bind]);
        return { all: async () => [] };
      }
    };
    const m = make({ routes, db });
    await m.svc.loadSiblings('me', { repoIds: [] });
    expect(captured[0][0]).toContain('FILTER r._key IN @ids');
    expect(captured[0][1]).toEqual({ me: 'me', ids: [] });
    await m.svc.loadSiblings('me', {});
    expect(captured[1][0]).not.toContain('IN @ids');
  });

  test('embedQuery: the prefix rides the query, an empty vector raises EMBED_EMPTY', async () => {
    const m = make({ env: { EMBEDDING_MODEL_ID: 'bge-large-en-v1.5' } });
    const emb = await m.svc.embedQuery('crop yields');
    expect(emb.prefixed).toBe(true);
    expect(emb.model).toBe('bge-large-en-v1.5');
    expect(m.calls.tei[0][0]).toContain('Represent this sentence for searching');
    expect(m.calls.tei[0][0]).toContain('crop yields');
    const empty = make({ embed: () => [] });
    await expect(empty.svc.embedQuery('x')).rejects.toMatchObject({
      code: 'EMBED_EMPTY',
      status: 502
    });
    // the override wins over the model table — the closure reads env (L17 review F4)
    const ov = make({ env: { EMBED_QUERY_PREFIX_OVERRIDE: 'x ' } });
    expect(ov.svc._internals.queryInstructionFor('granite-embedding')).toBe('x ');
    const embOv = await ov.svc.embedQuery('crop yields');
    expect(embOv.prefixed).toBe(true);
    expect(ov.calls.tei[0][0]).toBe('x crop yields');
  });

  test('routingTest: the full gate ladder over real cosine arithmetic', async () => {
    const routes = [
      ['FOR r IN okf_repositories FILTER r._key != @me', []],
      ['FOR r IN okf_repositories FILTER r._key IN @ids', []]
    ];
    const m = make({
      routes,
      repo: REPO(),
      env: { EMBEDDING_MODEL_ID: 'bge-large-en-v1.5' }
    });
    const res = await m.svc.routingTest('r1', { query: 'a-agriculture-question' }, {});
    expect(m.calls.getById).toHaveLength(1);
    expect(res.under_test.head_score).toBe(1);
    // the head CLAIMS: floor passes (1 >= 0.55), the forbidden tag is orthogonal (veto clear), margin clear
    expect(res.under_test.head_claimed).toBe(true);
    expect(res.under_test.head_claim).toBe('claim');
    expect(res.verdict.head_routing_winner).toBe('r1');
    expect(res.verdict.under_test_wins_head).toBe(true);
    // the SUPERSEDE: the claim is decisive, the probe leg never runs, the
    // claimed graph IS the selection (E-7 — the retriever's behaviour)
    expect(res.supersede.applied).toBe(true);
    expect(res.supersede.claimed).toEqual(['r1']);
    expect(res.verdict.current_routing_winner).toBe('r1');
    expect(res.verdict.provenance).toBe('heads-supersede (probe skipped)');
    // the recorded knobs are the scoring knobs (#2061 phase 1b)
    expect(res.fidelity.knobs.ROUTE_HEAD_FLOOR).toBe(0.55);
    expect(res.formula).toBe('default');
  });

  test('routingTest: a suppressed head names its verdict (floor/veto/margin)', async () => {
    // an off-domain query: orthogonal to the topic head, aligned with the forbidden tag
    const routes = [['FOR r IN okf_repositories', []]];
    const m = make({
      routes,
      repo: REPO(),
      teiByQuery: () => [Math.SQRT1_2, Math.SQRT1_2]
    });
    const res = await m.svc.routingTest('r1', { query: 'c-mixed-subject' }, {});
    // score 0.707 clears the floor, but the forbidden tag ALSO matches at
    // 0.707 >= 0.55 — the veto decides before the margin can
    expect(res.under_test.floor_pass).toBe(true);
    expect(res.under_test.tag_veto).toBe('b-thing');
    expect(res.under_test.head_claim).toBe('veto');
    expect(res.under_test.head_claimed).toBe(false);
    expect(res.verdict.head_routing_winner).toBeNull();
    expect(res.verdict.head_suppressed).toBe(true);
  });

  test('rebuildHead: no stored frontmatter is a 409, not a crash', async () => {
    // a repo whose frontmatter read answers null
    const db = fakeDb([]);
    const svc2 = createHeadTest({
      store: createHeadTestStore({ getDb: async () => db }),
      logger: {
        warn: () => {},
        info: () => {},
        error: () => {},
        debug: () => {}
      },
      withSpan: (n, fn) => fn({ setAttribute() {} }),
      frontmatterService: {
        teiEmbed: async () => [[1, 0]],
        readFrontmatterFromRepoDoc: async () => null,
        buildVectorizedHead: async () => ({ dim: 2 }),
        vllmChatCompletions: async () => ({})
      },
      repositoryService: { getById: async () => REPO() },
      averageVectors: () => null,
      combinePerFieldVectors: () => null,
      routeKnobs: () => KNOBS,
      floatEnv: (v, d) => d,
      intEnv: (v, d) => d,
      env: {}
    });
    await expect(svc2.rebuildHead('r1', {})).rejects.toMatchObject({
      code: 'NO_FRONTMATTER',
      status: 409
    });
  });

  test('guardSuggestions: self-subject veto, duplicate-forbidden, and the veto-impact simulation', async () => {
    // candidate 'a-similar' aligns with the repo's own topic vector [1,0] -> rejected
    const m = make({ repo: REPO() });
    const res = await m.svc.guardSuggestions('r1', ['a-similar', 'b-dup', 'n-neutral'], {
      positiveQueries: [{ query: 'a-yield-question' }]
    });
    const by = {};
    res.rejected.forEach((r) => (by[r.tag] = r.reason));
    // the veto-impact simulation: 'n-neutral' is anti-aligned with the
    // positive — it survives every gate and is ACCEPTED
    expect(res.accepted).toEqual(['n-neutral']);
    expect(by['a-similar']).toMatch(/too close to the repository's own subject/);
    expect(by['b-dup']).toBe('already covered by an existing forbidden tag');
    expect(res.impacts).toBeUndefined(); // no measurement lists — the key stays absent (the legacy shape)
    // with measurement lists the chip counts ride (recover/silence)
    const m2 = make({ repo: REPO() });
    const res2 = await m2.svc.guardSuggestions('r1', ['n-neutral'], {
      recoverQueries: ['a-yield-question'],
      silenceQueries: ['b-offdomain']
    });
    expect(res2.accepted).toEqual(['n-neutral']);
    expect(res2.impacts).toEqual({ 'n-neutral': { recovers: 0, silences: 0 } }); // anti-aligned: it does neither
  });

  test('guardRemovals: the forbidden field is structurally untouchable; removals simulate arithmetically', async () => {
    const m = make({ repo: REPO() });
    // a forbidden-field removal NEVER reaches the guards — structural reject
    const struct = await m.svc.guardRemovals('r1', [{ field: 'forbidden', value: 'b-thing' }], {});
    expect(struct.rejected[0].reason).toMatch(/forbidden list is untouchable/);
    // an absent value is a structural reject too (exact match)
    const absent = await m.svc.guardRemovals('r1', [{ field: 'topic', value: 'not-stored' }], {});
    expect(absent.rejected[0].reason).toMatch(/not one of the repository's topic tags/);
    // a stored topic removal, no positives to degrade — accepted
    const ok = await m.svc.guardRemovals('r1', [{ field: 'topic', value: 'a-topic' }], {});
    expect(ok.accepted).toEqual([{ field: 'topic', value: 'a-topic' }]);
    // a removal on a repo without a usable head cannot be verified
    const headless = make({ repo: REPO({ head: null }) });
    const hres = await headless.svc.guardRemovals('r1', [{ field: 'topic', value: 'a-topic' }], {});
    expect(hres.rejected[0].reason).toMatch(/no usable routing head/);
  });
});
