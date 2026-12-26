'use strict';

require('../setup-env');

const { Readable } = require('stream');
const translationService = require('../../src/host/chat/translation-service');
const { AppError, NotFoundError, ValidationError } = require('../../src/domain/errors');
const { openSeamStream } = require('../helpers/agent-seam-stream');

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

// Mock axios (used by the agent seam modules)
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
  process.env.CHAT_STREAMING_ENABLED = 'true';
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

// STREAMING_TRANSLATION_ENABLED is a process-global the tests set inline.
// ONE file-level afterEach scrubs it even on failure: an assertion failure
// before a test's own cleanup must not leak the flag into every later test
// in the file (#2939 fixed exactly that leak for one describe; this makes
// it file-wide).
afterEach(() => {
  delete process.env.STREAMING_TRANSLATION_ENABLED;
});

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

  it('answers the fixed 500 sentence on service failure (#2963)', async () => {
    queryService.getOwnedQuery.mockResolvedValue({ _key: 'q1', userId: CALLER_ID });
    queryService.updateQueryResponseTime.mockRejectedValue(new Error('DB error'));

    const response = await authPatch('/api/queries/q1/responsetime', { responseTime: 250 });

    expect(response.status).toBe(500);
    expect(response.body.message).toBe('Internal server error');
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
  it('should return 501 when CHAT_STREAMING_ENABLED is false', async () => {
    process.env.CHAT_STREAMING_ENABLED = 'false';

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
});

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

  it('the language check runs and createQuery gets the language option (no translator — the leg owns the translation)', async () => {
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
    // The language CHECK still runs (an unsupported language is refused) —
    // but no markdown translator is prepared: the whole-answer translation
    // runs through the agentic translation leg inside the turn, so nothing
    // on this entry consumes a request-resolved one.
    expect(translationService.init).toHaveBeenCalledWith();
    expect(translationService.createMarkdownTranslator).not.toHaveBeenCalled();
    expect(queryService.createQuery).toHaveBeenCalledTimes(1);
    const [calledData, calledHeaders, options] = queryService.createQuery.mock.calls[0];
    expect(calledData).toMatchObject({ sessionId: 's1', text: 'hola' });
    expect(calledHeaders).toEqual({ authorization: `Bearer ${validToken}` });
    expect(options).toEqual({ targetLanguage: 'fr' });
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

  it('answers the fixed 500 sentence on service failure (#2963)', async () => {
    queryService.getOwnedQuery.mockResolvedValue({ _key: 'q1', userId: CALLER_ID });
    queryService.addFeedback.mockRejectedValue(new Error('Feedback failed'));

    const response = await authPost('/api/queries/q1/feedback', { rating: 5 });

    expect(response.status).toBe(500);
    expect(response.body.message).toBe('Internal server error');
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

  it('answers the fixed 500 sentence on service failure (#2963)', async () => {
    queryService.getOwnedQuery.mockResolvedValue({ _key: 'q1', userId: CALLER_ID });
    queryService.markQueryAsAnswered.mockRejectedValue(new Error('Mark answered failed'));

    const response = await authPatch('/api/queries/q1/answered', { responseTime: 500 });

    expect(response.status).toBe(500);
    expect(response.body.message).toBe('Internal server error');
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

  it('answers the fixed 500 sentence on service failure (#2963)', async () => {
    queryService.getConversationsForQuery.mockRejectedValue(new Error('DB error'));

    const response = await authGet('/api/queries/q1/conversations');

    expect(response.status).toBe(500);
    expect(response.body.message).toBe('Internal server error');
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

  it('answers the fixed 500 sentence on service failure (#2963)', async () => {
    queryService.createConversationFromQuery.mockRejectedValue(new Error('Create failed'));

    const response = await authPost('/api/queries/q1/conversation', {});

    expect(response.status).toBe(500);
    expect(response.body.message).toBe('Internal server error');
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

  it('answers the fixed 500 sentence on service failure (#2963)', async () => {
    queryService.getOwnedQuery.mockResolvedValue({ _key: 'q1', userId: 'http://localhost:8080/realms/genie#user-123' });
    queryService.linkQueryToMessage.mockRejectedValue(new Error('Link failed'));

    const response = await authPost('/api/queries/q1/link/m1', {});

    expect(response.status).toBe(500);
    expect(response.body.message).toBe('Internal server error');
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
    const { stream, responsePromise } = await openSeamStream({
      kick: () => authDecide('q1', 'pause-123', { decision: DECISION })
    });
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
    const { stream: mockStream, responsePromise } = await openSeamStream({
      kick: () => authDecide('q1', 'pause-123', { decision: DECISION })
    });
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
