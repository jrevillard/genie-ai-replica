// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Story 1-8 — head-test-service unit tests. The service is the Routing
// Lab backend: query embedding with production prefix fidelity, the
// head leg (formula scoring incl. the forbidden penalty + the 1-8b
// per-tag veto), the Story 1.3 chunk-probe replay (top-40 / >=3 chunks
// / floor / degraded), and rebuildHead. TEI/vLLM/Arango are mocked; the
// math is asserted on deterministic vectors.

// The service reads EMBEDDING_MODEL_ID at module load to pick the
// query-instruction prefix — pin it to the production model so the
// fidelity assertion is deterministic.
process.env.EMBEDDING_MODEL_ID = 'BAAI/bge-large-en-v1.5';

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
// The sibling primitives come from frontmatter-service; stub the ones
// the lab calls (teiEmbed for the query embed, buildVectorizedHead +
// readFrontmatterFromRepoDoc for rebuild, vllmChatCompletions for the
// Story 1-8c explain suggestions).
jest.mock('../src/domain/frontmatter/service', () => ({
  ...jest.requireActual('../src/domain/frontmatter/service'),
  createFrontmatterService: () => {
    const actual = jest.requireActual('../src/domain/frontmatter/service');
    return {
      ...actual,
      teiEmbed: jest.fn(),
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

const svc = require('../src/host/composition').headTestService;
const frontmatterService = require('../src/host/composition').frontmatterService;
const repositoryService = require('../src/host/composition').repoService;
const { __mockDb } = require('../shared-lib/db-connection-service');

// ---------- deterministic vector helpers ----------

function unit(d, i) {
  // 4-dim unit vector with 1 at position i (orthogonal basis)
  const v = new Array(d).fill(0);
  v[i] = 1;
  return v;
}
const DIM = 4;

function makeHead({ vector, topic, forbidden, forbiddenVectors } = {}) {
  return {
    vector: vector || unit(DIM, 0),
    per_field: {
      topic: topic || unit(DIM, 0),
      entity: null,
      keyword: null,
      summary: null,
      scope: null,
      forbidden: forbidden || null,
      // Story 1-8b — per-tag embeddings for the hard veto ([{tag,
      // vector}]); heads rebuilt before 1-8b omit the key.
      forbidden_vectors: forbiddenVectors || null
    },
    dim: DIM,
    model: 'test-model',
    version: 1,
    computed_at: '2026-10-08T00:00:00.000Z',
    computed_by: 'test'
  };
}

beforeEach(() => {
  jest.clearAllMocks();
});

// ---------- pure math: cosine + formulas ----------

describe('scoreHead formulas (Story 1-8 formula experimentation)', () => {
  const query = unit(DIM, 0); // aligned with topic/head axis

  it('default formula uses the STORED head vector (production parity)', () => {
    const head = makeHead({ vector: unit(DIM, 1) }); // stored vector ≠ per-field
    const r = svc._internals.scoreHead(head, query, 'default');
    expect(r.score).toBeCloseTo(0, 5); // orthogonal stored vector
    expect(r.formula_used).toContain('default');
  });

  it('uniform formula recomputes from per-field vectors (ignores stored vector)', () => {
    const head = makeHead({ topic: unit(DIM, 0) }); // per-field aligned
    head.vector = unit(DIM, 1); // stored vector deliberately orthogonal
    const r = svc._internals.scoreHead(head, query, 'uniform');
    expect(r.score).toBeCloseTo(1, 5);
  });

  it('custom weights weight the positive fields', () => {
    const head = makeHead({ topic: unit(DIM, 0) });
    head.per_field.entity = unit(DIM, 1);
    const r = svc._internals.scoreHead(head, query, { topic: 1, entity: 3 });
    // (1*1 + 3*0) / 4
    expect(r.score).toBeCloseTo(0.25, 5);
  });

  it('forbidden weight is a SUBTRACTIVE penalty (never a bonus)', () => {
    const head = makeHead({ topic: unit(DIM, 0), forbidden: unit(DIM, 1) });
    const aligned = svc._internals.scoreHead(head, query, {
      topic: 1,
      forbidden: 0.5
    });
    expect(aligned.score).toBeCloseTo(1 - 0.5 * 0, 5); // forbidden orthogonal → no penalty
    const anti = svc._internals.scoreHead(head, unit(DIM, 1), {
      topic: 1,
      forbidden: 0.5
    });
    expect(anti.score).toBeCloseTo(0 - 0.5 * 1, 5); // query hits forbidden axis
  });

  it('surfaces per-tag forbidden cosines (the 1-8b veto input)', () => {
    const head = makeHead({ topic: unit(DIM, 0) });
    head.per_field.forbidden_vectors = [
      { tag: 'exercise', vector: unit(DIM, 0) }, // aligned with the query → 1.0
      { tag: 'genetics', vector: unit(DIM, 1) }, // orthogonal → 0.0
      { tag: 'broken', vector: 'not-a-vector' }, // malformed → skipped
      null // malformed → skipped
    ];
    const r = svc._internals.scoreHead(head, unit(DIM, 0), 'default');
    expect(r.tag_cosines).toEqual([
      { tag: 'exercise', cosine: 1 },
      { tag: 'genetics', cosine: 0 }
    ]);
  });

  it('returns an empty tag list when the head predates per-tag vectors', () => {
    const head = makeHead({ topic: unit(DIM, 0) }); // forbidden_vectors null
    const r = svc._internals.scoreHead(head, unit(DIM, 0), 'default');
    expect(r.tag_cosines).toEqual([]);
  });

  it('missing head → null score (never a crash)', () => {
    expect(svc._internals.scoreHead(null, query, 'default').score).toBeNull();
    expect(svc._internals.scoreHead({}, query, 'default').score).toBeNull();
  });
});

describe('queryInstructionFor (production embedding fidelity)', () => {
  it('applies the BGE prefix for bge-large (chatqna parity)', () => {
    const p = svc._internals.queryInstructionFor('BAAI/bge-large-en-v1.5');
    expect(p).toBe('Represent this sentence for searching relevant passages: ');
  });
  it('unknown models get NO prefix', () => {
    expect(svc._internals.queryInstructionFor('some-other-model')).toBe('');
  });
});

describe('qualifyProbes (Story 1.3 replay semantics)', () => {
  const mk = (repo, scores) => ({ repo_id: repo, top_scores: scores });

  it('qualifies a graph with >= ROUTE_MIN_CHUNKS chunks in the global top-40', () => {
    const out = svc._internals.qualifyProbes([mk('a', [0.9, 0.8, 0.7, 0.1]), mk('b', [0.5, 0.4])]);
    expect(out.qualified).toEqual(['a']);
    // ROUTE_TOP_K (40) > all 6 rows → every chunk competes globally.
    expect(out.per_repo.a.chunks_in_top).toBe(4);
    expect(out.per_repo.b.chunks_in_top).toBe(2);
    expect(out.degraded).toBe(false);
  });

  it('floor selects the single best graph when nothing qualifies (never zero)', () => {
    const out = svc._internals.qualifyProbes([mk('a', [0.9, 0.05]), mk('b', [0.5])]);
    expect(out.qualified).toEqual([]);
    expect(out.floor).toBe('a');
    expect(out.selected).toEqual(['a']);
  });

  it('any probe error marks the aggregate degraded (production semantics)', () => {
    const out = svc._internals.qualifyProbes([
      mk('a', [0.9, 0.8, 0.7]),
      { repo_id: 'b', top_scores: null, error: 'probe timeout' }
    ]);
    expect(out.degraded).toBe(true);
    expect(out.qualified).toEqual(['a']);
  });
});

// ---------- routingTest (integration over mocks) ----------

describe('routingTest', () => {
  it('runs the head leg incl. GRAPH-LESS siblings and reports the verdict', async () => {
    frontmatterService.teiEmbed.mockResolvedValue([unit(DIM, 0)]);
    repositoryService.getById.mockResolvedValue({
      _key: 'me',
      name: 'Under Test',
      lifecycle_state: 'publish',
      ingested_graph_name: null, // pre-ingest: head-only
      head: makeHead({ vector: unit(DIM, 0) }),
      frontmatter: { updated_at: '2026-10-07T00:00:00.000Z' }
    });
    // Siblings: one with a head (graph-less too) — head competition only.
    __mockDb.query.mockImplementation(async (aql) => {
      if (aql.includes('FILTER r.head != null')) {
        return {
          all: async () => [
            {
              _key: 'sib1',
              name: 'Sibling',
              lifecycle_state: 'publish',
              ingested_at: null,
              ingested_graph_name: null,
              version: 1
            }
          ]
        };
      }
      if (aql.includes('r._key IN @ids')) {
        return { all: async () => [{ _key: 'sib1', head: makeHead({ vector: unit(DIM, 1) }) }] };
      }
      return { all: async () => [] };
    });

    const res = await svc.routingTest('me', { query: 'cancer screening guidance', include_probes: true }, {});
    expect(res.embedded_with).toContain('query-instruction');
    expect(res.under_test.has_graph).toBe(false);
    expect(res.under_test.head_score).toBeCloseTo(1, 5);
    expect(res.siblings).toHaveLength(1);
    expect(res.siblings[0].has_graph).toBe(false);
    expect(res.siblings[0].probe).toBeNull();
    // The head leg is the pre-ingest signal: under test wins.
    expect(res.verdict.head_routing_winner).toBe('me');
    expect(res.verdict.under_test_wins_head).toBe(true);
    expect(res.verdict.current_routing_winner).toBe('no-graph-under-test');
    expect(res.verdict.provenance).toContain('head-only');
    expect(res.fidelity.knobs.ROUTE_MIN_CHUNKS).toBeGreaterThanOrEqual(1);
    expect(res.fidelity.algorithm).toBe('story-1.3-replay+v2');
    expect(res.fidelity.knobs.ROUTE_HEAD_MARGIN).toBeGreaterThan(0);
    expect(res.fidelity.knobs.ROUTE_HEAD_FLOOR).toBeGreaterThan(0);
    expect(res.fidelity.knobs.ROUTE_FORBIDDEN_TAG_MAX).toBeGreaterThan(0);
  });

  it('400s without a query', async () => {
    await expect(svc.routingTest('me', {}, {})).rejects.toMatchObject({
      status: 400,
      code: 'VALIDATION_ERROR'
    });
  });

  // ─── Story 1-8a/1-8b: the forbidden/noise GATE (David 1-8a: "under no
  // circumstances should 'fun in Indonesia' be routed to the NCD repo";
  // 1-8b: "forbidden is forbidden — a hard contract, it should
  // immediately score zero"). A head CLAIMS a query only with ALL of:
  // floor (score ≥ ROUTE_HEAD_FLOOR), no tag veto (no forbidden tag
  // cosine ≥ ROUTE_FORBIDDEN_TAG_MAX), and margin (score clears the
  // averaged forbidden centroid by > ROUTE_HEAD_MARGIN). head_claim
  // names the deciding condition: floor | veto | margin | claim. ───

  function soloRepoSetup(head) {
    frontmatterService.teiEmbed.mockResolvedValue([unit(DIM, 0)]);
    repositoryService.getById.mockResolvedValue({
      _key: 'me',
      name: 'Under Test',
      lifecycle_state: 'publish',
      ingested_graph_name: null,
      head,
      frontmatter: { updated_at: '2026-10-07T00:00:00.000Z' }
    });
    __mockDb.query.mockImplementation(async (aql) => {
      if (aql.includes('FILTER r.head != null')) return { all: async () => [] };
      return { all: async () => [] };
    });
  }

  // ─── #2061 phase 1b: the probe leg is retried and bounded by a
  // PER-RUN timeout. The knobs arrive per run, so a retune of the retry
  // count or the timeout takes effect on the next run — and a probe that
  // fails never fails the whole test: the repository is marked errored
  // and the aggregate may become 'degraded'. ───
  function graphedRepoSetup(probeBehaviour) {
    frontmatterService.teiEmbed.mockResolvedValue([unit(DIM, 0)]);
    repositoryService.getById.mockResolvedValue({
      _key: 'me',
      name: 'Under Test',
      lifecycle_state: 'publish',
      ingested_graph_name: 'OKF_me_v1',
      head: makeHead({ vector: unit(DIM, 0) }),
      frontmatter: { updated_at: '2026-10-07T00:00:00.000Z' }
    });
    __mockDb.query.mockImplementation(async (aql) => {
      if (aql.includes('FILTER r.head != null')) {
        return {
          all: async () => [
            {
              _key: 'sib1',
              name: 'Sibling',
              lifecycle_state: 'publish',
              ingested_at: '2026-10-07T00:00:00.000Z',
              ingested_graph_name: 'OKF_sib_v1',
              version: 1
            }
          ]
        };
      }
      if (aql.includes('r._key IN @ids')) {
        return { all: async () => [{ _key: 'sib1', head: makeHead({ vector: unit(DIM, 1) }) }] };
      }
      if (aql.includes('_SOURCE')) return probeBehaviour();
      return { all: async () => [] };
    });
  }

  it('retries a failing probe and marks the aggregate DEGRADED (never a silent pass)', async () => {
    // #2061 phase 3: the probe leg only runs when the head does NOT claim —
    // that is what the retriever does under ROUTE_HEADS_SUPERSEDE. With the
    // knob OFF, the chunk competition decides routing and the probe runs,
    // so this is the knob-off production behaviour.
    process.env.RETRIEVER_ROUTE_HEADS_SUPERSEDE = 'false';
    let probeCalls = 0;
    try {
      graphedRepoSetup(() => {
        probeCalls += 1;
        throw new Error('arango down');
      });
      const res = await svc.routingTest('me', { query: 'cancer screening guidance', include_probes: true }, {});
      // ROUTE_RETRY = 1 → two attempts per probed graph, two graphs probed.
      expect(probeCalls).toBe(4);
      expect(res.verdict.provenance).toBe('degraded');
      // The head leg is unaffected by the probe failure — the run still
      // answers the routing question it can answer.
      expect(res.verdict.head_routing_winner).toBe('me');
    } finally {
      delete process.env.RETRIEVER_ROUTE_HEADS_SUPERSEDE;
    }
  });

  it('bounds a hanging probe by the PER-RUN timeout (a lowered knob takes effect at once)', async () => {
    // The timeout is read PER RUN, so a retune applies to the next run
    // with no restart — the module-load capture could not do this.
    process.env.RETRIEVER_ROUTE_PROBE_TIMEOUT_MS = '20';
    process.env.RETRIEVER_ROUTE_HEADS_SUPERSEDE = 'false';
    try {
      graphedRepoSetup(() => new Promise(() => {})); // never settles
      const res = await svc.routingTest('me', { query: 'cancer screening guidance', include_probes: true }, {});
      expect(res.verdict.provenance).toBe('degraded');
      expect(res.fidelity.knobs.ROUTE_PROBE_TIMEOUT_MS).toBe(20);
    } finally {
      delete process.env.RETRIEVER_ROUTE_PROBE_TIMEOUT_MS;
      delete process.env.RETRIEVER_ROUTE_HEADS_SUPERSEDE;
    }
  });

  it('suppresses a query that never clears the claim FLOOR (off-domain)', async () => {
    // score 0.5 clears the forbidden centroid by +0.5 (margin would
    // pass) and matches no forbidden tag — but 0.5 < ROUTE_HEAD_FLOOR
    // 0.55 suppresses: the calibration gap (unrelated queries score
    // 0.32-0.48 on a real head; legit claims start at 0.614).
    soloRepoSetup(makeHead({ vector: [0.5, 0.5, 0.5, 0.5], forbidden: unit(DIM, 2) }));
    const res = await svc.routingTest('me', { query: 'capital of France' }, {});
    expect(res.under_test.head_score).toBeCloseTo(0.5, 5);
    expect(res.under_test.floor_pass).toBe(false);
    expect(res.under_test.head_margin).toBeCloseTo(0.5, 5);
    expect(res.under_test.tag_veto).toBeNull();
    expect(res.under_test.head_claimed).toBe(false);
    expect(res.under_test.head_claim).toBe('floor');
    expect(res.verdict.head_routing_winner).toBeNull();
    expect(res.verdict.head_suppressed).toBe(true);
    expect(res.verdict.provenance).toBe('head-suppressed (off-domain)');
  });

  it('vetoes a mixed-subject query on a single forbidden tag even with floor+margin clear', async () => {
    // score 0.9 (floor pass), forbidden centroid orthogonal (margin
    // +0.9 > 0.01) — but the 'exercise' tag vector is aligned with the
    // query (cosine 1.0 ≥ ROUTE_FORBIDDEN_TAG_MAX): the hard veto wins.
    soloRepoSetup(
      makeHead({
        vector: [0.9, Math.sqrt(1 - 0.9 * 0.9), 0, 0], // unit; cos(q, head) = 0.9
        forbidden: unit(DIM, 1),
        forbiddenVectors: [{ tag: 'exercise', vector: unit(DIM, 0) }]
      })
    );
    const res = await svc.routingTest('me', { query: 'exercise and asthma' }, {});
    expect(res.under_test.floor_pass).toBe(true);
    expect(res.under_test.head_margin).toBeCloseTo(0.9, 5);
    expect(res.under_test.max_tag_cosine).toBeCloseTo(1, 5);
    expect(res.under_test.tag_veto).toBe('exercise');
    expect(res.under_test.head_claimed).toBe(false);
    expect(res.under_test.head_claim).toBe('veto');
    expect(res.verdict.head_routing_winner).toBeNull();
    expect(res.verdict.head_suppressed).toBe(true);
    expect(res.verdict.provenance).toBe('head-suppressed (forbidden: exercise)');
  });

  it('suppresses a forbidden-dominant top scorer on the MARGIN rule', async () => {
    // score 1.0, forbidden 1.0 → margin 0 ≤ ROUTE_HEAD_MARGIN; floor
    // passes and no per-tag vectors exist (veto skips) → margin decides.
    soloRepoSetup(makeHead({ vector: unit(DIM, 0), forbidden: unit(DIM, 0) }));
    const res = await svc.routingTest('me', { query: 'mental health guidance' }, {});
    expect(res.under_test.head_score).toBeCloseTo(1, 5);
    expect(res.under_test.forbidden_cosine).toBeCloseTo(1, 5);
    expect(res.under_test.head_margin).toBeCloseTo(0, 5);
    expect(res.under_test.floor_pass).toBe(true);
    expect(res.under_test.max_tag_cosine).toBeNull();
    expect(res.under_test.tag_veto).toBeNull();
    expect(res.under_test.head_claimed).toBe(false);
    expect(res.under_test.head_claim).toBe('margin');
    expect(res.verdict.head_routing_winner).toBeNull();
    expect(res.verdict.under_test_wins_head).toBe(false);
    expect(res.verdict.head_suppressed).toBe(true);
    expect(res.verdict.provenance).toBe('head-suppressed (forbidden/noise)');
  });

  it('claims a query that clears floor, veto and margin (the genetics ruling)', async () => {
    // score 1.0 (floor pass), forbidden centroid orthogonal (margin
    // +1.0 > 0.01), no forbidden tags at all → affirmative claim.
    soloRepoSetup(makeHead({ vector: unit(DIM, 0), forbidden: unit(DIM, 1) }));
    const res = await svc.routingTest('me', { query: 'genetic risk factors for cancer' }, {});
    expect(res.under_test.floor_pass).toBe(true);
    expect(res.under_test.tag_veto).toBeNull();
    expect(res.under_test.head_claimed).toBe(true);
    expect(res.under_test.head_claim).toBe('claim');
    expect(res.verdict.under_test_wins_head).toBe(true);
    expect(res.verdict.head_suppressed).toBe(false);
    expect(res.verdict.provenance).toBe('head-only (no graph under test)');
  });

  it('a head WITHOUT forbidden data degrades open: veto+margin skip, floor still applies', async () => {
    // Pre-1-8b head: no forbidden centroid, no per-tag vectors. The gate
    // never silently suppresses on missing data — score 1.0 passes the
    // floor, the veto and the margin skip → claims.
    soloRepoSetup(makeHead({ vector: unit(DIM, 0), forbidden: null }));
    const res = await svc.routingTest('me', { query: 'anything at all' }, {});
    expect(res.under_test.forbidden_cosine).toBeNull();
    expect(res.under_test.head_margin).toBeNull();
    expect(res.under_test.max_tag_cosine).toBeNull();
    expect(res.under_test.tag_veto).toBeNull();
    expect(res.under_test.floor_pass).toBe(true);
    expect(res.under_test.head_claimed).toBe(true);
    expect(res.under_test.head_claim).toBe('claim');
    expect(res.verdict.under_test_wins_head).toBe(true);
  });

  it('rejects an unknown formula shape', async () => {
    await expect(svc.routingTest('me', { query: 'x', formula: 'bogus' }, {})).rejects.toMatchObject({
      status: 400
    });
  });
});

// ---------- Story 1-8c: explainRouting (the teaching half of the loop) ----------

describe('explainRouting (Story 1-8c — advice for a wrongly-claiming head)', () => {
  // The 'genetics ruling' shape from the routingTest suite above: floor
  // pass, orthogonal forbidden centroid, no per-tag vectors → CLAIM.
  function claimingRepoSetup() {
    frontmatterService.teiEmbed.mockResolvedValue([unit(DIM, 0)]);
    repositoryService.getById.mockResolvedValue({
      _key: 'me',
      name: 'NCD Information',
      lifecycle_state: 'publish',
      ingested_graph_name: null,
      head: makeHead({ vector: unit(DIM, 0), forbidden: unit(DIM, 1) }),
      frontmatter: { updated_at: '2026-10-07T00:00:00.000Z' }
    });
    __mockDb.query.mockImplementation(async () => ({ all: async () => [] }));
    frontmatterService.readFrontmatterFromRepoDoc.mockResolvedValue({
      topic: ['noncommunicable-diseases'],
      entity: ['breast-cancer'],
      forbidden: ['mental-health'],
      summary: 'NCD guidance.'
    });
  }

  // ─── Story 1-8d — the suggestion shape carries the guardrail. A 6-dim
  // synthetic space gives every check its own axis so cosines are exact by
  // construction: axis 0 = the query + head vector + topic vector (the
  // OWN-SUBJECT axis), 1 = entity, 2 = keyword, 3 = the existing
  // 'mental-health' forbidden vector, 4 = clean proposals, 5 = a gold
  // positive query (veto-impact simulation). ───
  const GDIM = 6;
  const EXPLAIN_QUERY = 'hiv prevalence surveillance data';
  const QUERY_VEC_KEY = 'Represent this sentence for searching relevant passages: ' + EXPLAIN_QUERY;

  function guardRepoSetup(candidateVectors) {
    const head = makeHead({
      vector: unit(GDIM, 0),
      topic: unit(GDIM, 0),
      forbidden: unit(GDIM, 3),
      forbiddenVectors: [{ tag: 'mental-health', vector: unit(GDIM, 3) }]
    });
    head.dim = GDIM;
    head.per_field.entity = unit(GDIM, 1);
    head.per_field.keyword = unit(GDIM, 2);
    // Same mock serves BOTH embed calls: the test query (embedQuery) and
    // the guardrail's candidate batch (guardSuggestions), keyed by text.
    frontmatterService.teiEmbed.mockImplementation(async (texts) => texts.map((t) => candidateVectors[t] || null));
    repositoryService.getById.mockResolvedValue({
      _key: 'me',
      name: 'NCD Information',
      lifecycle_state: 'publish',
      ingested_graph_name: null,
      head,
      frontmatter: { updated_at: '2026-10-07T00:00:00.000Z' }
    });
    __mockDb.query.mockImplementation(async () => ({ all: async () => [] }));
    frontmatterService.readFrontmatterFromRepoDoc.mockResolvedValue({
      topic: ['noncommunicable-diseases'],
      entity: ['breast-cancer'],
      forbidden: ['mental-health'],
      summary: 'NCD guidance.'
    });
  }

  it('a CLAIMING query gets LLM-suggested forbidden tags — guardrail-screened (Story 1-8d)', async () => {
    // The 2026-10-09 poisoning shape: the model proposes the repo's OWN
    // subject ('lung-cancer' — an entity-level tag) alongside a usable
    // tag. The guardrail must pass the clean one and reject the rest
    // BEFORE anything reaches the UI chips.
    guardRepoSetup({
      [QUERY_VEC_KEY]: unit(GDIM, 0), // the test query embed (claims the head)
      'lung-cancer': unit(GDIM, 0), // (a) == the topic vector → 1.0 >= 0.55
      'vaccination-programs': unit(GDIM, 4), // (b) orthogonal to everything → clean
      'hiv-aids': unit(GDIM, 3) // (c) == the 'mental-health' forbidden vector → 1.0 >= 0.9
    });
    frontmatterService.vllmChatCompletions.mockResolvedValue({
      data: {
        choices: [
          {
            message: {
              content: 'Here you go: {"tags": ["Lung Cancer", "Mental Health", "Vaccination Programs", "HIV AIDS"]}'
            }
          }
        ]
      }
    });
    const res = await svc.explainRouting('me', { query: EXPLAIN_QUERY }, {});
    expect(res.under_test.head_claimed).toBe(true);
    // 'Mental Health' normalizes to the already-forbidden 'mental-health'
    // and is dropped BEFORE the guard; 'lung-cancer' (own subject) and
    // 'hiv-aids' (duplicate forbidden) are screened out; only the clean
    // proposal reaches the chips.
    expect(res.suggestion).toEqual({
      tags: ['vaccination-programs'],
      rejected: [
        { tag: 'lung-cancer', reason: "too close to the repository's own subject (similarity 1.00 >= 0.55)" },
        { tag: 'hiv-aids', reason: 'already covered by an existing forbidden tag' }
      ],
      source: 'llm',
      reason: "suggested forbidden tags for this query's subject (guardrail-screened)"
    });
    // ONE batch call whose prompt carries the repo scope, the
    // already-forbidden list and the query itself.
    expect(frontmatterService.vllmChatCompletions).toHaveBeenCalledTimes(1);
    const prompt = frontmatterService.vllmChatCompletions.mock.calls[0][0][0].content;
    expect(prompt).toContain(EXPLAIN_QUERY);
    expect(prompt).toContain('mental-health');
    expect(prompt).toContain('breast-cancer');
    // The explain path is head-leg only — no chunk probes are fired.
    expect(__mockDb.query.mock.calls.every(([aql]) => !aql.includes('APPROX_NEAR_COSINE'))).toBe(true);
  });

  it('caps the LLM suggestions at 3 tags (clean proposals pass the guardrail)', async () => {
    const clean = unit(GDIM, 4);
    guardRepoSetup({
      [QUERY_VEC_KEY]: unit(GDIM, 0),
      'tag-one': clean,
      'tag-two': clean,
      'tag-three': clean,
      'tag-four': clean
    });
    frontmatterService.vllmChatCompletions.mockResolvedValue({
      data: { choices: [{ message: { content: '{"tags": ["tag-one", "tag-two", "tag-three", "tag-four"]}' } }] }
    });
    const res = await svc.explainRouting('me', { query: EXPLAIN_QUERY }, {});
    expect(res.suggestion.tags).toEqual(['tag-one', 'tag-two', 'tag-three']);
    expect(res.suggestion.rejected).toEqual([]);
  });

  it('EVERY proposal screened out → source guardrail with the honest dead-end reason', async () => {
    // The 2026-10-09 dead-end: when the query's subject IS the repo's
    // subject, the loop must say so instead of offering a poisoned chip.
    guardRepoSetup({
      [QUERY_VEC_KEY]: unit(GDIM, 0),
      'lung-cancer': unit(GDIM, 0), // == topic
      'breast-cancer': unit(GDIM, 1) // == entity
    });
    frontmatterService.vllmChatCompletions.mockResolvedValue({
      data: { choices: [{ message: { content: '{"tags": ["Lung Cancer", "Breast Cancer"]}' } }] }
    });
    const res = await svc.explainRouting('me', { query: EXPLAIN_QUERY }, {});
    expect(res.suggestion.tags).toEqual([]);
    expect(res.suggestion.source).toBe('guardrail');
    expect(res.suggestion.rejected).toHaveLength(2);
    expect(res.suggestion.rejected.every((r) => /own subject/.test(r.reason))).toBe(true);
    expect(res.suggestion.reason).toContain('screened out by the guardrail');
  });

  it('an LLM failure degrades honestly (source none, reason, no throw)', async () => {
    claimingRepoSetup();
    frontmatterService.vllmChatCompletions.mockRejectedValue(new Error('vllm down'));
    const res = await svc.explainRouting('me', { query: 'hiv prevalence data' }, {});
    expect(res.suggestion.tags).toEqual([]);
    expect(res.suggestion.source).toBe('none');
    expect(res.suggestion.reason).toContain('unreachable');
  });

  it('unparseable LLM output → source none with the manual-review reason', async () => {
    claimingRepoSetup();
    frontmatterService.vllmChatCompletions.mockResolvedValue({
      data: { choices: [{ message: { content: 'no json object in here at all' } }] }
    });
    const res = await svc.explainRouting('me', { query: 'hiv prevalence data' }, {});
    expect(res.suggestion.tags).toEqual([]);
    expect(res.suggestion.source).toBe('none');
    expect(res.suggestion.reason).toContain('manually');
  });

  it('a NON-claiming query explains the gate WITHOUT calling the LLM or re-reading frontmatter', async () => {
    // Floor-suppressed shape (score 0.5 < ROUTE_HEAD_FLOOR 0.55): the
    // verdict already teaches the fix (a floor failure is correct
    // suppression), so the suggestion stays empty at zero LLM cost.
    frontmatterService.teiEmbed.mockResolvedValue([unit(DIM, 0)]);
    repositoryService.getById.mockResolvedValue({
      _key: 'me',
      name: 'NCD Information',
      lifecycle_state: 'publish',
      ingested_graph_name: null,
      head: makeHead({ vector: [0.5, 0.5, 0.5, 0.5], forbidden: unit(DIM, 2) }),
      frontmatter: { updated_at: '2026-10-07T00:00:00.000Z' }
    });
    __mockDb.query.mockImplementation(async () => ({ all: async () => [] }));
    const res = await svc.explainRouting('me', { query: 'capital of France' }, {});
    expect(res.under_test.head_claimed).toBe(false);
    expect(res.under_test.head_claim).toBe('floor');
    expect(res.suggestion).toEqual({ tags: [], source: 'none', reason: '' });
    expect(frontmatterService.vllmChatCompletions).not.toHaveBeenCalled();
    expect(frontmatterService.readFrontmatterFromRepoDoc).not.toHaveBeenCalled();
  });

  it('400s on an empty/whitespace query before touching the repo', async () => {
    await expect(svc.explainRouting('me', {}, {})).rejects.toMatchObject({
      status: 400,
      code: 'VALIDATION_ERROR'
    });
    await expect(svc.explainRouting('me', { query: '   ' }, {})).rejects.toMatchObject({ status: 400 });
    expect(repositoryService.getById).not.toHaveBeenCalled();
  });
});

// ---------- Story 1-8d: the mechanical suggestion guardrail ----------

describe('guardSuggestions (Story 1-8d — no self-forbidding suggestion survives)', () => {
  // Same axis layout as the explainRouting suite above: 0 = topic/own
  // subject, 1 = entity, 2 = keyword, 3 = existing forbidden
  // 'mental-health', 4 = clean proposals, 5 = a gold positive query.
  const GDIM = 6;

  function guardSetup() {
    const head = makeHead({
      vector: unit(GDIM, 0),
      topic: unit(GDIM, 0),
      forbidden: unit(GDIM, 3),
      forbiddenVectors: [{ tag: 'mental-health', vector: unit(GDIM, 3) }]
    });
    head.dim = GDIM;
    head.per_field.entity = unit(GDIM, 1);
    head.per_field.keyword = unit(GDIM, 2);
    repositoryService.getById.mockResolvedValue({ _key: 'me', head });
  }

  function embedMap(map) {
    frontmatterService.teiEmbed.mockImplementation(async (texts) => texts.map((t) => map[t] || null));
  }

  beforeEach(() => {
    guardSetup();
  });

  it('rejects a proposal at/above 0.55 vs ANY own-subject vector with the reason; an orthogonal one passes', async () => {
    embedMap({ 'lung-cancer': unit(GDIM, 0), 'vaccination-programs': unit(GDIM, 4) });
    const out = await svc.guardSuggestions('me', ['lung-cancer', 'vaccination-programs'], {});
    expect(out.accepted).toEqual(['vaccination-programs']);
    expect(out.rejected).toEqual([
      { tag: 'lung-cancer', reason: "too close to the repository's own subject (similarity 1.00 >= 0.55)" }
    ]);
  });

  it('rejects a near-duplicate of an existing forbidden tag at/above 0.9; a 0.8 overlap passes (new information)', async () => {
    // [0,0,0,0.8,0.6,0] is a unit vector 0.8 along the 'mental-health'
    // axis — below the 0.9 duplicate bar, and 0 on every own-subject axis.
    const near = [0, 0, 0, 0.8, 0.6, 0];
    embedMap({ 'hiv-aids': unit(GDIM, 3), 'near-dup': near });
    const out = await svc.guardSuggestions('me', ['hiv-aids', 'near-dup'], {});
    expect(out.accepted).toEqual(['near-dup']);
    expect(out.rejected).toEqual([{ tag: 'hiv-aids', reason: 'already covered by an existing forbidden tag' }]);
  });

  it('VETO-IMPACT: a proposal that would suppress a gold positive is rejected with attribution', async () => {
    // The decisive 1-8d guard: embedding plausibility is not enough — a
    // candidate at/above ROUTE_FORBIDDEN_TAG_MAX vs ANY positive test
    // query dies even when its own-subject cosine is 0.
    embedMap({
      'breast cancer screening age': unit(GDIM, 5), // the gold positive embed
      'cardiovascular-pharmacology': unit(GDIM, 5), // identical → would kill it
      'clean-proposal': unit(GDIM, 4)
    });
    const out = await svc.guardSuggestions('me', ['cardiovascular-pharmacology', 'clean-proposal'], {
      positiveQueries: [{ query: 'breast cancer screening age' }]
    });
    expect(out.accepted).toEqual(['clean-proposal']);
    expect(out.rejected).toEqual([
      {
        tag: 'cardiovascular-pharmacology',
        reason: 'would suppress 1 positive test (e.g. "breast cancer screening age")'
      }
    ]);
    // the positives are embedded in their OWN batch, before the candidates
    expect(frontmatterService.teiEmbed).toHaveBeenCalledTimes(2);
    expect(frontmatterService.teiEmbed.mock.calls[0][0]).toEqual(['breast cancer screening age']);
  });

  it('a missing embedding is rejected honestly (never silently accepted)', async () => {
    embedMap({}); // teiEmbed resolves null for every text
    const out = await svc.guardSuggestions('me', ['mystery-tag'], {});
    expect(out.accepted).toEqual([]);
    expect(out.rejected).toEqual([
      { tag: 'mystery-tag', reason: 'embedding failed — cannot verify against the repository scope' }
    ]);
  });

  it('an empty candidate list short-circuits before any repo or TEI access', async () => {
    const out = await svc.guardSuggestions('me', [], {});
    expect(out).toEqual({ accepted: [], rejected: [] });
    expect(repositoryService.getById).not.toHaveBeenCalled();
    expect(frontmatterService.teiEmbed).not.toHaveBeenCalled();
  });
});

describe('guardSuggestions measured impacts (#2337 WI-6 — recovers N / silences M)', () => {
  // Same axis layout as the sibling describe: the proposed tag rides one
  // axis; the victim's stolen positives sit on that SAME axis (their
  // suppression-by-veto is the recovery), the rival's own positives sit on
  // a DIFFERENT axis (never suppressed). Fixture numbers are regression
  // targets, not deployment references.
  const GDIM = 6;

  function guardSetup() {
    const head = makeHead({
      vector: unit(GDIM, 0),
      topic: unit(GDIM, 0),
      forbidden: unit(GDIM, 3),
      forbiddenVectors: [{ tag: 'mental-health', vector: unit(GDIM, 3) }]
    });
    head.dim = GDIM;
    head.per_field.entity = unit(GDIM, 1);
    head.per_field.keyword = unit(GDIM, 2);
    repositoryService.getById.mockResolvedValue({ _key: 'me', head });
  }

  function embedMap(map) {
    frontmatterService.teiEmbed.mockImplementation(async (texts) => texts.map((t) => map[t] || null));
  }

  beforeEach(() => {
    guardSetup();
  });

  it('a clean proposal reports recovers: N and silences: 0 — measured, not estimated', async () => {
    embedMap({
      'primary-texts': unit(GDIM, 4),
      'stolen query a': unit(GDIM, 4), // identical axis -> the veto would fire on the rival
      'stolen query b': unit(GDIM, 4),
      'rival positive x': unit(GDIM, 5) // orthogonal -> not silenced
    });
    const out = await svc.guardSuggestions('me', ['primary-texts'], {
      recoverQueries: ['stolen query a', 'stolen query b'],
      silenceQueries: ['rival positive x']
    });
    expect(out.accepted).toEqual(['primary-texts']);
    expect(out.impacts).toEqual({ 'primary-texts': { recovers: 2, silences: 0 } });
  });

  it('a dangerous proposal CARRIES its silences — silenceQueries never feeds the hard veto', async () => {
    embedMap({
      'primary-texts': unit(GDIM, 4),
      'rival own positive': unit(GDIM, 4) // identical axis -> silenced
    });
    const out = await svc.guardSuggestions('me', ['primary-texts'], {
      recoverQueries: [],
      silenceQueries: ['rival own positive']
    });
    // the #2303 hard veto rejected this shape; WI-6 measures it instead —
    // the chip survives and the UI warns + confirms
    expect(out.accepted).toEqual(['primary-texts']);
    expect(out.rejected).toEqual([]);
    expect(out.impacts).toEqual({ 'primary-texts': { recovers: 0, silences: 1 } });
  });

  it('the positiveQueries hard veto is untouched — a silencing candidate still dies there', async () => {
    embedMap({
      'gold positive': unit(GDIM, 5),
      'cardiovascular-pharmacology': unit(GDIM, 5)
    });
    const out = await svc.guardSuggestions('me', ['cardiovascular-pharmacology'], {
      positiveQueries: [{ query: 'gold positive' }],
      recoverQueries: [],
      silenceQueries: []
    });
    expect(out.accepted).toEqual([]);
    expect(out.rejected[0].reason).toContain('would suppress 1 positive test');
    expect(out.impacts).toEqual({});
  });

  it('a partially failed measurement pass omits the side — never a false 0', async () => {
    embedMap({
      'primary-texts': unit(GDIM, 4),
      'stolen query a': unit(GDIM, 4),
      'stolen query b': unit(GDIM, 4),
      'rival positive x': null // the silence side could not embed
    });
    const out = await svc.guardSuggestions('me', ['primary-texts'], {
      recoverQueries: ['stolen query a', 'stolen query b'],
      silenceQueries: ['rival positive x']
    });
    expect(out.accepted).toEqual(['primary-texts']);
    // silences UNKNOWN (the vector is missing) — the impact carries only
    // the measured side; the chip renders no number it cannot stand behind
    expect(out.impacts).toEqual({ 'primary-texts': { recovers: 2 } });
  });

  it('an uncomparable vector (dimension mismatch) omits the side — never a silent 0', async () => {
    embedMap({
      'primary-texts': unit(GDIM, 4),
      'rival positive x': unit(GDIM, 4),
      'rival positive broken': [1, 2, 3] // present but the WRONG dimension — cosine nulls
    });
    const out = await svc.guardSuggestions('me', ['primary-texts'], {
      recoverQueries: [],
      silenceQueries: ['rival positive x', 'rival positive broken']
    });
    expect(out.accepted).toEqual(['primary-texts']);
    // the silences side could not be measured in full — OMITTED, not a
    // false 0 that would let the chip apply without the warning; the
    // empty recover list still measures its trivial 0
    expect(out.impacts).toEqual({ 'primary-texts': { recovers: 0 } });
  });

  it('no measurement lists -> the legacy shape (no impacts key)', async () => {
    embedMap({ 'clean-proposal': unit(GDIM, 4) });
    const out = await svc.guardSuggestions('me', ['clean-proposal'], {});
    expect(out).toEqual({ accepted: ['clean-proposal'], rejected: [] });
    expect(out.impacts).toBeUndefined();
  });
});

describe('gate v2 knobs are env-tunable', () => {
  // #2061 phase 1b: the knobs are resolved PER RUN through the ONE shared
  // loader (src/domain/route-knobs.js) — NOT captured at module load. A
  // production retune therefore takes effect on the next run with no
  // service restart, and the run record carries the values it was scored
  // under. These tests still load their own instance so a value set here
  // cannot leak into the other suites through the shared environment.
  function freshLoad(envOverrides) {
    jest.resetModules();
    for (const [k, v] of Object.entries(envOverrides)) process.env[k] = v;
    const fm = require('../src/host/composition').frontmatterService;
    const repository = require('../src/host/composition').repoService;
    const db = require('../shared-lib/db-connection-service').__mockDb;
    return { svc: require('../src/host/composition').headTestService, fm, repository, db };
  }

  function soloFreshSetup(head, fm, repository, db) {
    fm.teiEmbed.mockResolvedValue([unit(DIM, 0)]);
    repository.getById.mockResolvedValue({
      _key: 'me',
      name: 'Under Test',
      lifecycle_state: 'publish',
      ingested_graph_name: null,
      head,
      frontmatter: { updated_at: '2026-10-07T00:00:00.000Z' }
    });
    db.query.mockImplementation(async () => ({ all: async () => [] }));
  }

  afterEach(() => {
    delete process.env.RETRIEVER_ROUTE_HEAD_FLOOR;
    delete process.env.RETRIEVER_ROUTE_FORBIDDEN_TAG_MAX;
    jest.resetModules();
  });

  it('ROUTE_HEAD_FLOOR lowers the claim floor (a 0.5-scored head claims under floor=0.3)', async () => {
    // The default 0.55 floor suppresses this head (see the floor test
    // above); the deployer's lower bar must let it claim.
    const { svc: fresh, fm, repository, db } = freshLoad({ RETRIEVER_ROUTE_HEAD_FLOOR: '0.3' });
    soloFreshSetup(makeHead({ vector: [0.5, 0.5, 0.5, 0.5], forbidden: unit(DIM, 2) }), fm, repository, db);
    const res = await fresh.routingTest('me', { query: 'half-related query' }, {});
    expect(res.fidelity.knobs.ROUTE_HEAD_FLOOR).toBe(0.3);
    expect(res.under_test.floor_pass).toBe(true);
    expect(res.under_test.head_claimed).toBe(true);
    expect(res.under_test.head_claim).toBe('claim');
  });

  it('ROUTE_FORBIDDEN_TAG_MAX relaxes the veto (a 0.6 tag cosine claims under max=0.9)', async () => {
    // The default 0.55 veto threshold rejects a 0.6 tag cosine; the
    // deployer's higher bar must not.
    const { svc: fresh, fm, repository, db } = freshLoad({ RETRIEVER_ROUTE_FORBIDDEN_TAG_MAX: '0.9' });
    soloFreshSetup(
      makeHead({
        vector: unit(DIM, 0),
        forbidden: unit(DIM, 1),
        forbiddenVectors: [{ tag: 'exercise', vector: [0.6, 0.8, 0, 0] }] // unit; cos(q, tag) = 0.6
      }),
      fm,
      repository,
      db
    );
    const res = await fresh.routingTest('me', { query: 'on-topic query' }, {});
    expect(res.fidelity.knobs.ROUTE_FORBIDDEN_TAG_MAX).toBe(0.9);
    expect(res.under_test.max_tag_cosine).toBeCloseTo(0.6, 5);
    expect(res.under_test.tag_veto).toBeNull();
    expect(res.under_test.head_claimed).toBe(true);
    expect(res.under_test.head_claim).toBe('claim');
  });
});

describe('rebuildHead', () => {
  it('rebuilds from the STORED frontmatter via buildVectorizedHead', async () => {
    repositoryService.getById.mockResolvedValue({ _key: 'me' });
    frontmatterService.readFrontmatterFromRepoDoc.mockResolvedValue({ topic: ['a'], forbidden: ['b'] });
    frontmatterService.buildVectorizedHead.mockResolvedValue({ dim: 4, vector: unit(DIM, 0) });
    const head = await svc.rebuildHead('me', { actor: { user_id: 'u1' } });
    expect(frontmatterService.buildVectorizedHead).toHaveBeenCalledWith(
      'me',
      { topic: ['a'], forbidden: ['b'] },
      expect.objectContaining({ actor: { user_id: 'u1' } })
    );
    expect(head.dim).toBe(4);
  });

  it('409s when the repo has no stored frontmatter', async () => {
    repositoryService.getById.mockResolvedValue({ _key: 'me' });
    frontmatterService.readFrontmatterFromRepoDoc.mockResolvedValue(null);
    await expect(svc.rebuildHead('me', {})).rejects.toMatchObject({ status: 409 });
  });
});

// ---------------------------------------------------------------------------
// #2061 phase 3 (E-7) — the SUPERSEDE.
//
// The retriever SKIPPED the chunk probe when a head claimed: the claim is
// decisive for the whole search set and the probe never runs
// (genieai_retriever_arangodb.py:2644 — `if ROUTE_HEADS_SUPERSEDE and
// head_pass:`; the module was deleted with the legacy-query family,
// #3143). The Lab ran its probe leg anyway, so its LEG B could
// answer a question production never asks.
//
// The Lab now does what the retriever did — and says so.
// ---------------------------------------------------------------------------

describe('#2061 phase 3 (E-7): the supersede — a claimed head skips the chunk probe', () => {
  function setup() {
    frontmatterService.teiEmbed.mockResolvedValue([unit(DIM, 0)]);
    repositoryService.getById.mockResolvedValue({
      _key: 'me',
      name: 'Under Test',
      lifecycle_state: 'publish',
      ingested_graph_name: 'GRAPH_ME',
      head: makeHead({ vector: unit(DIM, 0) }),
      frontmatter: { updated_at: '2026-10-07T00:00:00.000Z' }
    });
    const queries = [];
    __mockDb.query.mockImplementation(async (aql) => {
      queries.push(String(aql));
      if (aql.includes('FILTER r.head != null')) {
        return {
          all: async () => [
            {
              _key: 'sib1',
              name: 'Sibling',
              lifecycle_state: 'publish',
              ingested_at: null,
              ingested_graph_name: null,
              version: 1
            }
          ]
        };
      }
      if (aql.includes('r._key IN @ids')) {
        return { all: async () => [{ _key: 'sib1', head: makeHead({ vector: unit(DIM, 1) }) }] };
      }
      if (aql.includes('_SOURCE')) {
        return { all: async () => [0.9, 0.8, 0.7] };
      }
      return { all: async () => [] };
    });
    return queries;
  }

  it('a CLAIMED head skips the chunk probe, exactly as the retriever does', async () => {
    const queries = setup();
    const res = await svc.routingTest('me', { query: 'cancer screening guidance', include_probes: true }, {});
    expect(res.supersede.applied).toBe(true);
    expect(res.supersede.probe_skipped).toBe(true);
    expect(res.supersede.claimed).toContain('me');
    // The probe never ran — no SOURCE query was issued at all.
    expect(queries.filter((q) => q.includes('_SOURCE'))).toEqual([]);
  });

  it('with the knob OFF the probe runs, as the retriever does', async () => {
    process.env.RETRIEVER_ROUTE_HEADS_SUPERSEDE = 'false';
    try {
      const queries = setup();
      const res = await svc.routingTest('me', { query: 'cancer screening guidance', include_probes: true }, {});
      expect(res.supersede.applied).toBe(false);
      expect(res.supersede.probe_skipped).toBe(false);
      expect(queries.filter((q) => q.includes('_SOURCE')).length).toBeGreaterThan(0);
    } finally {
      delete process.env.RETRIEVER_ROUTE_HEADS_SUPERSEDE;
    }
  });

  it('a head that does NOT claim still probes (the supersede is not a blanket skip)', async () => {
    const queries = setup();
    // The query is ORTHOGONAL to the head — the floor kills the claim, so
    // no head claimed and the chunk competition must still decide.
    frontmatterService.teiEmbed.mockResolvedValue([unit(DIM, 1)]);
    const res = await svc.routingTest('me', { query: 'cancer screening guidance', include_probes: true }, {});
    expect(res.supersede.applied).toBe(false);
    expect(res.supersede.probe_skipped).toBe(false);
    expect(queries.filter((q) => q.includes('_SOURCE')).length).toBeGreaterThan(0);
  });
});

// ---------- guardRemovals (#2333 WI-2) ----------

describe('guardRemovals (#2333 WI-2 — a removal may not eat the rival own positives)', () => {
  // Same axis layout as the guardSuggestions suite: 0 = topic axis,
  // 1 = entity axis / the echo tag, 2 = the who entity, 5 = a clean
  // positive query.
  const GDIM = 6;

  function removalSetup() {
    const head = makeHead({ vector: unit(GDIM, 0), topic: unit(GDIM, 0) });
    head.per_field.entity = unit(GDIM, 1);
    head.dim = GDIM;
    repositoryService.getById.mockResolvedValue({
      _key: 'rival',
      name: 'Rival',
      head,
      frontmatter: { topic: ['cancer-screening', 'echo-tag'], entity: ['who'], forbidden: ['vaccines'], summary: 'S' }
    });
  }

  function embedMap(map) {
    // the positives ride the module-internal embedQueryBatch, which
    // prefixes the query instruction — match by suffix so one map
    // serves both the raw tag values and the prefixed queries
    frontmatterService.teiEmbed.mockImplementation(async (texts) =>
      texts.map((t) => {
        const k = Object.keys(map).find((key) => t === key || t.endsWith(key));
        return k ? map[k] : null;
      })
    );
  }

  beforeEach(() => {
    removalSetup();
  });

  it('a removal that leaves the rival positives intact is accepted — and never writes a head', async () => {
    embedMap({
      'cancer-screening': unit(GDIM, 0),
      'echo-tag': unit(GDIM, 1),
      who: unit(GDIM, 2),
      'postnatal care guidance': unit(GDIM, 5)
    });
    const out = await svc.guardRemovals('rival', [{ field: 'topic', value: 'echo-tag' }], {
      positiveQueries: ['postnatal care guidance']
    });
    expect(out.accepted).toEqual([{ field: 'topic', value: 'echo-tag' }]);
    expect(out.rejected).toEqual([]);
    // the simulation computes virtual heads arithmetically — it never
    // persists one (buildVectorizedHead WRITES the head it builds)
    expect(frontmatterService.buildVectorizedHead).not.toHaveBeenCalled();
  });

  it('a removal that degrades a rival positive beyond epsilon is rejected with the query named', async () => {
    embedMap({
      'cancer-screening': unit(GDIM, 0),
      'echo-tag': unit(GDIM, 1),
      who: unit(GDIM, 2),
      'echo tag subject query': unit(GDIM, 1)
    });
    const out = await svc.guardRemovals('rival', [{ field: 'topic', value: 'echo-tag' }], {
      positiveQueries: ['echo tag subject query']
    });
    expect(out.accepted).toEqual([]);
    expect(out.rejected).toHaveLength(1);
    expect(out.rejected[0].field).toBe('topic');
    expect(out.rejected[0].value).toBe('echo-tag');
    expect(out.rejected[0].reason).toContain('echo tag subject query');
    expect(out.rejected[0].reason).toContain('degrade');
  });

  it('only topic/entity removals exist — the forbidden list is untouchable and unknown values rejected', async () => {
    embedMap({
      'cancer-screening': unit(GDIM, 0),
      'echo-tag': unit(GDIM, 1),
      who: unit(GDIM, 2),
      'postnatal care guidance': unit(GDIM, 5)
    });
    const out = await svc.guardRemovals(
      'rival',
      [
        { field: 'forbidden', value: 'vaccines' },
        { field: 'topic', value: 'not-a-topic' },
        { field: 'topic', value: 'cancer-screening' }
      ],
      { positiveQueries: ['postnatal care guidance'] }
    );
    // the clean removal passes; the two invalid proposals carry reasons
    expect(out.accepted).toEqual([{ field: 'topic', value: 'cancer-screening' }]);
    expect(out.rejected).toEqual([
      { field: 'forbidden', value: 'vaccines', reason: expect.stringContaining('only topic/entity removals') },
      {
        field: 'topic',
        value: 'not-a-topic',
        reason: expect.stringContaining("not one of the repository's topic tags")
      }
    ]);
  });

  it('a missing embedding is rejected honestly (never silently accepted)', async () => {
    embedMap({}); // teiEmbed resolves null for every text
    const out = await svc.guardRemovals('rival', [{ field: 'topic', value: 'echo-tag' }], {
      positiveQueries: ['postnatal care guidance']
    });
    expect(out.accepted).toEqual([]);
    expect(out.rejected[0].reason).toContain('embedding failed');
  });

  it('a two-field proposal keeps the fields separate — the topic centroid never borrows entity vectors', async () => {
    // review round MB-1: with contamination, removing t1 makes the virtual
    // TOPIC centroid mean(t2,t3,e1,e2) and the u1-aligned positive degrades
    // 0.577 -> 0.5 (drop 0.077 > eps) — falsely rejected. The per-field
    // math keeps it: mean(u1,u2) aligns MORE with u1, an improvement.
    const head = makeHead({ vector: unit(GDIM, 0), topic: unit(GDIM, 0) });
    head.per_field.entity = unit(GDIM, 3);
    head.dim = GDIM;
    repositoryService.getById.mockResolvedValue({
      _key: 'rival',
      name: 'Rival',
      head,
      frontmatter: { topic: ['t1', 't2', 't3'], entity: ['e1', 'e2'], forbidden: [], summary: 'S' }
    });
    // e1/e2 share ONE vector: the entity centroid is then identical with
    // and without e1, which pins this test to the cross-field question
    // alone (removing an orthogonal entity value also renormalizes the
    // head's field shares — a real effect, but a different test's subject)
    embedMap({
      t1: unit(GDIM, 0),
      t2: unit(GDIM, 1),
      t3: unit(GDIM, 2),
      e1: unit(GDIM, 3),
      e2: unit(GDIM, 3),
      'aligned query': unit(GDIM, 1)
    });
    const out = await svc.guardRemovals(
      'rival',
      [
        { field: 'topic', value: 't1' },
        { field: 'entity', value: 'e1' }
      ],
      { positiveQueries: ['aligned query'] }
    );
    expect(out.accepted).toEqual([
      { field: 'topic', value: 't1' },
      { field: 'entity', value: 'e1' }
    ]);
    expect(out.rejected).toEqual([]);
  });

  it('the ACCEPTED SET is measured jointly too — individually safe removals that jointly degrade are refused', async () => {
    // review round NIT-6: t1/t2 are duplicate vectors on one axis, t3 on
    // the next, t4 on the shared diagonal — the positive rides that same
    // diagonal. Removing EITHER duplicate alone re-centers the topic
    // centroid ONTO the diagonal (alignment improves — both accepted
    // per-item); removing BOTH swings the centroid toward t3's axis and
    // the diagonal alignment drops ~0.05 > eps — the joint pass refuses
    // the whole set. (Arithmetic measured, not assumed: the first draft
    // of this fixture had a per-item-unsafe second removal, which can
    // never exercise the joint branch.)
    const head = makeHead({ vector: unit(GDIM, 0), topic: unit(GDIM, 0) });
    head.dim = GDIM;
    repositoryService.getById.mockResolvedValue({
      _key: 'rival',
      name: 'Rival',
      head,
      frontmatter: { topic: ['t1', 't2', 't3', 't4'], entity: [], forbidden: [], summary: 'S' }
    });
    const d = new Array(GDIM).fill(0);
    d[0] = Math.SQRT1_2;
    d[1] = Math.SQRT1_2;
    embedMap({
      t1: unit(GDIM, 0),
      t2: unit(GDIM, 0),
      t3: unit(GDIM, 1),
      t4: d,
      'family query': d
    });
    const out = await svc.guardRemovals(
      'rival',
      [
        { field: 'topic', value: 't1' },
        { field: 'topic', value: 't2' }
      ],
      { positiveQueries: ['family query'] }
    );
    expect(out.accepted).toEqual([]); // the joint pass refuses both
    expect(out.rejected).toHaveLength(2);
    for (const r of out.rejected) expect(r.reason).toContain('jointly');
  });

  it('a rival with no usable routing head rejects every proposal structurally — never a TypeError, never a silent accept', async () => {
    // review round IMP-4: a headless (or dim-less) repo must answer the
    // reason, not "Cannot read properties of undefined" — and an undefined
    // dim must not shrink the accumulator to a length-1 vector that
    // silently accepts everything via cosine null mismatches.
    for (const broken of [null, { vector: unit(GDIM, 0), per_field: {} }]) {
      repositoryService.getById.mockResolvedValue({
        _key: 'rival',
        name: 'Rival',
        head: broken,
        frontmatter: { topic: ['t1', 't2'], entity: [], forbidden: [], summary: 'S' }
      });
      embedMap({ t1: unit(GDIM, 0), t2: unit(GDIM, 1), 'any query': unit(GDIM, 5) });
      const out = await svc.guardRemovals('rival', [{ field: 'topic', value: 't1' }], {
        positiveQueries: ['any query']
      });
      expect(out.accepted).toEqual([]);
      expect(out.rejected).toHaveLength(1);
      expect(out.rejected[0].reason).toContain('no usable routing head');
    }
  });

  it('removing one occurrence of a duplicated value simulates ONE removal — exact match, not every case-variant', async () => {
    // review round NIT-9: stored ['Echo-Tag','echo-tag']; dropping the
    // stored 'echo-tag' removes exactly that occurrence from the virtual
    // centroid — 'Echo-Tag' stays.
    const head = makeHead({ vector: unit(GDIM, 0), topic: unit(GDIM, 0) });
    head.dim = GDIM;
    repositoryService.getById.mockResolvedValue({
      _key: 'rival',
      name: 'Rival',
      head,
      frontmatter: { topic: ['Echo-Tag', 'echo-tag'], entity: [], forbidden: [], summary: 'S' }
    });
    embedMap({ 'Echo-Tag': unit(GDIM, 0), 'echo-tag': unit(GDIM, 1), q: unit(GDIM, 5) });
    const out = await svc.guardRemovals('rival', [{ field: 'topic', value: 'echo-tag' }], {
      positiveQueries: ['q']
    });
    // u5 is orthogonal to everything: no degradation either way — the pin
    // is that the guard accepted it WITHOUT treating both spellings as gone
    expect(out.accepted).toEqual([{ field: 'topic', value: 'echo-tag' }]);
    expect(out.rejected).toEqual([]);
  });

  it('an empty list short-circuits before any repo or TEI access', async () => {
    const out = await svc.guardRemovals('rival', [], {});
    expect(out).toEqual({ accepted: [], rejected: [] });
    expect(repositoryService.getById).not.toHaveBeenCalled();
    expect(frontmatterService.teiEmbed).not.toHaveBeenCalled();
  });
});
