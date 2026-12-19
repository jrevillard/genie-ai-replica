'use strict';

// The non-streaming JSON path's I/O matrix as executable
// checks. AGENT_ENABLED=1 is set BEFORE any module loads (the routing helper
// reads it once at module load), so every test here exercises the AGENTIC
// branch of POST /api/queries through the REAL endpoint: the route wiring,
// the REAL createQuery agentic branch, the REAL seam consumer
// (runAgentJsonTurn) and the ONE persist/analytics tail — with the query
// service's DB collections injected as mocks and axios (the /v1/runs leg)
// scripted per test. The legacy suite (query-routes.test.js, flag off) pins
// the byte-identical legacy path; the streaming suite
// (agent-frame-writer.test.js) pins the other entry of the same contract.

require('../setup-env');
const { EXECUTION_VERSIONS } = require('../fixtures/agent-run-attribution');

process.env.AGENT_ENABLED = '1';
delete process.env.AGENT_SERVICE_URL;
delete process.env.STREAMING_TRANSLATION_ENABLED;

const { Readable } = require('stream');
const translationService = require('../../src/host/chat/translation-service');
const { createWholeAnswerTranslator } = require('../../services/translation/agentic-translation-leg');

// Mock shared-lib — virtual because it only exists after Docker packaging
jest.mock('../../shared-lib', () => require('../mocks/shared-lib'), { virtual: true });
jest.mock('../../shared-lib/validation-utils', () => require('../mocks/shared-lib'), { virtual: true });

jest.mock('../../src/adapters/keycloak/token-verifier', () => ({
  verifyToken: jest.fn(),
  checkUserStatusInKeycloak: jest.fn()
}));

jest.mock('../../src/host/identity/user-provisioning-service', () => ({
  provisionUser: jest.fn(),
  initialize: jest.fn(),
  markUserAsDeleted: jest.fn()
}));

// The query service is REAL here — the subject of this suite is the
// createQuery agentic branch. Only its DB touchpoints are injected as mocks
// (collections + analytics) and the network-touching posture resolution is
// spied per test.
jest.mock('axios', () => ({ post: jest.fn(), get: jest.fn() }));

// Mock ALL other services loaded by index.js (even unused ones)
jest.mock('../../src/host/admin/admin-dashboard-service', () => ({
  getSystemHealth: jest.fn(),
  getDatabaseStats: jest.fn(),
  getLogs: jest.fn(),
  getUserStats: jest.fn(),
  searchLogs: jest.fn(),
  debugYesterdayLogs: jest.fn(),
  backupDatabase: jest.fn(),
  optimizeDatabase: jest.fn(),
  searchUsers: jest.fn(),
  runDiagnostics: jest.fn()
}));
jest.mock('../../src/host/identity/user-profile-service', () => ({}));
jest.mock('../../src/host/admin/analytics-service', () => ({}));
jest.mock('../../src/host/chat/history/chat-history-service', () => ({}));
jest.mock('../../src/host/catalog/service-category-service', () => ({}));
jest.mock('../../src/host/admin/database-operations-service', () => ({}));
jest.mock('../../src/host/weather/weather-service', () => ({}));
jest.mock('../../src/host/chat/translation-service', () => ({
  translate: jest.fn(),
  translateMarkdown: jest.fn(),
  init: jest.fn(),
  createMarkdownTranslator: jest.fn(),
  resolveLanguagePair: jest.fn()
}));
// The agentic translation leg — the JSON consumer's bound whole-answer
// translator (the leg wired in place of the request-resolved one).
// The leg's own suite pins the leg's internals (including its fail-soft
// never-raises delivery); this suite pins the consumer's contract:
// construction args, outcome plumbing, V05 status persistence.
jest.mock('../../services/translation/agentic-translation-leg', () => ({
  createWholeAnswerTranslator: jest.fn()
}));
jest.mock('../../src/host/identity/session-service', () => ({
  getUserSessions: jest.fn(),
  endSession: jest.fn(),
  createSession: jest.fn()
}));
jest.mock('../../src/host/admin/logs-service', () => ({
  getLogsSummary: jest.fn()
}));
jest.mock('../../src/host/admin/security-scan-service', () => ({
  getLastScanDetails: jest.fn(),
  runSecurityScan: jest.fn()
}));

jest.mock(
  'swagger-jsdoc',
  () => () => ({
    openapi: '3.0.0',
    info: {},
    components: {},
    security: []
  }),
  { virtual: true }
);
jest.mock(
  'swagger-ui-express',
  () => ({
    serve: [],
    setup: () => (req, res, next) => next()
  }),
  { virtual: true }
);

jest.mock('../../src/host/http/middleware/keycloak-auth-middleware', () => ({
  keycloakAuthMiddleware: {
    authenticate: jest.fn((req, res, next) => {
      req.user = { iss_sub: 'http://localhost:8080/realms/genie#user-123', _key: 'user-123' };
      next();
    }),
    requireAdmin: jest.fn((req, res, next) => next())
  }
}));

const originalExit = process.exit;
beforeAll(() => {
  process.exit = jest.fn();
});
afterAll(() => {
  process.exit = originalExit;
  delete process.env.AGENT_ENABLED;
});

const { createApp } = require('../../src/host/main');
const request = require('supertest');
const { createValidToken } = require('../fixtures/tokens');

const queryService = require('../../src/host/chat/query-service');
const axios = require('axios');
const { keycloakAuthMiddleware } = require('../../src/host/http/middleware/keycloak-auth-middleware');
const { _internals, agentHttpAgent, agentHttpsAgent } = require('../../services/agent-run-contract');
const { applyAbstentionOverlay } = require('../../services/agent-json-result');

const validToken = createValidToken();

let app;
beforeAll(() => {
  app = createApp({ services: { queryService } });
});

// ── fixtures (the shared seam fixtures live in __tests__/fixtures/) ─────────

const {
  USAGE_RECORD,
  GROUNDED_VERDICT,
  INSUFFICIENCY_VERDICT,
  INSUFFICIENCY_RESPONSE,
  PAUSE_REQUESTED,
  legacyPosture,
  envelope,
  seamStream,
  dataStream
} = require('../fixtures/agent-seam');

// The JSON suite's own run script: plain text → verdict → terminal, no tool
// call (frame-order pinning is the frame-writer suite's answeredRunStream).
function answeredRunStream({ verdict = GROUNDED_VERDICT, answer = 'Hello world.' } = {}) {
  return seamStream([
    envelope('run_started', { question: 'What is the tax rate?' }, { seq: 0 }),
    envelope('text_message_started', { role: 'assistant' }, { seq: 1 }),
    envelope('text_message_content', { text: answer }, { seq: 2 }),
    envelope('text_message_finished', {}, { seq: 3 }),
    envelope('verdict', verdict, { seq: 4 }),
    envelope('run_finished', { outcome: 'answered' }, { seq: 5 }),
    { usage_record: USAGE_RECORD }
  ]);
}

// ── the service under test: the real singleton with mock DB touchpoints ────

let collections;

// The attribution writes go through the server-side AQL merge (the real
// arangojs aql template binds the patch as the query's second bind
// var); the wholesale tail update stays on the collection mock.
const attributionPatch = (callIndex = 0) => {
  const arg = queryService.db.query.mock.calls[callIndex][0];
  expect(arg.query).toContain('MERGE(doc.metadata.agent_run || {}');
  expect(arg.bindVars.value0).toBe('q1');
  return arg.bindVars.value1;
};
// The RELAY patch (ADR-017 D5, #2409): merges at the metadata ROOT — the
// agent_run block is never merged into by a relay write.
const relayPatch = (callIndex = 0) => {
  const arg = queryService.db.query.mock.calls[callIndex][0];
  expect(arg.query).toContain('MERGE(doc.metadata || {}');
  expect(arg.query).not.toContain('agent_run');
  expect(arg.bindVars.value0).toBe('q1');
  expect(arg.bindVars.value1).toEqual({
    relay_outcome: expect.any(String),
    relay_finished_at: expect.any(String)
  });
  return arg.bindVars.value1;
};
// EVERY relay write this run made. The one-shot latch keeps the FIRST
// fact, so a second write would be a second row here — the count is the
// pin (reading one patch cannot see a later overwrite).
const relayWrites = () =>
  queryService.db.query.mock.calls
    .map((call) => call[0])
    .filter((arg) => arg.query.includes('MERGE(doc.metadata || {}') && !arg.query.includes('agent_run'));
let analytics;

beforeEach(() => {
  jest.clearAllMocks();
  jest.restoreAllMocks();
  keycloakAuthMiddleware.authenticate.mockImplementation((req, res, next) => {
    req.user = { iss_sub: 'http://localhost:8080/realms/genie#user-123', _key: 'user-123' };
    next();
  });
  analytics = { recordQuery: jest.fn().mockResolvedValue(undefined) };
  collections = {
    save: jest.fn().mockResolvedValue({ _key: 'q1' }),
    update: jest.fn().mockResolvedValue({}),
    document: jest.fn().mockResolvedValue({ _key: 'q1', userId: 'user-123', sessionId: 's1', text: 'q' })
  };
  queryService.db = { query: jest.fn() };
  // The query-store port is the persistence surface the service reads and
  // writes through; the collection double is its document CRUD.
  queryService.queryStore = {
    saveQuery: collections.save,
    updateQuery: collections.update,
    findQuery: collections.document
  };
  queryService.serviceCategories = {};
  queryService.serviceCategoryTranslations = {};
  queryService.serviceTranslations = {};
  queryService.services = {};
  queryService.initialized = true;
  queryService.setAnalyticsService(analytics);
  jest.spyOn(queryService, 'resolveFanoutPosture').mockResolvedValue(legacyPosture());
  translationService.init.mockResolvedValue(undefined);
  translationService.createMarkdownTranslator.mockImplementation((sourceLang, targetLang) => ({
    translate: jest.fn((content) => translationService.translateMarkdown(content, sourceLang, targetLang))
  }));
});

function authPost(body) {
  return request(app).post('/api/queries').set('Authorization', `Bearer ${validToken}`).send(body);
}

function postQuery(extra = {}) {
  return authPost({
    sessionId: 's1',
    messages: [{ role: 'user', content: 'What is the tax rate?' }],
    ...extra
  });
}

// ── the I/O matrix ──────────────────────────────────────────────────────────

describe('POST /api/queries — the agentic success contract', () => {
  it("answers 201 with the streaming path's field shapes and completes the doc through the ONE tail", async () => {
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });

    const response = await postQuery();

    expect(response.status).toBe(201);
    // The legacy top-level shape {queryId, response, metadata, responseTime}
    // — toEqual pins the exact key set, so the only additive key ever
    // allowed beside them is translationFailed (asserted by its own test).
    // The agent_run block gains started_at/outcome/finished_at
    // (the completed run-start + outcome write); execution_versions is
    // ABSENT here — this fixture's run_started payload carries none (an
    // older agent service; the block degrades to run_id + started_at).
    expect(response.body).toEqual({
      queryId: 'q1',
      response: 'Hello world.',
      metadata: {
        // The service's source_documents rows forwarded verbatim — this
        // fixture names only raw citations, so the sources are empty (the
        // BFF is a forwarder, no mapping lives there).
        source_documents: [],
        // The synthetic confidence score retires on a verdict-carrying turn
        // (#2363 — the tri-state verdict replaced it): null is "never
        // reported", never a fabricated 0 % the UI renders and analytics
        // aggregates.
        confidence_score: null,
        is_grounded: true,
        retrieval_confidence_score: null,
        // Verdict-bearing answered run: false = answered, chose not to
        // abstain (V05 §3) — null stays the "no verdict" meaning.
        abstained: false,
        abstention_reason: null,
        // The scope the run applied: this run narrowed on no label, so the
        // doc reads "ran unfiltered" (the empty list the noagent lane
        // records) — not the base's "not recorded" null.
        filter_labels: [],
        grounding_status: 'grounded',
        // The mechanical insufficiency decision rides additively (#2363):
        // the dedicated no-evidence caption keys on it beside
        // grounding_status, live and restored alike.
        insufficient_evidence: { required: false, reasons: [] },
        agent_run: {
          // No finished_at: the terminal-arrival timestamp is a relay
          // fact (ADR-017 D5) and lives beside relay_outcome at the root.
          run_id: 'run-abc',
          started_at: expect.any(String),
          usage_record: USAGE_RECORD,
          outcome: 'answered'
        }
      },
      responseTime: expect.any(Number)
    });

    // The agent leg carried the derived deadline, the question, the scope
    // REQUEST (the REAL buildAgentCallerContext over the legacy posture —
    // the legacy corpus is what it asks for) and the bearer.
    expect(axios.post).toHaveBeenCalledTimes(1);
    const [url, body, options] = axios.post.mock.calls[0];
    expect(url).toBe('http://agent-service:8010/v1/runs');
    expect(body.deadline_ms).toBe(
      _internals.DEFAULT_UPSTREAM_TIMEOUT_MS - _internals.TRANSLATION_RESERVE_MS - _internals.FINALIZATION_MARGIN_MS
    );
    expect(body.question).toBe('What is the tax rate?');
    // The context carries a REQUEST and no identity (#2502): no identity
    // rides the body — toEqual pins the exact shape, so a user_id key here
    // would fail this expectation.
    expect(body.context).toEqual({
      requested_graph_names: ['GRAPH'],
      requested_repos: [],
      requested_labels: []
    });
    expect(body.bearer).toBe(`Bearer ${validToken}`);
    // The non-streaming twin carries the SAME turns field: this fixture's
    // history is the question alone, so the assembled turns are empty (the
    // exclusion rule removed the question itself).
    expect(body.turns).toEqual([]);
    expect(options.responseType).toBe('stream');
    expect(options.signal).toBeInstanceOf(AbortSignal);

    // The ONE tail: the same queryId completes the doc with the assembled
    // metadata (the agent_run block rides in, completing the start write)
    // and analytics records it.
    expect(collections.update).toHaveBeenCalledWith(
      'q1',
      expect.objectContaining({
        response: 'Hello world.',
        isAnswered: true,
        metadata: expect.objectContaining({
          grounding_status: 'grounded',
          is_grounded: true,
          agent_run: expect.objectContaining({
            run_id: 'run-abc',
            outcome: 'answered',
            usage_record: USAGE_RECORD
          })
        })
      })
    );
    // An agentic answer cannot name routed graphs (the citation envelope
    // carries no graph_name by contract): the sticky set is left UNTOUCHED —
    // no `okfRoutedGraphs` key on the payload, never a false reset. (The
    // LAST update is the tail; the first is the run-start attribution
    // write.)
    const tailCall = collections.update.mock.calls[collections.update.mock.calls.length - 1];
    expect(tailCall[1]).not.toHaveProperty('okfRoutedGraphs');
    expect(analytics.recordQuery).toHaveBeenCalledTimes(1);
  });

  it('resolves the fanout posture with the query doc identity (the sticky lookup binds a real userId)', async () => {
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });

    await postQuery();

    // #2874: the posture resolution carries the persisted userId (the
    // caller's iss_sub, the identity the queries doc carries) like the
    // carrier path does — a null binding can never match a persisted query
    // document, and the sticky leg would always report an empty set.
    expect(queryService.resolveFanoutPosture).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        queryId: 'q1',
        sessionId: 's1',
        userId: 'http://localhost:8080/realms/genie#user-123'
      })
    );
  });

  it('mints the doc BEFORE the run (queryId continuity)', async () => {
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });

    await postQuery();

    // The doc was minted first; the id that completes it is the minted one —
    // both attribution writes included (the run-start write and
    // the tail).
    expect(collections.save).toHaveBeenCalledTimes(1);
    expect(collections.update).toHaveBeenCalledWith('q1', expect.anything());
  });

  it('the non-streaming run body carries the assembled conversation turns', async () => {
    // The twin pin of the frame-writer's body pin: prior turns ride, the
    // current question does not.
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });
    const history = [
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'first answer' },
      { role: 'user', content: 'What is the tax rate?' }
    ];
    await postQuery({ messages: history });
    expect(axios.post).toHaveBeenCalledWith(
      expect.stringContaining('/v1/runs'),
      expect.objectContaining({
        turns: [
          { role: 'user', content: 'first question' },
          { role: 'assistant', content: 'first answer' }
        ]
      }),
      expect.anything()
    );
  });

  it('the run request carries the language: the requested locale, null when none asked', async () => {
    // The preparation module's named-locale hint (beats detection): a
    // translated request names its locale, an English request carries null —
    // the agent always ANSWERS English either way.
    axios.post.mockImplementation(() => Promise.resolve({ status: 200, headers: {}, data: answeredRunStream() }));

    await postQuery({ context: { language: 'FR' } });
    expect(axios.post.mock.calls[0][1].language).toBe('fr');

    await postQuery();
    expect(axios.post.mock.calls[1][1].language).toBeNull();
  });

  it('every turn dials the SAME shared keepAlive agent pair (no per-request allocation)', async () => {
    axios.post.mockImplementation(() => Promise.resolve({ status: 200, headers: {}, data: answeredRunStream() }));

    await postQuery();
    await postQuery();

    const [firstOpts, secondOpts] = axios.post.mock.calls.map((call) => call[2]);
    expect(firstOpts.httpAgent).toBe(secondOpts.httpAgent);
    expect(firstOpts.httpsAgent).toBe(secondOpts.httpsAgent);
    // The instances ARE the contract module's shared pair — both consumers
    // (streaming + JSON) require the same exports, so keepAlive pools in
    // agents nothing ever destroys cannot pile up.
    expect(firstOpts.httpAgent).toBe(agentHttpAgent);
    expect(firstOpts.httpsAgent).toBe(agentHttpsAgent);
  });

  it('a stream ending with a bare SSE comment line completes without a parse error', async () => {
    // The comment sits in the buffer without its newline — the remainder
    // flush drops it (not a `data: ` line) instead of feeding the parser.
    const mockStream = new Readable({ read() {} });
    mockStream.push(`data: ${JSON.stringify(envelope('text_message_content', { text: 'an answer' }, { seq: 0 }))}\n\n`);
    mockStream.push(': keepalive');
    mockStream.push(null);
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const response = await postQuery();
    const { logger } = require('../mocks/shared-lib');

    expect(response.status).toBe(201);
    expect(response.body.response).toBe('an answer');
    expect(logger.warn).not.toHaveBeenCalledWith('AgentJsonResult.seam_parse_error', expect.anything());
  });

  it('a test-mode deployment stays deterministic whatever the flag says (mock outranks the agent)', async () => {
    process.env.CONTEXT_OPTION = 'test-mode';
    try {
      const response = await postQuery();

      // The mock branch served: no agent leg, no /v1/runs call.
      expect(axios.post).not.toHaveBeenCalled();
      expect(response.status).toBe(201);
      expect(response.body.response).toContain('mock response');
      expect(collections.update).toHaveBeenCalledWith('q1', expect.objectContaining({ isAnswered: true }));
    } finally {
      delete process.env.CONTEXT_OPTION;
    }
  });

  it('flushes the trailing unterminated seam line before the terminal (the frame-writer remainder idiom)', async () => {
    // The last frame arrives without its closing newline: a usage_record lost
    // to the buffer split would be silent — the remainder goes through the
    // parser at settle, like the streaming terminal does at 'end'.
    const mockStream = new Readable({ read() {} });
    mockStream.push(`data: ${JSON.stringify(envelope('text_message_content', { text: 'an answer' }, { seq: 0 }))}\n\n`);
    mockStream.push(`data: ${JSON.stringify(envelope('run_finished', { outcome: 'answered' }, { seq: 1 }))}\n\n`);
    mockStream.push(`data: ${JSON.stringify({ usage_record: USAGE_RECORD })}`); // NO trailing \n\n
    mockStream.push(null);
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const response = await postQuery();

    expect(response.status).toBe(201);
    expect(response.body.metadata.agent_run.usage_record).toEqual(USAGE_RECORD);
  });

  it('an event-less stream answers the error contract, never an answered-empty turn', async () => {
    // The agent service crashed after the 200 headers (or a proxy answered
    // 200 with an empty body): not one byte of seam content arrived. The
    // legacy lane's contract applies (#2570's pinned wording, the streaming
    // sibling's boundary test): the turn fails honestly and the doc stays
    // unanswered — a terminal here would persist an ANSWERED turn whose
    // answer is the empty string (#2732).
    axios.post.mockImplementation(() => {
      const emptyStream = new Readable({ read() {} });
      emptyStream.push(null);
      return Promise.resolve({ status: 200, headers: {}, data: emptyStream });
    });

    const response = await postQuery();

    expect(response.status).toBe(504);
    expect(response.body).toEqual({
      error: 'AGENT_SERVICE_UNAVAILABLE',
      message: 'the upstream stream ended without an answer'
    });
    // An empty answer is nothing to finalize: the doc keeps its minted
    // state plus the honest RELAY outcome patch (the BFF's own
    // classification at the metadata root, ADR-017 D5).
    expect(collections.update).not.toHaveBeenCalled();
    expect(analytics.recordQuery).not.toHaveBeenCalled();
    // The LAST relay write is this branch's: an earlier error-path write
    // records the same value, so the first call cannot discriminate it.
    expect(relayPatch(queryService.db.query.mock.calls.length - 1).relay_outcome).toBe('interrupted');
  });

  it('a silent stream that dies on a transport error answers the no-answer contract, not the raw transport text', async () => {
    // The upstream died before a single byte of seam content arrived. The
    // client gets the SAME sentence the clean-end and close endings give
    // it — the shared no-answer wording — and never the transport's own
    // diagnostics ('socket hang up' is our upstream's failure mode, not the
    // caller's business). The raw text stays in the log for the operator.
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const responsePromise = postQuery();
    responsePromise.catch(() => {});
    for (let i = 0; i < 200 && mockStream.listenerCount('data') === 0; i++) {
      await new Promise(setImmediate);
    }
    expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
    mockStream.emit('error', new Error('socket hang up'));

    const response = await responsePromise;

    // A transport death is the upstream's failure: 502, never the 504 a
    // retry policy reads as a timeout of the caller's own making.
    expect(response.status).toBe(502);
    expect(response.body).toEqual({
      error: 'AGENT_SERVICE_UNAVAILABLE',
      message: 'the upstream stream ended without an answer'
    });
    expect(collections.update).not.toHaveBeenCalled();
    // The upstream died before any metadata: the honest RELAY outcome is
    // `interrupted` (the BFF's own classification, ADR-017 D5).
    expect(relayPatch(queryService.db.query.mock.calls.length - 1).relay_outcome).toBe('interrupted');
    // The raw transport text never reaches the client — the log keeps it.
    const { logger } = require('../mocks/shared-lib');
    expect(logger.error).toHaveBeenCalledWith(
      'AgentJsonResult.agent_stream_error',
      expect.objectContaining({ error: 'socket hang up' })
    );
  });

  it("a silent stream the wall-clock aborts answers the no-answer contract, and the outcome stays the deadline's", async () => {
    // The deadline fired on a stream that never spoke: the client gets the
    // shared no-answer sentence (same as every other silent ending), while
    // the RELAY outcome keeps the honest fact — the deadline fired FIRST, so
    // the one-shot latch keeps its `timed_out` and the teardown's
    // `interrupted` never overwrites it. The message and the outcome are
    // different fields for different audiences: the client is told there was
    // no answer, the operator is told the run timed out.
    process.env.AGENT_UPSTREAM_TIMEOUT_MS = '40000';
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    try {
      const mockStream = new Readable({ read() {} });
      let capturedSignal = null;
      axios.post.mockImplementation((_url, _body, opts) => {
        capturedSignal = opts.signal;
        return Promise.resolve({ status: 200, headers: {}, data: mockStream });
      });

      const responsePromise = postQuery();
      responsePromise.catch(() => {});
      for (let i = 0; i < 200 && mockStream.listenerCount('data') === 0; i++) {
        await new Promise(setImmediate);
      }
      expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
      // NO seam content at all — the stream never spoke.
      jest.advanceTimersByTime(40000);
      expect(capturedSignal.aborted).toBe(true);
      mockStream.emit('close'); // the destroyed socket reports 'close' alone

      const response = await responsePromise;

      expect(response.status).toBe(504);
      expect(response.body).toEqual({
        error: 'AGENT_SERVICE_UNAVAILABLE',
        message: 'the upstream stream ended without an answer'
      });
      expect(collections.update).not.toHaveBeenCalled();
      // The deadline fired before the teardown: the latch keeps ITS fact —
      // and keeps it the ONLY relay write (a second write would overwrite
      // the timeout with the teardown's 'interrupted').
      expect(relayWrites()).toHaveLength(1);
      expect(relayWrites()[0].bindVars.value1.relay_outcome).toBe('timed_out');
    } finally {
      jest.useRealTimers();
      delete process.env.AGENT_UPSTREAM_TIMEOUT_MS;
    }
  });

  it('a last frame that lost its trailing newline still counts as spoken', async () => {
    // The upstream's last frame arrived without its '\n\n' terminator and the
    // socket was then destroyed ('close' alone). The trailing frame is still
    // a frame: the entry flushes it at its settle point BEFORE judging the
    // stream, so the verdict matches the streaming sibling's. Without the
    // flush this entry would call a stream that delivered something 'ended
    // without an answer'.
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const responsePromise = postQuery();
    responsePromise.catch(() => {});
    for (let i = 0; i < 200 && mockStream.listenerCount('data') === 0; i++) {
      await new Promise(setImmediate);
    }
    expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
    // NO trailing newline: the frame sits in the buffer, unparsed.
    mockStream.push(`data: ${JSON.stringify(envelope('text_message_content', { text: 'partial' }, { seq: 0 }))}`);
    await new Promise(setImmediate);
    mockStream.emit('close'); // close ALONE — no 'end', no 'error'

    const response = await responsePromise;

    // It SPOKE: the answer is delivered (truncated — no terminal fact).
    expect(response.status).toBe(201);
    expect(response.body.response).toBe('partial');
  });

  it('a last frame cut before its newline is NOT counted when the transport itself failed', async () => {
    // The transport error owns the terminal: the failure slot is set, so the
    // remainder is not flushed and the trailing frame the socket cut before
    // its newline does not count as arrived. The streaming sibling skips the
    // flush on that ending too — the two entries judge the same bytes the
    // same way.
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const responsePromise = postQuery();
    responsePromise.catch(() => {});
    for (let i = 0; i < 200 && mockStream.listenerCount('data') === 0; i++) {
      await new Promise(setImmediate);
    }
    expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
    // NO trailing newline: the frame sits in the buffer, unparsed.
    mockStream.push(`data: ${JSON.stringify(envelope('text_message_content', { text: 'partial' }, { seq: 0 }))}`);
    await new Promise(setImmediate);
    mockStream.emit('error', new Error('socket hang up'));

    const response = await responsePromise;

    // The same verdict the streaming entry gives these bytes: the no-answer
    // sentence, and no transport text. The status is the transport death's
    // own (502), not the deadline's 504.
    expect(response.status).toBe(502);
    expect(response.body).toEqual({
      error: 'AGENT_SERVICE_UNAVAILABLE',
      message: 'the upstream stream ended without an answer'
    });
    expect(collections.update).not.toHaveBeenCalled();
  });

  it('a transport error on a stream that spoke answers the shared cut wording, not the raw transport text', async () => {
    // A stream that delivered seam content and then died on a genuine
    // transport error answers the SAME sentence every spoke-cut ending
    // answers (#2905) — 'the agent stream terminated', the close-only
    // ending's wording, the deadline teardown's wording — whatever event
    // carried the news. The raw transport text stays in the log for the
    // operator; it never reaches the client.
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const responsePromise = postQuery();
    responsePromise.catch(() => {});
    for (let i = 0; i < 200 && mockStream.listenerCount('data') === 0; i++) {
      await new Promise(setImmediate);
    }
    expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
    mockStream.push(`data: ${JSON.stringify(envelope('text_message_content', { text: 'partial' }, { seq: 0 }))}\n\n`);
    await new Promise(setImmediate);
    mockStream.emit('error', new Error('socket hang up'));

    const response = await responsePromise;
    // A genuine transport death answers 502 (upstream failure); the 504
    // stays reserved for the BFF-attributed deadline (pinned below).
    expect(response.status).toBe(502);
    expect(response.body).toEqual({
      error: 'AGENT_SERVICE_UNAVAILABLE',
      message: 'the agent stream terminated'
    });
    expect(collections.update).not.toHaveBeenCalled();
    // The relay fact is the BFF's own classification: the upstream died
    // before the final metadata — interrupted (a deadline fire would have
    // latched timed_out first; none fired here).
    expect(relayPatch().relay_outcome).toBe('interrupted');
    // The raw transport text stays in the log.
    const { logger } = require('../mocks/shared-lib');
    expect(logger.error).toHaveBeenCalledWith(
      'AgentJsonResult.agent_stream_error',
      expect.objectContaining({ error: 'socket hang up' })
    );
  });

  it('a trailing run_error cut before its newline does not discard the completed answer on a transport failure', async () => {
    // The answer is complete (the run reached its terminal) and the socket
    // then failed, with a run_error frame cut before its trailing newline.
    // The transport failure owns the terminal: the remainder is not flushed,
    // so the cut frame does not count — the same verdict the streaming
    // sibling gives these bytes, and the completed answer stands (the run's
    // error does not replace it).
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const responsePromise = postQuery();
    responsePromise.catch(() => {});
    for (let i = 0; i < 200 && mockStream.listenerCount('data') === 0; i++) {
      await new Promise(setImmediate);
    }
    expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
    mockStream.push(`data: ${JSON.stringify(envelope('text_message_content', { text: 'hi' }, { seq: 0 }))}\n\n`);
    mockStream.push(`data: ${JSON.stringify(envelope('run_finished', { outcome: 'answered' }, { seq: 1 }))}\n\n`);
    await new Promise(setImmediate);
    // NO trailing newline: the frame sits in the buffer, unparsed.
    mockStream.push(`data: ${JSON.stringify(envelope('run_error', { message: 'late boom' }, { seq: 2 }))}`);
    await new Promise(setImmediate);
    mockStream.emit('error', new Error('socket hang up'));

    const response = await responsePromise;

    expect(response.status).toBe(201);
    expect(response.body.response).toBe('hi');
  });

  it('a run finishing with zero text events answers 201 with the empty response, doc answered', async () => {
    // Mirrors the streaming contract: lifecycle frames and the terminal
    // usage record without a single text_message_content — an honest empty
    // answer, never an error and never a fabricated text.
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('run_started', { question: 'q' }, { seq: 0 }),
        envelope('run_finished', { outcome: 'answered' }, { seq: 1 }),
        { usage_record: USAGE_RECORD }
      ])
    });

    const response = await postQuery();

    expect(response.status).toBe(201);
    expect(response.body.response).toBe('');
    expect(collections.update).toHaveBeenCalledWith('q1', expect.objectContaining({ response: '', isAnswered: true }));
    // The usage record whose outcome is visible rides the metadata — the
    // empty answer is still a completed, attributed run.
    expect(response.body.metadata.agent_run.usage_record.outcome).toBe('answered');
  });

  it('a stream of only the terminal usage record is a completed run, never the event-less contract', async () => {
    // The boundary the "did the stream speak" predicate exists for: the
    // terminal record ALONE is seam content (the run completed), so it must
    // answer 201, not the 504 the crash path takes.
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([{ usage_record: USAGE_RECORD }])
    });

    const response = await postQuery();

    expect(response.status).toBe(201);
    expect(response.body.metadata.agent_run.usage_record).toEqual(USAGE_RECORD);
  });
});

describe('POST /api/queries — the insufficiency outcome (a successful answer type, never an error)', () => {
  it('answers 201 with the INSUFFICIENCY text and the V05 abstention vocabulary', async () => {
    // The agent loop already replaced the drafted answer with the standard
    // message before the text events emit — the BFF aggregates, never
    // substitutes.
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: answeredRunStream({ verdict: INSUFFICIENCY_VERDICT, answer: INSUFFICIENCY_RESPONSE })
    });

    const response = await postQuery();

    // Success contract: 201, the answer delivered, the doc completed.
    expect(response.status).toBe(201);
    expect(response.body.response).toBe(INSUFFICIENCY_RESPONSE);
    expect(response.body.metadata.abstained).toBe(true);
    // The mechanical reasons, comma-joined (the V05 field is one
    // machine-readable string).
    expect(response.body.metadata.abstention_reason).toBe('degraded_availability,no_successful_retrieval');
    expect(response.body.metadata.grounding_status).toBe('unverified');
    expect(response.body.metadata.is_grounded).toBe(false);
    // The decision rides additively (#2363) and the synthetic confidence
    // score retires to null on a verdict-carrying turn — never a persisted
    // 0 on an answer that carried none.
    expect(response.body.metadata.insufficient_evidence).toEqual(INSUFFICIENCY_VERDICT.insufficient_evidence);
    expect(response.body.metadata.confidence_score).toBeNull();
    // The doc is ANSWERED — insufficiency is a completed turn, not a failure.
    expect(collections.update).toHaveBeenCalledWith(
      'q1',
      expect.objectContaining({ isAnswered: true, response: INSUFFICIENCY_RESPONSE })
    );
    expect(analytics.recordQuery).toHaveBeenCalledTimes(1);
  });

  it('a verdict-bearing answered run sets abstained=false (answered, chose not to abstain)', async () => {
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: answeredRunStream({
        verdict: { ...GROUNDED_VERDICT, insufficient_evidence: { required: false, reasons: [] } }
      })
    });

    const response = await postQuery();

    expect(response.status).toBe(201);
    expect(response.body.metadata.abstained).toBe(false);
    expect(response.body.metadata.abstention_reason).toBeNull();
  });

  it('a run without a verdict leaves abstained=null (decision never reported)', async () => {
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('text_message_content', { text: 'an answer' }, { seq: 0 }),
        envelope('run_finished', { outcome: 'answered' }, { seq: 1 }),
        { usage_record: USAGE_RECORD }
      ])
    });

    const response = await postQuery();

    expect(response.status).toBe(201);
    expect(response.body.metadata.abstained).toBeNull();
    expect(response.body.metadata.abstention_reason).toBeNull();
    expect(response.body.metadata.grounding_status).toBe('unverified');
    // No verdict → the retirement STILL holds (deliberate update, quality
    // pass): this module assembles AGENT turns only, and an agent turn
    // whose verdict never arrived must carry "never reported" too — the
    // base 0 would render a fabricated "0 %" on a crashed run. No
    // decision object is invented.
    expect(response.body.metadata.confidence_score).toBeNull();
    expect(response.body.metadata.insufficient_evidence).toBeUndefined();
  });
});

describe('POST /api/queries — genuine failures keep the JSON error contract, the doc stays unanswered', () => {
  it('a mid-run run_error answers 502 AGENT_RUN_ERROR and never completes the doc', async () => {
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('text_message_content', { text: 'partial' }, { seq: 0 }),
        envelope('run_error', { code: 'budget_exhausted', message: 'token budget exhausted' }, { seq: 1 }),
        { usage_record: { ...USAGE_RECORD, outcome: 'budget_exhausted' } }
      ])
    });

    const response = await postQuery();

    expect(response.status).toBe(502);
    expect(response.body).toEqual({ error: 'AGENT_RUN_ERROR', message: 'token budget exhausted' });
    // The doc was minted but never finalized, and the BFF writes NO
    // outcome (ADR-017 D5, #2409): the failed run's outcome and spend are
    // the AGENT's authorship — its store record and usage ledger carry
    // them — and a relay patch would launder an agent fact into the read
    // model. No answer, no analytics; the trailing usage record is
    // ignored.
    expect(collections.save).toHaveBeenCalledTimes(1);
    expect(collections.update).not.toHaveBeenCalled();
    expect(queryService.db.query).not.toHaveBeenCalled();
    expect(analytics.recordQuery).not.toHaveBeenCalled();
  });

  it('the seam loop stops at run_error — lines after the failure are not parsed', async () => {
    // The frame writer's onSeamEvent guards on the terminal flag; the JSON
    // consumer's loop over one chunk's lines must mirror that guard: once
    // run_error latched the failure, the rest of the chunk (and the
    // remainder flush) is dead input — parsing it would let post-failure
    // frames mutate state the throw never reads, and the two seam consumers
    // would drift apart.
    const { logger } = require('../mocks/shared-lib');
    const runErrorLine = `data: ${JSON.stringify(
      envelope('run_error', { code: 'budget_exhausted', message: 'token budget exhausted' }, { seq: 0 })
    )}\n`;
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      // One chunk carries the failure AND a garbage line behind it.
      data: dataStream(`${runErrorLine}data: {broken json\n\n`)
    });

    const response = await postQuery();

    expect(response.status).toBe(502);
    expect(response.body).toEqual({ error: 'AGENT_RUN_ERROR', message: 'token budget exhausted' });
    const parseErrors = logger.warn.mock.calls.filter(([name]) => name === 'AgentJsonResult.seam_parse_error');
    expect(parseErrors).toHaveLength(0);
  });

  it('a saturated lane (429) passes through with the Retry-After hint, the doc unanswered', async () => {
    axios.post.mockResolvedValue({
      status: 429,
      headers: { 'retry-after': '7' },
      data: dataStream('{"error":"admission_refused","message":"lane busy"}')
    });

    const response = await postQuery();

    expect(response.status).toBe(429);
    expect(response.headers['retry-after']).toBe('7');
    expect(response.body).toEqual({ error: 'admission_refused', message: 'lane busy' });
    expect(collections.update).not.toHaveBeenCalled();
  });

  it('a scope refusal (403) passes through as the authorization terminal it is', async () => {
    axios.post.mockResolvedValue({
      status: 403,
      headers: {},
      data: dataStream('{"error":"scope_refused","message":"the request and the caller\u2019s scope do not overlap"}')
    });

    const response = await postQuery();

    expect(response.status).toBe(403);
    expect(response.body).toEqual({
      error: 'scope_refused',
      message: 'the request and the caller\u2019s scope do not overlap'
    });
  });

  it('a pause-gate status (409) is a MISROUTE on the JSON entry \u2014 the catch-all 502, not the pause gate\u2019s meaning', async () => {
    // The JSON entry never resumes: its run body carries no `resume`, so a
    // 404/409/410 here cannot be a pause-gate refusal. The table carries no
    // rows for them (agent-json-result.js), so the catch-all upstream
    // failure reports the misroute honestly instead of lending these
    // statuses the decision endpoint's client-facing meaning.
    axios.post.mockResolvedValue({
      status: 409,
      headers: {},
      data: dataStream('{"error":"resume_refused","message":"this pause was already decided \u2014 single use"}')
    });

    const response = await postQuery();

    expect(response.status).toBe(502);
    expect(response.body.error).toBe('AGENT_SERVICE_UNAVAILABLE');
    // The upstream's own message does NOT ride the catch-all (unverified
    // authorship at an unrecognized status): the status is the sentence,
    // and the body stays in the log.
    expect(response.body.message).toBe('agent service answered 409');
  });

  it('an unconfigured surface (503) passes the upstream body through verbatim', async () => {
    axios.post.mockResolvedValue({
      status: 503,
      headers: {},
      data: dataStream(
        '{"error":"budget_configuration_missing","message":"missing knobs","missing_knobs":["AGENT_RUN_MAX_STEPS"]}'
      )
    });

    const response = await postQuery();

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      error: 'budget_configuration_missing',
      message: 'missing knobs',
      missing_knobs: ['AGENT_RUN_MAX_STEPS']
    });
    // The configured-surface 503 keeps its own log name: the split with
    // the scope outage below is body-conditional, and collapsing it reds
    // this.
    const { logger } = require('../mocks/shared-lib');
    expect(logger.warn).toHaveBeenCalledWith(
      'AgentJsonResult.run_surface_unconfigured',
      expect.objectContaining({ body: expect.objectContaining({ error: 'budget_configuration_missing' }) })
    );
    expect(collections.update).not.toHaveBeenCalled();
  });

  it('a scope-unavailable 503 passes through with its own name', async () => {
    axios.post.mockResolvedValue({
      status: 503,
      headers: {},
      data: dataStream('{"error":"scope_unavailable","message":"the scope authority could not be reached"}')
    });

    const response = await postQuery();

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      error: 'scope_unavailable',
      message: 'the scope authority could not be reached'
    });
    // The log names the scope outage, not the run surface's configuration:
    // reverting the branch to a single event name reds this.
    const { logger } = require('../mocks/shared-lib');
    expect(logger.warn).toHaveBeenCalledWith(
      'AgentJsonResult.scope_unavailable',
      expect.objectContaining({ body: expect.objectContaining({ error: 'scope_unavailable' }) })
    );
    expect(collections.update).not.toHaveBeenCalled();
  });

  it('an identity-provider outage 503 passes through with its own name', async () => {
    // The typed identity-provider refusal is a Keycloak outage, not a missing
    // budget knob: logged as run_surface_unconfigured it sends the operator
    // to the AGENT_RUN_* knobs while the real fault is the identity provider.
    // The split is body-conditional — collapsing it reds this.
    axios.post.mockResolvedValue({
      status: 503,
      headers: {},
      data: dataStream(
        '{"error":"identity_provider_unavailable","message":"the identity provider could not be reached"}'
      )
    });

    const response = await postQuery();

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      error: 'identity_provider_unavailable',
      message: 'the identity provider could not be reached'
    });
    const { logger } = require('../mocks/shared-lib');
    expect(logger.warn).toHaveBeenCalledWith(
      'AgentJsonResult.identity_provider_unavailable',
      expect.objectContaining({ body: expect.objectContaining({ error: 'identity_provider_unavailable' }) })
    );
    expect(collections.update).not.toHaveBeenCalled();
  });

  it('a lane-configuration 503 passes through with its own name', async () => {
    // The typed lane lock-path refusal is a lane store defect, not a missing
    // budget knob: logged as run_surface_unconfigured it sends the operator
    // to the AGENT_RUN_* knobs while the real fault is the lane's lock path.
    // The split is body-conditional — collapsing it reds this.
    axios.post.mockResolvedValue({
      status: 503,
      headers: {},
      data: dataStream('{"error":"lane_configuration_error","message":"the lane lock path is broken","knob":null}')
    });

    const response = await postQuery();

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      error: 'lane_configuration_error',
      message: 'the lane lock path is broken',
      knob: null
    });
    const { logger } = require('../mocks/shared-lib');
    expect(logger.warn).toHaveBeenCalledWith(
      'AgentJsonResult.lane_configuration_error',
      expect.objectContaining({ body: expect.objectContaining({ error: 'lane_configuration_error' }) })
    );
    expect(collections.update).not.toHaveBeenCalled();
  });

  it('a malformed run request (422) passes through — a request problem, not an outage', async () => {
    axios.post.mockResolvedValue({
      status: 422,
      headers: {},
      data: dataStream('{"error":"invalid_run_request","message":"deadline_ms must be positive"}')
    });

    const response = await postQuery();

    expect(response.status).toBe(422);
    expect(response.body).toEqual({ error: 'invalid_run_request', message: 'deadline_ms must be positive' });
    expect(collections.update).not.toHaveBeenCalled();
  });

  it('any other upstream status answers 502 AGENT_SERVICE_UNAVAILABLE with the masked status sentence', async () => {
    // The masked catch-all (the rule lives on agentServiceAnsweredMessage):
    // the status is the client-visible fact, the body stays in the log.
    axios.post.mockResolvedValue({ status: 500, headers: {}, data: dataStream('{"message":"kaboom"}') });

    const response = await postQuery();

    expect(response.status).toBe(502);
    expect(response.body.error).toBe('AGENT_SERVICE_UNAVAILABLE');
    expect(response.body.message).toBe('agent service answered 500');
    expect(collections.update).not.toHaveBeenCalled();
    const { logger } = require('../mocks/shared-lib');
    expect(logger.error).toHaveBeenCalledWith(
      'AgentJsonResult.upstream_status_error',
      expect.objectContaining({ status: 500, body: { message: 'kaboom' } })
    );
  });

  it('a non-JSON upstream error body stays in the log (bounded), never in the client body', async () => {
    // Same rule as the streaming entry: an HTML error page is kept for the
    // operator through the bounded text fallback, and the client only ever
    // sees the status sentence.
    const html = `<html>upstream at 10.0.0.5:8000 ${'x'.repeat(2500)}</html>`;
    axios.post.mockResolvedValue({ status: 500, headers: {}, data: dataStream(html) });

    const response = await postQuery();

    expect(response.status).toBe(502);
    expect(response.body).toEqual({ error: 'AGENT_SERVICE_UNAVAILABLE', message: 'agent service answered 500' });
    const { logger } = require('../mocks/shared-lib');
    expect(logger.error).toHaveBeenCalledWith(
      'AgentJsonResult.upstream_status_error',
      expect.objectContaining({ status: 500, body_text: html.slice(0, 2000) })
    );
  });

  it('a connect failure or timeout answers 504 AGENT_SERVICE_UNAVAILABLE', async () => {
    axios.post.mockRejectedValue(Object.assign(new Error('timeout of 3600000ms exceeded'), { code: 'ECONNABORTED' }));

    const response = await postQuery();

    expect(response.status).toBe(504);
    expect(response.body).toEqual({
      error: 'AGENT_SERVICE_UNAVAILABLE',
      message: 'Agent service unavailable or timed out'
    });
    expect(collections.update).not.toHaveBeenCalled();
    // The 504 branch logs too: a time-to-headers outage is a storm of 504s,
    // and the storm must be correlatable in the log.
    const { logger } = require('../mocks/shared-lib');
    expect(logger.error).toHaveBeenCalledWith(
      'AgentJsonResult.upstream_request_failed',
      expect.objectContaining({ error: 'timeout of 3600000ms exceeded', code: 'ECONNABORTED' })
    );
  });

  it('a connect failure that is not a timeout answers 502 with the masked message, raw text in the log', async () => {
    // The refused connection's transport text names the agent service's
    // internal host and port — the BFF's own upstream diagnostic, never the
    // caller's business. The client is told the service is unavailable; the
    // log keeps the raw text for the operator.
    axios.post.mockRejectedValue(
      Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:8000'), { code: 'ECONNREFUSED' })
    );

    const response = await postQuery();

    expect(response.status).toBe(502);
    expect(response.body).toEqual({
      error: 'AGENT_SERVICE_UNAVAILABLE',
      message: 'Agent service unavailable'
    });
    expect(collections.update).not.toHaveBeenCalled();
    const { logger } = require('../mocks/shared-lib');
    expect(logger.error).toHaveBeenCalledWith(
      'AgentJsonResult.upstream_request_failed',
      expect.objectContaining({ error: 'connect ECONNREFUSED 10.0.0.5:8000', code: 'ECONNREFUSED' })
    );
  });

  // The wall-clock-abort driver: one chunk trickles in, the deadline fires,
  // the leg is aborted — then `terminate` emits the stream's end-of-life
  // event (a real adapter errors an aborted socket; a destroyed one can
  // report 'close' alone). Returns the answered response.
  async function driveWallClockAbort(terminate) {
    process.env.AGENT_UPSTREAM_TIMEOUT_MS = '40000';
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    try {
      const mockStream = new Readable({ read() {} });
      let capturedSignal = null;
      axios.post.mockImplementation((_url, _body, opts) => {
        capturedSignal = opts.signal;
        return Promise.resolve({ status: 200, headers: {}, data: mockStream });
      });

      const responsePromise = postQuery();
      responsePromise.catch(() => {});
      for (let i = 0; i < 200 && mockStream.listenerCount('data') === 0; i++) {
        await new Promise(setImmediate);
      }
      expect(mockStream.listenerCount('data')).toBeGreaterThan(0);

      mockStream.push(`data: ${JSON.stringify(envelope('text_message_content', { text: 'slow' }, { seq: 0 }))}\n\n`);
      await new Promise(setImmediate);
      jest.advanceTimersByTime(40000);
      expect(capturedSignal.aborted).toBe(true);
      terminate(mockStream);

      return await responsePromise;
    } finally {
      jest.useRealTimers();
      delete process.env.AGENT_UPSTREAM_TIMEOUT_MS;
    }
  }

  it('a stream error after the headers arrived answers 504 too (the wall-clock bound)', async () => {
    const response = await driveWallClockAbort((stream) => stream.emit('error', new Error('aborted')));

    expect(response.status).toBe(504);
    expect(response.body.error).toBe('AGENT_SERVICE_UNAVAILABLE');
    // The SPOKE half of the two-sided contract: a stream that delivered
    // something answers the SAME sentence every spoke-cut ending answers —
    // 'the agent stream terminated', the close-only ending's wording —
    // whatever event carried the news and whatever caused the cut. The raw
    // transport text stays in the log. The silent half is pinned by the
    // sibling test below ("ended without an answer") — one side unguarded
    // would let a later change answer a partly-delivered answer with it.
    expect(response.body.message).toBe('the agent stream terminated');
    // The ONE honest outcome is the deadline's: the abort's
    // stream teardown reports interrupted, but the deadline fired first and
    // the latch keeps the fact that actually ended the run (the write is
    // the server-side patch — the tail update never runs).
    expect(collections.update).not.toHaveBeenCalled();
    expect(relayPatch().relay_outcome).toBe('timed_out');
  });

  it('a deadline that fires after the run completed does not discard the answer', async () => {
    // The run reached its terminal (the usage record): the answer is in
    // hand. The wall-clock deadline is CLEARED there — a deadline that fires
    // afterwards would abort a completed run, and the abort's check would
    // turn a complete answer into a 504.
    process.env.AGENT_UPSTREAM_TIMEOUT_MS = '40000';
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    try {
      const mockStream = new Readable({ read() {} });
      let capturedSignal = null;
      axios.post.mockImplementation((_url, _body, opts) => {
        capturedSignal = opts.signal;
        return Promise.resolve({ status: 200, headers: {}, data: mockStream });
      });

      const responsePromise = postQuery();
      responsePromise.catch(() => {});
      for (let i = 0; i < 200 && mockStream.listenerCount('data') === 0; i++) {
        await new Promise(setImmediate);
      }
      mockStream.push(
        `data: ${JSON.stringify(envelope('text_message_content', { text: 'Hello world.' }, { seq: 0 }))}\n\n`
      );
      mockStream.push(`data: ${JSON.stringify(envelope('verdict', GROUNDED_VERDICT, { seq: 1 }))}\n\n`);
      mockStream.push(`data: ${JSON.stringify({ usage_record: USAGE_RECORD })}\n\n`);
      await new Promise(setImmediate);

      // The deadline would fire now — the run is complete, so it was
      // cleared: no abort.
      jest.advanceTimersByTime(40000);
      expect(capturedSignal.aborted).toBe(false);
      mockStream.emit('end');

      const response = await responsePromise;
      expect(response.status).toBe(201);
      expect(response.body.response).toBe('Hello world.');
    } finally {
      jest.useRealTimers();
      delete process.env.AGENT_UPSTREAM_TIMEOUT_MS;
    }
  });

  it('the wall-clock deadline still bounds the run teardown after run_finished', async () => {
    // The agent service emits the terminal usage record AFTER the
    // run_finished event: the run's own teardown sits between the two, and
    // that window is unbounded. The deadline must stay armed there — a
    // deployment that stalls there (or a proxy that drops the usage frame)
    // would hang the request with no bound left.
    process.env.AGENT_UPSTREAM_TIMEOUT_MS = '40000';
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    try {
      const mockStream = new Readable({ read() {} });
      let capturedSignal = null;
      axios.post.mockImplementation((_url, _body, opts) => {
        capturedSignal = opts.signal;
        return Promise.resolve({ status: 200, headers: {}, data: mockStream });
      });

      const responsePromise = postQuery();
      responsePromise.catch(() => {});
      for (let i = 0; i < 200 && mockStream.listenerCount('data') === 0; i++) {
        await new Promise(setImmediate);
      }
      // The run finishes; the usage record never arrives.
      mockStream.push(`data: ${JSON.stringify(envelope('run_finished', { outcome: 'answered' }, { seq: 0 }))}\n\n`);
      await new Promise(setImmediate);
      expect(capturedSignal.aborted).toBe(false);

      // The bound still fires — the teardown window is not unbounded.
      jest.advanceTimersByTime(40000);
      expect(capturedSignal.aborted).toBe(true);
      mockStream.emit('error', new Error('aborted'));

      const response = await responsePromise;
      expect(response.status).toBe(504);
    } finally {
      jest.useRealTimers();
      delete process.env.AGENT_UPSTREAM_TIMEOUT_MS;
    }
  });

  it('a deadline abort after the answer still flushes a trailing usage record cut before its newline', async () => {
    // The deadline fired on a run whose answer was in hand: the abort is the
    // BFF's own teardown, NOT a transport failure — the remainder flush
    // still runs there (the sibling's destroyed-stream ending), so the
    // usage record cut before its trailing newline counts and the doc keeps
    // the run's own outcome instead of the 'answered' fallback a dropped
    // record would fabricate.
    process.env.AGENT_UPSTREAM_TIMEOUT_MS = '40000';
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    try {
      const mockStream = new Readable({ read() {} });
      let capturedSignal = null;
      axios.post.mockImplementation((_url, _body, opts) => {
        capturedSignal = opts.signal;
        return Promise.resolve({ status: 200, headers: {}, data: mockStream });
      });

      const responsePromise = postQuery();
      responsePromise.catch(() => {});
      for (let i = 0; i < 200 && mockStream.listenerCount('data') === 0; i++) {
        await new Promise(setImmediate);
      }
      mockStream.push(
        `data: ${JSON.stringify(envelope('text_message_content', { text: 'Hello world.' }, { seq: 0 }))}\n\n`
      );
      mockStream.push(`data: ${JSON.stringify(envelope('run_finished', { outcome: 'answered' }, { seq: 1 }))}\n\n`);
      await new Promise(setImmediate);
      // The terminal usage record, cut before its trailing newline.
      mockStream.push(`data: ${JSON.stringify({ usage_record: { ...USAGE_RECORD, outcome: 'budget_exhausted' } })}`);
      await new Promise(setImmediate);
      // The unbounded teardown window: the deadline fires there. The answer
      // is in hand — the abort is not a timeout, and not a transport failure.
      jest.advanceTimersByTime(40000);
      expect(capturedSignal.aborted).toBe(true);
      mockStream.emit('error', new Error('aborted'));

      const response = await responsePromise;
      expect(response.status).toBe(201);
      expect(response.body.response).toBe('Hello world.');
      // The flushed trailing frame counted: the run's own outcome survives.
      expect(response.body.metadata.agent_run.usage_record).toEqual({
        ...USAGE_RECORD,
        outcome: 'budget_exhausted'
      });
      // The deadline's answer-in-hand branch ran: no relay fact applies.
      expect(queryService.db.query.mock.calls.some((c) => c[0].bindVars?.value1?.relay_outcome === 'timed_out')).toBe(
        false
      );
    } finally {
      jest.useRealTimers();
      delete process.env.AGENT_UPSTREAM_TIMEOUT_MS;
    }
  });

  it('a deadline that fires after the answer arrived keeps the answer (the abort is not a 504)', async () => {
    // The run finished and its text arrived; the usage record never comes.
    // The bound still fires (the teardown window is unbounded), but the turn
    // already answered: the abort's teardown error is the death of a
    // stalled stream, not a failure of the run, and the answer stands.
    process.env.AGENT_UPSTREAM_TIMEOUT_MS = '40000';
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    try {
      const mockStream = new Readable({ read() {} });
      let capturedSignal = null;
      axios.post.mockImplementation((_url, _body, opts) => {
        capturedSignal = opts.signal;
        return Promise.resolve({ status: 200, headers: {}, data: mockStream });
      });

      const responsePromise = postQuery();
      responsePromise.catch(() => {});
      for (let i = 0; i < 200 && mockStream.listenerCount('data') === 0; i++) {
        await new Promise(setImmediate);
      }
      mockStream.push(
        `data: ${JSON.stringify(envelope('text_message_content', { text: 'Hello world.' }, { seq: 0 }))}\n\n`
      );
      mockStream.push(`data: ${JSON.stringify(envelope('verdict', GROUNDED_VERDICT, { seq: 1 }))}\n\n`);
      mockStream.push(`data: ${JSON.stringify(envelope('run_finished', { outcome: 'answered' }, { seq: 2 }))}\n\n`);
      await new Promise(setImmediate);

      // The bound fires: the teardown window is not unbounded.
      jest.advanceTimersByTime(40000);
      expect(capturedSignal.aborted).toBe(true);
      mockStream.emit('error', new Error('aborted'));

      const response = await responsePromise;
      expect(response.status).toBe(201);
      expect(response.body.response).toBe('Hello world.');
    } finally {
      jest.useRealTimers();
      delete process.env.AGENT_UPSTREAM_TIMEOUT_MS;
    }
  });

  it('unparsable 429/503/422 bodies degrade to the documented error names, never raw passthrough', async () => {
    const cases = [
      { status: 429, body: '<html>gateway timeout</html>', error: 'admission_refused' },
      { status: 503, body: '<html>service unavailable</html>', error: 'budget_configuration_missing' },
      { status: 422, body: '<html>validation failed</html>', error: 'invalid_run_request' }
    ];
    for (const { status, body, error } of cases) {
      axios.post.mockResolvedValueOnce({ status, headers: {}, data: dataStream(body) });

      const response = await postQuery();

      expect(response.status).toBe(status);
      expect(response.body).toEqual({ error });
      expect(collections.update).not.toHaveBeenCalled();
      // The typed branch still logs the diagnostic: an HTML page at a typed
      // status rides the log as the bounded text head, never an absent
      // `body_text`.
      const { logger } = require('../mocks/shared-lib');
      expect(logger.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ body_text: body }));
    }
  });

  it('a trickling 429 body is bounded — the deadline fire settles the refusal read', async () => {
    // The deadline arms BEFORE the status ladder: a non-2xx body that never
    // ends cannot hold the request forever. The fire aborts the leg, the
    // (real adapter's) destroyed stream settles the read, and the refusal
    // answers with the documented fallback body.
    process.env.AGENT_UPSTREAM_TIMEOUT_MS = '40000';
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    try {
      const mockStream = new Readable({ read() {} });
      axios.post.mockResolvedValue({ status: 429, headers: {}, data: mockStream });

      const responsePromise = postQuery();
      responsePromise.catch(() => {});
      for (let i = 0; i < 200 && mockStream.listenerCount('data') === 0; i++) {
        await new Promise(setImmediate);
      }
      expect(mockStream.listenerCount('data')).toBeGreaterThan(0);

      jest.advanceTimersByTime(40000);
      mockStream.emit('close');

      const response = await responsePromise;
      expect(response.status).toBe(429);
      expect(response.body).toEqual({ error: 'admission_refused' });
      // The pin that reddens if the pre-ladder arming is removed: the fire
      // itself is what bounded the read, so its warning must be on record.
      const { logger } = require('../mocks/shared-lib');
      expect(logger.warn).toHaveBeenCalledWith('AgentJsonResult.upstream_deadline_exceeded', expect.anything());
      expect(collections.update).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
      delete process.env.AGENT_UPSTREAM_TIMEOUT_MS;
    }
  });

  it('a wall-clock abort whose stream ends via close alone answers 504 — never a truncated 201', async () => {
    const response = await driveWallClockAbort((stream) => stream.emit('close'));

    expect(response.status).toBe(504);
    expect(response.body).toEqual({
      error: 'AGENT_SERVICE_UNAVAILABLE',
      // The SAME sentence the error-event ending answers for the same
      // destruction (#2905): the wording no longer depends on which event
      // the socket happened to emit last.
      message: 'the agent stream terminated'
    });
    // The truncated text never became a complete answer — the doc keeps the
    // deadline's honest outcome only (the server-side patch).
    expect(collections.update).not.toHaveBeenCalled();
    expect(relayPatch().relay_outcome).toBe('timed_out');
  });

  it('a posture 401 propagates as 401 UNAUTHENTICATED — no run starts', async () => {
    queryService.resolveFanoutPosture.mockRejectedValue(Object.assign(new Error('expired'), { statusCode: 401 }));

    const response = await postQuery();

    expect(response.status).toBe(401);
    expect(response.body.error).toBe('UNAUTHENTICATED');
    expect(axios.post).not.toHaveBeenCalled();
    expect(collections.update).not.toHaveBeenCalled();
  });

  it('a non-401 posture failure requests NOTHING — the legacy corpus is not a fallback', async () => {
    queryService.resolveFanoutPosture.mockRejectedValue(new Error('resolver exploded'));
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });

    const response = await postQuery();

    // The run went out with the NULL posture (fail-closed direction) — the
    // REAL buildAgentCallerContext turned it into a request that names NO
    // graph (ADR agentic-017 D15: the fail-open is DELETED). The agent
    // derives the caller's own scope at its ingress; the legacy corpus is
    // never a fallback for a scope that could not be read.
    expect(axios.post).toHaveBeenCalledTimes(1);
    expect(axios.post.mock.calls[0][1].context).toEqual({
      requested_graph_names: [],
      requested_repos: [],
      requested_labels: []
    });
    expect(response.status).toBe(201);
    // TWO writes — the run-start attribution patch (server-side
    // merge), then the tail update that completes the doc.
    expect(queryService.db.query).toHaveBeenCalledTimes(1);
    expect(attributionPatch()).toEqual({
      run_id: 'run-abc',
      started_at: expect.any(String)
    });
    expect(collections.update).toHaveBeenCalledTimes(1);
  });
});

describe('POST /api/queries — whole-answer translation (the agentic translation leg)', () => {
  // The delivery shape the leg module's helper resolves (never raises) —
  // this suite stubs it at the factory boundary.
  const deliveryShape = (overrides = {}) => ({
    text: 'Bonjour le monde.',
    failed: false,
    queryTranslationStatus: 'translated',
    accounting: {
      outcome: 'translated',
      queryTranslationStatus: 'translated',
      configError: null,
      mode: 'full-answer'
    },
    error: null,
    ...overrides
  });
  beforeEach(() => {
    // Default: a translated answer. Individual tests override the shape.
    createWholeAnswerTranslator.mockImplementation(() => jest.fn().mockResolvedValue(deliveryShape()));
  });

  it("persists the leg's own spend as metadata.translation_usage (ADR-017 D5, #2409)", async () => {
    // The leg's spend was persisted nowhere: the accounting rode the log
    // line only. The datum is BFF-owned, at the metadata root beside the
    // block, presence-keyed like the status rows.
    createWholeAnswerTranslator.mockImplementation(() =>
      jest.fn().mockResolvedValue(
        deliveryShape({
          accounting: {
            outcome: 'translated',
            queryTranslationStatus: 'translated',
            leg_usage: { prompt_tokens: 120, completion_tokens: 45, model_calls: 3 },
            configError: null,
            mode: 'full-answer'
          }
        })
      )
    );
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });

    const response = await postQuery({ context: { language: 'FR' } });

    expect(response.status).toBe(201);
    expect(response.body.metadata.translation_usage).toEqual({
      prompt_tokens: 120,
      completion_tokens: 45,
      model_calls: 3
    });
  });

  it('a skipped leg persists no translation_usage (presence-keyed)', async () => {
    createWholeAnswerTranslator.mockImplementation(() =>
      jest
        .fn()
        .mockResolvedValue(
          deliveryShape({ outcome: 'skipped', text: null, queryTranslationStatus: 'passthrough_english' })
        )
    );
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });

    const response = await postQuery({ context: { language: 'FR' } });

    expect(response.status).toBe(201);
    expect(response.body.metadata.translation_usage).toBeUndefined();
  });

  it('translates the whole answer post-run through the leg; no translationFailed key on success', async () => {
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });

    const response = await postQuery({ context: { language: 'FR' } });

    // The bound translator is constructed per request with the TERMINAL
    // usage record (the one place it exists is post-run — what the residual
    // plan reads), the requested language and the request's signal.
    expect(createWholeAnswerTranslator).toHaveBeenCalledWith(
      expect.objectContaining({ runUsage: USAGE_RECORD, targetLanguage: 'fr', signal: expect.anything() })
    );
    const bound = createWholeAnswerTranslator.mock.results[0].value;
    expect(bound).toHaveBeenCalledWith('Hello world.');
    expect(response.status).toBe(201);
    expect(response.body.response).toBe('Bonjour le monde.');
    // Additive-only: the key is ABSENT when translation succeeded.
    expect(response.body).not.toHaveProperty('translationFailed');
    // The delivered text is what the ONE tail persisted.
    expect(collections.update).toHaveBeenCalledWith(
      'q1',
      expect.objectContaining({ response: 'Bonjour le monde.', isAnswered: true })
    );
    // The leg's V05 status lands on the persisted metadata, under the
    // AGENTIC lane's own key — never the legacy lane's query-side key.
    expect(collections.update).toHaveBeenCalledWith(
      'q1',
      expect.objectContaining({ metadata: expect.objectContaining({ answer_translation_status: 'translated' }) })
    );
    expect(collections.update).toHaveBeenCalledWith(
      'q1',
      expect.objectContaining({
        metadata: expect.not.objectContaining({ query_translation_status: expect.anything() })
      })
    );
    // The delivery mode and the answer-translation outcome ride the metadata
    // too: this entry has no frames, so the metadata IS the record.
    expect(response.body.metadata.translation_mode).toBe('post-stream');
    expect(response.body.metadata.translation_status).toBe('ok');
    expect(collections.update).toHaveBeenCalledWith(
      'q1',
      expect.objectContaining({
        metadata: expect.objectContaining({ translation_mode: 'post-stream', translation_status: 'ok' })
      })
    );
  });

  it('a stream that ends cleanly after text with no terminal event is persisted as interrupted, never as a complete answer', async () => {
    // The upstream closed the body after delivering text but before any
    // run_finished / run_paused / usage_record: the answer is truncated.
    // Persisting it as `answered` would make a partial answer
    // indistinguishable from a complete one, and translating it would
    // spend on partial text.
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('run_started', { question: 'What is the tax rate?' }, { seq: 0 }),
        envelope('text_message_started', { role: 'assistant' }, { seq: 1 }),
        envelope('text_message_content', { text: 'Hello wor' }, { seq: 2 })
      ])
    });

    const response = await postQuery({ context: { language: 'FR' } });

    expect(response.status).toBe(201);
    expect(response.body.response).toBe('Hello wor');
    // The honesty marker + the non-final abstention decision, exactly as the
    // streaming lane's partial save writes them.
    expect(response.body.metadata.answer_interrupted).toBe(true);
    expect(response.body.metadata.abstained).toBeNull();
    // The assembled block carries the interrupted outcome, not `answered`.
    expect(response.body.metadata.agent_run.outcome).toBe('interrupted');
    expect(collections.update).toHaveBeenCalledWith(
      'q1',
      expect.objectContaining({ metadata: expect.objectContaining({ answer_interrupted: true }) })
    );
    // No translation spend on a truncated answer.
    expect(createWholeAnswerTranslator).not.toHaveBeenCalled();
  });

  it('a truncated run whose verdict required abstention drops the reason with the nulled flag', async () => {
    // applyAbstentionOverlay ran before the truncation block: it set
    // abstained: true plus abstention_reason. Nulling only the flag would
    // leave a reason describing a decision the code itself calls not final.
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('run_started', { question: 'What is the tax rate?' }, { seq: 0 }),
        envelope(
          'verdict',
          {
            answer: 'I cannot answer that from the corpus.',
            insufficient_evidence: { required: true, reasons: ['insufficient_context'] }
          },
          { seq: 1 }
        ),
        envelope('text_message_content', { text: 'I cannot ans' }, { seq: 2 })
      ])
    });

    const response = await postQuery();

    expect(response.status).toBe(201);
    expect(response.body.metadata.abstained).toBeNull();
    expect(response.body.metadata.abstention_reason).toBeUndefined();
    expect(response.body.metadata.answer_interrupted).toBe(true);
    // The truncated turn is not a COMPLETE one: the persisted boolean must
    // agree with the marker, or analytics counts partial text as answered.
    expect(collections.update).toHaveBeenCalledWith(
      'q1',
      expect.objectContaining({ isAnswered: false, response: 'I cannot ans' })
    );
  });

  it('a failed leg translation is fail-soft: the English answer stands, translationFailed rides additively', async () => {
    createWholeAnswerTranslator.mockImplementation(() =>
      jest.fn().mockResolvedValue(
        deliveryShape({
          text: null,
          failed: true,
          queryTranslationStatus: 'fallback_timeout',
          accounting: {
            outcome: 'failed',
            queryTranslationStatus: 'fallback_timeout',
            configError: null,
            mode: 'full-answer'
          }
        })
      )
    );
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });

    const response = await postQuery({ context: { language: 'FR' } });

    expect(response.status).toBe(201);
    expect(response.body.response).toBe('Hello world.');
    expect(response.body.translationFailed).toBe(true);
    // The outcome is recorded, presence-keyed: 'failed' — a translation was
    // attempted and failed.
    expect(response.body.metadata.translation_status).toBe('failed');
    // No delivery, no mode.
    expect(response.body.metadata).not.toHaveProperty('translation_mode');
    expect(collections.update).toHaveBeenCalledWith(
      'q1',
      expect.objectContaining({
        response: 'Hello world.',
        metadata: expect.objectContaining({ answer_translation_status: 'fallback_timeout' })
      })
    );
  });

  it('a skipped translation (a missing knob) keeps the English answer, never latched', async () => {
    // Fail-closed on the REQUIRED knobs: the answer translation cannot be
    // bounded, so it never starts — the English answer stays and the skip is
    // not a failure (V05).
    createWholeAnswerTranslator.mockImplementation(() =>
      jest.fn().mockResolvedValue(
        deliveryShape({
          text: null,
          failed: false,
          queryTranslationStatus: 'passthrough_english',
          accounting: {
            outcome: 'skipped',
            queryTranslationStatus: 'passthrough_english',
            configError: 'AGENT_TRANSLATION_MAX_TOKENS',
            mode: 'full-answer'
          }
        })
      )
    );
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });

    const response = await postQuery({ context: { language: 'FR' } });

    expect(response.status).toBe(201);
    expect(response.body.response).toBe('Hello world.');
    expect(response.body).not.toHaveProperty('translationFailed');
    // A skip is not a failure and no translation was delivered: the outcome
    // stays ABSENT (the presence-keyed rule).
    expect(response.body.metadata).not.toHaveProperty('translation_status');
    expect(response.body.metadata).not.toHaveProperty('translation_mode');
    expect(collections.update).toHaveBeenCalledWith(
      'q1',
      expect.objectContaining({
        metadata: expect.objectContaining({ answer_translation_status: 'passthrough_english' })
      })
    );
  });

  it('no translation is asked for: the leg is never built, the answer rides as-is', async () => {
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });

    const response = await postQuery({ context: { language: 'auto' } });

    expect(createWholeAnswerTranslator).not.toHaveBeenCalled();
    expect(response.status).toBe(201);
    expect(response.body.response).toBe('Hello world.');
    expect(response.body).not.toHaveProperty('translationFailed');
    // No translation was asked for: the outcome stays ABSENT.
    expect(response.body.metadata).not.toHaveProperty('translation_status');
    expect(response.body.metadata).not.toHaveProperty('translation_mode');
    expect(collections.update).toHaveBeenCalledWith(
      'q1',
      expect.objectContaining({
        metadata: expect.not.objectContaining({ answer_translation_status: expect.anything() })
      })
    );
    // The lane contract: the agentic metadata NEVER carries the legacy
    // lane's `query_translation_status` (chatqna's query-side fact) — the
    // answer-side status owns a different key, and no translation asked
    // for means neither key is written.
    expect(collections.update).toHaveBeenCalledWith(
      'q1',
      expect.objectContaining({
        metadata: expect.not.objectContaining({ query_translation_status: expect.anything() })
      })
    );
  });

  it('the route builds no request-resolved translator for the JSON entry (the leg owns it)', async () => {
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });

    await postQuery({ context: { language: 'FR' } });

    // The language CHECK still runs (an unsupported language is refused) —
    // but no markdown translator is prepared: nothing on this entry consumes
    // one anymore.
    expect(translationService.init).toHaveBeenCalled();
    expect(translationService.createMarkdownTranslator).not.toHaveBeenCalled();
  });
});

describe('applyAbstentionOverlay — the V05 mapping pinned directly (a later streaming story reuses it)', () => {
  const base = () => ({
    source_documents: [],
    confidence_score: 0,
    is_grounded: false,
    retrieval_confidence_score: null,
    abstained: null,
    abstention_reason: null,
    filter_labels: null
  });

  it('no verdict: the overlay does not run — abstained stays null', () => {
    const metadata = applyAbstentionOverlay(base(), null);
    expect(metadata.abstained).toBeNull();
    expect(metadata.abstention_reason).toBeNull();
  });

  it('required=true: abstained=true with the mechanical reasons joined', () => {
    const metadata = applyAbstentionOverlay(base(), {
      insufficient_evidence: { required: true, reasons: ['degraded_availability'] }
    });
    expect(metadata.abstained).toBe(true);
    expect(metadata.abstention_reason).toBe('degraded_availability');
  });

  it('required=true with an empty reasons list: the reason stays null (nothing invented)', () => {
    const metadata = applyAbstentionOverlay(base(), {
      insufficient_evidence: { required: true, reasons: [] }
    });
    expect(metadata.abstained).toBe(true);
    expect(metadata.abstention_reason).toBeNull();
  });

  it('required=false: abstained=false, no reason', () => {
    const metadata = applyAbstentionOverlay(base(), {
      insufficient_evidence: { required: false, reasons: [] }
    });
    expect(metadata.abstained).toBe(false);
    expect(metadata.abstention_reason).toBeNull();
  });

  it('a verdict WITHOUT the insufficient_evidence field: no decision — the base nulls stay', () => {
    // "required" absent is not "not required": a missing/malformed decision
    // field is a decision never reported, so the overlay does not run.
    const metadata = applyAbstentionOverlay(base(), { grounding_status: 'unverified' });
    expect(metadata.abstained).toBeNull();
    expect(metadata.abstention_reason).toBeNull();
  });

  it('an insufficient_evidence OBJECT with no boolean required: no decision — the base nulls stay', () => {
    // `{}` reported nothing: mapping it to abstained:false would claim
    // "answered, chose not to abstain" for a never-reported decision.
    const metadata = applyAbstentionOverlay(base(), { insufficient_evidence: {} });
    expect(metadata.abstained).toBeNull();
    expect(metadata.abstention_reason).toBeNull();
  });
});

describe('POST /api/queries — the agentic language refusal (same map, same body)', () => {
  const { UnsupportedLanguageError } = require('../../src/domain/translation/unsupported-language');

  it('refuses a language the deployment cannot serve before anything runs (400, no agent leg)', async () => {
    // The stubbing idiom of query-routes.test.js: the refusal comes from the
    // language map, thrown at the language-PAIR boundary the agentic branch
    // now shares (the check entry resolves the pair, it prepares no
    // translator — the leg owns the translation).
    translationService.resolveLanguagePair.mockImplementation(() => {
      throw new UnsupportedLanguageError('target');
    });

    const response = await postQuery({ context: { language: 'zz' } });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('UNSUPPORTED_LANGUAGE');
    expect(response.body.message).toMatch(/unsupported target language/i);
    // The refusal precedes every side effect: no run, no doc, no completion.
    expect(axios.post).not.toHaveBeenCalled();
    expect(collections.update).not.toHaveBeenCalled();
  });
});

// ── execution attribution on the JSON entry ────────────────────────────────
describe('POST /api/queries — story 2.11, the run-start handshake', () => {
  it('persists the run-start block AT START, and the success metadata completes it with the outcome', async () => {
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('run_started', { question: 'q', execution_versions: EXECUTION_VERSIONS }, { seq: 0 }),
        envelope('text_message_content', { text: 'answer' }, { seq: 1 }),
        envelope('run_finished', { outcome: 'answered' }, { seq: 2 }),
        { usage_record: USAGE_RECORD }
      ])
    });

    const response = await postQuery();

    expect(response.status).toBe(201);
    // AT START: the versions persisted the moment run_started arrived (the
    // server-side merge patch).
    expect(queryService.db.query).toHaveBeenCalledTimes(1);
    expect(attributionPatch()).toEqual({
      run_id: 'run-abc',
      execution_versions: EXECUTION_VERSIONS,
      started_at: expect.any(String)
    });
    // The assembled metadata the tail writes completes the block: the same
    // versions + the answered outcome, never a clobber.
    expect(response.body.metadata.agent_run).toEqual({
      run_id: 'run-abc',
      execution_versions: EXECUTION_VERSIONS,
      started_at: expect.any(String),
      usage_record: USAGE_RECORD,
      outcome: 'answered'
    });
  });

  it('the no-credentials invariant: the persisted block and the answered metadata carry ids only', async () => {
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('run_started', { question: 'q', execution_versions: EXECUTION_VERSIONS }, { seq: 0 }),
        envelope('text_message_content', { text: 'answer' }, { seq: 1 }),
        envelope('run_finished', { outcome: 'answered' }, { seq: 2 }),
        { usage_record: USAGE_RECORD }
      ])
    });

    await postQuery();

    const serialized = JSON.stringify(collections.update.mock.calls);
    expect(serialized).not.toMatch(/bearer|authorization|secret|api[_-]?key|password/i);
  });
});

describe('POST /api/queries — the paused turn (the JSON consumer, plan-3 Task 1)', () => {
  function pausedRunStream({ prePauseText = null } = {}) {
    const events = [envelope('run_started', { question: 'Book a slot' }, { seq: 0 })];
    if (prePauseText !== null) {
      events.push(envelope('text_message_content', { text: prePauseText }, { seq: 1 }));
    }
    events.push(
      envelope('pause_requested', PAUSE_REQUESTED, { seq: 2 }),
      envelope('run_paused', { pause_id: PAUSE_REQUESTED.pause_id, kind: PAUSE_REQUESTED.kind }, { seq: 3 }),
      { usage_record: USAGE_RECORD }
    );
    return seamStream(events);
  }

  it('renders {paused: true, pause: {...}} with NO answer text', async () => {
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: pausedRunStream() });

    const response = await postQuery();

    expect(response.status).toBe(201);
    // NO answer text: a paused turn is not an answer — even partial text
    // streamed before the pause must never render as one.
    expect(response.body.response).toBe('');
    // The render block is DISPLAY-only: the payload's fields verbatim
    // (snake_case payload inside the additive keys), and NOTHING of the
    // server-side pair — the signed `continuation` (AD-12: a client holding
    // it could bypass the single-use gate) and the `decided` single-use
    // fact. Clients address the decision by pauseId.
    expect(response.body.paused).toBe(true);
    expect(response.body.pause).toEqual({
      pause_id: PAUSE_REQUESTED.pause_id,
      kind: PAUSE_REQUESTED.kind,
      items: PAUSE_REQUESTED.items,
      options: PAUSE_REQUESTED.options,
      minted_at: PAUSE_REQUESTED.minted_at,
      lifetime_s: PAUSE_REQUESTED.lifetime_s
    });
    // The body's metadata is the CLIENT projection of the persisted block:
    // the same two fields stay out of it too (the body IS a client-facing
    // carrier), while the persisted doc keeps them (pinned below).
    expect(response.body.metadata.agent_run.outcome).toBe('paused');
    expect(response.body.metadata.agent_run.pause).toEqual({
      pause_id: PAUSE_REQUESTED.pause_id,
      kind: PAUSE_REQUESTED.kind,
      items: PAUSE_REQUESTED.items,
      options: PAUSE_REQUESTED.options,
      minted_at: PAUSE_REQUESTED.minted_at,
      lifetime_s: PAUSE_REQUESTED.lifetime_s
    });
    expect(response.body.metadata.agent_run.usage_record).toEqual(USAGE_RECORD);
  });

  it('the signed continuation and the single-use fact reach NO client-facing byte of the response', async () => {
    // The whole-body sweep, not per-field: any carrier the render forgets
    // (a new additive key, a projection bug) turns this red. The persisted
    // doc is the ONE place both fields live.
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: pausedRunStream() });

    const response = await postQuery();

    expect(JSON.stringify(response.body)).not.toContain('continuation');
    expect(JSON.stringify(response.body)).not.toContain('"decided"');
  });

  it('the persisted doc carries the DISPLAY paused block — no continuation, no decided fact, the segment usage record', async () => {
    // ADR-017 D3: the payload carries no continuation and no single-use
    // fact — both live in the agent's store, keyed by the pause_id. The
    // persisted block is the display projection the client-facing
    // carriers render.
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: pausedRunStream() });

    await postQuery();

    expect(collections.update).toHaveBeenCalledTimes(1);
    const updateData = collections.update.mock.calls[0][1];
    expect(updateData.response).toBe('');
    // A paused turn is not an answered one: response '' + isAnswered true
    // would read as an empty answered turn (the streaming tail's pin too).
    expect(updateData.isAnswered).toBe(false);
    expect(updateData.metadata.agent_run.outcome).toBe('paused');
    expect(updateData.metadata.agent_run.pause).toEqual({
      pause_id: PAUSE_REQUESTED.pause_id,
      kind: PAUSE_REQUESTED.kind,
      items: PAUSE_REQUESTED.items,
      options: PAUSE_REQUESTED.options,
      minted_at: PAUSE_REQUESTED.minted_at,
      lifetime_s: PAUSE_REQUESTED.lifetime_s
    });
    expect(updateData.metadata.agent_run.usage_record).toEqual(USAGE_RECORD);
  });

  it('a paused turn clears the abstention overlay a pre-pause verdict set (the streaming lane parity)', async () => {
    // A verdict captured before the pause certifies nothing the paused block
    // can claim: the flag and its reason move together (the disconnect
    // path's precedent), never a decision beside a turn with no answer.
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('run_started', { question: 'Book a slot' }, { seq: 0 }),
        envelope('verdict', INSUFFICIENCY_VERDICT, { seq: 1 }),
        envelope('pause_requested', PAUSE_REQUESTED, { seq: 2 }),
        envelope('run_paused', { pause_id: PAUSE_REQUESTED.pause_id, kind: PAUSE_REQUESTED.kind }, { seq: 3 }),
        { usage_record: USAGE_RECORD }
      ])
    });

    await postQuery();

    const updateData = collections.update.mock.calls[0][1];
    expect(updateData.metadata.abstained).toBeNull();
    expect(updateData.metadata.abstention_reason).toBeUndefined();
  });

  it('a cut after pause_requested (no run_paused) is persisted as paused, never as a contradictory interrupted block', async () => {
    // The pause block is complete at pause_requested (the disconnect path
    // persists it decidable with no run_paused): the truncation rule must
    // exclude a captured pause, exactly as the streaming lane does.
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('run_started', { question: 'Book a slot' }, { seq: 0 }),
        envelope('pause_requested', PAUSE_REQUESTED, { seq: 1 })
      ])
    });

    await postQuery();

    const updateData = collections.update.mock.calls[0][1];
    expect(updateData.metadata.agent_run.outcome).toBe('paused');
    expect(updateData.metadata.answer_interrupted).toBeUndefined();
    expect(updateData.metadata.agent_run.pause.pause_id).toBe(PAUSE_REQUESTED.pause_id);
    expect(updateData.isAnswered).toBe(false);
  });

  it('a paused turn runs NO translation — the partial pre-pause text is not an answer to translate', async () => {
    // Production bug flipped red: the pre-pause partial text hit the
    // whole-answer translation leg (a GPU spend) whose result was then
    // discarded — spend with no delivery. A paused turn translates
    // nothing.
    // The suite's language-refusal test above leaves a throwing pair
    // resolver behind (clearAllMocks clears calls, not implementations) —
    // this pin needs the default resolution path.
    translationService.resolveLanguagePair.mockReset();
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: pausedRunStream({ prePauseText: 'Let me check the calendar…' })
    });

    const response = await postQuery({ context: { language: 'DE' } });

    expect(response.status).toBe(201);
    expect(createWholeAnswerTranslator).not.toHaveBeenCalled();
    // The V05 status stays out: no translation was asked for AND delivered
    // — a paused turn must not read as a translated one.
    expect(response.body.metadata.answer_translation_status).toBeUndefined();
    expect(response.body.metadata.translation_status).toBeUndefined();
  });

  it('the PRODUCER returns the DISPLAY block — no continuation, no decided fact (the egress strips)', async () => {
    // One projection per carrier: the producer's return (runAgentJsonTurn)
    // carries the persisted block verbatim — the same producer-full shape
    // its metadata field follows — and the CLIENT-facing strip lives at
    // query-service's tail (clientFacingMetadata, re-read by the pause
    // render). The strip is the LEGACY docs' guard now: a new block never
    // carries the pair (ADR-017 D3).
    const { runAgentJsonTurn } = require('../../services/agent-json-result');
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: pausedRunStream() });

    const result = await runAgentJsonTurn({
      queryService,
      queryData: { sessionId: 's1', messages: [{ role: 'user', content: 'Book a slot' }] },
      queryId: 'q1',
      headers: { authorization: `Bearer ${validToken}` },
      targetLanguage: null,
      turnStartTime: Date.now()
    });

    expect(result.paused).toBe(true);
    expect(result.pause).toEqual({
      pause_id: PAUSE_REQUESTED.pause_id,
      kind: PAUSE_REQUESTED.kind,
      items: PAUSE_REQUESTED.items,
      options: PAUSE_REQUESTED.options,
      minted_at: PAUSE_REQUESTED.minted_at,
      lifetime_s: PAUSE_REQUESTED.lifetime_s
    });
  });
});

describe('POST /api/queries — the run body plan and turn legs (the wire contract §1)', () => {
  it('carries the request plan verbatim when the request names one', async () => {
    // The frame writer's same pin, on the JSON entry: the two entries are
    // one wire contract, and a plan the streaming entry can carry the
    // JSON entry must carry too.
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });

    await postQuery({ messages: [{ role: 'user', content: 'Book me a slot Tuesday' }], plan: 'errand' });

    expect(axios.post).toHaveBeenCalledTimes(1);
    const [, body] = axios.post.mock.calls[0];
    // Forwarded verbatim — the core's RunRequestBody.plan names the
    // pipeline; the BFF never re-derives it.
    expect(body.plan).toBe('errand');
  });

  it('carries NO plan key on an ordinary question — the simple run, the wire unchanged', async () => {
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });

    await postQuery();

    const [, body] = axios.post.mock.calls[0];
    expect(body).not.toHaveProperty('plan');
  });

  it('carries turn_id — the queries doc key the mint minted, on EVERY run request', async () => {
    // §4.9: the core's idempotency derivation replaces the user with this
    // id, so a retried turn carries one identity — the JSON entry names it
    // exactly like the streaming entry does.
    // mockImplementation, not mockResolvedValue: the stream is consumable
    // once, and a second turn must get its own.
    axios.post.mockImplementation(() => Promise.resolve({ status: 200, headers: {}, data: answeredRunStream() }));

    await postQuery();
    expect(axios.post.mock.calls[0][1].turn_id).toBe('q1');
    // A second invocation would re-flip the same production line — the
    // JSON entry DROPS turn_id reds this assert regardless of the body's
    // other fields.
  });

  it('the persisted doc carries the plan beside the question (the decision endpoint replays it)', async () => {
    // initStreamQuery persists the plan for the streaming entry; the JSON
    // entry's doc carries it too — a pause decided on a JSON-triggered turn
    // must resume from a plan the doc names.
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });

    await postQuery({ plan: 'errand' });

    expect(collections.save).toHaveBeenCalledTimes(1);
    const savedDoc = collections.save.mock.calls[0][0];
    expect(savedDoc.plan).toBe('errand');
    expect(savedDoc.text).toBe('What is the tax rate?');
  });

  it('the persisted doc of an ordinary question carries NO plan key — the simple-run shape', async () => {
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });

    await postQuery();

    const savedDoc = collections.save.mock.calls[0][0];
    expect(savedDoc).not.toHaveProperty('plan');
  });
});
