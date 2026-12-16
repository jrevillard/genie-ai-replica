/**
 * Story 1-8g-p — whole-corpus topic-link authoring.
 *
 * The service is domain-agnostic by construction (no lexicon, no seed words),
 * so the tests assert the GENERIC contract with fixtures from three unrelated
 * subject matters — beans, asteroids and statute sections. If a future change
 * introduces a domain assumption, these fail.
 *
 * Only the pure functions are exercised here: the LLM call and the DB are
 * mocked out, exactly like the rest of the okf-server suite. The AQL and the
 * end-to-end behaviour are verified live against the deployment (unit mocks
 * never execute AQL — that is how the 1-8g-m2 500 shipped).
 */

jest.mock('../shared-lib/db-connection-service');
jest.mock('../shared-lib/tracing', () => ({
  withSpan: (name, fn) => fn({ setAttribute: () => {}, recordException: () => {} })
}));
// #2196 — the completion audit row is written by the service (the run
// outlives the request), so it is mocked like the DB.
jest.mock('../services/audit-service', () => ({ writeAudit: jest.fn().mockResolvedValue(null) }));
// #2196 — the resume cursor certifies batches whose links are ON DISK, so the
// write path is mocked: a test that let every write fail would prove nothing
// about the cursor (no batch would ever be certifiable).
jest.mock('../services/concept-meta-service', () => ({
  // The real ELIGIBLE_ROW text, read from its leaf module (never re-spelled
  // here): the shared pager composes the filter from it, and a mock without
  // it would build queries reading `FILTER undefined` while every shape
  // assertion stayed green over a dead query.
  ELIGIBLE_ROW: require('../lib/eligible-row').ELIGIBLE_ROW,
  listEligibleIds: jest.fn(async () => []),
  getConceptMeta: jest.fn(),
  patchConceptFields: jest.fn()
}));
jest.mock('axios');

const {
  buildNeighborIndex,
  reduceProposals,
  buildLinkMapPrompt,
  tokensFor,
  norm,
  LINK_TYPES,
  enabled,
  RUN_STATE_AQL,
  buildBatches,
  resolveHandle
} = require('../services/topic-link-authoring-service');

// The env isolation helper — the repo's ONE way to touch the shared vLLM env
// keys (process.env belongs to every test file a Jest worker runs).
const { isolateVllmEnv } = require('./vllm-env-helper');

const concept = (id, title, extra = {}) => ({ concept_id: id, title, summary: '', links: [], ...extra });

/**
 * The REAL driver's shape: `db.query()` is ASYNC — it resolves to a cursor, and
 * `.all()` must be called on the AWAITED cursor, never on the promise.
 *
 * A mock that returns the cursor SYNCHRONOUSLY cannot tell those two apart:
 * `db.query(...).all()` and `(await db.query(...)).all()` both work against it,
 * so the wrong one ships green. That is exactly how the 2026-11-28 live 500
 * reached the deployment — "db.query(...).all is not a function" — behind a
 * suite that was green all along. Every query mock in this file goes through
 * this helper, so the shape is the driver's shape.
 */
const queryMock = (handler) =>
  jest.fn(async (q, bind) => {
    // The LEASE writes are answered with a row: the service reads from the
    // result whether the lease is still OURS (the take succeeded / the
    // refresh found our lease). A mock that answered them with no rows
    // would make every start look like a refused one. The handler still runs
    // first — a handler that throws (the failing-heartbeat test) fails the
    // write for real.
    if (String(q).includes('UPDATE doc WITH { topic_links_heartbeat')) {
      const rows = await handler(q, bind);
      const leaseRows =
        rows && Array.isArray(rows.leaseRows) ? rows.leaseRows : [{ topic_links_heartbeat: (bind && bind.hb) || null }];
      return { all: async () => leaseRows };
    }
    return handler(q, bind);
  });

describe('topic-link-authoring-service — genericity', () => {
  it('exposes a relation vocabulary that is meaningful for any subject matter', () => {
    // Every predicate must be domain-neutral: it has to make sense for an
    // asteroid AND for a bean variety. No agriculture/astronomy terms.
    for (const t of LINK_TYPES) expect(typeof t).toBe('string');
    expect(LINK_TYPES).toContain('related_to');
    expect(LINK_TYPES).toContain('is_a');
    expect(LINK_TYPES).toContain('compared_in');
    for (const t of LINK_TYPES) {
      expect(t).not.toMatch(/bean|maize|asteroid|orbit|crop|disease|frijol|tomato/i);
    }
  });

  it('tokenizes title + summary + labels + tags, dropping generic stopwords', () => {
    const toks = tokensFor({
      title: 'Frijol Francés',
      summary: 'A bean variety that is also a disease of the same crop.',
      labels: ['Agriculture'],
      tags: ['seed']
    });
    expect(toks.has('frijol')).toBe(true);
    expect(toks.has('bean')).toBe(true);
    expect(toks.has('that')).toBe(false); // stopword
    expect(toks.has('also')).toBe(false); // stopword
  });

  it('builds the SAME kind of neighbour index for an astronomy corpus', () => {
    const docs = [
      concept('ceres', 'Ceres (dwarf planet)', { summary: 'The largest object in the asteroid belt.' }),
      concept('vesta', 'Vesta (asteroid)', { summary: 'A large asteroid in the main belt.' }),
      concept('mars', 'Mars', { summary: 'The fourth planet from the Sun.' }),
      concept('banjo', 'Banjo (fish)', { summary: 'A species of fish.' })
    ];
    const idx = buildNeighborIndex(docs, 2);
    expect(idx.get('ceres')).toEqual(expect.arrayContaining(['vesta']));
    expect(idx.get('ceres')).not.toContain('ceres'); // no self
    expect(idx.get('vesta')).toContain('ceres'); // the pair is symmetric
    // The unrelated concept must not rank: the discriminator is the shared
    // token ("asteroid"/"belt") carrying the corpus.
    expect(idx.get('ceres').slice(0, 2)).not.toContain('banjo');
  });

  it('does not let a corpus-wide token make everything look related', () => {
    // 20 maize bulletins all say "maize": IDF must push the shared boilerplate
    // below the specific variety names. This is what makes the index behave
    // on templated corpora (the El Salvador bulletins) AND prose corpora.
    const docs = [];
    for (let i = 0; i < 20; i += 1) {
      docs.push(
        concept(`maize-${i}`, `Maize variety ${i}`, {
          summary: `Planting density and fertilization guidance for maize variety ${i}.`
        })
      );
    }
    docs.push(concept('beans', 'Beans', { summary: 'Planting density and fertilization guidance for beans.' }));
    const idx = buildNeighborIndex(docs, 5);
    // variety 0 is most similar to its immediate neighbours by number-token,
    // and must rank the beans doc BELOW the other maize docs on the shared
    // boilerplate alone.
    const neighbours = idx.get('maize-0');
    expect(neighbours).not.toContain('beans');
  });

  it('normalizes concept ids the way every other link consumer does', () => {
    expect(norm('concepts/funding')).toBe('funding');
    expect(norm('funding.md')).toBe('funding');
    expect(norm(undefined)).toBe('');
  });

  it('is enabled by default and disabled only by an explicit 0', () => {
    const prev = process.env.OKF_TOPIC_LINK_ENABLED;
    delete process.env.OKF_TOPIC_LINK_ENABLED;
    expect(enabled()).toBe(true);
    process.env.OKF_TOPIC_LINK_ENABLED = '0';
    expect(enabled()).toBe(false);
    process.env.OKF_TOPIC_LINK_ENABLED = '1';
    expect(enabled()).toBe(true);
    if (prev === undefined) delete process.env.OKF_TOPIC_LINK_ENABLED;
    else process.env.OKF_TOPIC_LINK_ENABLED = prev;
  });
});

describe('topic-link-authoring-service — reduce (the write-safety net)', () => {
  const concepts = [
    concept('a', 'A'),
    concept('b', 'B'),
    concept('c', 'C'),
    concept('d', 'D'),
    // 'e' already links to b
    concept('e', 'E', { links: [{ to_concept_id: 'b', label: 'existing' }] })
  ];

  it('drops self-loops', () => {
    const { plan, stats } = reduceProposals({ concepts, proposals: [{ from: 'a', to: 'a', type: 'is_a' }] });
    expect(plan.size).toBe(0);
    expect(stats.self_loops).toBe(1);
  });

  it('drops dangling targets (the LLM can invent an id)', () => {
    const { plan, stats } = reduceProposals({ concepts, proposals: [{ from: 'a', to: 'nonexistent' }] });
    expect(plan.size).toBe(0);
    expect(stats.dangling).toBe(1);
  });

  it('drops proposals from a concept that is not in the repo', () => {
    const { plan, stats } = reduceProposals({ concepts, proposals: [{ from: 'ghost', to: 'a' }] });
    expect(plan.size).toBe(0);
    expect(stats.unknown_from).toBe(1);
  });

  it('is IDEMPOTENT: a pair already present in links[] is never re-written', () => {
    const { plan, stats } = reduceProposals({ concepts, proposals: [{ from: 'e', to: 'b', label: 'again' }] });
    expect(plan.has('e')).toBe(false);
    expect(stats.already_linked).toBe(1);
  });

  it('collapses duplicate proposals for the same pair', () => {
    const { plan, stats } = reduceProposals({
      concepts,
      proposals: [
        { from: 'a', to: 'b', type: 'is_a', label: 'one' },
        { from: 'a', to: 'b', type: 'related_to', label: 'two' }
      ]
    });
    expect(plan.get('a')).toHaveLength(1);
    expect(stats.duplicates).toBe(1);
  });

  it('caps fan-out per source and reports what it dropped', () => {
    const many = [];
    for (let i = 0; i < 20; i += 1) many.push(concept(`t${i}`, `T${i}`));
    const src = concept('src', 'Src');
    const all = [src, ...many];
    const proposals = many.map((m) => ({ from: 'src', to: m.concept_id, type: 'related_to' }));
    const { plan, stats } = reduceProposals({ concepts: all, proposals, maxPerConcept: 6 });
    expect(plan.get('src')).toHaveLength(6);
    expect(stats.over_cap).toBe(14);
  });

  it('keeps the SPECIFIC relation when the cap bites (related_to is weakest)', () => {
    // 'd' is last alphabetically, so a naive cap on sort order would drop the
    // one genuinely-typed edge.
    const all = [concept('src', 'Src'), concept('a', 'A'), concept('b', 'B'), concept('c', 'C'), concept('d', 'D')];
    const proposals = [
      { from: 'src', to: 'a', type: 'related_to' },
      { from: 'src', to: 'b', type: 'related_to' },
      { from: 'src', to: 'c', type: 'related_to' },
      { from: 'src', to: 'd', type: 'caused_by', label: 'leads to' }
    ];
    const { plan } = reduceProposals({ concepts: all, proposals, maxPerConcept: 2 });
    expect(plan.get('src').map((l) => l.to_concept_id)).toContain('d');
  });

  it('caps deterministically — two runs of the same input agree', () => {
    const all = [concept('src', 'Src'), concept('a', 'A'), concept('b', 'B'), concept('c', 'C')];
    const proposals = [
      { from: 'src', to: 'a', type: 'related_to' },
      { from: 'src', to: 'b', type: 'related_to' },
      { from: 'src', to: 'c', type: 'is_a' }
    ];
    const r1 = reduceProposals({ concepts: all, proposals, maxPerConcept: 2 });
    const r2 = reduceProposals({ concepts: all, proposals, maxPerConcept: 2 });
    expect(r1.plan.get('src')).toEqual(r2.plan.get('src'));
  });

  it('falls back to a known type and a non-empty label', () => {
    const { plan } = reduceProposals({
      concepts: [concept('a', 'Alpha subject'), concept('b', 'Beta subject')],
      proposals: [{ from: 'a', to: 'b', type: 'invented_type', label: '   ' }]
    });
    expect(plan.get('a')[0].type).toBe('related_to');
    expect(plan.get('a')[0].label).toBe('Beta subject');
  });

  it('normalizes a prefixed/.md target before the dangling check', () => {
    const { plan, stats } = reduceProposals({
      concepts,
      proposals: [{ from: 'a', to: 'concepts/b.md', type: 'is_a' }]
    });
    expect(plan.get('a')[0].to_concept_id).toBe('b');
    expect(stats.dangling).toBe(0);
  });

  it('treats a frontmatter `target` link as already-linked (idempotency across shapes)', () => {
    // acceptConceptLink writes {target}; producer writes {to_concept_id}. A
    // re-run must not duplicate an edge just because the shape differs.
    const { plan, stats } = reduceProposals({
      concepts: [concept('a', 'A'), concept('b', 'B', { links: [{ target: 'a.md', label: 'x' }] })],
      proposals: [{ from: 'b', to: 'a' }]
    });
    expect(plan.has('b')).toBe(false);
    expect(stats.already_linked).toBe(1);
  });
});

describe('topic-link-authoring-service — the run-state AQL (a live-probe catch)', () => {
  // Unit mocks never execute AQL, so the first draft of the progress channel
  // bound the repo id to BOTH slots of DOCUMENT() and shipped: ArangoDB reads
  // the FIRST as the collection name, matched nothing and returned 0 documents
  // — no error, the run state simply never landed, and the editor's poll would
  // have seen a null state forever. This pins the two-slot invariant.
  it('DOCUMENT() binds a collection identifier and a key, never the same value twice', () => {
    const args = RUN_STATE_AQL.match(/DOCUMENT\(([^)]*)\)/)[1]
      .split(',')
      .map((s) => s.trim());
    expect(args).toHaveLength(2);
    expect(args[0]).toMatch(/^@\w+$/);
    expect(args[1]).toMatch(/^@\w+$/);
    expect(args[0]).not.toBe(args[1]);
  });

  it('every @bind in the query text is supplied (ArangoDB rejects declared-but-unused)', () => {
    const declared = [...RUN_STATE_AQL.matchAll(/@(\w+)/g)].map((m) => m[1]);
    expect(new Set(declared)).toEqual(new Set(['collection', 'repo_id', 'patch']));
  });
});

describe('topic-link-authoring-service — the detached run reaches a DURABLE terminal state', () => {
  // Live catch (2026-10-11): the run wrote 472 links and reported status
  // 'failed' with "the run was interrupted before it finished". The progress
  // writes were fire-and-forget and `inflight` was cleared in a finally, so a
  // poll landing between "pass finished" and "terminal state written" read
  // running-with-no-worker and the guard called it an interruption. These pin
  // the ordering that closes the window.
  let svc;
  let db;
  let written;

  beforeEach(() => {
    jest.resetModules();
    for (const k of ['VLLM_ENDPOINT', 'VLLM_MODEL_ID']) process.env[k] = 'http://vllm.test:8000/v1';
    process.env.VLLM_MODEL_ID = 'test-model';
    svc = require('../services/topic-link-authoring-service');
    db = require('../shared-lib/db-connection-service');
    const http = require('axios');
    const rows = [
      concept('a', 'Alpha subject', { summary: 'alpha' }),
      concept('b', 'Beta subject', { summary: 'beta' })
    ];
    written = [];
    db.getConnection.mockResolvedValue({
      query: queryMock((q, bind) => {
        if (String(q).includes('okf_concepts_meta')) return { all: async () => rows };
        // Every state write is recorded; the LAST one is what a poll would read.
        if (bind && bind.patch) written.push({ ...bind.patch });
        return { all: async () => [] };
      })
    });
    http.post.mockResolvedValue({
      data: {
        choices: [
          { message: { content: JSON.stringify({ links: [{ from: 'D1', to: 'P1', type: 'is_a', label: 'x' }] }) } }
        ]
      }
    });
  });

  afterEach(() => {
    delete process.env.VLLM_ENDPOINT;
    delete process.env.VLLM_MODEL_ID;
  });

  it('writes a terminal status of done, and it is the LAST state written', async () => {
    const { status } = await svc.startTopicLinkRun({ repo_id: 'r1' });
    expect(status).toBe('running'); // the 202 payload
    // Let the detached runner finish.
    for (let i = 0; i < 20 && !written.some((w) => w.status === 'done'); i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(written.length).toBeGreaterThan(1);
    expect(written[written.length - 1].status).toBe('done');
    expect(written[written.length - 1].finished_at).toBeTruthy();
    // The state a poll would read is terminal — never the mid-run 'running'.
    const polled = await svc.getTopicLinkRunState({ repo_id: 'r1', topic_links: written[written.length - 1] });
    expect(polled.status).toBe('done');
  });

  it('never leaves a non-terminal state once the runner has settled', async () => {
    await svc.startTopicLinkRun({ repo_id: 'r1' });
    for (let i = 0; i < 20 && !written.some((w) => w.status === 'done'); i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await new Promise((r) => setTimeout(r, 40));
    const tail = written[written.length - 1];
    expect(['done', 'failed']).toContain(tail.status);
  });
});

describe('topic-link-authoring-service — map prompt', () => {
  it('states the domain is arbitrary and pins the response shape + vocabulary', () => {
    const { messages } = buildLinkMapPrompt(
      [concept('m1', 'Ceres', { body: 'text' })],
      [{ concept_id: 'm2', title: 'Vesta' }]
    );
    const system = messages[0].content;
    expect(system).toContain('subject domain is arbitrary');
    expect(system).toContain('STRICT JSON');
    for (const t of LINK_TYPES) expect(system).toContain(t);
    expect(messages[1].content).toContain('D1: Ceres');
    expect(messages[1].content).toContain('P1: Vesta');
  });

  it('NEVER puts a raw concept id in the prompt (live: long slugs ate the whole completion budget)', () => {
    // The first live run returned finish_reason=length with the JSON truncated
    // mid-string, because every link repeated two ~20-token slugs. Handles keep
    // the ids in the process; the prompt carries titles only.
    const longId = '122-manejo-agroecologico-del-gusano-cogollero-del-maiz-en-me-sec1';
    const { messages, handles } = buildLinkMapPrompt(
      [concept(longId, 'Fall Armyworm management', { body: 'x' })],
      [{ concept_id: `${longId}-peer`, title: 'Fall Armyworm in maize' }]
    );
    const prompt = messages.map((m) => m.content).join('\n');
    expect(prompt).not.toContain(longId);
    expect(prompt).toContain('Fall Armyworm management');
    expect(handles.get('D1')).toBe(longId);
    expect(handles.get('P1')).toBe(`${longId}-peer`);
  });

  it('resolves a handle back to the real id, and tolerates a raw id the model echoed', () => {
    const { handles } = buildLinkMapPrompt([concept('a1', 'A')], [{ concept_id: 'b1', title: 'B' }]);
    expect(resolveHandle('D1', handles)).toBe('a1');
    expect(resolveHandle('P1', handles)).toBe('b1');
    expect(resolveHandle('a1', handles)).toBe('a1'); // echoed back verbatim
    expect(resolveHandle('concepts/a1.md', handles)).toBe('a1'); // decorated echo
    expect(resolveHandle('P99', handles)).toBeNull(); // hallucinated handle
    expect(resolveHandle(undefined, handles)).toBeNull();
  });
});

describe('topic-link-authoring-service — batching spans source documents', () => {
  it('does not deal seven sections of ONE document into the same batch', () => {
    // Live: sorting by concept_id put `…-sec1` … `…-sec7` in batch 1, spending
    // the pass on intra-document edges instead of cross-document linking.
    const concepts = [
      ...Array.from({ length: 7 }, (_, i) => concept(`bulletin-a-sec${i + 1}`, `A${i + 1}`)),
      ...Array.from({ length: 3 }, (_, i) => concept(`bulletin-b-sec${i + 1}`, `B${i + 1}`)),
      ...Array.from({ length: 3 }, (_, i) => concept(`bulletin-c-sec${i + 1}`, `C${i + 1}`))
    ];
    const batches = buildBatches(concepts, 6);
    const sources = batches[0].map((c) => c.concept_id.replace(/-sec\d+$/, ''));
    expect(new Set(sources).size).toBeGreaterThan(1);
  });

  it('loses nothing: every concept appears in exactly one batch', () => {
    const concepts = [
      ...Array.from({ length: 40 }, (_, i) => concept(`big-doc-sec${i + 1}`, `T${i + 1}`)),
      ...Array.from({ length: 5 }, (_, i) => concept(`other-${i}`, `O${i}`))
    ];
    const batches = buildBatches(concepts, 8);
    const flat = batches.flat().map((c) => c.concept_id);
    expect(flat).toHaveLength(concepts.length);
    expect(new Set(flat).size).toBe(concepts.length);
  });

  it('is deterministic and order-sensitive — batches pinned against a literal', () => {
    const concepts = Array.from({ length: 30 }, (_, i) => concept(`d${i % 6}-sec${i}`, `T${i}`));
    // A self-comparison (toEqual of two in-process calls) could only fail on
    // nondeterminism — an input-order change altered the batches while the
    // assertion stayed green (review !622 round 9, #78683). The membership
    // is pinned instead.
    expect(buildBatches(concepts, 7).map((b) => b.map((c) => c.concept_id))).toEqual([
      ['d0-sec0', 'd1-sec1', 'd2-sec2', 'd3-sec3', 'd4-sec4', 'd5-sec5'],
      ['d0-sec6', 'd1-sec7', 'd2-sec8', 'd3-sec9', 'd4-sec10', 'd5-sec11', 'd0-sec12'],
      ['d1-sec13', 'd2-sec14', 'd3-sec15', 'd4-sec16', 'd5-sec17', 'd0-sec18', 'd1-sec19'],
      ['d2-sec20', 'd3-sec21', 'd4-sec22', 'd5-sec23', 'd0-sec24', 'd1-sec25', 'd2-sec26'],
      ['d3-sec27', 'd4-sec28', 'd5-sec29']
    ]);
  });
});

describe('topic-link-authoring-service — fail-soft end to end', () => {
  const loadRows = (rows) => ({
    all: async () => rows
  });

  // resetModules gives the SERVICE a fresh module registry, so the dbService +
  // axios handles the service sees are DIFFERENT instances from the ones the
  // test file captured at require time. Both must be re-required per test.
  let svc;
  let db;
  let http;
  const savedEnv = {};

  beforeEach(() => {
    jest.resetModules();
    // callVllm refuses to dial a missing endpoint ("llm-not-configured") — the
    // same guard the curation pass uses. Give it an endpoint so the mocked
    // axios is actually reached.
    for (const k of ['VLLM_ENDPOINT', 'VLLM_MODEL_ID']) {
      savedEnv[k] = process.env[k];
      process.env[k] = 'http://vllm.test:8000/v1';
    }
    process.env.VLLM_MODEL_ID = 'test-model';
    svc = require('../services/topic-link-authoring-service');
    db = require('../shared-lib/db-connection-service');
    http = require('axios');
    db.getConnection.mockResolvedValue({ query: queryMock(() => loadRows([])) });
    http.post.mockResolvedValue({ data: { choices: [{ message: { content: '{"links":[]}' } }] } });
  });

  afterEach(() => {
    for (const k of ['VLLM_ENDPOINT', 'VLLM_MODEL_ID']) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  it('returns an honest zero rather than throwing when the LLM is down', async () => {
    db.getConnection.mockResolvedValue({
      query: queryMock(() =>
        loadRows([concept('a', 'Alpha', { summary: 'alpha text' }), concept('b', 'Beta', { summary: 'beta text' })])
      )
    });
    http.post.mockRejectedValue(new Error('connection refused'));
    const res = await svc.authorRepoTopicLinks({ repo_id: 'r1' });
    expect(res.written).toBe(0);
    expect(res.batches_failed).toBeGreaterThan(0);
  });

  it('writes nothing for a repo with fewer than two subjects', async () => {
    db.getConnection.mockResolvedValue({ query: queryMock(() => loadRows([concept('only', 'Only')])) });
    const res = await svc.authorRepoTopicLinks({ repo_id: 'r1' });
    expect(res.skipped).toBe('TOO_FEW_SUBJECTS');
    expect(http.post).not.toHaveBeenCalled();
  });

  it('dry_run proposes without writing', async () => {
    const rows = [
      concept('a', 'Anthracnose in maize', { summary: 'a fungal disease of maize' }),
      concept('b', 'Common rust in maize', { summary: 'another fungal disease of maize' }),
      concept('c', 'Tomato early blight', { summary: 'a disease of tomato' })
    ];
    db.getConnection.mockResolvedValue({ query: queryMock(() => loadRows(rows)) });
    http.post.mockResolvedValue({
      data: {
        choices: [
          {
            message: {
              content: JSON.stringify({
                links: [{ from: 'a', to: 'b', type: 'compared_in', label: 'both maize diseases' }]
              })
            }
          }
        ]
      }
    });
    const res = await svc.authorRepoTopicLinks({ repo_id: 'r1' }, { dryRun: true });
    expect(res.dry_run).toBe(true);
    expect(res.kept).toBe(1);
    expect(res.written).toBe(0);
    expect(res.plan.a[0]).toMatchObject({ to_concept_id: 'b', type: 'compared_in' });
  });

  it('survives an unparseable batch (one bad response never fails the pass)', async () => {
    const rows = [
      concept('a', 'Alpha subject', { summary: 'alpha' }),
      concept('b', 'Beta subject', { summary: 'beta' })
    ];
    db.getConnection.mockResolvedValue({ query: queryMock(() => loadRows(rows)) });
    http.post.mockResolvedValue({ data: { choices: [{ message: { content: 'not json at all' } }] } });
    const res = await svc.authorRepoTopicLinks({ repo_id: 'r1' });
    expect(res.batches_failed).toBe(1);
    expect(res.kept).toBe(0);
  });

  it('excludes the bundle index from the authoring surface', async () => {
    // The index is the discovery root, not a topic — linking it to everything
    // would paint a star that carries no information.
    const rows = [
      concept('index', 'Imported knowledge base', { is_index: true, summary: 'table of contents' }),
      concept('a', 'Alpha subject', { summary: 'alpha' }),
      concept('b', 'Beta subject', { summary: 'beta' })
    ];
    db.getConnection.mockResolvedValue({ query: queryMock(() => loadRows(rows)) });
    const res = await svc.authorRepoTopicLinks({ repo_id: 'r1' }, { dryRun: true });
    expect(res.total).toBe(2);
    expect(res.plan.index).toBeUndefined();
  });

  it('#2695 the authoring surface is read in PAGES and still sees the whole corpus', async () => {
    // A full page plus a short tail: the pager must make a SECOND pass
    // (keyset on concept_id), and the pass must work on rows from both.
    const full = Array.from({ length: 400 }, (_, i) => concept(`p${String(i).padStart(3, '0')}`, `Subject ${i}`));
    const tail = [
      concept('zz-alpha', 'Alpha subject', { summary: 'alpha' }),
      concept('zz-beta', 'Beta subject', { summary: 'beta' })
    ];
    const pages = [full, tail];
    let walks = 0;
    const walkTexts = [];
    db.getConnection.mockResolvedValue({
      query: queryMock((q, bind) => {
        if (String(q).includes('okf_concepts_meta')) {
          const rows = pages[walks] || [];
          walks += 1;
          walkTexts.push(String(q));
          // the second pass continues from the last id of the first
          if (walks === 2) expect(bind.last).toBe('p399');
          return { all: async () => rows };
        }
        return { all: async () => [] };
      })
    });
    const res = await svc.authorRepoTopicLinks({ repo_id: 'r1' }, { dryRun: true });
    expect(walks).toBe(2); // a full page, then the short tail ends the walk
    expect(res.total).toBe(402); // the tail rows reached the pass too
    // The eligibility filter is COMPOSED, not a literal here: an undefined
    // ELIGIBLE_ROW would render `FILTER undefined` and still satisfy every
    // assertion above (the mocks must carry the real text).
    for (const text of walkTexts) {
      expect(text).toContain('m.repo_id == @r AND m.index_status != "rejected"');
      expect(text).not.toContain('undefined');
    }
  });
});

// #1181 — the topic-link client's model-id policy (!631): the pin wins,
// else the model is discovered from the endpoint, and the probe shares
// the call budget.
describe('callVllm — model-id resolution (!631 policy)', () => {
  // The service is required INSIDE each test after a resetModules (this file
  // resets the registry in another describe) — the cache handle must come
  // from the SAME registry, or the test clears an instance the service never
  // reads.
  let cache;
  // Two concepts, so the LLM pass actually fires.
  const rows = [
    { concept_id: 'a', title: 'Alpha subject', summary: 'alpha', links: [] },
    { concept_id: 'b', title: 'Beta subject', summary: 'beta', links: [] }
  ];
  const loadAll = () => ({ all: async () => rows });
  const ENV_KEYS = ['VLLM_MODEL_ID', 'VLLM_LLM_MODEL_ID', 'VLLM_ENDPOINT'];

  isolateVllmEnv(ENV_KEYS);

  beforeEach(() => {
    jest.resetModules();
    cache = require('../services/vllm-model-cache');
    cache.clearModelCache();
    // The axios mock is shared across this file's tests — start clean.
    require('axios').get.mockReset();
    require('axios').post.mockReset();
    // The deployment endpoint (the client resolves against it).
    process.env.VLLM_ENDPOINT = 'http://vllm.test:8000/v1';
  });

  afterEach(() => {
    cache.clearModelCache();
  });

  it('no pin: the chat body carries the model discovered from the endpoint', async () => {
    const svc2 = require('../services/topic-link-authoring-service');
    const db2 = require('../shared-lib/db-connection-service');
    const http2 = require('axios');
    db2.getConnection.mockResolvedValue({ query: queryMock(() => loadAll()) });
    http2.get.mockResolvedValue({ data: { data: [{ id: 'served/linker-8b' }] } });
    http2.post.mockResolvedValue({
      data: { choices: [{ message: { content: JSON.stringify({ links: [] }) } }] }
    });
    await svc2.authorRepoTopicLinks({ repo_id: 'r1' });
    expect(http2.get).toHaveBeenCalledWith('http://vllm.test:8000/v1/models', expect.anything());
    const call = http2.post.mock.calls.find((c) => String(c[0]).includes('/chat/completions'));
    expect(call[1].model).toBe('served/linker-8b');
  });

  it('no pin and nothing discoverable: zero links, no call under a fabricated name', async () => {
    const svc2 = require('../services/topic-link-authoring-service');
    const db2 = require('../shared-lib/db-connection-service');
    const http2 = require('axios');
    db2.getConnection.mockResolvedValue({ query: queryMock(() => loadAll()) });
    http2.get.mockRejectedValue(new Error('ECONNREFUSED'));
    const res = await svc2.authorRepoTopicLinks({ repo_id: 'r1' });
    expect(res.written).toBe(0);
    expect(res.batches_failed).toBeGreaterThan(0);
    expect(http2.post.mock.calls.filter((c) => String(c[0]).includes('/chat/completions'))).toHaveLength(0);
  });

  it('r4: the discovery probe is bounded by the call budget', async () => {
    const svc2 = require('../services/topic-link-authoring-service');
    const db2 = require('../shared-lib/db-connection-service');
    const http2 = require('axios');
    const conceptRows = [
      { concept_id: 'a', title: 'Alpha subject', summary: 'alpha', links: [] },
      { concept_id: 'b', title: 'Beta subject', summary: 'beta', links: [] }
    ];
    db2.getConnection.mockResolvedValue({
      query: queryMock(() => ({ all: async () => conceptRows }))
    });
    http2.get.mockResolvedValue({ data: { data: [{ id: 'served/linker-8b' }] } });
    http2.post.mockResolvedValue({
      data: { choices: [{ message: { content: JSON.stringify({ links: [] }) } }] }
    });
    await svc2.authorRepoTopicLinks({ repo_id: 'r1' });
    // This scenario's own probe (the mock is fresh here).
    expect(http2.get).toHaveBeenCalledTimes(1);
    const probeTimeout = http2.get.mock.calls[0][1].timeout;
    expect(probeTimeout).toBeLessThanOrEqual(10000); // the env ceiling
    expect(probeTimeout).toBeGreaterThan(0);
  });
});

// #2196 — a whole-corpus pass on a 10k-concept repository is 1,002
// assistant calls (1-3 h). Killed at batch 900, the first draft re-burned
// all 900: the batching is deterministic, so a re-run batches identically,
// but nothing recorded WHICH batches had already been asked. These pin the
// resume cursor and the fail-soft tally that was silent before.
describe('topic-link-authoring-service — the resume cursor and the fail-soft tally (#2196)', () => {
  let svc;
  let db;
  let http;
  let written;
  let conceptMeta;
  // The run state the STORE holds — the service reads it from the database,
  // because the responses strip the cursor (it is internal state).
  let runState;

  // Four documents of two sections each — the realistic shape (a document
  // contributes several concepts, and the batching deals one section per
  // document into a batch). With BATCH=4 that is exactly TWO batches.
  const rows = [
    concept('doc-a-sec1', 'Alpha one', { summary: 'alpha' }),
    concept('doc-a-sec2', 'Alpha two', { summary: 'alpha' }),
    concept('doc-b-sec1', 'Beta one', { summary: 'beta' }),
    concept('doc-b-sec2', 'Beta two', { summary: 'beta' }),
    concept('doc-c-sec1', 'Gamma one', { summary: 'gamma' }),
    concept('doc-c-sec2', 'Gamma two', { summary: 'gamma' }),
    concept('doc-d-sec1', 'Delta one', { summary: 'delta' }),
    concept('doc-d-sec2', 'Delta two', { summary: 'delta' })
  ];

  const answered = (links = []) => ({
    data: { choices: [{ message: { content: JSON.stringify({ links }) } }] }
  });

  // The vLLM env keys are the SHARED helper's business: process.env belongs
  // to every test file a Jest worker runs, and a hand-rolled afterEach that
  // DELETES the keys destroys the ambient value for the suites that follow.
  isolateVllmEnv(['VLLM_ENDPOINT', 'VLLM_MODEL_ID']);

  beforeEach(() => {
    jest.resetModules();
    for (const k of ['VLLM_ENDPOINT', 'VLLM_MODEL_ID']) process.env[k] = 'http://vllm.test:8000/v1';
    process.env.VLLM_MODEL_ID = 'test-model';
    svc = require('../services/topic-link-authoring-service');
    db = require('../shared-lib/db-connection-service');
    http = require('axios');
    conceptMeta = require('../services/concept-meta-service');
    written = [];
    runState = { topic_links: null, heartbeat: null };
    db.getConnection.mockResolvedValue({
      query: queryMock((q, bind) => {
        if (String(q).includes('okf_concepts_meta')) return { all: async () => rows };
        if (String(q).includes('RETURN { topic_links:')) return { all: async () => [runState] };
        // The poll reads the LEASE alone — the heartbeat the run state
        // carries IS the lease.
        if (String(q).includes('RETURN { heartbeat:')) {
          return { all: async () => [{ heartbeat: runState.heartbeat }] };
        }
        if (bind && bind.patch) written.push({ ...bind.patch });
        return { all: async () => [] };
      })
    });
    // The write SUCCEEDS by default: the cursor certifies batches whose links
    // are on disk, so a passing write is what makes a batch certifiable.
    conceptMeta.getConceptMeta.mockResolvedValue({ frontmatter: { links: [] } });
    conceptMeta.patchConceptFields.mockResolvedValue({ ok: true });
    http.post.mockResolvedValue(answered([{ from: 'D1', to: 'P1', type: 'is_a', label: 'x' }]));
  });

  describe('the cursor', () => {
    it('a batch key is a CONTENT address — the same concepts hash the same', () => {
      const a = svc.batchKey([{ concept_id: 'x' }, { concept_id: 'y' }]);
      const b = svc.batchKey([{ concept_id: 'x' }, { concept_id: 'y' }]);
      const c = svc.batchKey([{ concept_id: 'y' }, { concept_id: 'x' }]);
      expect(a).toBe(b);
      expect(a).not.toBe(c); // the ORDER is part of the address
      expect(a).toHaveLength(12);
    });

    it('a corpus that changed under the run invalidates the cursor — nothing is skipped', () => {
      // The cursor says "batch 0 is done, with THIS key". The rebuilt batch 0
      // holds a different concept, so it is a DIFFERENT batch and must be
      // asked again: skipping it would drop a batch nobody ever asked about.
      const cursor = { batches: [[0, svc.batchKey([{ concept_id: 'old' }])]] };
      const rebuilt = [[{ concept_id: 'new' }]];
      const { skip, stale } = svc.batchesToSkip(cursor, rebuilt);
      expect([...skip]).toEqual([]);
      expect(stale).toBe(1);
    });

    it('a cursor that matches skips the batch, and only that batch', () => {
      const batch = [{ concept_id: 'x' }, { concept_id: 'y' }];
      const cursor = { batches: [[1, svc.batchKey(batch)]] };
      const rebuilt = [[{ concept_id: 'other' }], batch];
      const { skip, stale } = svc.batchesToSkip(cursor, rebuilt);
      expect([...skip]).toEqual([1]);
      expect(stale).toBe(0);
    });

    it('the PREFIX is verified too — a corpus change under batch 0 is caught', () => {
      // The whole done set carries its content address. A cursor that trusted
      // the PREFIX BY POSITION would skip batch 0 even though the corpus moved
      // under it — and the concepts in it would never get their links.
      const batch = [{ concept_id: 'x' }, { concept_id: 'y' }];
      const cursor = { batches: [[0, svc.batchKey(batch)]] };
      const moved = [[{ concept_id: 'x' }, { concept_id: 'z' }]];
      const { skip, stale } = svc.batchesToSkip(cursor, moved);
      expect([...skip]).toEqual([]);
      expect(stale).toBe(1);
    });

    it('the cursor advances over the contiguous prefix and keeps the in-flight window', () => {
      let cursor = svc.emptyCursor();
      const keys = new Map();
      // batches 0 and 1 complete, in order
      keys.set(0, 'k0');
      cursor = svc.advanceCursor(cursor, keys);
      expect(cursor.through).toBe(1);
      expect(cursor.batches).toEqual([[0, 'k0']]);
      keys.set(1, 'k1');
      cursor = svc.advanceCursor(cursor, keys);
      expect(cursor.through).toBe(2);
      // batch 3 completes while batch 2 is still in flight — the window
      keys.set(3, 'k3');
      cursor = svc.advanceCursor(cursor, keys);
      expect(cursor.through).toBe(2);
      expect(cursor.batches).toEqual([
        [0, 'k0'],
        [1, 'k1'],
        [3, 'k3']
      ]);
    });

    it('the recorded batches are KEPT across an advance — the window is not lost', () => {
      // The loaded cursor's window must survive the first progress write of
      // the resumed run: a batch that was asked and written in the earlier
      // pass is still done, and dropping it would re-ask it for nothing.
      let cursor = { batches: [[5, 'k5']] };
      const keys = new Map([[5, 'k5']]);
      cursor = svc.advanceCursor(cursor, keys);
      expect(cursor.batches).toEqual([[5, 'k5']]);
      expect(cursor.through).toBe(0); // batch 5 alone is not a prefix
    });
  });

  describe('the restart', () => {
    it('asks the assistant about NOTHING it already asked AND wrote', async () => {
      // Batch size 4 over four documents of two sections = two batches.
      process.env.OKF_TOPIC_LINK_BATCH = '4';
      jest.resetModules();
      svc = require('../services/topic-link-authoring-service');
      db = require('../shared-lib/db-connection-service');
      http = require('axios');
      conceptMeta = require('../services/concept-meta-service');
      written = [];
      db.getConnection.mockResolvedValue({
        query: queryMock((q, bind) => {
          if (String(q).includes('okf_concepts_meta')) return { all: async () => rows };
          if (bind && bind.patch) written.push({ ...bind.patch });
          return { all: async () => [] };
        })
      });
      conceptMeta.getConceptMeta.mockResolvedValue({ frontmatter: { links: [] } });
      conceptMeta.patchConceptFields.mockResolvedValue({ ok: true });
      http.post.mockResolvedValue(answered([{ from: 'D1', to: 'P1', type: 'is_a', label: 'x' }]));

      const first = await svc.authorRepoTopicLinks({ repo_id: 'r1' });
      const callsFirst = http.post.mock.calls.length;
      expect(first.batches_total).toBe(2);
      expect(callsFirst).toBe(2);
      // The links are ON DISK before the cursor certifies the batch.
      expect(first.written).toBeGreaterThan(0);
      // The cursor the first pass produced.
      const cursor = first.cursor;
      expect(cursor.through).toBe(2);
      expect(cursor.batches).toHaveLength(2);

      // The RESTART: the same corpus, the cursor from the interrupted pass.
      http.post.mockClear();
      const second = await svc.authorRepoTopicLinks({ repo_id: 'r1' }, { cursor });
      expect(http.post.mock.calls.length).toBe(0); // no LLM call for a batch already asked
      expect(second.batches_skipped).toBe(2);
      expect(second.batches_done).toBe(2);
      delete process.env.OKF_TOPIC_LINK_BATCH;
    });

    it('a corpus that CHANGED invalidates the cursor and the batches are asked again', async () => {
      const cursor = { batches: [[0, 'a-stale-key']] };
      const before = http.post.mock.calls.length;
      const res = await svc.authorRepoTopicLinks({ repo_id: 'r1' }, { cursor });
      expect(http.post.mock.calls.length).toBeGreaterThan(before);
      expect(res.batches_skipped).toBe(0);
      // The re-ask is REPORTED, not silent: a slow run has a reason.
      expect(res.batches_reasked).toBe(1);
    });
  });

  describe('the cursor certifies WRITTEN batches', () => {
    it('a batch whose write FAILED is not certified — the restart asks it again', async () => {
      // The link write fails for one concept. The batch is NOT on disk, so the
      // cursor may not claim it: a restart that trusted the cursor would skip
      // the batch and its concepts would never get their links.
      process.env.OKF_TOPIC_LINK_BATCH = '4';
      jest.resetModules();
      svc = require('../services/topic-link-authoring-service');
      db = require('../shared-lib/db-connection-service');
      http = require('axios');
      conceptMeta = require('../services/concept-meta-service');
      db.getConnection.mockResolvedValue({
        query: queryMock((q) => {
          if (String(q).includes('okf_concepts_meta')) return { all: async () => rows };
          return { all: async () => [] };
        })
      });
      conceptMeta.getConceptMeta.mockResolvedValue({ frontmatter: { links: [] } });
      conceptMeta.patchConceptFields.mockRejectedValue(new Error('arango unavailable'));
      http.post.mockResolvedValue(answered([{ from: 'D1', to: 'P1', type: 'is_a', label: 'x' }]));

      const res = await svc.authorRepoTopicLinks({ repo_id: 'r1' });
      expect(res.written).toBe(0);
      expect(res.batches_failed).toBe(2);
      // The cursor certifies NOTHING — the links are not on disk.
      expect(res.cursor.batches).toEqual([]);
      delete process.env.OKF_TOPIC_LINK_BATCH;
    });

    it('the links are written PER BATCH — the cursor never outruns the disk', async () => {
      // The write happens inside the batch loop, so a batch is certified only
      // after its own links landed. This is what makes a resume lossless.
      // ONE lane, so the order is strictly ask → write → ask → write: under
      // the old shape (one write pass at the end) the second ask would come
      // FIRST.
      process.env.OKF_TOPIC_LINK_BATCH = '4';
      process.env.OKF_TOPIC_LINK_LANES = '1';
      jest.resetModules();
      svc = require('../services/topic-link-authoring-service');
      db = require('../shared-lib/db-connection-service');
      http = require('axios');
      conceptMeta = require('../services/concept-meta-service');
      db.getConnection.mockResolvedValue({
        query: queryMock((q) => {
          if (String(q).includes('okf_concepts_meta')) return { all: async () => rows };
          return { all: async () => [] };
        })
      });
      conceptMeta.getConceptMeta.mockResolvedValue({ frontmatter: { links: [] } });
      conceptMeta.patchConceptFields.mockResolvedValue({ ok: true });
      http.post.mockResolvedValue(answered([{ from: 'D1', to: 'P1', type: 'is_a', label: 'x' }]));

      const order = [];
      conceptMeta.patchConceptFields.mockImplementation(async () => {
        order.push('write');
        return { ok: true };
      });
      http.post.mockImplementation(async () => {
        order.push('ask');
        return answered([{ from: 'D1', to: 'P1', type: 'is_a', label: 'x' }]);
      });

      await svc.authorRepoTopicLinks({ repo_id: 'r1' });
      // The first batch's links are on disk BEFORE the second batch is asked.
      expect(order[0]).toBe('ask');
      expect(order[1]).toBe('write');
      expect(order[2]).toBe('ask');
      delete process.env.OKF_TOPIC_LINK_BATCH;
      delete process.env.OKF_TOPIC_LINK_LANES;
    });
  });

  describe('the fail-soft tally', () => {
    it('counts the failed batches AND the concepts they carried', async () => {
      process.env.OKF_TOPIC_LINK_BATCH = '4';
      jest.resetModules();
      svc = require('../services/topic-link-authoring-service');
      db = require('../shared-lib/db-connection-service');
      http = require('axios');
      db.getConnection.mockResolvedValue({
        query: queryMock((q, bind) => {
          if (String(q).includes('okf_concepts_meta')) return { all: async () => rows };
          if (bind && bind.patch) written.push({ ...bind.patch });
          return { all: async () => [] };
        })
      });
      // Every batch comes back unparseable — two batches of four concepts.
      http.post.mockResolvedValue({ data: { choices: [{ message: { content: 'not json at all' } }] } });

      const res = await svc.authorRepoTopicLinks({ repo_id: 'r1' });
      expect(res.batches_failed).toBe(2);
      expect(res.concepts_unlinked).toBe(8); // the concepts in the failed batches
      expect(res.kept).toBe(0);
      delete process.env.OKF_TOPIC_LINK_BATCH;
    });

    it('a FAILED batch is not marked done — the restart asks it again', async () => {
      process.env.OKF_TOPIC_LINK_BATCH = '4';
      jest.resetModules();
      svc = require('../services/topic-link-authoring-service');
      db = require('../shared-lib/db-connection-service');
      http = require('axios');
      db.getConnection.mockResolvedValue({
        query: queryMock((q, bind) => {
          if (String(q).includes('okf_concepts_meta')) return { all: async () => rows };
          if (bind && bind.patch) written.push({ ...bind.patch });
          return { all: async () => [] };
        })
      });
      http.post.mockResolvedValue({ data: { choices: [{ message: { content: 'not json at all' } }] } });
      const res = await svc.authorRepoTopicLinks({ repo_id: 'r1' });
      // Nothing was ANSWERED, so the cursor says nothing is done.
      expect(res.cursor.through).toBe(0);
      delete process.env.OKF_TOPIC_LINK_BATCH;
    });
  });

  describe('the job record', () => {
    it('carries the cursor and the tally from the start', async () => {
      await svc.startTopicLinkRun({ repo_id: 'r1' });
      for (let i = 0; i < 20 && !written.some((w) => w.status === 'done'); i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const first = written[0];
      expect(first).toHaveProperty('cursor');
      expect(first).toHaveProperty('batches_failed', 0);
      expect(first).toHaveProperty('concepts_unlinked', 0);
      const last = written[written.length - 1];
      expect(last.status).toBe('done');
      expect(last).toHaveProperty('batches_failed');
      expect(last).toHaveProperty('concepts_unlinked');
    });

    it('an INTERRUPTED run is resumed, not restarted — the cursor survives', async () => {
      runState = {
        topic_links: {
          status: 'running',
          started_at: '2026-11-26T00:00:00.000Z',
          cursor: { batches: [[0, 'k0']] }
        },
        heartbeat: null
      };
      const run = await svc.startTopicLinkRun({ repo_id: 'r1' });
      expect(run.resumed).toBe(true);
      // The PUBLIC count of what the run inherited. The cursor itself stays
      // inside the server — it certifies what is on disk and it grows with
      // the run, so it is not published.
      expect(run.batches_already_done).toBe(1);
      expect(run.started_at).toBe('2026-11-26T00:00:00.000Z'); // the ORIGINAL start
    });

    it('a run that ended in an ERROR is resumed too — its cursor is not thrown away', async () => {
      // The exception is the commonest interruption (the assistant endpoint
      // went away). Discarding its cursor re-burns every call the operator
      // already paid for.
      runState = {
        topic_links: {
          status: 'failed',
          started_at: '2026-11-26T00:00:00.000Z',
          error: 'assistant endpoint unreachable',
          cursor: {
            batches: [
              [0, 'k0'],
              [1, 'k1']
            ]
          }
        },
        heartbeat: null
      };
      const run = await svc.startTopicLinkRun({ repo_id: 'r1' });
      expect(run.resumed).toBe(true);
      expect(run.batches_already_done).toBe(2);
      expect(run.started_at).toBe('2026-11-26T00:00:00.000Z');
    });

    it('a run that reached a terminal state starts FRESH', async () => {
      runState = {
        topic_links: {
          status: 'done',
          cursor: {
            batches: [
              [0, 'k0'],
              [1, 'k1']
            ]
          }
        },
        heartbeat: null
      };
      const run = await svc.startTopicLinkRun({ repo_id: 'r1' });
      expect(run.resumed).toBe(false);
      expect(run.batches_already_done).toBe(0);
    });

    it('a cursor in the OLD shape is ignored, not half-trusted', async () => {
      // A cursor written by an older build carries no content addresses, so it
      // cannot certify anything. It starts fresh rather than skipping batches
      // it cannot verify.
      runState = {
        topic_links: { status: 'running', cursor: { through: 2, ahead: [] } },
        heartbeat: null
      };
      const run = await svc.startTopicLinkRun({ repo_id: 'r1' });
      expect(run.resumed).toBe(false);
      expect(run.batches_already_done).toBe(0);
    });

    it('a LIVE run (fresh lease) in ANOTHER instance is refused', async () => {
      // The in-process flag cannot see a run in ANOTHER replica. The lease
      // can: a fresh one held by another instance means the run is alive,
      // wherever it runs, and resuming it would put two passes on the same
      // concepts.
      runState = {
        topic_links: { status: 'running', cursor: { batches: [[0, 'k0']] } },
        heartbeat: { at: new Date().toISOString(), instance: 'another-instance' }
      };
      await expect(svc.startTopicLinkRun({ repo_id: 'r1' })).rejects.toThrow(/already executing/);
      // The 409 CONTRACT: the refusal is built in ONE place, so every
      // refusal — the in-process slot's and the lease's — carries the same
      // code and status. A copy that drifts turns a refusal into a 500.
      await expect(svc.startTopicLinkRun({ repo_id: 'r1' })).rejects.toMatchObject({
        code: 'RUN_IN_FLIGHT',
        status: 409
      });
    });

    it('a lease held by THIS instance is void — the container restarted, so the run resumes at once', async () => {
      // The container runs ONE okf-server process, so a lease naming this
      // instance was taken by a process that is gone. Refusing it is what the
      // live catch of 2026-11-28 hit: the resume was answered 409 — "a run is
      // already executing" — for a run that was dead, right after the service
      // was killed and restarted.
      runState = {
        topic_links: { status: 'running', started_at: '2026-11-26T00:00:00.000Z', cursor: { batches: [[0, 'k0']] } },
        heartbeat: { at: new Date().toISOString(), instance: svc.INSTANCE_ID }
      };
      const run = await svc.startTopicLinkRun({ repo_id: 'r1' });
      expect(run.resumed).toBe(true);
      expect(run.batches_already_done).toBe(1);
      expect(run.started_at).toBe('2026-11-26T00:00:00.000Z');
    });

    it('a live lease with an UNKNOWN holder is refused — the safe default', async () => {
      // A lease this build writes always names its holder. One that does not
      // can only come from a corrupted document — and an unidentified live
      // holder is treated as FOREIGN (refused), because the two mistakes are
      // not symmetric: a refusal costs the operator one lease window, a
      // mistaken resume costs a second pass over the same concepts.
      runState = {
        topic_links: { status: 'running', cursor: { batches: [[0, 'k0']] } },
        heartbeat: { at: new Date().toISOString() }
      };
      await expect(svc.startTopicLinkRun({ repo_id: 'r1' })).rejects.toThrow(/already executing/);
    });

    it('a STALE lease means the run is dead — the resume is allowed', async () => {
      runState = {
        topic_links: { status: 'running', cursor: { batches: [[0, 'k0']] } },
        heartbeat: { at: new Date(Date.now() - 10 * 60 * 1000).toISOString(), instance: 'another-instance' }
      };
      const run = await svc.startTopicLinkRun({ repo_id: 'r1' });
      expect(run.resumed).toBe(true);
      expect(run.batches_already_done).toBe(1);
    });
  });

  describe('the review round — the defects the reviewers proved', () => {
    it('a DRY RUN certifies nothing — its cursor must not skip the real run', async () => {
      // The dry run writes nothing. A cursor that certified its batches would
      // make the next REAL run skip them — and their concepts would never get
      // a link, while the run reported a clean success.
      const res = await svc.authorRepoTopicLinks({ repo_id: 'r1' }, { dryRun: true });
      expect(res.dry_run).toBe(true);
      expect(res.written).toBe(0);
      expect(res.cursor.batches).toEqual([]);
    });

    it('a DRY RUN is never resumed — its cursor certifies nothing', async () => {
      runState = {
        topic_links: { status: 'running', dry_run: true, cursor: { batches: [[0, 'k0']] } },
        heartbeat: null
      };
      const run = await svc.startTopicLinkRun({ repo_id: 'r1' });
      expect(run.resumed).toBe(false);
      expect(run.batches_already_done).toBe(0);
    });

    it('a proposal whose SOURCE is not one of the batch documents is dropped', async () => {
      // The catalogue is a set of TARGETS. A source taken from it would make
      // ONE concept proposable from SEVERAL batches (the catalogues overlap),
      // which breaks the per-source fan-out cap and puts two lanes on the
      // same concept — a read-modify-write race that loses a link.
      http.post.mockResolvedValue(answered([{ from: 'P1', to: 'D2', type: 'is_a', label: 'x' }]));
      const res = await svc.authorRepoTopicLinks({ repo_id: 'r1' });
      expect(res.kept).toBe(0);
      expect(res.written).toBe(0);
      expect(res.concepts_linked).toBe(0);
    });

    it('the fan-out cap still holds — the per-batch reduce caps like the global one', () => {
      // The per-batch reduce runs the SAME reduce stage, with the corpus
      // index built once. The cap is applied per source, exactly as the global
      // reduce applied it — a source may not exceed it.
      const concepts = [];
      for (let i = 0; i < 9; i += 1) concepts.push({ concept_id: `c${i}`, title: `C${i}`, links: [] });
      const index = svc.buildReduceIndex(concepts);
      const proposals = [];
      for (let i = 1; i <= 8; i += 1) {
        proposals.push({ from: 'c0', to: `c${i}`, type: 'related_to', label: 'x' });
      }
      const reduced = svc.reduceProposals({ concepts, proposals, index });
      expect(reduced.stats.proposed).toBe(8);
      expect(reduced.stats.kept).toBe(6);
      expect(reduced.stats.over_cap).toBe(2);
      expect(reduced.plan.get('c0').length).toBe(6);
    });

    it('no concept is written by two batches — one writer per concept', async () => {
      // The write replaces the concept's links array from a read it made
      // earlier. Two lanes writing the same concept would lose one write.
      const touched = [];
      conceptMeta.patchConceptFields.mockImplementation(async (repo, id) => {
        touched.push(id);
        return { ok: true };
      });
      await svc.authorRepoTopicLinks({ repo_id: 'r1' });
      expect(touched.length).toBeGreaterThan(0);
      expect(new Set(touched).size).toBe(touched.length);
    });

    it('the unlinked count names the concepts whose links did NOT land', async () => {
      let failedId = null;
      conceptMeta.patchConceptFields.mockImplementation(async (repo, id) => {
        if (!failedId) {
          failedId = id;
          throw new Error('arango unavailable');
        }
        return { ok: true };
      });
      const res = await svc.authorRepoTopicLinks({ repo_id: 'r1' });
      expect(res.batches_failed).toBe(1);
      // NOT the whole batch: the concepts whose links DID land are not
      // unlinked, and the panel says how many concepts carry no link.
      expect(res.concepts_unlinked).toBe(1);
    });

    it('the job record says how many batches the resumed run inherited', async () => {
      runState = {
        topic_links: {
          status: 'running',
          started_at: '2026-11-26T00:00:00.000Z',
          cursor: {
            batches: [
              [0, 'k0'],
              [1, 'k1']
            ]
          }
        },
        heartbeat: null
      };
      const run = await svc.startTopicLinkRun({ repo_id: 'r1' });
      expect(run.batches_already_done).toBe(2);
    });

    it('a SECOND start while one is in flight is refused', async () => {
      // The claim is taken before the first await — two starts that land
      // together must not both pass the guard.
      const first = await svc.startTopicLinkRun({ repo_id: 'r1' });
      expect(first.status).toBe('running');
      await expect(svc.startTopicLinkRun({ repo_id: 'r1' })).rejects.toThrow(/already executing/);
      // The 409 CONTRACT — one construction site, so the slot's refusal and
      // the lease's refusal are the same shape.
      await expect(svc.startTopicLinkRun({ repo_id: 'r1' })).rejects.toMatchObject({
        code: 'RUN_IN_FLIGHT',
        status: 409
      });
      // Let the first pass finish before the test ends — a detached run that
      // outlives its test would touch the NEXT test's mocks.
      for (let i = 0; i < 40 && !written.some((w) => w.status === 'done'); i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
    });

    it('a run that BLOWS UP is recorded as failed — and the failure keeps the cursor', async () => {
      // The concepts query dies: the pass cannot load its surface. The run
      // must end as 'failed' (not 'running' forever), and the cursor it holds
      // must survive for the next start.
      db.getConnection.mockResolvedValue({
        query: queryMock((q, bind) => {
          if (String(q).includes('okf_concepts_meta')) throw new Error('arango down');
          if (bind && bind.patch) written.push({ ...bind.patch });
          return { all: async () => [] };
        })
      });
      await svc.startTopicLinkRun({ repo_id: 'r1' });
      for (let i = 0; i < 40 && !written.some((w) => w.status === 'failed'); i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const failed = written.find((w) => w.status === 'failed');
      expect(failed).toBeTruthy();
      expect(failed.error).toContain('arango down');
    });

    it('the heartbeat is best-effort — a failing heartbeat never fails the run', async () => {
      // The heartbeat is a liveness signal, not the run. If its write fails,
      // the run carries on — and the failure is logged, not swallowed. The
      // REFRESH fails here (the renewal of a lease that is already ours); the
      // take still succeeds, so the run starts.
      jest.useFakeTimers();
      db.getConnection.mockResolvedValue({
        query: queryMock((q, bind) => {
          if (String(q).includes('okf_concepts_meta')) return { all: async () => rows };
          if (
            String(q).includes('doc.topic_links_heartbeat != null && doc.topic_links_heartbeat.instance == @instance')
          )
            throw new Error('heartbeat down');
          if (String(q).includes('RETURN { topic_links:')) return { all: async () => [runState] };
          if (bind && bind.patch) written.push({ ...bind.patch });
          return { all: async () => [] };
        })
      });
      await svc.startTopicLinkRun({ repo_id: 'r1' });
      // The heartbeat timer fires while the run lives.
      jest.advanceTimersByTime(11000);
      await Promise.resolve();
      await Promise.resolve();
      jest.useRealTimers();
      for (let i = 0; i < 40 && !written.some((w) => w.status === 'done'); i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      // The run started and finished despite the heartbeat failing.
      expect(written.some((w) => w.status === 'running')).toBe(true);
      expect(written.some((w) => w.status === 'done')).toBe(true);
    });

    it('a concept that VANISHED is not counted as written — the batch is asked again', async () => {
      // patchConceptFields answers null when the concept document is gone: a
      // silent no-op. Counting it as written would certify a batch whose
      // links are not on disk.
      conceptMeta.patchConceptFields.mockResolvedValue(null);
      const res = await svc.authorRepoTopicLinks({ repo_id: 'r1' });
      expect(res.written).toBe(0);
      expect(res.batches_failed).toBeGreaterThan(0);
      expect(res.concepts_unlinked).toBeGreaterThan(0);
      expect(res.cursor.batches).toEqual([]);
    });
  });

  // The SECOND review round (2026-11-28). Every finding below was traced
  // against the code and fixed; these tests pin the fixes at the boundary
  // that owns them.
  describe('the second review round — the lease owns the run, and the state follows it', () => {
    it('a DRY RUN publishes NO state and takes NO lease — the interrupted real run keeps its cursor', async () => {
      // The preview used to publish the run state: its terminal state
      // replaced the interrupted REAL run's state — cursor included — so the
      // next real run found a finished run, started fresh and re-asked every
      // batch the operator had already paid for.
      runState = {
        topic_links: {
          status: 'running',
          started_at: '2026-11-26T00:00:00.000Z',
          cursor: { batches: [[0, 'k0']] }
        },
        heartbeat: null
      };
      const seen = [];
      db.getConnection.mockResolvedValue({
        query: queryMock((q, bind) => {
          if (String(q).includes('okf_concepts_meta')) return { all: async () => rows };
          if (String(q).includes('RETURN { topic_links:')) return { all: async () => [runState] };
          if (String(q).includes('UPDATE doc WITH { topic_links_heartbeat')) {
            seen.push('lease');
            return { all: async () => [{}] };
          }
          if (bind && bind.patch) {
            seen.push('state');
            written.push({ ...bind.patch });
          }
          return { all: async () => [] };
        })
      });
      const run = await svc.startTopicLinkRun({ repo_id: 'r1' }, { dryRun: true });
      expect(run.resumed).toBe(false);
      expect(written).toEqual([]); // NO state was published
      expect(seen).not.toContain('lease'); // NO lease was taken
    });

    it('the lease is TAKEN before the run state is published — a second instance never sees a running run with no lease', async () => {
      // The state says 'running' and a second instance reads it. If the lease
      // is not beside it yet, that instance judges the run dead and starts a
      // SECOND pass over the same corpus. The two writes have an order, and
      // the order is the guard.
      const order = [];
      db.getConnection.mockResolvedValue({
        query: queryMock((q, bind) => {
          if (String(q).includes('okf_concepts_meta')) return { all: async () => rows };
          if (String(q).includes('RETURN { topic_links:')) return { all: async () => [runState] };
          if (String(q).includes('UPDATE doc WITH { topic_links_heartbeat')) {
            order.push('lease');
            return { all: async () => [{}] };
          }
          if (bind && bind.patch) {
            order.push('state');
            written.push({ ...bind.patch });
          }
          return { all: async () => [] };
        })
      });
      await svc.startTopicLinkRun({ repo_id: 'r1' });
      expect(order[0]).toBe('lease');
      expect(order).toContain('state');
    });

    it("the lease RELEASE carries the ownership predicate — a finishing pass cannot erase another instance's lease", async () => {
      // The release used to clear the lease unconditionally: a pass that
      // finished (or woke up after a stall) wiped the lease of the pass that
      // had taken over from it — and the protection was gone, so a third
      // instance could resume a running pass. The predicate is the contract
      // between the two writers, and it lives in the query the store sees.
      const queries = [];
      db.getConnection.mockResolvedValue({
        query: queryMock((q, bind) => {
          queries.push(String(q));
          if (String(q).includes('okf_concepts_meta')) return { all: async () => rows };
          if (String(q).includes('RETURN { topic_links:')) return { all: async () => [runState] };
          if (bind && bind.patch) written.push({ ...bind.patch });
          return { all: async () => [] };
        })
      });
      await svc.startTopicLinkRun({ repo_id: 'r1' });
      for (let i = 0; i < 40 && !queries.some((q) => q.includes('topic_links_heartbeat: null')); i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const releases = queries.filter((q) => q.includes('UPDATE doc WITH { topic_links_heartbeat: null }'));
      expect(releases.length).toBeGreaterThan(0);
      for (const q of releases) {
        expect(q).toContain('topic_links_heartbeat.instance == @instance');
      }
    });

    it('the lease statements use only the date functions the DEPLOYED database has', () => {
      // The live catch of 2026-11-29: the lease's staleness test used
      // DATE_PARSE(), which ArangoDB 3.12.4 does NOT have ("usage of unknown
      // function") — so every start that reached the lease threw and the
      // editor answered 500. The repository's own settle lease
      // (lifecycle-service) uses DATE_TIMESTAMP + DATE_NOW, and those ARE
      // available: a NEW date function must not be introduced on the
      // assumption that a newer database has it. No unit test can prove the
      // deployed database's function set — this pins the vocabulary, and the
      // live harness proves the statement itself.
      const KNOWN = ['DATE_NOW', 'DATE_TIMESTAMP'];
      for (const aql of [svc.LEASE_TAKE_AQL, svc.LEASE_REFRESH_AQL, svc.LEASE_RELEASE_AQL]) {
        const used = [...String(aql).matchAll(/DATE_[A-Z_]+/g)].map((m) => m[0]);
        for (const fn of used) {
          expect(KNOWN).toContain(fn);
        }
      }
    });

    it('the READ path reports a run that is alive in ANOTHER instance as running', async () => {
      // The in-process flag cannot see another replica's run, and the lease
      // never leaves the server — so the poll has to read the lease from the
      // store. Without that, the poll reported a LIVE run as interrupted and
      // the operator was told to start a run that was already running.
      runState = {
        topic_links: { status: 'running' },
        heartbeat: { at: new Date().toISOString(), instance: 'another-instance' }
      };
      const state = await svc.getTopicLinkRunState({ repo_id: 'r1', topic_links: runState.topic_links });
      expect(state.status).toBe('running');
      expect(state.error).toBeUndefined();
    });

    it('the READ path still reports a DEAD run as interrupted', async () => {
      runState = { topic_links: { status: 'running' }, heartbeat: null };
      const state = await svc.getTopicLinkRunState({ repo_id: 'r1', topic_links: runState.topic_links });
      expect(state.status).toBe('failed');
      expect(state.error).toMatch(/interrupted/);
    });

    it('the READ path reports NOTHING for a repository that never ran a pass', async () => {
      // The poll target is null until the first run: there is no state to
      // report, and a zeroed state would read like a run that failed.
      const state = await svc.getTopicLinkRunState({ repo_id: 'r1' });
      expect(state).toBeNull();
    });

    it('the poll reads the LEASE, not the whole run state — the cursor grows with the pass', async () => {
      // The editor polls the run state every 3 s for the whole pass, and the
      // cursor it does not need grows to ~20 KB over a long pass. The poll
      // asks the store for the lease alone.
      const queries = [];
      db.getConnection.mockResolvedValue({
        query: queryMock((q, bind) => {
          queries.push(String(q));
          if (String(q).includes('okf_concepts_meta')) return { all: async () => rows };
          if (String(q).includes('RETURN { heartbeat:')) return { all: async () => [{ heartbeat: null }] };
          if (String(q).includes('RETURN { topic_links:')) return { all: async () => [runState] };
          if (bind && bind.patch) written.push({ ...bind.patch });
          return { all: async () => [] };
        })
      });
      await svc.getTopicLinkRunState({ repo_id: 'r1', topic_links: { status: 'running' } });
      expect(queries.some((q) => q.includes('RETURN { heartbeat:'))).toBe(true);
      // …and it did NOT pull the whole run state (the cursor rides in it).
      expect(queries.some((q) => q.includes('RETURN { topic_links:'))).toBe(false);
    });

    it('a FINISHED run leaves no cursor behind — the document does not carry it for good', async () => {
      // A terminal run is never resumed, so its cursor is dead weight: it
      // would sit in the repository document for good (~20 KB over a long
      // pass), and every read of that document would carry it.
      await svc.startTopicLinkRun({ repo_id: 'r1' });
      for (let i = 0; i < 40 && !written.some((w) => w.status === 'done'); i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      await new Promise((r) => setTimeout(r, 40));
      const last = written[written.length - 1];
      expect(last.status).toBe('done');
      expect(last.cursor).toBeNull();
    });

    it("a pass whose lease was TAKEN OVER stops — it writes nothing over the new holder's run", async () => {
      // The lease is a protocol with an owner. A pass that was stalled long
      // enough for another instance to take the lease over must NOT wake up
      // and write its batches over the new holder's run — and it must STOP,
      // not limp through the remaining batches burning assistant calls whose
      // results it will refuse to write.
      await expect(svc.authorRepoTopicLinks({ repo_id: 'r1' }, { isFenced: () => true })).rejects.toThrow(
        /lease was taken over/
      );
      expect(conceptMeta.patchConceptFields).not.toHaveBeenCalled();
    });

    it('the IMPORT path claims the in-process slot — a second pass over the same repository is refused', async () => {
      // The import runs the pass too, and it used to run it with NO guard at
      // all: no in-process slot, no lease. An editor start could then run a
      // SECOND pass over the same concepts while the import's pass was
      // writing them — and the write is per batch, so the two passes could
      // lose each other's links.
      const first = svc.authorRepoTopicLinksGuarded({ repo_id: 'r1' }, { actor: 'importer' });
      await expect(svc.authorRepoTopicLinksGuarded({ repo_id: 'r1' }, { actor: 'editor' })).rejects.toThrow(
        /already executing/
      );
      // The same 409 contract the editor's start refuses with.
      await expect(svc.authorRepoTopicLinksGuarded({ repo_id: 'r1' }, { actor: 'editor' })).rejects.toMatchObject({
        code: 'RUN_IN_FLIGHT',
        status: 409
      });
      await first;
    });

    it("the IMPORT path takes the lease under THIS instance — the guard is the same one the editor's start uses", async () => {
      const leaseWrites = [];
      db.getConnection.mockResolvedValue({
        query: queryMock((q, bind) => {
          if (String(q).includes('okf_concepts_meta')) return { all: async () => rows };
          if (String(q).includes('RETURN { topic_links:')) return { all: async () => [runState] };
          if (String(q).includes('UPDATE doc WITH { topic_links_heartbeat')) {
            leaseWrites.push(bind);
            return { all: async () => [{}] };
          }
          if (bind && bind.patch) written.push({ ...bind.patch });
          return { all: async () => [] };
        })
      });
      await svc.authorRepoTopicLinksGuarded({ repo_id: 'r1' }, { actor: 'importer' });
      expect(leaseWrites.length).toBeGreaterThan(0);
      for (const bind of leaseWrites) {
        expect(bind.instance).toBe(svc.INSTANCE_ID);
        if (bind.hb) expect(bind.hb.instance).toBe(svc.INSTANCE_ID);
      }
    });

    it('a run that dies writes the completion row — the outcome is not lost', async () => {
      // The start row is written before the run does any work, so a run that
      // died left a start with no outcome — and the tally the row exists to
      // carry was lost exactly for the runs that needed it.
      const audit = require('../services/audit-service');
      audit.writeAudit.mockClear();
      db.getConnection.mockResolvedValue({
        query: queryMock((q, bind) => {
          if (String(q).includes('okf_concepts_meta')) throw new Error('arango down');
          if (String(q).includes('RETURN { topic_links:')) return { all: async () => [runState] };
          if (bind && bind.patch) written.push({ ...bind.patch });
          return { all: async () => [] };
        })
      });
      await svc.startTopicLinkRun({ repo_id: 'r1' });
      for (let i = 0; i < 40 && !written.some((w) => w.status === 'failed'); i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      await new Promise((r) => setTimeout(r, 40));
      const row = audit.writeAudit.mock.calls.find((c) => c[0].action === 'repo.topic_links.complete');
      expect(row).toBeTruthy();
      expect(row[0].details.error).toContain('arango down');
    });

    it('the completion row names the run it belongs to — a repository can carry several', async () => {
      const audit = require('../services/audit-service');
      audit.writeAudit.mockClear();
      const run = await svc.startTopicLinkRun({ repo_id: 'r1' });
      for (let i = 0; i < 40 && !written.some((w) => w.status === 'done'); i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      await new Promise((r) => setTimeout(r, 40));
      const row = audit.writeAudit.mock.calls.find((c) => c[0].action === 'repo.topic_links.complete');
      expect(row).toBeTruthy();
      expect(row[0].details.run_started_at).toBe(run.started_at);
    });

    it('the IMPORT path writes its completion row on the failure path too — its outcome left no trace otherwise', async () => {
      const audit = require('../services/audit-service');
      audit.writeAudit.mockClear();
      db.getConnection.mockResolvedValue({
        query: queryMock((q, bind) => {
          if (String(q).includes('okf_concepts_meta')) throw new Error('arango down');
          if (String(q).includes('RETURN { topic_links:')) return { all: async () => [runState] };
          if (bind && bind.patch) written.push({ ...bind.patch });
          return { all: async () => [] };
        })
      });
      await expect(svc.authorRepoTopicLinksGuarded({ repo_id: 'r1' }, { actor: 'importer' })).rejects.toThrow(
        /arango down/
      );
      const row = audit.writeAudit.mock.calls.find((c) => c[0].action === 'repo.topic_links.complete');
      expect(row).toBeTruthy();
      expect(row[0].details.error).toContain('arango down');
      // …and the row says WHY, not just that it failed.
      expect(row[0].details.code).toBe('TOPIC_LINK_RUN_FAILED');
    });

    it("a pass is refused when the lease cannot be taken — the editor's start AND the import's pass", async () => {
      // The read path refuses a live foreign lease before the run starts. If
      // the lease is taken between that read and the take, the TAKE itself
      // must refuse — otherwise the pass starts on top of the other
      // instance's run. Both entry points go through the same take.
      db.getConnection.mockResolvedValue({
        query: queryMock((q, bind) => {
          if (String(q).includes('okf_concepts_meta')) return { all: async () => rows };
          if (String(q).includes('RETURN { topic_links:')) return { all: async () => [runState] };
          if (String(q).includes('UPDATE doc WITH { topic_links_heartbeat')) {
            // The lease is held, live, by another instance: the take matches
            // no row.
            return { all: async () => [], leaseRows: [] };
          }
          if (bind && bind.patch) written.push({ ...bind.patch });
          return { all: async () => [] };
        })
      });
      await expect(svc.startTopicLinkRun({ repo_id: 'r1' })).rejects.toThrow(/already executing/);
      await expect(svc.authorRepoTopicLinksGuarded({ repo_id: 'r1' }, { actor: 'importer' })).rejects.toThrow(
        /already executing/
      );
    });

    it('a running pass whose lease was TAKEN OVER is fenced — the refresh detects the takeover', async () => {
      // The refresh is how a takeover is DETECTED: the lease is no longer
      // ours, so another instance owns the run now. The pass must stop — the
      // fence is checked before every batch write, and the takeover ends the
      // pass instead of being carried on.
      jest.useFakeTimers();
      let releaseLlm;
      const gate = new Promise((resolve) => {
        releaseLlm = resolve;
      });
      http.post.mockImplementation(async () => {
        await gate;
        return answered([{ from: 'D1', to: 'P1', type: 'is_a', label: 'x' }]);
      });
      db.getConnection.mockResolvedValue({
        query: queryMock((q, bind) => {
          if (String(q).includes('okf_concepts_meta')) return { all: async () => rows };
          if (String(q).includes('RETURN { topic_links:')) return { all: async () => [runState] };
          if (
            String(q).includes('doc.topic_links_heartbeat != null && doc.topic_links_heartbeat.instance == @instance')
          ) {
            // The refresh finds NO lease of ours — it was taken over.
            return { all: async () => [], leaseRows: [] };
          }
          if (bind && bind.patch) written.push({ ...bind.patch });
          return { all: async () => [] };
        })
      });
      await svc.startTopicLinkRun({ repo_id: 'r1' });
      // The runner starts detached, so its lease timer is created a tick or
      // two after the start returned. Let it exist, then fire the refresh.
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      jest.advanceTimersByTime(11000);
      // Let the refresh's promise chain settle: the takeover is detected in
      // a microtask, not in the timer callback itself.
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
      // The next beat finds the pass fenced and skips it — a fenced pass
      // does not keep asking the store whether it still owns the lease.
      jest.advanceTimersByTime(11000);
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
      releaseLlm();
      jest.useRealTimers();
      for (let i = 0; i < 40 && !written.some((w) => w.status === 'failed'); i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const failed = written.find((w) => w.status === 'failed');
      expect(failed).toBeTruthy();
      expect(failed.error).toMatch(/lease was taken over/);
      // …and nothing was written over the new holder's run.
      expect(conceptMeta.patchConceptFields).not.toHaveBeenCalled();
    });

    it("the run's best-effort writes never fail the run — a flaky store does not leave a run hanging", async () => {
      // Two writes are best-effort: the progress state and the completion
      // audit row. Each failure is logged, never fatal. A run that lost them
      // must still END — otherwise a flaky store turns into a run that never
      // finishes and a lease nobody releases.
      const audit = require('../services/audit-service');
      audit.writeAudit.mockClear();
      audit.writeAudit.mockRejectedValue(new Error('audit down'));
      let patches = 0;
      db.getConnection.mockResolvedValue({
        query: queryMock((q, bind) => {
          if (String(q).includes('okf_concepts_meta')) return { all: async () => rows };
          if (String(q).includes('RETURN { topic_links:')) return { all: async () => [runState] };
          if (bind && bind.patch) {
            patches += 1;
            // The FIRST write is the run's start state — it lands. The
            // progress and terminal writes fail: the store is flaky.
            if (patches > 1) throw new Error('state write down');
            written.push({ ...bind.patch });
          }
          return { all: async () => [] };
        })
      });
      await svc.startTopicLinkRun({ repo_id: 'r1' });
      for (let i = 0; i < 40 && !audit.writeAudit.mock.calls.length; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      // The run reached its completion step — the failing writes did not stop
      // it, and the row it tried to write carries the run's real outcome.
      const call = audit.writeAudit.mock.calls.find((c) => c[0].action === 'repo.topic_links.complete');
      expect(call).toBeTruthy();
      expect(call[0].details.written).toBeGreaterThan(0);
    });

    it("the IMPORT path's lease release is best-effort — a failing release does not fail the pass", async () => {
      db.getConnection.mockResolvedValue({
        query: queryMock((q, bind) => {
          if (String(q).includes('okf_concepts_meta')) return { all: async () => rows };
          if (String(q).includes('RETURN { topic_links:')) return { all: async () => [runState] };
          if (
            String(q).includes('doc.topic_links_heartbeat != null && doc.topic_links_heartbeat.instance == @instance')
          ) {
            throw new Error('lease write down');
          }
          if (bind && bind.patch) written.push({ ...bind.patch });
          return { all: async () => [] };
        })
      });
      const res = await svc.authorRepoTopicLinksGuarded({ repo_id: 'r1' }, { actor: 'importer' });
      // The pass produced its result — the failing release did not swallow it.
      expect(res.written).toBeGreaterThan(0);
    });
  });

  describe('the completion audit row', () => {
    it('carries the fail-soft tally — a run that skipped batches is not a clean success', async () => {
      const audit = require('../services/audit-service');
      audit.writeAudit.mockClear();
      await svc.startTopicLinkRun({ repo_id: 'r1' }, { actor: 'steward-1', actorName: 'Steward' });
      for (let i = 0; i < 20 && !written.some((w) => w.status === 'done'); i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      await new Promise((r) => setTimeout(r, 40));
      const row = audit.writeAudit.mock.calls.find((c) => c[0].action === 'repo.topic_links.complete');
      expect(row).toBeTruthy();
      expect(row[0].details).toMatchObject({ batches_failed: 0, concepts_unlinked: 0 });
      expect(row[0].actor).toBe('steward-1');
      expect(row[0].actor_name).toBe('Steward');
    });

    it("the IMPORT path's row names the pass it belongs to — it had no run identity", async () => {
      // The import runs no run state of its own, so its row carried
      // `run_started_at: null` — and a reader could not tell an import's row
      // from a run's. The import's start IS knowable: it is the moment the
      // guarded pass was entered.
      const audit = require('../services/audit-service');
      audit.writeAudit.mockClear();
      await svc.authorRepoTopicLinksGuarded({ repo_id: 'r1' }, { actor: 'importer' });
      const row = audit.writeAudit.mock.calls.find((c) => c[0].action === 'repo.topic_links.complete');
      expect(row).toBeTruthy();
      expect(row[0].details.run_started_at).toBeTruthy();
      expect(Number.isNaN(Date.parse(row[0].details.run_started_at))).toBe(false);
    });
  });

  // The CLEANUP round (2026-11-29) — the shared primitives, the honest
  // counters, and the lease knobs that could express an incoherent state.
  describe('the cleanup round — the shared primitives and the honest counters', () => {
    it('the resumed run says how many batches it ASKED — the spared ones are not work', async () => {
      // Two batches of four concepts. One of them is already done — its
      // CONTENT address matches the cursor's — so the resumed run asks one
      // batch. The counter used to report the whole corpus as "asked", which
      // made a resumed pass indistinguishable from a full one.
      process.env.OKF_TOPIC_LINK_BATCH = '4';
      jest.resetModules();
      svc = require('../services/topic-link-authoring-service');
      db = require('../shared-lib/db-connection-service');
      http = require('axios');
      conceptMeta = require('../services/concept-meta-service');
      const batches = svc.buildBatches(rows, 4);
      expect(batches.length).toBe(2);
      runState = {
        topic_links: {
          status: 'running',
          started_at: '2026-11-26T00:00:00.000Z',
          cursor: { batches: [[0, svc.batchKey(batches[0])]] }
        },
        heartbeat: null
      };
      db.getConnection.mockResolvedValue({
        query: queryMock((q, bind) => {
          if (String(q).includes('okf_concepts_meta')) return { all: async () => rows };
          if (String(q).includes('RETURN { topic_links:')) return { all: async () => [runState] };
          if (bind && bind.patch) written.push({ ...bind.patch });
          return { all: async () => [] };
        })
      });
      conceptMeta.getConceptMeta.mockResolvedValue({ frontmatter: { links: [] } });
      conceptMeta.patchConceptFields.mockResolvedValue({ ok: true });
      http.post.mockResolvedValue(answered([{ from: 'D1', to: 'P1', type: 'is_a', label: 'x' }]));

      await svc.startTopicLinkRun({ repo_id: 'r1' });
      for (let i = 0; i < 40 && !written.some((w) => w.status === 'done'); i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      await new Promise((r) => setTimeout(r, 40));
      const last = written[written.length - 1];
      expect(last.batches_skipped).toBe(1);
      // ONE batch asked, not two — and the assistant was called once.
      expect(last.batches_asked).toBe(1);
      expect(http.post).toHaveBeenCalledTimes(1);
      delete process.env.OKF_TOPIC_LINK_BATCH;
    });

    it('the lease window cannot be configured shorter than the renewal interval', async () => {
      // The two knobs encode ONE invariant: the lease must outlive the
      // renewal interval, or it expires BETWEEN two refreshes and the
      // cross-process protection silently becomes a no-op. Configured
      // incoherently (a 5 s window, a 10 s beat), the floor keeps the lease
      // alive long enough to still refuse a foreign holder — the guard must
      // not be settable to nothing.
      process.env.OKF_TOPIC_LINK_HEARTBEAT_MS = '10000';
      process.env.OKF_TOPIC_LINK_HEARTBEAT_FRESH_MS = '5000';
      jest.resetModules();
      svc = require('../services/topic-link-authoring-service');
      db = require('../shared-lib/db-connection-service');
      // A lease written 7 s ago: older than the CONFIGURED window (5 s), so a
      // naive reading calls it dead — but younger than two beats, so the
      // floor calls it ALIVE, and a foreign live holder is refused.
      runState = {
        topic_links: { status: 'running', cursor: { batches: [] } },
        heartbeat: { at: new Date(Date.now() - 7000).toISOString(), instance: 'another-instance' }
      };
      db.getConnection.mockResolvedValue({
        query: queryMock((q, bind) => {
          if (String(q).includes('okf_concepts_meta')) return { all: async () => rows };
          if (String(q).includes('RETURN { topic_links:')) return { all: async () => [runState] };
          if (String(q).includes('RETURN { heartbeat:')) {
            return { all: async () => [{ heartbeat: runState.heartbeat }] };
          }
          if (bind && bind.patch) written.push({ ...bind.patch });
          return { all: async () => [] };
        })
      });
      await expect(svc.startTopicLinkRun({ repo_id: 'r1' })).rejects.toThrow(/already executing/);
      delete process.env.OKF_TOPIC_LINK_HEARTBEAT_MS;
      delete process.env.OKF_TOPIC_LINK_HEARTBEAT_FRESH_MS;
    });
  });
});
