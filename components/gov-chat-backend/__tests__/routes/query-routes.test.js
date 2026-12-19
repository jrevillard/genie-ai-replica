'use strict';

require('../setup-env');

process.env.OPEA_STREAMING = 'true';
process.env.CHATQNA_STREAM_TIMEOUT = '5000';

const { Readable } = require('stream');
const translationService = require('../../src/host/chat/translation-service');
const { AppError, NotFoundError, ValidationError } = require('../../src/domain/errors');

// Mock shared-lib — virtual because it only exists after Docker packaging
jest.mock('../../shared-lib', () => require('../mocks/shared-lib'), { virtual: true });
jest.mock('../../shared-lib/validation-utils', () => require('../mocks/shared-lib'), { virtual: true });

// Mock user-provisioning-service (used by middleware)
jest.mock('../../src/host/identity/user-provisioning-service', () => ({
  provisionUser: jest.fn(),
  initialize: jest.fn(),
  markUserAsDeleted: jest.fn()
}));

// Mock the TARGET service
jest.mock('../../src/host/chat/query-service', () => ({
  initStreamQuery: jest.fn(),
  finalizeStreamQuery: jest.fn(),
  parseChatQnASSELine: jest.fn(),
  createQuery: jest.fn(),
  getOwnedQuery: jest.fn(),
  addFeedback: jest.fn(),
  markQueryAsAnswered: jest.fn(),
  updateQueryResponseTime: jest.fn(),
  searchQueries: jest.fn(),
  getConversationsForQuery: jest.fn(),
  createConversationFromQuery: jest.fn(),
  linkQueryToMessage: jest.fn(),
  resolveAgentPause: jest.fn(),
  deleteQuery: jest.fn(),
  resolveFanoutPosture: jest.fn(),
  buildAgentCallerContext: jest.fn(),
  pickUserText: jest.fn(),
  agentRunTurns: jest.fn(),
  persistAgentRunStart: jest.fn(),
  persistRelayOutcome: jest.fn()
}));

// Mock axios (used directly by query-routes for streaming)
jest.mock('axios', () => ({
  post: jest.fn(),
  get: jest.fn()
}));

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
jest.mock('../../src/host/admin/analytics-service', () => ({}));
jest.mock('../../src/host/identity/user-profile-service', () => ({}));
jest.mock('../../src/host/catalog/service-category-service', () => ({}));
jest.mock('../../src/host/weather/weather-service', () => ({}));
jest.mock('../../src/host/chat/translation-service', () => ({
  translate: jest.fn(),
  translateMarkdown: jest.fn(),
  init: jest.fn(),
  createMarkdownTranslator: jest.fn(),
  resolveLanguagePair: jest.fn()
}));
jest.mock('../../src/host/chat/history/chat-history-service', () => ({}));
jest.mock('../../src/host/admin/database-operations-service', () => ({}));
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

// Mock swagger dependencies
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

// Mock keycloak-auth-middleware — allow pass-through, override for 401/403 tests
jest.mock('../../src/host/http/middleware/keycloak-auth-middleware', () => ({
  keycloakAuthMiddleware: {
    authenticate: jest.fn((req, res, next) => {
      req.user = { iss_sub: 'http://localhost:8080/realms/genie#user-123', _key: 'user-123' };
      next();
    }),
    requireAdmin: jest.fn((req, res, next) => next())
  }
}));

// Prevent process.exit during tests
const originalExit = process.exit;
beforeAll(() => {
  process.exit = jest.fn();
});
afterAll(() => {
  process.exit = originalExit;
});

const { createApp } = require('../../src/host/main');
const request = require('supertest');
const { createValidToken } = require('../fixtures/tokens');
const { defaultUser } = require('../fixtures/users');

const queryService = require('../../src/host/chat/query-service');
const axios = require('axios');
const { keycloakAuthMiddleware } = require('../../src/host/http/middleware/keycloak-auth-middleware');
const { context, propagation, trace } = require('@opentelemetry/api');

const validToken = createValidToken();
// The caller the auth mock attaches (the `iss#sub` composite the BFF stores).
const CALLER_ID = defaultUser.iss_sub;

let app;
beforeAll(() => {
  app = createApp({ services: { queryService } });
});

beforeEach(() => {
  jest.clearAllMocks();
  // clearAllMocks keeps implementations; every queryService mock resets so
  // no test inherits a previous stub.
  Object.values(queryService).forEach((fn) => fn.mockReset());
  keycloakAuthMiddleware.authenticate.mockImplementation((req, res, next) => {
    req.user = { iss_sub: CALLER_ID, _key: 'user-123' };
    next();
  });
  // The translator a resolved pair hands back. It delegates to the mocked
  // translateMarkdown, so a test that stubs the translation keeps working
  // whichever way the route reaches it.
  translationService.createMarkdownTranslator.mockImplementation((sourceLang, targetLang) => ({
    translate: jest.fn((content) => translationService.translateMarkdown(content, sourceLang, targetLang))
  }));
  // The pieces the agentic relay (proxyAgentRun) reads off the injected
  // service. Defaults mirror the real modules' fail-closed shapes; the tests
  // that care about a specific posture override the return value.
  queryService.resolveFanoutPosture.mockResolvedValue({
    available: false,
    mode: 'legacy',
    engaged: false,
    warnings: [],
    postureUnknown: false,
    authorizedGraphs: [],
    authz: null,
    stickyGraphs: [],
    legacyGraph: 'GRAPH',
    correlationId: null
  });
  queryService.buildAgentCallerContext.mockImplementation(() => ({
    // AUTHORIZATION only (#2502): the builder builds NO identity — the
    // agent service derives it from the bearer at its ingress.
    requested_graph_names: [],
    requested_repos: [],
    requested_labels: []
  }));
  queryService.pickUserText.mockImplementation((messages, explicit) => {
    if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
    const msgs = Array.isArray(messages) ? messages : [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i]?.role === 'user' && typeof msgs[i]?.content === 'string' && msgs[i].content.trim()) {
        return msgs[i].content.trim();
      }
    }
    return '';
  });
  queryService.agentRunTurns.mockReturnValue([]);
  process.env.OPEA_STREAMING = 'true';
});

// `tracingBaggage.withBaggage` scopes the correlation id to the chatqna request
// through context propagation. The SDK registers AsyncLocalStorageContextManager
// at startup, but NODE_ENV === 'test' short-circuits tracing.js, so without a
// context manager `context.with` degrades to a plain call and the baggage never
// becomes active — the code under test would be correct but untestable.
// Unregistered afterwards so the global does not leak to other suites.
beforeAll(() => {
  const { AsyncLocalStorageContextManager } = require('@opentelemetry/context-async-hooks');
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
});

afterAll(() => {
  context.disable();
});

function authGet(path) {
  return request(app).get(path).set('Authorization', `Bearer ${validToken}`);
}
function authPost(path, body) {
  return request(app).post(path).set('Authorization', `Bearer ${validToken}`).send(body);
}
function authPatch(path, body) {
  return request(app).patch(path).set('Authorization', `Bearer ${validToken}`).send(body);
}

// The client's SSE frames, parsed. ONE parse for the file: the error-frame
// contracts read the LAST frame, so the spelling of the parse is part of
// what they assert.
function framesOf(response) {
  return response.text
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)));
}

// Wait for the relay's stream listeners before driving the stream: an
// 'error' event with no listener crashes the worker instead of failing
// the test. ONE wait for the file — the bound is the same everywhere.
async function waitForStreamListeners(mockStream) {
  for (let i = 0; i < 100 && mockStream.listenerCount('data') === 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
}

// Kick the stream request off and hand back the response promise. supertest
// starts lazily (on .then) — the catch keeps the kick-off itself from
// rejecting the worker before the test awaits the response.
function startStream(body = {}) {
  const responsePromise = authPost('/api/queries/stream', {
    sessionId: 's1',
    messages: [{ role: 'user', content: 'hello' }],
    ...body
  });
  responsePromise.catch(() => {});
  return responsePromise;
}

// The ownership contract, once: the gate asks for the CALLER'S OWN doc, so
// the ownership comparison happens inside the read (a foreign doc never
// reaches the route) and the addressed write never runs. All five queryId
// routes share the ownedQueryOr404 gate; three of them — responsetime,
// feedback, answered — pin it through this helper, so none can drift to a
// different refusal shape unnoticed; GET /:queryId and the link route pin
// the same contract inline, and the conversation/agent-pause gates pin it
// at service level.
async function expectOwnershipRefusal(request, writeMock) {
  // A missing doc and a foreign doc are the same empty result, so the route
  // sees one refusal shape and the two 404 paths cost the same (#2423).
  queryService.getOwnedQuery.mockResolvedValue(null);
  const refusal = await request();

  // The read carries the owner: the route asks for ITS OWN doc, never for
  // the addressed one.
  expect(queryService.getOwnedQuery).toHaveBeenCalledWith('q1', CALLER_ID);

  expect(refusal.status).toBe(404);
  expect(refusal.body).toEqual({ message: 'Query not found' });
  expect(writeMock).not.toHaveBeenCalled();
}

// The strip contract, once: the projected pause block drops the legacy
// server-side pair (a pre-D3 persisted block still carries it — the strip
// is the legacy docs' guard now). toEqual treats an undefined-valued key
// as absent, so the equality asserts the removal of exactly `continuation`
// and `decided` — no more, no less.
function expectPauseStripped(pause) {
  expect(pause).toEqual({
    ...STORED_PAUSE,
    continuation: undefined,
    decided: undefined
  });
}

// ============================================================
// AC1.1: Auth guard — all endpoints require authentication
// ============================================================
describe('Auth guard', () => {
  it('should return 401 on PATCH /:queryId/responsetime without token', async () => {
    keycloakAuthMiddleware.authenticate.mockImplementation((req, res) => {
      res.status(401).json({ error: 'TOKEN_INVALID', message: 'Authentication required' });
    });

    const response = await request(app).patch('/api/queries/q1/responsetime').send({ responseTime: 100 });
    expect(response.status).toBe(401);
  });

  it('should return 401 on POST /stream without token', async () => {
    keycloakAuthMiddleware.authenticate.mockImplementation((req, res) => {
      res.status(401).json({ error: 'TOKEN_INVALID', message: 'Authentication required' });
    });

    const response = await request(app).post('/api/queries/stream').send({ sessionId: 's1' });
    expect(response.status).toBe(401);
  });

  it('should return 401 on POST / without token', async () => {
    keycloakAuthMiddleware.authenticate.mockImplementation((req, res) => {
      res.status(401).json({ error: 'TOKEN_INVALID', message: 'Authentication required' });
    });

    const response = await request(app).post('/api/queries').send({ sessionId: 's1' });
    expect(response.status).toBe(401);
  });

  it('should return 401 on GET /:queryId without token', async () => {
    keycloakAuthMiddleware.authenticate.mockImplementation((req, res) => {
      res.status(401).json({ error: 'TOKEN_INVALID', message: 'Authentication required' });
    });

    const response = await request(app).get('/api/queries/q1');
    expect(response.status).toBe(401);
  });

  it('should return 401 on POST /:queryId/feedback without token', async () => {
    keycloakAuthMiddleware.authenticate.mockImplementation((req, res) => {
      res.status(401).json({ error: 'TOKEN_INVALID', message: 'Authentication required' });
    });

    const response = await request(app).post('/api/queries/q1/feedback').send({ rating: 5 });
    expect(response.status).toBe(401);
  });
});

// ============================================================
// AC1.2: PATCH /:queryId/responsetime
// ============================================================
describe('PATCH /:queryId/responsetime', () => {
  it('should return 200 on success', async () => {
    queryService.getOwnedQuery.mockResolvedValue({ _key: 'q1', userId: CALLER_ID });
    const updated = { _key: 'q1', responseTime: 250 };
    queryService.updateQueryResponseTime.mockResolvedValue(updated);

    const response = await authPatch('/api/queries/q1/responsetime', { responseTime: 250 });

    expect(response.status).toBe(200);
    expect(response.body).toEqual(updated);
    expect(queryService.updateQueryResponseTime).toHaveBeenCalledWith('q1', 250);
  });

  it('should strip the pause block from the returned document', async () => {
    queryService.getOwnedQuery.mockResolvedValue({ _key: 'q1', userId: CALLER_ID });
    queryService.updateQueryResponseTime.mockResolvedValue({
      _key: 'q1',
      metadata: { agent_run: { pause: STORED_PAUSE } }
    });

    const response = await authPatch('/api/queries/q1/responsetime', { responseTime: 250 });

    expect(response.status).toBe(200);
    expectPauseStripped(response.body.metadata.agent_run.pause);
  });

  it('should answer a foreign query exactly as a missing one (404) and never write either', async () => {
    await expectOwnershipRefusal(
      () => authPatch('/api/queries/q1/responsetime', { responseTime: 250 }),
      queryService.updateQueryResponseTime
    );
  });

  it('should return 400 when responseTime is missing', async () => {
    const response = await authPatch('/api/queries/q1/responsetime', {});

    expect(response.status).toBe(400);
    expect(response.body.message).toContain('required');
  });

  it('should accept responseTime of 0', async () => {
    queryService.getOwnedQuery.mockResolvedValue({ _key: 'q1', userId: CALLER_ID });
    const updated = { _key: 'q1', responseTime: 0 };
    queryService.updateQueryResponseTime.mockResolvedValue(updated);

    const response = await authPatch('/api/queries/q1/responsetime', { responseTime: 0 });

    expect(response.status).toBe(200);
    expect(response.body).toEqual(updated);
    expect(queryService.updateQueryResponseTime).toHaveBeenCalledWith('q1', 0);
  });

  it('should return 500 via next(error) on service failure', async () => {
    queryService.getOwnedQuery.mockResolvedValue({ _key: 'q1', userId: CALLER_ID });
    queryService.updateQueryResponseTime.mockRejectedValue(new Error('DB error'));

    const response = await authPatch('/api/queries/q1/responsetime', { responseTime: 250 });

    expect(response.status).toBe(500);
  });

  it('answers 404, not 500, when the doc vanishes between the gate and the write (#2446)', async () => {
    // The gate read the doc; the write re-fetches it. A concurrent purge in
    // between surfaces from the service as the typed NotFoundError (the
    // driver's 1202, mapped at the service boundary) and the route renders it
    // as the same 404 the gate answers.
    queryService.getOwnedQuery.mockResolvedValue({ _key: 'q1', userId: CALLER_ID });
    queryService.updateQueryResponseTime.mockRejectedValue(new NotFoundError('Query not found'));

    const response = await authPatch('/api/queries/q1/responsetime', { responseTime: 250 });

    expect(response.status).toBe(404);
    expect(response.body).toEqual({ message: 'Query not found' });
  });
});

// ============================================================
// AC1.3: POST /stream (SSE)
// ============================================================
describe('POST /stream', () => {
  afterEach(() => {
    delete process.env.STREAMING_TRANSLATION_ENABLED;
  });
  it('should return 501 when OPEA_STREAMING is false', async () => {
    process.env.OPEA_STREAMING = 'false';

    const response = await authPost('/api/queries/stream', { sessionId: 's1' });

    expect(response.status).toBe(501);
    expect(response.body.error).toBe('STREAMING_DISABLED');
  });

  it('should return 500 on stream setup error', async () => {
    queryService.initStreamQuery.mockRejectedValue(new Error('Init stream failed'));

    const response = await authPost('/api/queries/stream', { sessionId: 's1' });

    expect(response.status).toBe(500);
    expect(response.body.error).toBe('STREAM_ERROR');
    // The setup throw is no upstream answer: the lane's exact sentence
    // answers, never any raw text (#2906).
    expect(response.body.message).toBe('the upstream stream ended without an answer');
  });

  it('maps a typed error through its own statusCode and code', async () => {
    // The general typed-error passthrough: an error that declares its own
    // status and machine-readable code renders as that status — a named,
    // intentional state, never the 500 unexpected-fault class below.
    const typed = new Error('the named condition');
    typed.code = 'NAMED_CONDITION';
    typed.statusCode = 503;
    queryService.initStreamQuery.mockRejectedValue(typed);

    const response = await authPost('/api/queries/stream', { sessionId: 's1' });

    expect(response.status).toBe(503);
    expect(response.body.error).toBe('NAMED_CONDITION');
  });

  it('should return 504 on timeout/abort', async () => {
    const abortError = new Error('Timeout');
    abortError.code = 'ECONNABORTED';
    queryService.initStreamQuery.mockRejectedValue(abortError);

    const response = await authPost('/api/queries/stream', { sessionId: 's1' });

    expect(response.status).toBe(504);
    expect(response.body.error).toBe('CHATQNA_UNAVAILABLE');
  });

  it('should stream SSE events from OPEA', async () => {
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q1',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] }
    });

    queryService.parseChatQnASSELine.mockImplementation((data) => {
      const parsed = JSON.parse(data);
      return parsed;
    });

    queryService.finalizeStreamQuery.mockResolvedValue(undefined);

    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }],
      context: { language: 'EN' }
    });

    // Wait for SSE headers to be set, then push data
    await new Promise((resolve) => setTimeout(resolve, 50));

    mockStream.push('data: {"type":"chunk","content":"Hello"}\n\n');
    mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
    mockStream.push(null);

    const response = await responsePromise;
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('text/event-stream');
  });

  it('forwards a multi-byte character split across chunks intact (#2781)', async () => {
    // TCP may cut inside a UTF-8 sequence: a raw chunk coerced on its own
    // turns the halves into U+FFFD in the answer forwarded to the client.
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q1',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] }
    });
    queryService.parseChatQnASSELine.mockImplementation((data) => JSON.parse(data));
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }],
      context: { language: 'EN' }
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    const line = Buffer.from('data: {"type":"chunk","content":"précise"}\n\n', 'utf8');
    const cut = line.indexOf(Buffer.from('é')) + 1; // inside the 2-byte é
    mockStream.push(line.subarray(0, cut));
    mockStream.push(line.subarray(cut));
    mockStream.push(null);

    const response = await responsePromise;
    expect(response.text).toContain('précise');
    expect(response.text).not.toContain('\uFFFD');
  });

  it('finishes the SSE response when the upstream ends with no content frames', async () => {
    // An upstream that ends with no content frames must still END the
    // response (gating the end handler on non-empty text held the request
    // slot open with keepalive comments forever). MERGE RECONCILIATION: the
    // PRD branch pins the terminal shape for this input as the error
    // contract (an error frame, no metadata/done, no finalize of an empty
    // answer); this test's original metadata+done expectation came from the
    // same no-hang fix and is superseded by that deliberate, separately
    // tested contract. Shared intent asserted here: the response completes.
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q1',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] }
    });
    queryService.parseChatQnASSELine.mockImplementation((data) => JSON.parse(data));
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }],
      context: { language: 'EN' }
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    mockStream.push(null);

    const response = await responsePromise;
    expect(response.text).toContain('"type":"error"');
    expect(response.text).toContain('CHATQNA_STREAM_ERROR');
    expect(queryService.finalizeStreamQuery).not.toHaveBeenCalled();
  });

  it('posts to the upstream the service resolved, never to one from the request body', async () => {
    // The `nosemgrep` annotations on these axios.post sinks rest on this: the
    // route takes the upstream from initStreamQuery — env-derived, pinned in
    // query-service.test.js — and never from req.body. The body fields below
    // would win if the route consulted them, so they are sent on purpose.
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q1',
      opeaUrl: 'http://chatqna.internal:8899/v1/chatqna',
      opeaPayload: { messages: [] }
    });

    queryService.parseChatQnASSELine.mockImplementation((data) => JSON.parse(data));
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);

    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }],
      context: { language: 'EN' },
      opeaUrl: 'http://169.254.169.254/latest/meta-data/',
      baseURL: 'http://169.254.169.254',
      host: '169.254.169.254',
      url: 'http://169.254.169.254'
    });

    await new Promise((resolve) => setTimeout(resolve, 50));
    mockStream.push('data: {"type":"chunk","content":"Hello"}\n\n');
    mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
    mockStream.push(null);
    await responsePromise;

    expect(axios.post).toHaveBeenCalledTimes(1);
    expect(axios.post).toHaveBeenCalledWith(
      'http://chatqna.internal:8899/v1/chatqna',
      // The payload the service built, not the one in the request body: the
      // body carries a non-empty `messages`, so a merge or substitution here
      // would change it.
      expect.objectContaining({ messages: [] }),
      expect.any(Object)
    );
  });

  it('should stream the target-language translation when STREAMING_TRANSLATION_ENABLED (#829)', async () => {
    process.env.STREAMING_TRANSLATION_ENABLED = '1';
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q1',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] }
    });
    queryService.parseChatQnASSELine.mockImplementation((data) => JSON.parse(data));
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);

    // translateMarkdown returns the translated unit (AST-based; structure
    // preserved). The streaming path appends the original separator verbatim.
    translationService.init.mockResolvedValue(undefined);
    translationService.translateMarkdown.mockImplementation(async (content) => `[ES]${content}`);

    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hola' }],
      context: { language: 'es' }
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    // EN answer with a sentence boundary so the unit commits to the translator.
    mockStream.push('data: {"type":"chunk","content":"Hello world. "}\n\n');
    mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
    mockStream.push(null);

    const response = await responsePromise;
    expect(response.status).toBe(200);
    const body = response.text || '';
    // The streamed chunk is the TRANSLATED unit, not the EN source. The trailing
    // space separator is re-appended verbatim after the translated content.
    expect(body).toContain('[ES]Hello world. ');
    // The streaming path must NOT emit a post-stream 'translation' event.
    expect(body).not.toMatch(/"type":"translation"/);
    delete process.env.STREAMING_TRANSLATION_ENABLED;
  });

  it('resolves the language once per request and translates every unit through it (#1104)', async () => {
    process.env.STREAMING_TRANSLATION_ENABLED = '1';
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q1',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] }
    });
    queryService.parseChatQnASSELine.mockImplementation((data) => JSON.parse(data));
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);
    translationService.init.mockResolvedValue(undefined);
    translationService.translateMarkdown.mockImplementation(async (content) => `[ES]${content}`);

    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hola' }],
      context: { language: 'es' }
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    mockStream.push('data: {"type":"chunk","content":"First para. "}\n\n');
    mockStream.push('data: {"type":"chunk","content":"Second para. "}\n\n');
    mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
    mockStream.push(null);

    const response = await responsePromise;
    expect(response.status).toBe(200);

    // The languages cannot change between two units of one request, so the
    // pair is resolved once and the translator it produced does the rest.
    expect(translationService.createMarkdownTranslator).toHaveBeenCalledTimes(1);
    expect(translationService.createMarkdownTranslator).toHaveBeenCalledWith('en', 'es');
    const translator = translationService.createMarkdownTranslator.mock.results[0].value;
    expect(translator.translate).toHaveBeenCalledTimes(2);
    delete process.env.STREAMING_TRANSLATION_ENABLED;
  });

  it('keeps a translation payload inside one SSE frame — no forged event can escape it (#1096)', async () => {
    // The `nosemgrep` on this sink rests on `JSON.stringify` escaping newlines, so
    // a value cannot terminate the `data:` frame or open a second one. This
    // asserts the property instead of asserting the comment: the payload below
    // tries to end the frame and forge an event of its own.
    process.env.STREAMING_TRANSLATION_ENABLED = '1';
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q1',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] }
    });
    queryService.parseChatQnASSELine.mockImplementation((data) => JSON.parse(data));
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);
    translationService.init.mockResolvedValue(undefined);
    const forged = 'Hola.\n\ndata: {"type":"chunk","content":"forged"}\n\n';
    translationService.translateMarkdown.mockImplementation(async () => forged);

    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hola' }],
      context: { language: 'es' }
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    mockStream.push('data: {"type":"chunk","content":"Hello world. "}\n\n');
    mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
    mockStream.push(null);

    const response = await responsePromise;
    const body = response.text || '';
    const frames = body
      .split('\n\n')
      .filter((frame) => frame.startsWith('data: '))
      .map((frame) => JSON.parse(frame.slice('data: '.length)));

    const chunkContents = frames.filter((event) => event.type === 'chunk').map((event) => event.content);

    // The forged text arrived as string content of one frame...
    expect(chunkContents.join('\n\n')).toContain('data: {"type":"chunk","content":"forged"}');
    // ...and never became a frame of its own: had the newline not been escaped,
    // the inner object would have been split out and parsed as its own event.
    expect(chunkContents).not.toContain('forged');
    delete process.env.STREAMING_TRANSLATION_ENABLED;
  });

  it('should fall back to the EN unit and report the failure on done', async () => {
    process.env.STREAMING_TRANSLATION_ENABLED = '1';
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q1',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] }
    });
    queryService.parseChatQnASSELine.mockImplementation((data) => JSON.parse(data));
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);
    translationService.init.mockResolvedValue(undefined);
    // Translator fails -> the catch emits the original EN unit as a fallback.
    translationService.translateMarkdown.mockRejectedValue(new Error('vLLM down'));

    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hola' }],
      context: { language: 'es' }
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    mockStream.push('data: {"type":"chunk","content":"Hello world. "}\n\n');
    mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
    mockStream.push(null);

    const response = await responsePromise;
    expect(response.status).toBe(200);
    const body = response.text || '';
    expect(body).toContain('Hello world');
    expect(body).not.toMatch(/"type":"translation"/);
    // The EN unit is already on the wire and cannot be recalled, so the
    // failure has to reach the client somehow. It travels on `done` because an
    // `error` frame is terminal for the client: it stops reading the stream
    // and reports the whole system as down.
    expect(body).toMatch(/"type":"done","queryId":"q1","translationFailed":true/);
    // Not an `error` frame — that would truncate the answer and raise a
    // system-down notification for a translation-only failure.
    expect(body).not.toMatch(/"type":"error"/);
    delete process.env.STREAMING_TRANSLATION_ENABLED;
  });

  it('keeps the EN unit and reports the failure on done when the translation comes back empty', async () => {
    // An empty translation is a failed translation. Handing the empty string
    // back as the unit would leave the user with a hole where the answer was,
    // and it would look like a translated answer. The EN unit goes out and the
    // failure travels on `done`.
    process.env.STREAMING_TRANSLATION_ENABLED = '1';
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q1',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] }
    });
    queryService.parseChatQnASSELine.mockImplementation((data) => JSON.parse(data));
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);
    translationService.init.mockResolvedValue(undefined);
    translationService.translateMarkdown.mockImplementation(async () => '');

    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hola' }],
      context: { language: 'es' }
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    mockStream.push('data: {"type":"chunk","content":"Hello world. "}\n\n');
    mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
    mockStream.push(null);

    const response = await responsePromise;
    expect(response.status).toBe(200);
    const body = response.text || '';
    // The answer the client reads is the English one, not an empty unit.
    expect(body).toContain('Hello world');
    expect(body).toMatch(/"type":"done","queryId":"q1","translationFailed":true/);
    delete process.env.STREAMING_TRANSLATION_ENABLED;
  });

  it('should flush a trailing partial unit at stream end (#829)', async () => {
    process.env.STREAMING_TRANSLATION_ENABLED = '1';
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q1',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] }
    });
    queryService.parseChatQnASSELine.mockImplementation((data) => JSON.parse(data));
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);
    translationService.init.mockResolvedValue(undefined);
    translationService.translateMarkdown.mockImplementation(async (content) => `[ES]${content}`);

    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hola' }],
      context: { language: 'es' }
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    // A complete sentence (committed at boundary) + a trailing partial (flushed at done).
    mockStream.push('data: {"type":"chunk","content":"Sentence one. "}\n\n');
    mockStream.push('data: {"type":"chunk","content":"partial trailing"}\n\n');
    mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
    mockStream.push(null);

    const response = await responsePromise;
    expect(response.status).toBe(200);
    const body = response.text || '';
    // Both the boundary-committed unit and the trailing partial are translated.
    expect(body).toContain('[ES]Sentence one');
    expect(body).toContain('[ES]partial trailing');
    expect(translationService.translateMarkdown).toHaveBeenCalledTimes(2);
    // The committed unit's content excludes the trailing separator (the space
    // is re-appended by the route, not passed to the translator).
    expect(translationService.translateMarkdown.mock.calls[0][0]).toBe('Sentence one.');
    delete process.env.STREAMING_TRANSLATION_ENABLED;
  });

  it('should degrade to direct EN forwarding after a streaming translation unit failure (#829)', async () => {
    process.env.STREAMING_TRANSLATION_ENABLED = '1';
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q1',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] }
    });
    queryService.parseChatQnASSELine.mockImplementation((data) => JSON.parse(data));
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);
    translationService.init.mockResolvedValue(undefined);
    translationService.translateMarkdown.mockRejectedValue(new Error('GPU down'));

    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hola' }],
      context: { language: 'es' }
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    // First chunk: complete sentence → translateMarkdown fails → degradation flag set
    mockStream.push('data: {"type":"chunk","content":"First sentence. "}\n\n');
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Second chunk: should be forwarded DIRECTLY (not buffered/translated)
    mockStream.push('data: {"type":"chunk","content":"Raw English"}\n\n');
    mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
    mockStream.push(null);

    const response = await responsePromise;
    expect(response.status).toBe(200);
    const body = response.text || '';
    // Both texts present (EN fallback for failed unit + direct-forwarded chunk)
    expect(body).toContain('First sentence');
    expect(body).toContain('Raw English');
    // No post-stream translation event (streaming path skipPostStreamTranslation=true)
    expect(body).not.toMatch(/"type":"translation"/);
    delete process.env.STREAMING_TRANSLATION_ENABLED;
  });

  it('keeps the buffered tail in order when the streaming translation fails', async () => {
    // The failure happens while the answer is still being written. The English
    // that is buffered but not committed is OLDER than the chunks that follow
    // it, so it has to reach the client first — otherwise the answer reads out
    // of order and the tail lands at the very end, after the remainder.
    process.env.STREAMING_TRANSLATION_ENABLED = '1';
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q1',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] }
    });
    queryService.parseChatQnASSELine.mockImplementation((data) => JSON.parse(data));
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);
    translationService.init.mockResolvedValue(undefined);
    // The translation of the first unit stays in flight: the failure has to
    // land on a chosen moment, not on the first await.
    let failFirstUnit;
    const firstUnit = new Promise((resolve, reject) => {
      failFirstUnit = reject;
    });
    translationService.translateMarkdown.mockImplementationOnce(() => firstUnit);

    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ data: mockStream });

    // .end() starts the request right away: awaiting the Test object would
    // only send it at the end of the test, long after the stream was pushed.
    const responsePromise = new Promise((resolve, reject) => {
      authPost('/api/queries/stream', {
        sessionId: 's1',
        messages: [{ role: 'user', content: 'hola' }],
        context: { language: 'es' }
      }).end((err, res) => (err ? reject(err) : resolve(res)));
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    // A complete unit: it is committed to the translator.
    mockStream.push('data: {"type":"chunk","content":"First sentence. "}\n\n');
    await new Promise((resolve) => setTimeout(resolve, 50));
    // A partial unit: no boundary yet, so it stays buffered — and the
    // translation of the first unit is still in flight, so the failure is not
    // known yet.
    mockStream.push('data: {"type":"chunk","content":"Buffered tail"}\n\n');
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Now the translation fails.
    failFirstUnit(new Error('GPU down'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The next chunk goes out directly, in English.
    mockStream.push('data: {"type":"chunk","content":"Raw English"}\n\n');
    mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
    mockStream.push(null);

    const response = await responsePromise;
    expect(response.status).toBe(200);
    const body = response.text || '';
    // Nothing is lost: the buffered tail is part of the answer.
    expect(body).toContain('Buffered tail');
    expect(body).toContain('Raw English');
    // And it is not emitted after the chunk that follows it.
    expect(body.indexOf('Buffered tail')).toBeLessThan(body.indexOf('Raw English'));
    delete process.env.STREAMING_TRANSLATION_ENABLED;
  });

  it('does not send a queued unit to the translator after the streaming translation failed', async () => {
    // A unit committed while the previous one was still being translated is
    // queued behind it. Once the translation failed, the answer is English for
    // the remainder: the queued unit must not be sent to the translator again,
    // or a half-translated answer is what the user reads.
    process.env.STREAMING_TRANSLATION_ENABLED = '1';
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q1',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] }
    });
    queryService.parseChatQnASSELine.mockImplementation((data) => JSON.parse(data));
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);
    translationService.init.mockResolvedValue(undefined);
    let failFirstUnit;
    const firstUnit = new Promise((resolve, reject) => {
      failFirstUnit = reject;
    });
    translationService.translateMarkdown.mockImplementationOnce(() => firstUnit);

    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ data: mockStream });

    // .end() starts the request right away: awaiting the Test object would
    // only send it at the end of the test, long after the stream was pushed.
    const responsePromise = new Promise((resolve, reject) => {
      authPost('/api/queries/stream', {
        sessionId: 's1',
        messages: [{ role: 'user', content: 'hola' }],
        context: { language: 'es' }
      }).end((err, res) => (err ? reject(err) : resolve(res)));
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The first unit is committed and its translation is in flight.
    mockStream.push('data: {"type":"chunk","content":"Alpha. "}\n\n');
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The second unit is committed too: it is queued behind the first one.
    mockStream.push('data: {"type":"chunk","content":"Beta. "}\n\n');
    await new Promise((resolve) => setTimeout(resolve, 50));
    failFirstUnit(new Error('GPU down'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
    mockStream.push(null);

    const response = await responsePromise;
    expect(response.status).toBe(200);
    const body = response.text || '';
    // The queued unit is part of the answer, in English.
    expect(body).toContain('Alpha');
    expect(body).toContain('Beta');
    // And it did not go through the translator a second time.
    expect(translationService.translateMarkdown).toHaveBeenCalledTimes(1);
    delete process.env.STREAMING_TRANSLATION_ENABLED;
  });

  it('keeps the answer complete and in order when the translation fails before the last unit', async () => {
    // The translation fails while the stream is still running. The units that
    // follow it are not translated, but they must still reach the client in
    // the order the answer was written: a unit queued but not yet written
    // would otherwise land after the remainder that follows it, or after the
    // response has ended (which drops it).
    process.env.STREAMING_TRANSLATION_ENABLED = '1';
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q1',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] }
    });
    queryService.parseChatQnASSELine.mockImplementation((data) => JSON.parse(data));
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);
    translationService.init.mockResolvedValue(undefined);
    // The translator signals that it was called, so the test waits for the
    // route to have processed the first chunk instead of guessing with a
    // timeout: the failure must be known BEFORE the last chunk arrives, and
    // the last chunk and the end of the stream must arrive in the SAME read
    // (that is what leaves a queued unit in flight when the response ends).
    let translatorCalled;
    const translatorCalledPromise = new Promise((resolve) => {
      translatorCalled = resolve;
    });
    translationService.translateMarkdown.mockImplementation(async () => {
      translatorCalled();
      throw new Error('translator unreachable');
    });

    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ data: mockStream });

    // .end() starts the request right away: awaiting the Test object would
    // only send it at the end of the test, long after the stream was pushed.
    const responsePromise = new Promise((resolve, reject) => {
      authPost('/api/queries/stream', {
        sessionId: 's1',
        messages: [{ role: 'user', content: 'hola' }],
        context: { language: 'zz' }
      }).end((err, res) => (err ? reject(err) : resolve(res)));
    });
    mockStream.push('data: {"type":"chunk","content":"First sentence. "}\n\n');
    // The first unit is refused, and the refusal is known before the next
    // chunk arrives.
    await translatorCalledPromise;
    await new Promise((resolve) => setImmediate(resolve));
    // The last unit and the end of the stream arrive in the same read.
    mockStream.push(
      'data: {"type":"chunk","content":"Second sentence. Tail"}\n\ndata: {"type":"done","queryId":"q1"}\n\n'
    );
    mockStream.push(null);

    const response = await responsePromise;
    expect(response.status).toBe(200);
    const body = response.text || '';
    expect(body).toContain('First sentence');
    // The unit queued when the refusal was already known must not be dropped
    // when the response ends.
    expect(body).toContain('Second sentence');
    expect(body).toContain('Tail');
    // The remainder must not overtake the unit it follows.
    expect(body.indexOf('Second sentence')).toBeLessThan(body.indexOf('Tail'));
    delete process.env.STREAMING_TRANSLATION_ENABLED;
  });

  it('reports a failure on done when the post-stream translation fails', async () => {
    // The post-stream path (streaming translation off) translates the whole
    // answer once the stream ended. When the translator fails, the answer
    // still reaches the client — in English — and the failure travels on
    // `done`, where the client expects the stream to end. The answer is never
    // silently left in a language the client did not ask for.
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q1',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] }
    });
    queryService.parseChatQnASSELine.mockImplementation((data) => JSON.parse(data));
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);
    translationService.init.mockResolvedValue(undefined);
    translationService.translateMarkdown.mockRejectedValue(new Error('translator unreachable'));

    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hola' }],
      context: { language: 'fr' }
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    mockStream.push('data: {"type":"chunk","content":"Hello world. "}\n\n');
    mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
    mockStream.push(null);

    const response = await responsePromise;
    expect(response.status).toBe(200);
    const body = response.text || '';
    expect(body).toContain('Hello world');
    expect(body).not.toMatch(/"type":"translation"/);
    expect(body).toMatch(/"translationFailed":true/);
    // Not an `error` frame: the client treats that as terminal and reports
    // the whole system as down, which only the translator failing does not mean.
    expect(body).not.toMatch(/"type":"error"/);
  });

  it('reports a failure on done when the post-stream translation comes back empty', async () => {
    // The model returned nothing for the whole answer. The answer the client
    // already has is the English one; writing an empty translation frame would
    // replace it with nothing. The failure travels on `done`.
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q1',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] }
    });
    queryService.parseChatQnASSELine.mockImplementation((data) => JSON.parse(data));
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);
    translationService.init.mockResolvedValue(undefined);
    translationService.translateMarkdown.mockImplementation(async () => '   ');

    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hola' }],
      context: { language: 'fr' }
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    mockStream.push('data: {"type":"chunk","content":"Hello world. "}\n\n');
    mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
    mockStream.push(null);

    const response = await responsePromise;
    expect(response.status).toBe(200);
    const body = response.text || '';
    expect(body).toContain('Hello world');
    // No translation frame: an empty one would replace the answer with nothing.
    expect(body).not.toMatch(/"type":"translation"/);
    expect(body).toMatch(/"translationFailed":true/);
  });

  it('should preserve inter-unit paragraph breaks (\\n\\n) during streaming (#829)', async () => {
    // Regression guard for the formatting bug: the separator between units must
    // be passed through verbatim so paragraphs/lists survive streaming. The EN
    // answer arrives as two paragraphs; the output must keep the "\n\n" between
    // the translated units (model never sees the separator).
    process.env.STREAMING_TRANSLATION_ENABLED = '1';
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q1',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] }
    });
    queryService.parseChatQnASSELine.mockImplementation((data) => JSON.parse(data));
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);
    translationService.init.mockResolvedValue(undefined);
    translationService.translateMarkdown.mockImplementation(async (content) => `[ES]${content}`);

    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hola' }],
      context: { language: 'es' }
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Two paragraphs, each ending in a blank line (markdown paragraph separator).
    mockStream.push('data: {"type":"chunk","content":"First para.\\n\\n"}\n\n');
    mockStream.push('data: {"type":"chunk","content":"Second para.\\n\\n"}\n\n');
    mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
    mockStream.push(null);

    const response = await responsePromise;
    expect(response.status).toBe(200);
    const body = response.text || '';
    // JSON-stringified in the SSE body, so \n appears escaped as the two chars
    // backslash-n. The separator between translated units is intact.
    expect(body).toContain('[ES]First para.\\n\\n');
    expect(body).toContain('[ES]Second para.');
    // The translator only ever receives the content (no separator leaked in).
    expect(translationService.translateMarkdown).toHaveBeenCalledWith('First para.', 'en', 'es');
    delete process.env.STREAMING_TRANSLATION_ENABLED;
  });

  it('should forward Authorization header to ChatQnA', async () => {
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q1',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] },
      authHeaders: { authorization: 'Bearer test-token-123' }
    });
    queryService.parseChatQnASSELine.mockImplementation((data) => JSON.parse(data));
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);

    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }],
      context: { language: 'EN' }
    });

    await new Promise((resolve) => setTimeout(resolve, 50));
    mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
    mockStream.push(null);
    await responsePromise;

    // Verify Authorization header is forwarded to ChatQnA
    expect(axios.post).toHaveBeenCalledWith(
      'http://chatqna:8888/v1/chatqna',
      expect.any(Object),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer test-token-123'
        })
      })
    );
  });
});

// ============================================================
// The language boundary on the chat path
// ============================================================
describe('the language the client asked for', () => {
  const { UnsupportedLanguageError } = require('../../src/domain/translation/unsupported-language');

  // The two paths refuse differently: the streamed one resolves the pair by
  // building a translator, the non-streamed one resolves it without building
  // anything. Both refusals come from the same language map, so a refusal is
  // stubbed on both.
  const refusesTheLanguage = () => {
    translationService.createMarkdownTranslator.mockImplementation(() => {
      throw new UnsupportedLanguageError('target');
    });
    translationService.resolveLanguagePair.mockImplementation(() => {
      throw new UnsupportedLanguageError('target');
    });
  };

  it('refuses a request whose language the deployment cannot serve', async () => {
    refusesTheLanguage();

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hola' }],
      context: { language: 'zz' }
    });

    expect(response.status).toBe(400);
    expect(response.body.message).toMatch(/unsupported target language/i);
    // The code is what the client reads to tell a refusal from a failure.
    expect(response.body.error).toBe('UNSUPPORTED_LANGUAGE');
  });

  it('generates nothing when it refuses the request', async () => {
    refusesTheLanguage();

    await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hola' }],
      context: { language: 'zz' }
    });

    // Nothing was asked of chatqna and no stream was opened: the answer is
    // never produced in a language the caller did not ask for.
    expect(queryService.initStreamQuery).not.toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
  });

  it('never echoes the language the caller wrote back', async () => {
    refusesTheLanguage();

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hola' }],
      context: { language: 'zz' }
    });

    // The response names the refused side, never the value the caller sent:
    // a value that came back in the answer could be handed on to a model.
    expect(JSON.stringify(response.body)).not.toContain('zz');
  });

  it('refuses the same request on the non-streaming route', async () => {
    refusesTheLanguage();

    const response = await authPost('/api/queries', {
      sessionId: 's1',
      text: 'hola',
      context: { language: 'zz' }
    });

    expect(response.status).toBe(400);
    expect(response.body.message).toMatch(/unsupported target language/i);
    expect(response.body.error).toBe('UNSUPPORTED_LANGUAGE');
    expect(queryService.createQuery).not.toHaveBeenCalled();
  });

  it('lets a request through when the deployment can serve the language', async () => {
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q1',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] }
    });
    queryService.parseChatQnASSELine.mockImplementation((data) => JSON.parse(data));
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);

    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hola' }],
      context: { language: 'fr' }
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
    mockStream.push(null);

    const response = await responsePromise;
    expect(response.status).toBe(200);
    expect(translationService.createMarkdownTranslator).toHaveBeenCalledWith('en', 'fr');
  });

  it('translates into the language the caller padded with spaces', async () => {
    // 40 spaces of padding: the code is beyond the normalization bound, so a
    // language cut before it is trimmed is a language that disappears — and
    // the request is then answered in English without ever being refused.
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q1',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] }
    });
    queryService.parseChatQnASSELine.mockImplementation((data) => JSON.parse(data));
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);

    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hola' }],
      context: { language: `${' '.repeat(40)}fr` }
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
    mockStream.push(null);

    const response = await responsePromise;
    expect(response.status).toBe(200);
    expect(translationService.createMarkdownTranslator).toHaveBeenCalledWith('en', 'fr');
  });

  it('asks the service to detect the language when the caller asked for "auto"', async () => {
    // "auto" is not a language to answer in: it asks the service to detect
    // the language the conversation is written in. Refusing it would refuse
    // a request the chatqna service answers, and translating into it would
    // answer in a language nobody named.
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q1',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] }
    });
    queryService.parseChatQnASSELine.mockImplementation((data) => JSON.parse(data));
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);

    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hola' }],
      context: { language: 'auto' }
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
    mockStream.push(null);

    const response = await responsePromise;
    expect(response.status).toBe(200);
    expect(translationService.createMarkdownTranslator).not.toHaveBeenCalled();
  });

  it('does not build a translator for a request it does not translate', async () => {
    // The answer of a non-streamed request is translated by the chatqna
    // service: the backend only checks the language. A translator built here
    // would be one the path never uses.
    translationService.resolveLanguagePair.mockImplementation(() => ({
      sourceLang: 'en',
      targetLang: 'fr',
      sourceLangCode: 'en',
      targetLangCode: 'fr_FR'
    }));
    queryService.createQuery.mockResolvedValue({ _key: 'q1', text: 'hola', sessionId: 's1' });

    const response = await authPost('/api/queries', {
      sessionId: 's1',
      text: 'hola',
      context: { language: 'fr' }
    });

    expect(response.status).toBe(201);
    expect(translationService.resolveLanguagePair).toHaveBeenCalledWith('en', 'fr');
    expect(translationService.createMarkdownTranslator).not.toHaveBeenCalled();
  });

  it('does not refuse the request when the translator is not ready', async () => {
    // The check could not run: the language was not refused, the translation
    // is what is missing. The request goes through and the failure is
    // reported when the answer is written.
    translationService.init.mockRejectedValue(new Error('Translation service is not ready'));

    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q1',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] }
    });
    queryService.parseChatQnASSELine.mockImplementation((data) => JSON.parse(data));
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);

    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hola' }],
      context: { language: 'fr' }
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    mockStream.push('data: {"type":"chunk","content":"Hello. "}\n\n');
    mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
    mockStream.push(null);

    const response = await responsePromise;
    expect(response.status).toBe(200);
    expect(response.text).toContain('"translationFailed":true');
  });
});

// ============================================================
// AC1.4: POST /
// ============================================================
describe('POST /', () => {
  it('should return 201 on success', async () => {
    const query = { _key: 'q1', text: 'test', sessionId: 's1' };
    queryService.createQuery.mockResolvedValue(query);

    const response = await authPost('/api/queries', { sessionId: 's1', text: 'test query' });

    expect(response.status).toBe(201);
    expect(response.body).toEqual(query);
  });

  it('should return 500 on service error', async () => {
    queryService.createQuery.mockRejectedValue(new Error('Create failed'));

    const response = await authPost('/api/queries', { sessionId: 's1' });

    expect(response.status).toBe(500);
    // The fixed 500 sentence (#2942): the raw text stays in the log.
    expect(response.body.message).toBe('Internal server error');
  });

  it('a caller validation error answers its own 400, not the 500 fault class', async () => {
    // The request is invalid (a required field is missing): the deployment is
    // up and answered, so a 500 would mark it down in the web client.
    queryService.createQuery.mockRejectedValue(
      new ValidationError('Missing required query data from frontend. Fields: messages')
    );

    const response = await authPost('/api/queries', { sessionId: 's1' });

    expect(response.status).toBe(400);
    expect(response.body.message).toContain('Missing required query data');
    // A caller error is not a fault: the admin error-rate tile counts ERROR
    // lines, so the message goes to warn, never error.
    const { logger } = require('../../shared-lib');
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Missing required query data'));
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('maps a typed error through its own statusCode and code', async () => {
    // The same mapping the streaming path applies: an intentional, named,
    // configuration-driven state is never rendered as the 500
    // unexpected-fault class. (The AGENTIC_PATH_NOT_SERVED refusal
    // was removed when the dedicated path served the one it guarded — the general
    // statusCode+code passthrough stays, any named state rides it.)
    const typed = new Error('the named condition');
    typed.code = 'NAMED_CONDITION';
    typed.statusCode = 503;
    queryService.createQuery.mockRejectedValue(typed);

    const response = await authPost('/api/queries', { sessionId: 's1' });

    expect(response.status).toBe(503);
    expect(response.body.error).toBe('NAMED_CONDITION');
  });

  // Review 2026-10-29 round 3: a bearer failure caught during OKF fan-out
  // resolution (OkfAuthzUnauthorizedError) carries statusCode 401 and must
  // propagate — the same error maps to 401 on the streaming path; wrapping it
  // in a 500 mislabelled an invalid request as a server fault.
  it('should propagate a 401 from fan-out resolution instead of wrapping it in 500', async () => {
    const err = new Error('token expired');
    err.statusCode = 401;
    queryService.createQuery.mockRejectedValue(err);

    const response = await authPost('/api/queries', { sessionId: 's1' });

    expect(response.status).toBe(401);
    expect(response.body.error).toBe('UNAUTHENTICATED');
    expect(response.body.message).toBe('token expired');
  });

  // The verbatim-answer gate is the AgentJsonTurnError CLASS,
  // not the statusCode+body shape: a typed error from any other source (the
  // VlUnavailableError pattern) keeps the legacy 500 shape, never an
  // accidental verbatim passthrough.
  it('a plain statusCode+body error still answers the legacy 500 shape (only AgentJsonTurnError is verbatim)', async () => {
    const err = Object.assign(new Error('vl down'), { statusCode: 503, body: { error: 'vl_unreachable' } });
    queryService.createQuery.mockRejectedValue(err);

    const response = await authPost('/api/queries', { sessionId: 's1' });

    expect(response.status).toBe(500);
    // The legacy 500 shape carries the fixed sentence (#2942).
    expect(response.body).toEqual({ message: 'Internal server error' });
  });

  // The flag-off wiring pin: the legacy entry only CHECKS the
  // language (chatqna translates the answer server-side — no translator is
  // built) and calls createQuery with EXACTLY the legacy two arguments (no
  // options object, no third parameter). Together with the flag-on test
  // below, the routing helper is provably the only diff between the two
  // wirings of POST /.
  it('with the agentic branch off: no translator is built and createQuery gets exactly the legacy arguments', async () => {
    // An earlier test in the language suite leaves init REJECTING (its own
    // scenario) — mockClear in beforeEach keeps implementations. This path
    // needs the service READY: only the refusal check runs.
    translationService.init.mockResolvedValue(undefined);
    translationService.resolveLanguagePair.mockImplementation(() => ({
      sourceLang: 'en',
      targetLang: 'fr'
    }));
    queryService.createQuery.mockResolvedValue({ queryId: 'q1', response: 'r', metadata: {} });

    const response = await authPost('/api/queries', {
      sessionId: 's1',
      text: 'hola',
      context: { language: 'fr' }
    });

    expect(response.status).toBe(201);
    expect(translationService.resolveLanguagePair).toHaveBeenCalledWith('en', 'fr');
    expect(translationService.createMarkdownTranslator).not.toHaveBeenCalled();
    expect(queryService.createQuery).toHaveBeenCalledTimes(1);
    const [calledData, calledHeaders, thirdArg] = queryService.createQuery.mock.calls[0];
    expect(calledData).toMatchObject({ sessionId: 's1', text: 'hola' });
    expect(calledHeaders).toEqual({ authorization: `Bearer ${validToken}` });
    expect(thirdArg).toBeUndefined();
  });

  // The flag-on wiring pin. This file loads with AGENT_ENABLED
  // unset (the routing helper reads it once at module load: flag OFF for the
  // whole file above), so the flag-on wiring runs through a FRESH module
  // registry — the isolated require reads the flag ON and the route factory
  // wires the agentic branch: the language resolution BUILDS the translator
  // (the whole answer is translated here, post-run) and createQuery receives
  // the {targetLanguage, translator} options. The mock factories re-run
  // inside the isolation, so the fresh instances are captured from there;
  // the file-level mocks stay untouched.
  it('with the agentic branch on: the language check runs and createQuery gets the language option (no translator — the leg owns the translation)', async () => {
    process.env.AGENT_ENABLED = '1';
    let freshApp;
    let freshQueryService;
    let freshTranslation;
    try {
      jest.isolateModules(() => {
        freshTranslation = require('../../src/host/chat/translation-service');
        freshTranslation.init.mockResolvedValue(undefined);
        freshQueryService = require('../../src/host/chat/query-service');
        freshQueryService.createQuery.mockResolvedValue({ queryId: 'q1', response: 'r', metadata: {} });
        freshApp = require('../../src/host/main').createApp({ services: { queryService: freshQueryService } });
      });

      const response = await request(freshApp)
        .post('/api/queries')
        .set('Authorization', `Bearer ${validToken}`)
        .send({ sessionId: 's1', text: 'hola', context: { language: 'fr' } });

      expect(response.status).toBe(201);
      // The language CHECK still runs (an unsupported language is refused) —
      // but no markdown translator is prepared: the whole-answer translation
      // runs through the agentic translation leg inside the turn, so nothing
      // on this entry consumes a request-resolved one.
      expect(freshTranslation.init).toHaveBeenCalledWith();
      expect(freshTranslation.createMarkdownTranslator).not.toHaveBeenCalled();
      expect(freshQueryService.createQuery).toHaveBeenCalledTimes(1);
      const [calledData, calledHeaders, options] = freshQueryService.createQuery.mock.calls[0];
      expect(calledData).toMatchObject({ sessionId: 's1', text: 'hola' });
      expect(calledHeaders).toEqual({ authorization: `Bearer ${validToken}` });
      expect(options).toEqual({ targetLanguage: 'fr' });
    } finally {
      delete process.env.AGENT_ENABLED;
    }
  });
});

// ============================================================
// AC1.5: GET /:queryId
// ============================================================
describe('GET /:queryId', () => {
  it('should return 200 with the client-facing projection of the own query', async () => {
    // STORED_PAUSE (below, with the pause decision endpoint's tests) is the
    // canonical persisted block this file pins against.
    const query = {
      _key: 'q1',
      userId: 'http://localhost:8080/realms/genie#user-123',
      text: 'test',
      metadata: { agent_run: { run_id: 'run-1', pause: { ...STORED_PAUSE } } }
    };
    queryService.getOwnedQuery.mockResolvedValue(query);

    const response = await authGet('/api/queries/q1');

    expect(response.status).toBe(200);
    // The doc's display-safe fields ride through…
    expect(response.body._key).toBe('q1');
    expect(response.body.text).toBe('test');
    expect(response.body.metadata.agent_run.run_id).toBe('run-1');
    expect(response.body.metadata.agent_run.pause.pause_id).toBe(STORED_PAUSE.pause_id);
    expect(response.body.metadata.agent_run.pause.items).toEqual(STORED_PAUSE.items);
    // …the persisted pause block's server-side pair never does.
    expect(response.body.metadata.agent_run.pause.continuation).toBeUndefined();
    expect(response.body.metadata.agent_run.pause.decided).toBeUndefined();
  });

  it("should return 404 for another user's query — existence never revealed", async () => {
    // The owned read is empty for a foreign doc: the comparison runs inside
    // the database, so the route never sees the other user's document (#2423).
    queryService.getOwnedQuery.mockResolvedValue(null);

    const response = await authGet('/api/queries/q1');

    expect(response.status).toBe(404);
    expect(response.body).toEqual({ message: 'Query not found' });
  });

  it('should return 401 when req.user.iss_sub is missing', async () => {
    keycloakAuthMiddleware.authenticate.mockImplementation((req, res, next) => {
      req.user = { _key: 'user-123' }; // missing iss_sub
      next();
    });

    const response = await authGet('/api/queries/q1');

    expect(response.status).toBe(401);
    expect(response.body.error).toBe('UNAUTHENTICATED');
  });

  it('should return 500 on service error', async () => {
    queryService.getOwnedQuery.mockRejectedValue(new Error('Not found'));

    const response = await authGet('/api/queries/q1');

    expect(response.status).toBe(500);
    // The fixed 500 sentence (#2942): the raw text stays in the log.
    expect(response.body).toEqual({ message: 'Internal server error' });
  });

  // ============================================================
  // Additional SSE streaming coverage — behavioral tests
  // ============================================================

  // Helper: set up a working SSE stream pipeline
  function setupSSEStream() {
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q1',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] }
    });
    queryService.parseChatQnASSELine.mockImplementation((data) => JSON.parse(data));
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);

    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ data: mockStream });
    return mockStream;
  }

  describe('SSE stream error after headers sent', () => {
    it('should return 401 when req.user.iss_sub is missing', async () => {
      keycloakAuthMiddleware.authenticate.mockImplementation((req, res, next) => {
        req.user = { _key: 'user-123' }; // missing iss_sub
        next();
      });

      const response = await authPost('/api/queries/stream', { sessionId: 's1' });

      expect(response.status).toBe(401);
      expect(response.body.error).toBe('UNAUTHENTICATED');
    });
  });

  describe('SSE stream data type routing', () => {
    it('should forward chunk data as SSE events to client', async () => {
      const mockStream = setupSSEStream();

      const responsePromise = authPost('/api/queries/stream', {
        sessionId: 's1',
        messages: [{ role: 'user', content: 'hello' }]
      });

      await new Promise((resolve) => setTimeout(resolve, 50));

      mockStream.push('data: {"type":"chunk","content":"Hello "}\n\n');
      mockStream.push('data: {"type":"chunk","content":"world"}\n\n');
      mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
      mockStream.push(null);

      const response = await responsePromise;
      expect(response.status).toBe(200);
      expect(response.text).toContain('"type":"chunk","content":"Hello "');
      expect(response.text).toContain('"type":"chunk","content":"world"');
    });

    it('should not forward OPEA error type events to client as chunks', async () => {
      const mockStream = setupSSEStream();

      const responsePromise = authPost('/api/queries/stream', {
        sessionId: 's1',
        messages: [{ role: 'user', content: 'hello' }]
      });

      await new Promise((resolve) => setTimeout(resolve, 50));

      mockStream.push('data: {"type":"error","raw":"bad chunk"}\n\n');
      mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
      mockStream.push(null);

      const response = await responsePromise;
      expect(response.status).toBe(200);
      // V05 §9 item 3, the decided swallow (the disposition lives at the
      // route's error branch): no error FRAME reaches the client — the
      // stricter form, a forwarded frame fails this even without "chunk".
      expect(response.text).not.toContain('"type":"error"');
      // And the swallow does not strand the run: the done still finalizes
      // with whatever accumulated (here: nothing).
      expect(queryService.finalizeStreamQuery).toHaveBeenCalledWith('q1', '', expect.any(Number), expect.anything());
    });

    it('should trigger finalizeStreamQuery with accumulated text on done event', async () => {
      const mockStream = setupSSEStream();

      const responsePromise = authPost('/api/queries/stream', {
        sessionId: 's1',
        messages: [{ role: 'user', content: 'hello' }]
      });

      await new Promise((resolve) => setTimeout(resolve, 50));

      mockStream.push('data: {"type":"chunk","content":"Hello world"}\n\n');
      mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
      mockStream.push(null);

      await responsePromise;

      expect(queryService.finalizeStreamQuery).toHaveBeenCalledWith(
        'q1',
        'Hello world',
        expect.any(Number),
        expect.objectContaining({ source_documents: [], confidence_score: 0 })
      );
    });
  });

  describe('SSE stream end without explicit done', () => {
    it('should auto-finalize when stream ends with accumulated text but no done event', async () => {
      const mockStream = setupSSEStream();

      const responsePromise = authPost('/api/queries/stream', {
        sessionId: 's1',
        messages: [{ role: 'user', content: 'hello' }]
      });

      await new Promise((resolve) => setTimeout(resolve, 50));

      mockStream.push('data: {"type":"chunk","content":"Auto finalized"}\n\n');
      mockStream.push(null);

      const response = await responsePromise;
      expect(response.status).toBe(200);
      // No metadata frame arrived before the end: the partial save skips the
      // routed-graph persistence (the close path's same arity rule — the
      // derived empty set must not reset the session's stickiness).
      expect(queryService.finalizeStreamQuery).toHaveBeenCalledWith(
        'q1',
        'Auto finalized',
        expect.any(Number),
        expect.any(Object),
        { skipRoutedGraphs: true }
      );
    });
  });

  describe('SSE metadata retrieval', () => {
    // Helper: parse SSE text into structured events
    function parseSSEEvents(text) {
      return text
        .split('\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => JSON.parse(line.slice(6)));
    }

    it('should forward chatqna metadata event with source documents + is_grounded', async () => {
      // chatqna now emits the reranker-grounded metadata in-stream; the backend forwards
      // it verbatim instead of running its own retrieval.
      const mockStream = setupSSEStream();
      const responsePromise = authPost('/api/queries/stream', {
        sessionId: 's1',
        messages: [{ role: 'user', content: 'hello' }]
      });

      await new Promise((resolve) => setTimeout(resolve, 50));
      mockStream.push('data: {"type":"chunk","content":"answer"}\n\n');
      mockStream.push(
        'data: {"type":"metadata","source_documents":[{"document_id":"f1","document_name":"bee.pdf","score":0.95}],"confidence_score":0.95,"is_grounded":true}\n\n'
      );
      mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
      mockStream.push(null);

      const response = await responsePromise;
      const metadata = parseSSEEvents(response.text).find((e) => e.type === 'metadata');
      expect(metadata).toBeDefined();
      expect(metadata.source_documents).toHaveLength(1);
      expect(metadata.source_documents[0].document_name).toBe('bee.pdf');
      expect(metadata.is_grounded).toBe(true);
      expect(metadata.confidence_score).toBe(0.95);
      expect(metadata.responseTime).toEqual(expect.any(Number));

      // The backend must persist the chatqna-provided metadata (no re-fetch).
      expect(queryService.finalizeStreamQuery).toHaveBeenCalledWith(
        'q1',
        'answer',
        expect.any(Number),
        expect.objectContaining({ source_documents: expect.any(Array), is_grounded: true })
      );
    });

    it('should forward not-grounded metadata (LLM-generated response)', async () => {
      const mockStream = setupSSEStream();
      const responsePromise = authPost('/api/queries/stream', {
        sessionId: 's1',
        messages: [{ role: 'user', content: 'hello' }]
      });

      await new Promise((resolve) => setTimeout(resolve, 50));
      mockStream.push('data: {"type":"chunk","content":"guessed answer"}\n\n');
      mockStream.push('data: {"type":"metadata","source_documents":[],"confidence_score":0,"is_grounded":false}\n\n');
      mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
      mockStream.push(null);

      const response = await responsePromise;
      const metadata = parseSSEEvents(response.text).find((e) => e.type === 'metadata');
      expect(metadata.is_grounded).toBe(false);
      expect(metadata.source_documents).toEqual([]);
    });

    it('should default to empty ungrounded metadata when chatqna sends no metadata event', async () => {
      const mockStream = setupSSEStream();
      const responsePromise = authPost('/api/queries/stream', {
        sessionId: 's1',
        messages: [{ role: 'user', content: 'hello' }]
      });

      await new Promise((resolve) => setTimeout(resolve, 50));
      mockStream.push('data: {"type":"chunk","content":"answer"}\n\n');
      mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
      mockStream.push(null);

      const response = await responsePromise;
      const metadata = parseSSEEvents(response.text).find((e) => e.type === 'metadata');
      expect(metadata).toBeDefined();
      expect(metadata.source_documents).toEqual([]);
      expect(metadata.is_grounded).toBe(false);
      // The no-metadata-event fallback keeps the same key set as the captured
      // one, so a stored query does not depend on whether chatqna answered.
      expect(metadata.retrieval_confidence_score).toBeNull();
      // null, not false: no metadata event is not the same as a clean
      // low-confidence non-abstention.
      expect(metadata.abstained).toBeNull();
      expect(metadata.abstention_reason).toBeNull();
      // Presence-keyed fields stay ABSENT on the fallback (emptyStreamMetadata
      // convention, mirroring the parser): an explicit null would claim
      // "feature on, no sentinel" on a turn chatqna never answered, and the
      // Inspector renders the self-confidence block on hasOwnProperty.
      expect(metadata).not.toHaveProperty('self_confidence');
      expect(metadata).not.toHaveProperty('query_translation_status');
    });

    // These four fields never reach the chat UI. They are the diagnostic half of
    // the envelope: without them a persisted query cannot be explained after the
    // fact — an ingestion-side abstention is indistinguishable from an ordinary
    // low-confidence one, and a self-grade that overrode a 0.26 retrieval score
    // is invisible unless someone reconstructs it from the traces by hand.
    it('should forward the diagnostic metadata fields and persist them', async () => {
      const mockStream = setupSSEStream();
      const responsePromise = authPost('/api/queries/stream', {
        sessionId: 's1',
        messages: [{ role: 'user', content: 'hello' }]
      });

      await new Promise((resolve) => setTimeout(resolve, 50));
      mockStream.push('data: {"type":"chunk","content":"answer"}\n\n');
      mockStream.push(
        'data: {"type":"metadata","source_documents":[],"confidence_score":1,"retrieval_confidence_score":0.26,"self_confidence":0.85,"is_grounded":true,"abstained":false,"abstention_reason":null}\n\n'
      );
      mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
      mockStream.push(null);

      const response = await responsePromise;
      const metadata = parseSSEEvents(response.text).find((e) => e.type === 'metadata');
      expect(metadata.retrieval_confidence_score).toBe(0.26);
      expect(metadata.self_confidence).toBe(0.85);
      expect(metadata.abstained).toBe(false);
      expect(metadata.abstention_reason).toBeNull();

      // The divergence is only useful if it survives persistence — ArangoDB is
      // where post-hoc analysis reads from.
      expect(queryService.finalizeStreamQuery).toHaveBeenCalledWith(
        'q1',
        'answer',
        expect.any(Number),
        expect.objectContaining({
          confidence_score: 1,
          retrieval_confidence_score: 0.26,
          self_confidence: 0.85,
          abstained: false,
          abstention_reason: null
        })
      );
    });

    it('should omit self_confidence when chatqna sends none', async () => {
      // The admin inspector renders its Self-Confidence block on
      // hasOwnProperty(metadata, 'self_confidence'), and chatqna only sets the
      // key when LLM_SELF_CONFIDENCE_ENABLED. Forwarding a normalised null would
      // make the block render on every query and report "no sentinel" for a
      // feature that is simply switched off.
      const mockStream = setupSSEStream();
      const responsePromise = authPost('/api/queries/stream', {
        sessionId: 's1',
        messages: [{ role: 'user', content: 'hello' }]
      });

      await new Promise((resolve) => setTimeout(resolve, 50));
      mockStream.push('data: {"type":"chunk","content":"answer"}\n\n');
      mockStream.push(
        'data: {"type":"metadata","source_documents":[],"confidence_score":0.5,"retrieval_confidence_score":0.5,"is_grounded":true,"abstained":false,"abstention_reason":null}\n\n'
      );
      mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
      mockStream.push(null);

      const response = await responsePromise;
      const metadata = parseSSEEvents(response.text).find((e) => e.type === 'metadata');
      expect(metadata).not.toHaveProperty('self_confidence');

      const persisted = queryService.finalizeStreamQuery.mock.calls[0][3];
      expect(persisted).not.toHaveProperty('self_confidence');
    });

    it('should keep an explicit null self_confidence so the inspector can say "no sentinel"', async () => {
      // chatqna sets self_confidence to null when LLM_SELF_CONFIDENCE_ENABLED is
      // on but the LLM omitted the [[CONF:…]] sentinel. The inspector renders
      // its block on key presence and this state on a null value — dropping the
      // key would make the block vanish instead of explaining the missing grade.
      const mockStream = setupSSEStream();
      const responsePromise = authPost('/api/queries/stream', {
        sessionId: 's1',
        messages: [{ role: 'user', content: 'hello' }]
      });

      await new Promise((resolve) => setTimeout(resolve, 50));
      mockStream.push('data: {"type":"chunk","content":"answer"}\n\n');
      mockStream.push(
        'data: {"type":"metadata","source_documents":[],"confidence_score":0.4,"retrieval_confidence_score":0.4,"self_confidence":null,"is_grounded":true,"abstained":false,"abstention_reason":null}\n\n'
      );
      mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
      mockStream.push(null);

      const response = await responsePromise;
      const metadata = parseSSEEvents(response.text).find((e) => e.type === 'metadata');
      expect(metadata).toHaveProperty('self_confidence', null);

      const persisted = queryService.finalizeStreamQuery.mock.calls[0][3];
      expect(persisted).toHaveProperty('self_confidence', null);
    });

    it('should forward every field chatqna sends, including ones added later', async () => {
      // The relay forwards the parser's object whole. A hand-written field
      // list here is how retrieval_confidence_score and self_confidence were
      // lost: parsed, then dropped one layer down.
      const mockStream = setupSSEStream();
      const responsePromise = authPost('/api/queries/stream', {
        sessionId: 's1',
        messages: [{ role: 'user', content: 'hello' }]
      });

      await new Promise((resolve) => setTimeout(resolve, 50));
      mockStream.push('data: {"type":"chunk","content":"answer"}\n\n');
      mockStream.push(
        'data: {"type":"metadata","source_documents":[],"confidence_score":0,"is_grounded":false,"abstained":true,"abstention_reason":"reranker_input_too_long","translation_status":"failed"}\n\n'
      );
      mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
      mockStream.push(null);

      const response = await responsePromise;
      const metadata = parseSSEEvents(response.text).find((e) => e.type === 'metadata');
      expect(metadata.translation_status).toBe('failed');
      // The event discriminator is not part of the payload.
      expect(metadata.type).toBe('metadata');

      const persisted = queryService.finalizeStreamQuery.mock.calls[0][3];
      expect(persisted.translation_status).toBe('failed');
      expect(persisted).not.toHaveProperty('type');
    });

    it('should forward an abstention reason so it can be told apart from a plain ungrounded answer', async () => {
      const mockStream = setupSSEStream();
      const responsePromise = authPost('/api/queries/stream', {
        sessionId: 's1',
        messages: [{ role: 'user', content: 'hello' }]
      });

      await new Promise((resolve) => setTimeout(resolve, 50));
      mockStream.push('data: {"type":"chunk","content":"I cannot answer that."}\n\n');
      mockStream.push(
        'data: {"type":"metadata","source_documents":[],"confidence_score":0,"is_grounded":false,"abstained":true,"abstention_reason":"reranker_input_too_long"}\n\n'
      );
      mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
      mockStream.push(null);

      const response = await responsePromise;
      const metadata = parseSSEEvents(response.text).find((e) => e.type === 'metadata');
      expect(metadata.abstained).toBe(true);
      expect(metadata.abstention_reason).toBe('reranker_input_too_long');

      expect(queryService.finalizeStreamQuery).toHaveBeenCalledWith(
        'q1',
        'I cannot answer that.',
        expect.any(Number),
        expect.objectContaining({ abstained: true, abstention_reason: 'reranker_input_too_long' })
      );
    });
  });

  describe('SSE translation', () => {
    const translationService = require('../../src/host/chat/translation-service');

    it('should emit translation SSE event for non-EN language', async () => {
      // Streaming translation OFF: this test exercises the POST-stream
      // whole-answer frame, which only exists when no unit relay ran.
      process.env.STREAMING_TRANSLATION_ENABLED = '0';
      const mockStream = setupSSEStream();
      translationService.init.mockResolvedValue(undefined);
      translationService.translateMarkdown.mockResolvedValue('Bonjour monde');

      const responsePromise = authPost('/api/queries/stream', {
        sessionId: 's1',
        messages: [{ role: 'user', content: 'hello' }],
        context: { language: 'FR' }
      });

      await new Promise((resolve) => setTimeout(resolve, 50));
      mockStream.push('data: {"type":"chunk","content":"Hello world"}\n\n');
      mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
      mockStream.push(null);

      const response = await responsePromise;
      expect(response.status).toBe(200);
      expect(translationService.translateMarkdown).toHaveBeenCalledWith('Hello world', 'en', 'fr');
      expect(response.text).toContain('"type":"translation","content":"Bonjour monde"');
    });

    it('should report a post-stream translation failure on done, not as an error', async () => {
      const mockStream = setupSSEStream();
      translationService.init.mockResolvedValue(undefined);
      translationService.translateMarkdown.mockRejectedValue(new Error('Translation service down'));

      const responsePromise = authPost('/api/queries/stream', {
        sessionId: 's1',
        messages: [{ role: 'user', content: 'hello' }],
        context: { language: 'DE' }
      });

      await new Promise((resolve) => setTimeout(resolve, 50));
      mockStream.push('data: {"type":"chunk","content":"Hello"}\n\n');
      mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
      mockStream.push(null);

      const response = await responsePromise;
      expect(response.status).toBe(200);
      expect(response.text).toContain('"type":"done","queryId":"q1","translationFailed":true');
      expect(response.text).not.toContain('"type":"error"');
    });

    it('should report translationFailed=false when translation succeeds', async () => {
      const mockStream = setupSSEStream();
      translationService.init.mockResolvedValue(undefined);
      translationService.translateMarkdown.mockResolvedValue('Hallo');

      const responsePromise = authPost('/api/queries/stream', {
        sessionId: 's1',
        messages: [{ role: 'user', content: 'hello' }],
        context: { language: 'DE' }
      });

      await new Promise((resolve) => setTimeout(resolve, 50));
      mockStream.push('data: {"type":"chunk","content":"Hello"}\n\n');
      mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
      mockStream.push(null);

      const response = await responsePromise;
      expect(response.status).toBe(200);
      expect(response.text).toContain('"type":"done","queryId":"q1","translationFailed":false');
    });

    it('should ignore a language that is not a string', async () => {
      // The language comes from the request body. A value that is not a
      // string is not a language: the request still succeeds and no
      // translation is attempted.
      const mockStream = setupSSEStream();
      translationService.init.mockResolvedValue(undefined);
      translationService.translateMarkdown.mockResolvedValue('Bonjour monde');

      const responsePromise = authPost('/api/queries/stream', {
        sessionId: 's1',
        messages: [{ role: 'user', content: 'hello' }],
        context: { language: 42 }
      });

      await new Promise((resolve) => setTimeout(resolve, 50));
      mockStream.push('data: {"type":"chunk","content":"Hello world"}\n\n');
      mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
      mockStream.push(null);

      const response = await responsePromise;
      expect(response.status).toBe(200);
      expect(translationService.translateMarkdown).not.toHaveBeenCalled();
      // The stream still completes: the answer is delivered in English.
      expect(response.text).toContain('"type":"done"');
    });
  });

  describe('SSE finalize failure resilience', () => {
    it('should still send done event when finalizeStreamQuery rejects', async () => {
      const mockStream = setupSSEStream();
      queryService.finalizeStreamQuery.mockRejectedValue(new Error('DB write failed'));

      const responsePromise = authPost('/api/queries/stream', {
        sessionId: 's1',
        messages: [{ role: 'user', content: 'hello' }]
      });

      await new Promise((resolve) => setTimeout(resolve, 50));
      mockStream.push('data: {"type":"chunk","content":"Hello"}\n\n');
      mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
      mockStream.push(null);

      const response = await responsePromise;
      expect(response.status).toBe(200);
      expect(response.text).toContain('"type":"done","queryId":"q1"');
    });
  });

  // The chatqna request is the ONE place genie.query_id attaches to outgoing
  // traffic. Everything else here proves the stream works, not that the
  // correlation id rides along with it — deleting the withBaggage wrapper in
  // query-routes.js leaves every other test in this file green.
  describe('query id correlation baggage', () => {
    const QUERY_ID_KEY = 'genie.query_id';

    // Serialize the active baggage the way the W3C header would carry it.
    const activeBaggageEntries = () => {
      const baggage = propagation.getActiveBaggage();
      if (!baggage) return [];
      return [...baggage.getAllEntries()].map(([key, entry]) => `${key}=${entry.value}`);
    };

    // The baggage must be read INSIDE the mock, at call time. Reading it after
    // the handler returns would observe an already-unwound context and pass
    // vacuously — that timing is the entire test.
    const captureBaggageOnPost = () => {
      const seen = [];
      axios.post.mockImplementation(() => {
        seen.push(activeBaggageEntries());
        const mockStream = new Readable({ read() {} });
        mockStream.push('data: {"type":"chunk","content":"hi"}\n\n');
        mockStream.push('data: {"type":"done","queryId":"q-1"}\n\n');
        mockStream.push(null);
        return Promise.resolve({ data: mockStream });
      });
      return seen;
    };

    beforeEach(() => {
      queryService.parseChatQnASSELine.mockImplementation((data) => JSON.parse(data));
      queryService.finalizeStreamQuery.mockResolvedValue(undefined);
    });

    it('carries genie.query_id on the chatqna request when a query id exists', async () => {
      queryService.initStreamQuery.mockResolvedValue({
        queryId: 'q-1',
        opeaUrl: 'http://chatqna:8888/v1/chatqna',
        opeaPayload: { messages: [] }
      });
      const seen = captureBaggageOnPost();

      const response = await authPost('/api/queries/stream', {
        sessionId: 's1',
        messages: [{ role: 'user', content: 'hello' }]
      });

      expect(response.status).toBe(200);
      expect(seen).toEqual([[`${QUERY_ID_KEY}=q-1`]]);
    });

    it('sends no baggage at all when there is no query id, never the string "undefined"', async () => {
      queryService.initStreamQuery.mockResolvedValue({
        opeaUrl: 'http://chatqna:8888/v1/chatqna',
        opeaPayload: { messages: [] }
      });
      const seen = captureBaggageOnPost();

      const response = await authPost('/api/queries/stream', {
        sessionId: 's1',
        messages: [{ role: 'user', content: 'hello' }]
      });

      expect(response.status).toBe(200);
      expect(seen).toEqual([[]]);
      // `propagation.createBaggage` coerces undefined to the literal string
      // "undefined", which passes every downstream shape check and joins to
      // nothing. Assert on the flattened entries so any such value is caught.
      expect(seen.flat().join(',')).not.toContain('undefined');
    });
  });
});

// The id must also land on the span covering THIS handler, not only on the
// outbound request. Baggage alone covers the trace when chatqna gets far enough
// to stamp something; the server span is what keeps a turn joinable to the
// stored query when it does not — a chatqna call that times out, or dies
// before its first span is exported.
//
// Driven by calling the route handler directly, inside a real active span:
// supertest runs the handler on the server side of an in-process HTTP hop, and
// the AsyncLocalStorage context of the test does NOT cross it (verified — an
// outer active span is not visible in an Express handler under supertest). A
// direct call keeps the context in one chain, and it is the only way to put a
// real recording span in front of the handler without standing up the full SDK.
describe('query id correlation on the server span', () => {
  const QUERY_ID_KEY = 'genie.query_id';
  const { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } = require('@opentelemetry/sdk-trace-base');

  let spanExporter;
  let tracer;
  let streamHandler;

  beforeAll(() => {
    spanExporter = new InMemorySpanExporter();
    // BasicTracerProvider, NOT the global provider: `trace.setTracerProvider`
    // is once-per-process and the rest of this file runs against the default
    // no-op provider. The node provider's own constructor ignores a
    // `spanProcessors` config in SDK 2.x — verified — so it would silently
    // export nothing.
    const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spanExporter)] });
    tracer = provider.getTracer('test.query-routes');

    const buildRouter = require('../../src/host/http/routers/query-routes');
    const layer = buildRouter(queryService).stack.find((entry) => entry.route && entry.route.path === '/stream');
    streamHandler = layer.route.stack[0].handle;
  });

  beforeEach(() => {
    spanExporter.reset();
  });

  // axios.post is made to reject so the handler takes its error path: the
  // correlation id is stamped before the request goes out, and this way no
  // keepalive interval or stream listener survives the test.
  const _runStreamHandler = async ({ queryId }) => {
    queryService.initStreamQuery.mockResolvedValue({
      queryId,
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] }
    });
    axios.post.mockRejectedValue(Object.assign(new Error('upstream down'), { code: 'ECONNABORTED' }));

    const res = {
      writableEnded: false,
      headersSent: false,
      // The handler registers its disconnect listener on the response
      // (hoisted before the chatqna await) — a real res is an
      // EventEmitter; the fake carries the same seam.
      on: jest.fn(),
      writeHead: jest.fn(() => {
        res.headersSent = true;
      }),
      write: jest.fn(),
      end: jest.fn(() => {
        res.writableEnded = true;
      }),
      status: jest.fn(() => res),
      json: jest.fn()
    };
    const req = {
      user: { iss_sub: 'http://localhost:8080/realms/genie#user-123' },
      body: { sessionId: 's1', messages: [{ role: 'user', content: 'hello' }] },
      headers: { authorization: 'Bearer t' },
      on: jest.fn()
    };

    // startSpan + context.with rather than startActiveSpan: the SDK version
    // pinned here does not export the span startActiveSpan opens (verified),
    // so the end has to be explicit for the assertion to see anything.
    const span = tracer.startSpan('express.server POST /api/queries/stream');
    try {
      await context.with(trace.setSpan(context.active(), span), async () => {
        await streamHandler(req, res);
      });
    } finally {
      span.end();
    }
  };

  const _serverSpan = () => {
    const [span] = spanExporter.getFinishedSpans().filter((s) => s.name.startsWith('express.server'));
    return span;
  };

  it('stamps genie.query_id on the span covering the handler', async () => {
    await _runStreamHandler({ queryId: 'q-42' });

    expect(_serverSpan().attributes[QUERY_ID_KEY]).toBe('q-42');
  });

  it('writes nothing when there is no query id, never a placeholder', async () => {
    await _runStreamHandler({ queryId: undefined });

    const span = _serverSpan();
    expect(span).toBeDefined();
    expect(QUERY_ID_KEY in span.attributes).toBe(false);
  });
});

// ============================================================
// AC1.6: POST /:queryId/feedback
// ============================================================
describe('POST /:queryId/feedback', () => {
  it('should return 200 on success', async () => {
    queryService.getOwnedQuery.mockResolvedValue({ _key: 'q1', userId: CALLER_ID });
    const updated = { _key: 'q1', feedback: { rating: 5 } };
    queryService.addFeedback.mockResolvedValue(updated);

    const response = await authPost('/api/queries/q1/feedback', { rating: 5 });

    expect(response.status).toBe(200);
    expect(response.body).toEqual(updated);
  });

  it('should strip the pause block from the returned document', async () => {
    queryService.getOwnedQuery.mockResolvedValue({ _key: 'q1', userId: CALLER_ID });
    queryService.addFeedback.mockResolvedValue({
      _key: 'q1',
      metadata: { agent_run: { pause: { ...STORED_PAUSE, decided: true } } }
    });

    const response = await authPost('/api/queries/q1/feedback', { rating: 5 });

    expect(response.status).toBe(200);
    expectPauseStripped(response.body.metadata.agent_run.pause);
  });

  it('should answer a foreign query exactly as a missing one (404) and never write either', async () => {
    await expectOwnershipRefusal(() => authPost('/api/queries/q1/feedback', { rating: 5 }), queryService.addFeedback);
  });

  it('should return 500 via next(error) on service failure', async () => {
    queryService.getOwnedQuery.mockResolvedValue({ _key: 'q1', userId: CALLER_ID });
    queryService.addFeedback.mockRejectedValue(new Error('Feedback failed'));

    const response = await authPost('/api/queries/q1/feedback', { rating: 5 });

    expect(response.status).toBe(500);
  });

  it('answers 404, not 500, when the doc vanishes between the gate and the write (#2446)', async () => {
    queryService.getOwnedQuery.mockResolvedValue({ _key: 'q1', userId: CALLER_ID });
    queryService.addFeedback.mockRejectedValue(new NotFoundError('Query not found'));

    const response = await authPost('/api/queries/q1/feedback', { rating: 5 });

    expect(response.status).toBe(404);
    expect(response.body).toEqual({ message: 'Query not found' });
  });
});

// ============================================================
// AC1.7: PATCH /:queryId/answered
// ============================================================
describe('PATCH /:queryId/answered', () => {
  it('should return 200 on success', async () => {
    queryService.getOwnedQuery.mockResolvedValue({ _key: 'q1', userId: CALLER_ID });
    const updated = { _key: 'q1', isAnswered: true, responseTime: 500 };
    queryService.markQueryAsAnswered.mockResolvedValue(updated);

    const response = await authPatch('/api/queries/q1/answered', { responseTime: 500 });

    expect(response.status).toBe(200);
    expect(response.body).toEqual(updated);
  });

  it('should answer a foreign query exactly as a missing one (404) and never write either', async () => {
    await expectOwnershipRefusal(
      () => authPatch('/api/queries/q1/answered', { responseTime: 500 }),
      queryService.markQueryAsAnswered
    );
  });

  it('should return 400 when responseTime is missing', async () => {
    const response = await authPatch('/api/queries/q1/answered', {});

    expect(response.status).toBe(400);
    expect(response.body.message).toContain('required');
  });

  it('answers 404, not 500, when the doc vanishes between the gate and the write (#2446)', async () => {
    queryService.getOwnedQuery.mockResolvedValue({ _key: 'q1', userId: CALLER_ID });
    queryService.markQueryAsAnswered.mockRejectedValue(new NotFoundError('Query not found'));

    const response = await authPatch('/api/queries/q1/answered', { responseTime: 500 });

    expect(response.status).toBe(404);
    expect(response.body).toEqual({ message: 'Query not found' });
  });
});

// ============================================================
// AC1.8: GET / (search queries with pagination)
// ============================================================
describe('GET /', () => {
  it('should return 200 with pagination', async () => {
    const results = { queries: [{ _key: 'q1' }], pagination: { total: 1, limit: 20, offset: 0 } };
    queryService.searchQueries.mockResolvedValue(results);

    const response = await authGet('/api/queries');

    expect(response.status).toBe(200);
    expect(response.body).toEqual(results);
  });

  it('should strip the pause block from every listed query', async () => {
    queryService.searchQueries.mockResolvedValue({
      queries: [
        { _key: 'q1', metadata: { agent_run: { pause: STORED_PAUSE } } },
        { _key: 'q2', metadata: { agent_run: { run_id: 'r1' } } },
        { _key: 'q3' }
      ],
      pagination: { total: 3, limit: 20, offset: 0 }
    });

    const response = await authGet('/api/queries');

    expect(response.status).toBe(200);
    expectPauseStripped(response.body.queries[0].metadata.agent_run.pause);
    expect(response.body.queries[1].metadata.agent_run).toEqual({ run_id: 'r1' });
    expect(response.body.queries[2]).toEqual({ _key: 'q3' });
    expect(response.body.pagination).toEqual({ total: 3, limit: 20, offset: 0 });
  });

  it('should pass query params: limit, offset, sessionId, text', async () => {
    queryService.searchQueries.mockResolvedValue({ queries: [], pagination: {} });

    const response = await authGet('/api/queries?limit=10&offset=5&sessionId=s1&text=hello');

    expect(response.status).toBe(200);
    expect(queryService.searchQueries).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 's1', text: 'hello', userId: expect.any(String) }),
      10,
      5
    );
  });

  it('should return 500 on service error', async () => {
    queryService.searchQueries.mockRejectedValue(new Error('Search failed'));

    const response = await authGet('/api/queries');

    expect(response.status).toBe(500);
    // The fixed 500 sentence (#2942): the raw text stays in the log.
    expect(response.body).toEqual({ message: 'Internal server error' });
  });
});

// ============================================================
// AC1.9: GET /:queryId/conversations
// ============================================================
describe('GET /:queryId/conversations', () => {
  it('should return 200 with conversations', async () => {
    const conversations = [{ _key: 'c1', title: 'Chat' }];
    queryService.getConversationsForQuery.mockResolvedValue(conversations);

    const response = await authGet('/api/queries/q1/conversations');

    expect(response.status).toBe(200);
    expect(response.body).toEqual(conversations);
    expect(queryService.getConversationsForQuery).toHaveBeenCalledWith(
      'q1',
      'http://localhost:8080/realms/genie#user-123'
    );
  });

  it('should answer a foreign query with the same 404 a missing one gets (no existence oracle)', async () => {
    queryService.getConversationsForQuery.mockRejectedValue(new NotFoundError('Query not found'));

    const response = await authGet('/api/queries/q-other/conversations');

    expect(response.status).toBe(404);
    expect(response.body).toEqual({ message: 'Query not found' });
  });

  it('should return 401 when userId is missing', async () => {
    keycloakAuthMiddleware.authenticate.mockImplementation((req, res, next) => {
      req.user = { iss_sub: undefined, _key: 'user-123' };
      next();
    });

    const response = await authGet('/api/queries/q1/conversations');

    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: 'UNAUTHENTICATED', message: 'User not authenticated' });
    expect(queryService.getConversationsForQuery).not.toHaveBeenCalled();
  });

  it('should return 500 via next(error) on service failure', async () => {
    queryService.getConversationsForQuery.mockRejectedValue(new Error('DB error'));

    const response = await authGet('/api/queries/q1/conversations');

    expect(response.status).toBe(500);
  });
});

// ============================================================
// AC1.10: POST /:queryId/conversation
// ============================================================
describe('POST /:queryId/conversation', () => {
  afterEach(() => {
    queryService.getOwnedQuery.mockReset();
  });

  it('should return 201 on success and pass the caller id down', async () => {
    const result = { conversation: { _key: 'c1' } };
    queryService.createConversationFromQuery.mockResolvedValue(result);

    const response = await authPost('/api/queries/q1/conversation', { title: 'New chat' });

    expect(response.status).toBe(201);
    expect(response.body).toEqual(result);
    // The caller's id travels to the service gate — a foreign query is
    // refused THERE (the ownership pin lives in the query-service suite).
    expect(queryService.createConversationFromQuery).toHaveBeenCalledWith(
      'q1',
      { title: 'New chat', userKey: 'user-123' },
      'http://localhost:8080/realms/genie#user-123'
    );
  });

  it('should answer a service ownership refusal with the shared 404', async () => {
    queryService.createConversationFromQuery.mockRejectedValue(new NotFoundError('Query not found'));

    const response = await authPost('/api/queries/q1/conversation', {});

    expect(response.status).toBe(404);
    expect(response.body).toEqual({ message: 'Query not found' });
  });

  it('should return 401 when userId is missing', async () => {
    keycloakAuthMiddleware.authenticate.mockImplementation((req, res, next) => {
      req.user = { iss_sub: undefined, _key: 'user-123' };
      next();
    });

    const response = await authPost('/api/queries/q1/conversation', {});

    expect(response.status).toBe(401);
    expect(queryService.createConversationFromQuery).not.toHaveBeenCalled();
  });

  it('should return 500 via next(error) on service failure', async () => {
    queryService.createConversationFromQuery.mockRejectedValue(new Error('Create failed'));

    const response = await authPost('/api/queries/q1/conversation', {});

    expect(response.status).toBe(500);
  });
});

// ============================================================
// AC1.11: POST /:queryId/link/:messageId
// ============================================================
describe('POST /:queryId/link/:messageId', () => {
  afterEach(() => {
    queryService.getOwnedQuery.mockReset();
  });

  it('should return 200 on success', async () => {
    queryService.getOwnedQuery.mockResolvedValue({ _key: 'q1', userId: 'http://localhost:8080/realms/genie#user-123' });
    const result = { success: true };
    queryService.linkQueryToMessage.mockResolvedValue(result);

    const response = await authPost('/api/queries/q1/link/m1', { responseType: 'primary' });

    expect(response.status).toBe(200);
    expect(response.body).toEqual(result);
    expect(queryService.linkQueryToMessage).toHaveBeenCalledWith('q1', 'm1', { responseType: 'primary' }, 'user-123');
  });

  it('refuses the shared 404 — a foreign query and a missing one are the same empty owned read — and never links', async () => {
    queryService.getOwnedQuery.mockResolvedValue(null);

    const response = await authPost('/api/queries/q1/link/m1', {});

    expect(response.status).toBe(404);
    expect(response.body).toEqual({ message: 'Query not found' });
    expect(queryService.linkQueryToMessage).not.toHaveBeenCalled();
  });

  it('should return 500 via next(error) on service failure', async () => {
    queryService.getOwnedQuery.mockResolvedValue({ _key: 'q1', userId: 'http://localhost:8080/realms/genie#user-123' });
    queryService.linkQueryToMessage.mockRejectedValue(new Error('Link failed'));

    const response = await authPost('/api/queries/q1/link/m1', {});

    expect(response.status).toBe(500);
  });
});

// ============================================================
// The guarded agentic branch: with AGENT_ENABLED off (the flag
// this suite's module graph loaded with), the legacy chatqna relay serves
// the streaming entry byte-identically and the agent leg is never called.
// The ON side of the wiring lives in agent-frame-writer.test.js.
// ============================================================
describe('agent branch wiring (story 2.4) — AGENT_ENABLED off', () => {
  // The relay-mode tests flip the streaming-translation flag; scrub it even
  // on failure so a red test cannot flip its siblings' mode.
  afterEach(() => {
    delete process.env.STREAMING_TRANSLATION_ENABLED;
  });
  // A local stream setup: the SSE helpers above are scoped to their describe.
  function setupLegacyStream() {
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q1',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] }
    });
    queryService.parseChatQnASSELine.mockImplementation((data) => JSON.parse(data));
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);

    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ data: mockStream });
    return mockStream;
  }

  it('the routing helper resolved OFF for this module graph', () => {
    const { isAgentPathEnabled } = require('../../services/agent-routing');
    expect(isAgentPathEnabled()).toBe(false);
  });

  it('a streaming request is served by the legacy chatqna relay, the agent leg never called', async () => {
    const mockStream = setupLegacyStream();

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }]
    });

    await new Promise((resolve) => setTimeout(resolve, 50));
    mockStream.push('data: {"type":"chunk","content":"legacy answer"}\n\n');
    mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
    mockStream.push(null);

    const response = await responsePromise;
    expect(response.status).toBe(200);
    expect(response.text).toContain('"type":"chunk","content":"legacy answer"');

    expect(axios.post).toHaveBeenCalledTimes(1);
    const [url] = axios.post.mock.calls[0];
    expect(url).toBe('http://chatqna:8888/v1/chatqna');
  });

  // The dead `req.on('close')` listener is now live on `res`: a
  // REAL client disconnect mid-stream must abort the upstream and partial-save
  // the answer (the dead code's documented intent). A real socket close — the
  // client aborts its request — is the signal that fires server-side `close`.
  it('a real client disconnect mid-stream partial-saves the answer (the dead listener, now live)', async () => {
    const mockStream = setupLegacyStream();

    // supertest requests start lazily; keep the Request handle to abort it.
    const req = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }]
    });
    const settled = req.then(
      (response) => ({ response }),
      (error) => ({ error })
    );

    // Wait until the server handler attached its upstream listeners, then
    // stream a partial answer the client has received.
    for (let i = 0; i < 500 && mockStream.listenerCount('data') === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
    mockStream.push('data: {"type":"chunk","content":"legacy answer"}\n\n');
    await new Promise((resolve) => setTimeout(resolve, 30));

    // The client leaves: the socket closes, the server `res` emits 'close'.
    req.abort();
    await settled;
    await new Promise((resolve) => setTimeout(resolve, 50));

    // The partial answer was saved with the empty-stream metadata (nothing
    // was captured yet) — the dead code's documented intent, now live — and
    // it carries the `answer_interrupted` honesty marker: a
    // partial save is never indistinguishable from a completion. The save
    // also SKIPS the routed-graph persistence: no metadata frame arrived, so
    // the save cannot name the session's routed graphs — persisting the
    // derived empty set would RESET a stickiness the session already earned
    // (the agentic disconnect save's same rule).
    expect(queryService.finalizeStreamQuery).toHaveBeenCalledTimes(1);
    expect(queryService.finalizeStreamQuery).toHaveBeenCalledWith(
      'q1',
      'legacy answer',
      expect.any(Number),
      expect.objectContaining({
        source_documents: [],
        is_grounded: false,
        abstained: null,
        answer_interrupted: true
      }),
      { skipRoutedGraphs: true }
    );
  });

  it('a disconnect after metadata was captured partial-saves the captured fields PLUS the marker', async () => {
    const mockStream = setupLegacyStream();

    const req = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }]
    });
    const settled = req.then(
      (response) => ({ response }),
      (error) => ({ error })
    );

    for (let i = 0; i < 500 && mockStream.listenerCount('data') === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
    mockStream.push('data: {"type":"chunk","content":"legacy answer"}\n\n');
    mockStream.push(
      'data: {"type":"metadata","source_documents":[{"document_id":"doc-1","document_name":"Doc One"}],"is_grounded":true,"abstained":false}\n\n'
    );
    await new Promise((resolve) => setTimeout(resolve, 30));

    req.abort();
    await settled;
    await new Promise((resolve) => setTimeout(resolve, 50));

    // The captured metadata rides the partial save verbatim, with the marker
    // added on top — the same finalize, the same honesty contract as the
    // agentic path.
    expect(queryService.finalizeStreamQuery).toHaveBeenCalledTimes(1);
    expect(queryService.finalizeStreamQuery).toHaveBeenCalledWith(
      'q1',
      'legacy answer',
      expect.any(Number),
      expect.objectContaining({
        is_grounded: true,
        abstained: false,
        source_documents: [{ document_id: 'doc-1', document_name: 'Doc One' }],
        answer_interrupted: true
      })
    );
  });

  it('a stream that ends without its completion frame partial-saves the truncated answer with the marker', async () => {
    const mockStream = setupLegacyStream();

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }]
    });

    await new Promise((resolve) => setTimeout(resolve, 50));
    mockStream.push('data: {"type":"chunk","content":"legacy answer"}\n\n');
    // The upstream ends cleanly but the `done` frame never arrives (a
    // truncated upstream: generator abort, proxy trim).
    mockStream.push(null);

    await responsePromise;
    await new Promise((resolve) => setTimeout(resolve, 50));

    // The truncated answer was finalized exactly once — as a PARTIAL save,
    // carrying the honesty marker (the same contract as the close paths).
    // No metadata frame arrived before the truncation, so the save also
    // SKIPS the routed-graph persistence — persisting the derived empty set
    // would reset a stickiness the session already earned (the close path's
    // same arity rule).
    expect(queryService.finalizeStreamQuery).toHaveBeenCalledTimes(1);
    expect(queryService.finalizeStreamQuery).toHaveBeenCalledWith(
      'q1',
      'legacy answer',
      expect.any(Number),
      expect.objectContaining({ answer_interrupted: true }),
      { skipRoutedGraphs: true }
    );
  });

  it('a stream that ends without its completion frame AFTER metadata was captured persists the routed set', async () => {
    const mockStream = setupLegacyStream();

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }]
    });

    await new Promise((resolve) => setTimeout(resolve, 50));
    mockStream.push('data: {"type":"chunk","content":"legacy answer"}\n\n');
    mockStream.push(
      'data: {"type":"metadata","source_documents":[{"document_id":"doc-1","document_name":"Doc One"}],"is_grounded":true,"abstained":false}\n\n'
    );
    // The upstream ends cleanly but the `done` frame never arrives (a
    // truncated upstream: generator abort, proxy trim).
    mockStream.push(null);

    await responsePromise;
    await new Promise((resolve) => setTimeout(resolve, 50));

    // The metadata frame named the session's routed graphs: the partial save
    // persists the captured set (an honest reset for an answer chatqna
    // actually routed) — the skip option does NOT ride (the close path's
    // same arity rule, four-argument call).
    expect(queryService.finalizeStreamQuery).toHaveBeenCalledTimes(1);
    expect(queryService.finalizeStreamQuery).toHaveBeenCalledWith(
      'q1',
      'legacy answer',
      expect.any(Number),
      expect.objectContaining({
        is_grounded: true,
        abstained: false,
        source_documents: [{ document_id: 'doc-1', document_name: 'Doc One' }],
        answer_interrupted: true
      })
    );
  });

  it('a normal completion in relay mode is never marked interrupted, even when the stream ends during the flush', async () => {
    // The end handler marks only when the done frame was never handled.
    // In relay mode the done frame sets `handled`
    // synchronously and the terminal awaits the relay flush — the `end`
    // event fires inside that window. The guard must keep the marker out
    // of a normally completed answer whose finalize happens after the
    // `end` event.
    process.env.STREAMING_TRANSLATION_ENABLED = '1';
    const mockStream = setupLegacyStream();

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }],
      context: { language: 'es' }
    });

    await new Promise((resolve) => setTimeout(resolve, 50));
    mockStream.push('data: {"type":"chunk","content":"legacy answer"}\n\n');
    mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
    mockStream.push(null);

    await responsePromise;
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(queryService.finalizeStreamQuery).toHaveBeenCalledTimes(1);
    expect(queryService.finalizeStreamQuery.mock.calls[0][3].answer_interrupted).toBeUndefined();
  });

  it('a normal completion is NOT partial-saved by the close event (doneState guard)', async () => {
    const mockStream = setupLegacyStream();

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }]
    });

    await new Promise((resolve) => setTimeout(resolve, 50));
    mockStream.push('data: {"type":"chunk","content":"legacy answer"}\n\n');
    mockStream.push('data: {"type":"done","queryId":"q1"}\n\n');
    mockStream.push(null);

    await responsePromise;
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Exactly ONE finalize — the terminal's, not the close listener's — and
    // it carries NO interrupted marker (the partial-save-only field).
    expect(queryService.finalizeStreamQuery).toHaveBeenCalledTimes(1);
    expect(queryService.finalizeStreamQuery.mock.calls[0][3].answer_interrupted).toBeUndefined();
  });

  it('a disconnect during the chatqna connect window aborts the call (listener armed before the POST)', async () => {
    // The listener is registered BEFORE `await axios.post` — a client that
    // leaves while chatqna is still connecting aborts the upstream leg, it
    // does not run to full cost behind a dead response. A raw http server we
    // own (not supertest): an aborted supertest request leaves its ephemeral
    // server listening — the handle this test must be able to close.
    const http = require('http');
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q1',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] }
    });
    queryService.parseChatQnASSELine.mockImplementation((data) => JSON.parse(data));
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);

    let capturedSignal = null;
    axios.post.mockImplementation((_url, _body, options) => {
      capturedSignal = options.signal;
      // chatqna never answers; the abort rejects (what the real adapter does
      // with the signal).
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => {
          const error = new Error('canceled');
          error.code = 'ERR_CANCELED';
          reject(error);
        });
      });
    });

    const server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    const nodeReq = http.request({
      host: '127.0.0.1',
      port: server.address().port,
      path: '/api/queries/stream',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${validToken}`
      }
    });
    nodeReq.end(JSON.stringify({ sessionId: 's1', messages: [{ role: 'user', content: 'hello' }] }));
    // The destroy below surfaces as ECONNRESET on the request — an expected
    // part of the scenario, swallowed here.
    nodeReq.on('error', () => {});

    try {
      for (let i = 0; i < 100 && axios.post.mock.calls.length === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(axios.post.mock.calls.length).toBe(1);
      // The route handler is parked INSIDE the POST await — no stream
      // listeners exist yet; only the hoisted close listener can catch this.
      expect(capturedSignal).not.toBeNull();

      // The client leaves: the socket is destroyed → the server `res` emits
      // 'close' → the hoisted listener aborts the controller.
      nodeReq.destroy();
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(capturedSignal.aborted).toBe(true);
      // Nothing was streamed: nothing to partial-save (the silent branch of
      // the same listener the late-registration disconnect path exercises).
      expect(queryService.finalizeStreamQuery).not.toHaveBeenCalled();
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

// ============================================================
// The mid-stream error contract under the now-live
// res.on('close') listener: the error frame IS the terminal, and the
// `doneState.handled` mark in the stream-error branch keeps the close
// listener from turning an errored stream into a partial save.
// ============================================================
describe('SSE stream error mid-stream (story 2.4 — the close-guard contract)', () => {
  it('an errored stream ends with the error frame and is NOT partial-saved', async () => {
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q1',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] }
    });
    queryService.parseChatQnASSELine.mockImplementation((data) => JSON.parse(data));
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ data: mockStream });

    const responsePromise = startStream();
    // Wait for the relay's stream listeners before driving the stream (an
    // 'error' event with no listener crashes the worker instead of failing
    // the test).
    await waitForStreamListeners(mockStream);

    mockStream.push('data: {"type":"chunk","content":"partial"}\n\n');
    await new Promise((resolve) => setTimeout(resolve, 20));
    mockStream.emit('error', new Error('socket hang up'));

    const response = await responsePromise;
    const frames = framesOf(response);
    expect(frames[frames.length - 1]).toEqual({
      type: 'error',
      message: 'the upstream stream terminated',
      code: 'CHATQNA_STREAM_ERROR'
    });
    // The transport text is the operator's diagnostic: it stays in the log
    // and never reaches the client (#2906).
    expect(response.text).not.toContain('socket hang up');
    expect(frames.find((f) => f.type === 'done')).toBeUndefined();
    expect(queryService.finalizeStreamQuery).not.toHaveBeenCalled();
  });

  it('an upstream that ends cleanly with no chunk ends with the error contract (never a hang)', async () => {
    // The upstream accepted the connection, served the headers and closed
    // without emitting a chunk (an abstention-only turn, a proxy trim before
    // the first token). Without a terminal, the response hangs on the
    // keepalives until the client's idle watch aborts it.
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q1',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] }
    });
    queryService.parseChatQnASSELine.mockImplementation((data) => JSON.parse(data));
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ data: mockStream });

    const responsePromise = startStream();
    await waitForStreamListeners(mockStream);

    // The upstream closes cleanly — no chunk, no done frame.
    mockStream.emit('end');

    const response = await responsePromise;
    const frames = framesOf(response);
    expect(frames[frames.length - 1]).toEqual({
      type: 'error',
      message: 'the upstream stream ended without an answer',
      code: 'CHATQNA_STREAM_ERROR'
    });
    expect(frames.find((f) => f.type === 'done')).toBeUndefined();
    // An empty answer is nothing to finalize: the doc stays unanswered.
    expect(queryService.finalizeStreamQuery).not.toHaveBeenCalled();
  });
});

// ============================================================
// The transport-text contract of the legacy chatqna lane (#2906):
// the upstream's transport error text is an operator diagnostic —
// it stays in the log and never reaches the client, in the body
// before the headers and in the SSE error frame after them.
//
// The client's sentence depends on what the CLIENT HOLDS, not on how the
// stream ended: a client that holds no answer gets the shared no-answer
// sentence (the one the clean-end path answers), a client that holds part
// of one gets the terminated sentence — it is told the stream died, never
// how.
// ============================================================
describe('SSE stream error: the transport text never reaches the client (#2906)', () => {
  const RAW_TRANSPORT_TEXT = 'socket hang up';

  // The flag is process-global: the tests below set it inline, and an
  // assertion failure before a test's own cleanup would leak it into every
  // later test in the file (#2939). The describe-scoped afterEach is the
  // cleanup the 'POST /stream' describe already uses for the same flag.
  afterEach(() => {
    delete process.env.STREAMING_TRANSLATION_ENABLED;
  });

  // The mock the legacy lane's stream runs on: the query service answers
  // the setup, the SSE line is parsed, the finalization is a no-op. The
  // upstream call itself is the caller's business (resolved for the
  // stream tests, rejected for the transport-failure ones).
  function mockQueryServiceStream() {
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q1',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] }
    });
    queryService.parseChatQnASSELine.mockImplementation((data) => JSON.parse(data));
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);
  }

  function legacyStreamHarness() {
    mockQueryServiceStream();
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ data: mockStream });
    return mockStream;
  }

  it('a transport error on a SILENT stream answers the shared no-answer sentence', async () => {
    const mockStream = legacyStreamHarness();
    const responsePromise = startStream();
    await waitForStreamListeners(mockStream);

    // The socket dies before a single chunk arrived: nothing usable was
    // delivered, so the client gets the shared no-answer sentence — the
    // one the clean-end path answers for the same fact.
    mockStream.emit('error', new Error(RAW_TRANSPORT_TEXT));

    const response = await responsePromise;
    const frames = framesOf(response);
    expect(frames[frames.length - 1]).toEqual({
      type: 'error',
      message: 'the upstream stream ended without an answer',
      code: 'CHATQNA_STREAM_ERROR'
    });
    expect(response.text).not.toContain(RAW_TRANSPORT_TEXT);
  });

  it('a setup failure answers the no-answer sentence in the body, never the raw text', async () => {
    queryService.initStreamQuery.mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.5:8529'));

    const response = await authPost('/api/queries/stream', { sessionId: 's1' });

    expect(response.status).toBe(500);
    expect(response.body.error).toBe('STREAM_ERROR');
    // The refused socket and its address are the operator's diagnostic:
    // the lane's sentence is what the client reads.
    expect(response.body.message).toBe('the upstream stream ended without an answer');
  });

  it('a refused upstream socket answers the no-answer sentence in the SSE frame, never the raw text', async () => {
    mockQueryServiceStream();
    axios.post.mockRejectedValue(
      Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:8888'), { code: 'ECONNREFUSED', isAxiosError: true })
    );

    const response = await startStream();

    const frames = framesOf(response);
    expect(frames[frames.length - 1]).toEqual({
      type: 'error',
      message: 'the upstream stream ended without an answer',
      code: 'STREAM_ERROR'
    });
    expect(response.text).not.toContain('ECONNREFUSED');
    expect(response.text).not.toContain('10.0.0.5');
  });

  it('an upstream that REFUSED the turn keeps the recorded V02 prose', async () => {
    // The upstream ANSWERED (chatqna refused the turn with a 422): that is
    // not a transport failure, and the recorded V02 contract (§5.5) has the
    // client see the upstream's status prose. Only the transport text is
    // kept off the client.
    mockQueryServiceStream();
    axios.post.mockRejectedValue(
      Object.assign(new Error('Request failed with status code 422'), {
        code: 'ERR_BAD_REQUEST',
        isAxiosError: true,
        response: { status: 422 }
      })
    );

    const response = await startStream();

    const frames = framesOf(response);
    expect(frames[frames.length - 1]).toEqual({
      type: 'error',
      message: 'Request failed with status code 422',
      code: 'STREAM_ERROR'
    });
  });

  it('a database failure answers the lane sentence, never the database text', async () => {
    // The database's own errors carry a `response` too (arangojs's
    // ArangoError carries the response body): their text is an internal
    // diagnostic like any other, and the upstream-answer exemption is
    // AXIOS-SPECIFIC for exactly that reason.
    queryService.initStreamQuery.mockRejectedValue(
      Object.assign(new Error('collection not found'), {
        response: { body: { errorMessage: 'collection not found' } }
      })
    );

    const response = await authPost('/api/queries/stream', { sessionId: 's1' });

    expect(response.status).toBe(500);
    expect(response.body.error).toBe('STREAM_ERROR');
    expect(response.body.message).toBe('the upstream stream ended without an answer');
  });

  it('an invalid request keeps the caller error, never an upstream failure', async () => {
    // A CALLER error is not an internal diagnostic: the request is invalid
    // and its message names what the caller must fix. The lane's sentence
    // would be false here — the upstream was never called — so the typed
    // error keeps its own status and message.
    queryService.initStreamQuery.mockRejectedValue(
      new ValidationError('Missing required query data. Fields: messages')
    );

    const response = await authPost('/api/queries/stream', { sessionId: 's1' });

    expect(response.status).toBe(400);
    expect(response.body.message).toBe('Missing required query data. Fields: messages');
    // The caller error carries no envelope code (the repo's convention for
    // a ValidationError): a code here would be a new code the clients do
    // not know.
    expect(response.body.error).toBeUndefined();
  });

  it('a streamed-translation stream that delivered nothing answers the no-answer sentence', async () => {
    // The unit relay buffers the English source until a unit boundary
    // completes, so the upstream can have SPOKEN while the client holds
    // nothing: the buffered text is dropped when the stream breaks before
    // the flush. The sentence follows what the client HOLDS.
    process.env.STREAMING_TRANSLATION_ENABLED = '1';
    translationService.init.mockResolvedValue(undefined);
    translationService.translateMarkdown.mockResolvedValue('Bonjour.');
    const mockStream = legacyStreamHarness();
    const responsePromise = startStream({ context: { language: 'FR' } });
    await waitForStreamListeners(mockStream);

    // No unit boundary: the relay keeps the text buffered, so nothing
    // reaches the client.
    mockStream.push('data: {"type":"chunk","content":"Bonjour, je"}\n\n');
    await new Promise((resolve) => setTimeout(resolve, 20));
    mockStream.emit('error', new Error(RAW_TRANSPORT_TEXT));

    const response = await responsePromise;
    const frames = framesOf(response);
    // Nothing reached the client: the buffered unit was dropped with the
    // broken stream, so the client holds no answer at all.
    expect(frames.find((f) => f.type === 'chunk')).toBeUndefined();
    expect(frames[frames.length - 1]).toEqual({
      type: 'error',
      message: 'the upstream stream ended without an answer',
      code: 'CHATQNA_STREAM_ERROR'
    });
    expect(response.text).not.toContain(RAW_TRANSPORT_TEXT);
  });

  it('a streamed-translation stream that delivered a unit answers the terminated sentence', async () => {
    // The same lane with the relay ACTIVE and a unit delivered: the client
    // holds part of an answer, so it is told the stream terminated.
    process.env.STREAMING_TRANSLATION_ENABLED = '1';
    translationService.init.mockResolvedValue(undefined);
    translationService.translateMarkdown.mockResolvedValue('Bonjour.');
    const mockStream = legacyStreamHarness();
    const responsePromise = startStream({ context: { language: 'FR' } });
    await waitForStreamListeners(mockStream);

    // The unit boundary completes: the relay commits it, the translation
    // lands, the client holds the answer.
    mockStream.push('data: {"type":"chunk","content":"Bonjour. "}\n\n');
    await new Promise((resolve) => setTimeout(resolve, 50));
    mockStream.emit('error', new Error(RAW_TRANSPORT_TEXT));

    const response = await responsePromise;
    const frames = framesOf(response);
    expect(frames.find((f) => f.type === 'chunk')).toBeDefined();
    expect(frames[frames.length - 1]).toEqual({
      type: 'error',
      message: 'the upstream stream terminated',
      code: 'CHATQNA_STREAM_ERROR'
    });
    expect(response.text).not.toContain(RAW_TRANSPORT_TEXT);
  });

  it('a broken stream aborts the in-flight streaming translation', async () => {
    // The relay's translator is the request-resolved one: when the stream
    // breaks, the leg's abort signal must reach the in-flight model call —
    // otherwise every broken stream spends one translation on a response
    // nobody reads anymore (#2940).
    process.env.STREAMING_TRANSLATION_ENABLED = '1';
    translationService.init.mockResolvedValue(undefined);
    let capturedSignal = null;
    translationService.createMarkdownTranslator.mockReturnValue({
      translate: jest.fn((_content, options) => {
        capturedSignal = options && options.signal;
        return new Promise(() => {}); // the model call is in flight
      }),
      backendType: 'gpu'
    });
    const mockStream = legacyStreamHarness();
    const responsePromise = startStream({ context: { language: 'FR' } });
    await waitForStreamListeners(mockStream);

    // A unit boundary completes: the relay commits it, the translate call
    // starts and carries the leg's live signal.
    mockStream.push('data: {"type":"chunk","content":"Bonjour. "}\n\n');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(capturedSignal).toBeTruthy();
    expect(capturedSignal.aborted).toBe(false);

    // The stream breaks: the leg aborts, and the in-flight call's signal
    // fires with it.
    mockStream.emit('error', new Error(RAW_TRANSPORT_TEXT));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(capturedSignal.aborted).toBe(true);

    const response = await responsePromise;
    const frames = framesOf(response);
    // The in-flight unit never wrote (its translate call never answered), so
    // the client holds nothing — the no-answer sentence, the same one the
    // delivered-nothing test pins.
    expect(frames[frames.length - 1]).toEqual({
      type: 'error',
      message: 'the upstream stream ended without an answer',
      code: 'CHATQNA_STREAM_ERROR'
    });
    expect(response.text).not.toContain(RAW_TRANSPORT_TEXT);
  });
});

// ============================================================
// POST /:queryId/agent-pause/:pauseId/decision — the paused
// turn's single-use decision endpoint. The service carries the
// state (the persisted pause block on the queries doc); the route
// owns the order: refuse → record → start the resumed run and
// relay its SSE back as the response body.
// ============================================================
const { envelope, seamStream, USAGE_RECORD, GROUNDED_VERDICT } = require('../fixtures/agent-seam');

// The stored pause block (the shape agentPauseBlock persists). ADR-017
// D3: it is the DISPLAY block — no continuation (the blob is the agent
// store's record keyed by the pause_id) and no decided fact (single-use
// lives there too).
const STORED_PAUSE = {
  pause_id: 'pause-123',
  kind: 'choice',
  items: [{ tool: 'book_slot', label: 'Book the slot', argument_summary: '{"slot_id": "slot-b"}' }],
  options: ['Monday 09:00', 'Tuesday 14:00'],
  minted_at: 1764300000.5,
  lifetime_s: 3600
};

function setupPauseResolution(overrides = {}) {
  queryService.resolveAgentPause.mockResolvedValue({
    sessionId: 's1',
    question: 'Book me a slot Tuesday',
    plan: 'errand',
    pause: { ...STORED_PAUSE, ...overrides }
  });
}

// A full answered seam script for the resumed segment: the resumed run
// streams exactly like a normal turn (the decision endpoint relays it).
function resumedRunStream() {
  return seamStream([
    envelope('run_started', { question: 'Book me a slot Tuesday' }, { seq: 0 }),
    envelope('text_message_started', { role: 'assistant' }, { seq: 1 }),
    envelope('text_message_content', { text: 'Booked.' }, { seq: 2 }),
    envelope('text_message_finished', {}, { seq: 3 }),
    envelope('verdict', GROUNDED_VERDICT, { seq: 4 }),
    envelope('run_finished', { outcome: 'answered' }, { seq: 5 }),
    { usage_record: USAGE_RECORD }
  ]);
}

describe('POST /:queryId/agent-pause/:pauseId/decision', () => {
  function authDecide(queryId, pauseId, body) {
    return authPost(`/api/queries/${queryId}/agent-pause/${pauseId}/decision`, body);
  }

  const DECISION = { call_index: 0, approve: true };

  it('an untyped failure answers the honest 500, never a fake 404/409', async () => {
    // The r1 honest-5xx rule at the route boundary: an outage-class error
    // (no statusCode/code pair) must NOT read as a decision refusal — a
    // client told 404/409 concludes the turn is gone or spent while the
    // real state is a transient failure worth retrying.
    const outage = new Error('connection reset by peer');
    queryService.resolveAgentPause.mockRejectedValue(outage);

    const response = await authDecide('q1', 'pause-123', { decision: DECISION });

    expect(response.status).toBe(500);
    // Honest 500 AND the fixed sentence (#2942): the raw outage text stays
    // in the log, the body names no internal detail.
    expect(response.body.message).toBe('Internal server error');
    expect(response.body.error).toBeUndefined();
    expect(axios.post).not.toHaveBeenCalled();
  });

  it('maps every service 404 classification to the route 404, consuming nothing', async () => {
    // The SERVICE classifies the refusal causes (ownership, no block, id
    // mismatch — each branch pinned in query-service-agent-run.test.js);
    // the ROUTE owns ONE mapping: a typed 404 renders its code, consumes
    // no single use, and never reaches the upstream. This pin owns the
    // mapping once for the family.
    for (const code of ['QUERY_NOT_FOUND', 'PAUSE_NOT_FOUND']) {
      queryService.resolveAgentPause.mockReset();
      const typed = new Error('not found');
      typed.statusCode = 404;
      typed.code = code;
      queryService.resolveAgentPause.mockRejectedValue(typed);

      const response = await authDecide('q1', 'pause-123', { decision: DECISION });

      expect(response.status).toBe(404);
      expect(response.body.error).toBe(code);
      expect(axios.post).not.toHaveBeenCalled();
    }
  });

  it('relays the agent store’s single-use 409 verbatim — the new decision endpoint carries no gate of its own', async () => {
    // ADR-017 D3: the single-use fact is the agent store's; the second
    // decision's 409 arrives as the resumed run's pre-stream refusal, and
    // the writer's refusal ladder passes it through untouched.
    setupPauseResolution();
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q-resumed',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] },
      authHeaders: { authorization: `Bearer ${validToken}` },
      queryData: { userId: 'user-123', sessionId: 's1', messages: [] }
    });
    const refusalStream = new Readable({ read() {} });
    refusalStream.push(
      JSON.stringify({ error: 'PAUSE_ALREADY_DECIDED', message: 'this pause was already decided — single use' })
    );
    refusalStream.push(null);
    axios.post.mockResolvedValue({ status: 409, headers: {}, data: refusalStream });

    const response = await authDecide('q1', 'pause-123', { decision: DECISION });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('PAUSE_ALREADY_DECIDED');
    expect(response.body.message).toBe('this pause was already decided — single use');
    // No SSE 200 ever opened.
    expect(response.headers['content-type']).toContain('application/json');
  });

  it('relays the agent store’s expiry 410 verbatim, naming the lifetime', async () => {
    setupPauseResolution();
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q-resumed',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] },
      authHeaders: { authorization: `Bearer ${validToken}` },
      queryData: { userId: 'user-123', sessionId: 's1', messages: [] }
    });
    const refusalStream = new Readable({ read() {} });
    refusalStream.push(
      JSON.stringify({ error: 'PAUSE_EXPIRED', message: 'the pause expired — its minted lifetime was 3600 seconds' })
    );
    refusalStream.push(null);
    axios.post.mockResolvedValue({ status: 410, headers: {}, data: refusalStream });

    const response = await authDecide('q1', 'pause-123', { decision: DECISION });

    expect(response.status).toBe(410);
    expect(response.body.error).toBe('PAUSE_EXPIRED');
    expect(response.body.message).toContain('3600');
  });

  it('a pre-stream refusal deletes the freshly created resumed doc — no phantom turn', async () => {
    // The refusal arrives AFTER initStreamQuery created the resumed turn's
    // doc: a re-decide (double-click, retry on a decided pause) would
    // otherwise accumulate phantom unanswered turns per retry. The refusal
    // branch deletes the doc it just created (its own — the winner of a
    // racing pair created and keeps a DIFFERENT doc).
    setupPauseResolution();
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q-resumed',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] },
      authHeaders: { authorization: `Bearer ${validToken}` },
      queryData: { userId: 'user-123', sessionId: 's1', messages: [] }
    });
    const refusalStream = new Readable({ read() {} });
    refusalStream.push(
      JSON.stringify({ error: 'PAUSE_ALREADY_DECIDED', message: 'this pause was already decided — single use' })
    );
    refusalStream.push(null);
    axios.post.mockResolvedValue({ status: 409, headers: {}, data: refusalStream });

    const response = await authDecide('q1', 'pause-123', { decision: DECISION });

    expect(response.status).toBe(409);
    expect(queryService.deleteQuery).toHaveBeenCalledWith('q-resumed');
  });

  it('a streamed (or partially streamed) run keeps its doc — the cleanup never eats a real turn', async () => {
    // The keep-side of the widened condition: the SSE opened with 200, so
    // even a mid-stream disconnect (whose close handler partial-saves) is
    // a REAL turn — the doc stays.
    setupPauseResolution();
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q-resumed',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] },
      authHeaders: { authorization: `Bearer ${validToken}` },
      queryData: { userId: 'user-123', sessionId: 's1', messages: [] }
    });
    const stream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: stream });

    const responsePromise = authDecide('q1', 'pause-123', { decision: DECISION });
    responsePromise.catch(() => {});
    for (let i = 0; i < 500 && stream.listenerCount('data') === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    stream.push(`data: ${JSON.stringify(envelope('text_message_content', { text: 'partial' }, { seq: 0 }))}\n\n`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    stream.push(`data: ${JSON.stringify(envelope('run_error', { code: 'error', message: 'died' }, { seq: 1 }))}\n\n`);
    await responsePromise;

    expect(queryService.deleteQuery).not.toHaveBeenCalled();
  });

  it('a throw before any header (the 401 posture) deletes the fresh doc on the way out', async () => {
    setupPauseResolution();
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q-resumed',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] },
      authHeaders: { authorization: `Bearer ${validToken}` },
      queryData: { userId: 'user-123', sessionId: 's1', messages: [] }
    });
    queryService.resolveFanoutPosture.mockRejectedValue(Object.assign(new Error('expired'), { statusCode: 401 }));

    const response = await authDecide('q1', 'pause-123', { decision: DECISION });

    expect(response.status).toBe(401);
    expect(response.body.error).toBe('UNAUTHENTICATED');
    expect(queryService.deleteQuery).toHaveBeenCalledWith('q-resumed');
  });

  it('refuses a multi-call pause with the honest arity error and records nothing', async () => {
    // The core mints one call per pause today; a pause carrying more pending
    // calls than the one decision this endpoint takes is refused, naming the
    // arity — never silently deciding the first call.
    setupPauseResolution({
      items: [
        { tool: 'book_slot', label: 'A', argument_summary: '{}' },
        { tool: 'book_slot', label: 'B', argument_summary: '{}' }
      ]
    });

    const response = await authDecide('q1', 'pause-123', { decision: DECISION });

    expect(response.status).toBe(422);
    expect(response.body.error).toBe('PAUSE_ARITY_UNSUPPORTED');
    expect(response.body.message).toContain('2');
    expect(axios.post).not.toHaveBeenCalled();
  });

  it('refuses a zero-call pause with the arity error BEFORE the resume starts', async () => {
    // A pause carrying no pending call can never be legally decided: the
    // agent's resume validation refuses the coverage gap anyway, so a
    // decision on it would start a resumed run the gate refuses after the
    // single use is already spent.
    setupPauseResolution({ items: [] });

    const response = await authDecide('q1', 'pause-123', { decision: DECISION });

    expect(response.status).toBe(422);
    expect(response.body.error).toBe('PAUSE_ARITY_UNSUPPORTED');
    expect(response.body.message).toContain('0');
    expect(axios.post).not.toHaveBeenCalled();
  });

  it('replays the paused turn’s context into the resume body — the resumed run keeps the original narrowing', async () => {
    // The decision endpoint previously hardcoded context: {}: the resumed
    // run's CallerContext lost the serviceLabels narrowing and searched
    // unfiltered, so it could cite documents the original turn was scoped
    // away from.
    setupPauseResolution();
    queryService.resolveAgentPause.mockResolvedValue({
      sessionId: 's1',
      question: 'Book me a slot Tuesday',
      plan: 'errand',
      context: { categoryLabel: 'Rooms', serviceLabels: ['booking'], language: 'EN' },
      pause: { ...STORED_PAUSE }
    });
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q-resumed',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] },
      authHeaders: { authorization: `Bearer ${validToken}` },
      queryData: { userId: 'user-123', sessionId: 's1', messages: [] }
    });
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: resumedRunStream() });

    const response = await authDecide('q1', 'pause-123', { decision: DECISION });

    expect(response.status).toBe(200);
    const [resumeData] = queryService.initStreamQuery.mock.calls[0];
    expect(resumeData.context).toEqual({ categoryLabel: 'Rooms', serviceLabels: ['booking'], language: 'EN' });
  });

  it('refuses a decision body without a call_index 400', async () => {
    const response = await authDecide('q1', 'pause-123', { decision: { approve: true } });

    expect(response.status).toBe(400);
    expect(queryService.resolveAgentPause).not.toHaveBeenCalled();
  });

  it('returns 401 when the request carries no authenticated user', async () => {
    keycloakAuthMiddleware.authenticate.mockImplementation((req, res, next) => {
      req.user = { _key: 'user-123' };
      next();
    });

    const response = await authDecide('q1', 'pause-123', { decision: DECISION });

    expect(response.status).toBe(401);
    expect(response.body.error).toBe('UNAUTHENTICATED');
  });

  it('starts the resumed run with the stored question, plan and the pause_id — the response IS the resumed stream', async () => {
    setupPauseResolution();
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q-resumed',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] },
      authHeaders: { authorization: `Bearer ${validToken}` },
      queryData: { userId: 'user-123', sessionId: 's1', messages: [], plan: 'errand' }
    });
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: resumedRunStream() });

    const response = await authDecide('q1', 'pause-123', { decision: DECISION });

    // ADR-017 D3: no BFF-side single-use write exists — the agent's store
    // gate consumes atomically at the resume, before its stream opens.
    expect(axios.post).toHaveBeenCalledTimes(1);

    // The resumed turn is a NEW query doc started like a normal turn, with
    // the ORIGINAL question and the stored plan replayed.
    expect(queryService.initStreamQuery).toHaveBeenCalledTimes(1);
    const [resumeData] = queryService.initStreamQuery.mock.calls[0];
    expect(resumeData).toMatchObject({
      userId: 'http://localhost:8080/realms/genie#user-123',
      sessionId: 's1',
      plan: 'errand',
      messages: [{ role: 'user', content: 'Book me a slot Tuesday' }]
    });
    // ADR-017 D16: the fresh doc links back to the paused turn it resumes
    // (server-side opts, never the request body).
    expect(queryService.initStreamQuery.mock.calls[0][2]).toMatchObject({ resumedFrom: 'q1' });
    expect(resumeData.resumedFrom).toBeUndefined();

    // The upstream run call carries the resume body: the PAUSE_ID (the
    // agent loads the record from its own store — the blob never travels)
    // and the one decision, beside the original question and the plan.
    expect(axios.post).toHaveBeenCalledTimes(1);
    const [url, runBody] = axios.post.mock.calls[0];
    expect(url).toBe('http://agent-service:8010/v1/runs');
    expect(runBody.question).toBe('Book me a slot Tuesday');
    expect(runBody.plan).toBe('errand');
    // The resumed turn carries its OWN identity: the fresh queries doc's
    // key (§4.9's turn id — the derivation's turn identity is per run
    // request, never the paused doc's).
    expect(runBody.turn_id).toBe('q-resumed');
    expect(runBody.resume).toEqual({
      pause_id: 'pause-123',
      decisions: [{ call_index: 0, approve: true }]
    });

    // The response IS the resumed run's SSE stream, rendered by the same
    // frame machinery a normal turn uses.
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    const frames = response.text
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => JSON.parse(line.slice(6)));
    expect(frames.map((f) => f.type)).toEqual(['chunk', 'agent_verdict', 'metadata', 'done']);
    expect(frames[0].content).toBe('Booked.');
    expect(frames[frames.length - 1]).toEqual({ type: 'done', queryId: 'q-resumed', translationFailed: false });
  });

  it('starts the resumed run without a plan when the paused turn was a simple run', async () => {
    setupPauseResolution({/* the stored block never varies */});
    queryService.resolveAgentPause.mockResolvedValue({
      sessionId: 's1',
      question: 'What is the tax rate?',
      plan: undefined,
      pause: { ...STORED_PAUSE }
    });
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q-resumed',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] },
      authHeaders: { authorization: `Bearer ${validToken}` },
      queryData: { userId: 'user-123', sessionId: 's1', messages: [] }
    });
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: resumedRunStream() });

    const response = await authDecide('q1', 'pause-123', { decision: DECISION });

    expect(response.status).toBe(200);
    const [, runBody] = axios.post.mock.calls[0];
    // The wire carries NO plan key — the resumed run is a simple run, the
    // same shape an ordinary question produces.
    expect(JSON.parse(JSON.stringify(runBody)).plan).toBeUndefined();
  });

  it('replays the paused doc’s prior dialogue into the resumed run — the resumed segment keeps the bounded history', async () => {
    // The paused doc persisted the ORIGINAL request's messages
    // (initStreamQuery's basicQueryDoc.messages): prior turns + the current
    // question as the last user entry. The resume body replays them, so
    // agentRunTurns yields the bounded prior dialogue instead of [].
    setupPauseResolution();
    queryService.resolveAgentPause.mockResolvedValue({
      sessionId: 's1',
      question: 'Book me a slot Tuesday',
      plan: 'errand',
      messages: [
        { role: 'user', content: 'What rooms are free?' },
        { role: 'assistant', content: 'Alpha and beta are free.' },
        { role: 'user', content: 'Book me a slot Tuesday' }
      ],
      pause: { ...STORED_PAUSE }
    });
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q-resumed',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] },
      authHeaders: { authorization: `Bearer ${validToken}` },
      queryData: { userId: 'user-123', sessionId: 's1', messages: [], plan: 'errand' }
    });
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: resumedRunStream() });

    const response = await authDecide('q1', 'pause-123', { decision: DECISION });

    expect(response.status).toBe(200);
    const [resumeData] = queryService.initStreamQuery.mock.calls[0];
    expect(resumeData.messages).toEqual([
      { role: 'user', content: 'What rooms are free?' },
      { role: 'assistant', content: 'Alpha and beta are free.' },
      { role: 'user', content: 'Book me a slot Tuesday' }
    ]);
    // The run body's question stays the ORIGINAL text: the replayed array's
    // last user entry could be a dual-prompt swap, and the explicit
    // userQuestion outranks the scan.
    expect(resumeData.userQuestion).toBe('Book me a slot Tuesday');
    // The turns assembler received the replayed records (its trim is the
    // bounded prior dialogue the segment carries).
    expect(queryService.agentRunTurns).toHaveBeenCalledWith(resumeData.messages);
    const [, runBody] = axios.post.mock.calls[0];
    expect(runBody.question).toBe('Book me a slot Tuesday');
  });

  // ── the start failures: the refusals relay verbatim, and a start
  // failure THAT NEVER REACHED THE GATE (ECONNREFUSED — the request died
  // on the wire) consumed nothing. A failure that died MID-GATE is the
  // documented residual window instead: consumed with no run, bounded by
  // the TTL erasure (docs/agentic-wire-contract.md, the residual-window
  // note) — the honest boundary is stated, not feigned.
  it('a 502 from the proxy start consumes nothing — the pause stays decidable', async () => {
    setupPauseResolution();
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q-resumed',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] },
      authHeaders: { authorization: `Bearer ${validToken}` },
      queryData: { userId: 'user-123', sessionId: 's1', messages: [] }
    });
    axios.post.mockRejectedValue(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));

    const response = await authDecide('q1', 'pause-123', { decision: DECISION });

    expect(response.status).toBe(502);
    expect(response.body.error).toBe('AGENT_SERVICE_UNAVAILABLE');
    // A retry after the service recovers is possible again: the connection
    // never reached the gate, so the consume never committed (the
    // mid-gate death is the documented residual window, not this case).
    expect(axios.post.mock.calls.length).toBe(1); // the run was attempted
  });

  it('a start failure that throws before headers answers the honest 500, consuming nothing', async () => {
    setupPauseResolution();
    queryService.initStreamQuery.mockRejectedValue(new Error('db down'));

    const response = await authDecide('q1', 'pause-123', { decision: DECISION });

    expect(response.status).toBe(500);
    // The honest 500 carries the fixed sentence (#2942): the raw text stays
    // in the log.
    expect(response.body.message).toBe('Internal server error');
  });

  it('the agent’s pre-stream 422 resume refusal reaches the client verbatim, consuming nothing', async () => {
    // The gate's invalid-decision answer (ADR-017 D3): the agent refuses
    // the resume BEFORE its stream opens, the writer's refusal ladder
    // answers it before any SSE header — and a refusal consumes nothing,
    // so a repaired retry can succeed.
    setupPauseResolution();
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q-resumed',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] },
      authHeaders: { authorization: `Bearer ${validToken}` },
      queryData: { userId: 'user-123', sessionId: 's1', messages: [] }
    });
    const refusalStream = new Readable({ read() {} });
    refusalStream.push(
      JSON.stringify({
        error: 'resume_refused',
        message: 'the resume decisions cover call indices [] but the pending calls are [0]'
      })
    );
    refusalStream.push(null);
    axios.post.mockResolvedValue({ status: 422, headers: {}, data: refusalStream });

    const response = await authDecide('q1', 'pause-123', { decision: DECISION });

    expect(response.status).toBe(422);
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.body.error).toBe('resume_refused');
    expect(response.body.message).toContain('[0]');
  });

  it('a mid-stream run_error is the resumed run’s failure — the relay owns the turn once the SSE opened', async () => {
    // ADR-017 D3: the gate consumed the pause BEFORE the stream opened, so
    // a mid-stream failure is the resumed run's own failure — reported
    // through the stream (the legacy error contract), never a BFF-side
    // revert (the machinery served a record that no longer exists).
    setupPauseResolution();
    queryService.initStreamQuery.mockResolvedValue({
      queryId: 'q-resumed',
      opeaUrl: 'http://chatqna:8888/v1/chatqna',
      opeaPayload: { messages: [] },
      authHeaders: { authorization: `Bearer ${validToken}` },
      queryData: { userId: 'user-123', sessionId: 's1', messages: [] }
    });
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const responsePromise = authDecide('q1', 'pause-123', { decision: DECISION });
    responsePromise.catch(() => {});
    for (let i = 0; i < 500 && mockStream.listenerCount('data') === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
    mockStream.push(`data: ${JSON.stringify(envelope('text_message_content', { text: 'partial' }, { seq: 0 }))}\n\n`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    mockStream.push(
      `data: ${JSON.stringify(envelope('run_error', { code: 'error', message: 'upstream died' }, { seq: 1 }))}\n\n`
    );
    const response = await responsePromise;

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    const frames = response.text
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => JSON.parse(line.slice(6)));
    // The legacy error contract: the single error frame is the client's
    // whole view of the failure — AGENT_RUN_ERROR, the run's own message.
    expect(frames[frames.length - 1].type).toBe('error');
    expect(frames[frames.length - 1].code).toBe('AGENT_RUN_ERROR');
    expect(frames[frames.length - 1].message).toBe('upstream died');
  });
});

// ---------------------------------------------------------------------
// V05 §9 dispositions (issue #2237): the four gaps the client-contract
// inventory recorded, closed or pinned
// ---------------------------------------------------------------------

describe('V05 §9 — the client contract dispositions', () => {
  // Item 2: the ROUTE renders a typed error through its own statusCode. The
  // miss now reaches it as the owned read's EMPTY result — the service
  // decides that a missing doc and a foreign one are the same answer
  // (#2423) — and a service failure still reaches it as a failure, never
  // disguised as a miss.
  describe('item 2 — GET /:queryId renders the typed miss and keeps the fault class', () => {
    it("answers 404 with the service's NotFoundError message", async () => {
      queryService.getOwnedQuery.mockResolvedValue(null);

      const response = await authGet('/api/queries/missing-id');

      expect(response.status).toBe(404);
      expect(response.body.message).toBe('Query not found');
    });

    it('answers a 5xx AppError as the fault class (500), never as a client answer with its own status', async () => {
      queryService.getOwnedQuery.mockRejectedValue(new AppError('upstream exploded', 503));

      const response = await authGet('/api/queries/q1');

      expect(response.status).toBe(500);
    });

    it('still answers 500 on an ArangoError that is NOT the driver not-found — the boundary the 1202 check guards', async () => {
      queryService.getOwnedQuery.mockRejectedValue(
        Object.assign(new Error('timeout'), { name: 'ArangoError', errorNum: 1210 })
      );

      const response = await authGet('/api/queries/q1');

      expect(response.status).toBe(500);
    });
  });
});
