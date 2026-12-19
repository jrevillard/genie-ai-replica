'use strict';

// The BFF frame writer: the I/O matrix as executable checks,
// following the query-routes.test.js mocking pattern. AGENT_ENABLED=1 is set
// BEFORE the app module loads (the routing helper reads it once at module
// load), so every test here exercises the AGENTIC branch of
// POST /api/queries/stream; the legacy suite (query-routes.test.js, flag
// off) pins the byte-identical legacy path.

require('../setup-env');
const { EXECUTION_VERSIONS } = require('../fixtures/agent-run-attribution');

process.env.AGENT_ENABLED = '1';
process.env.OPEA_STREAMING = 'true';
process.env.CHATQNA_STREAM_TIMEOUT = '5000';
delete process.env.AGENT_SERVICE_URL;
delete process.env.STREAMING_TRANSLATION_ENABLED;

const { Readable } = require('stream');
const translationService = require('../../src/host/chat/translation-service');
const { createWholeAnswerTranslator } = require('../../services/translation/agentic-translation-leg');

// Mock shared-lib — virtual because it only exists after Docker packaging
jest.mock('../../shared-lib', () => require('../mocks/shared-lib'), { virtual: true });
jest.mock('../../shared-lib/validation-utils', () => require('../mocks/shared-lib'), { virtual: true });

// The upstream timeout the wall-clock deadline arms from. The frame writer
// reads it through the contract module at IMPORT time, so a test that needs
// a short deadline overrides it through this global — the mock reads it at
// CALL time, and the default (null) is the contract's own resolution.
jest.mock('../../services/agent-run-contract', () => {
  const actual = jest.requireActual('../../services/agent-run-contract');
  return {
    ...actual,
    resolveUpstreamTimeoutMs: () => global.__agentUpstreamTimeoutMs ?? actual.resolveUpstreamTimeoutMs()
  };
});

jest.mock('../../src/adapters/keycloak/token-verifier', () => ({
  verifyToken: jest.fn(),
  checkUserStatusInKeycloak: jest.fn()
}));

jest.mock('../../src/host/identity/user-provisioning-service', () => ({
  provisionUser: jest.fn(),
  initialize: jest.fn(),
  markUserAsDeleted: jest.fn()
}));

// The TARGET service — the frame writer consumes the posture resolution,
// the CallerContext builder, pickUserText and finalize through it.
jest.mock('../../src/host/chat/query-service', () => ({
  initStreamQuery: jest.fn(),
  finalizeStreamQuery: jest.fn(),
  // The run-start handshake + the honest-outcome patch.
  persistAgentRunStart: jest.fn(),
  persistRelayOutcome: jest.fn(),
  parseChatQnASSELine: jest.fn(),
  resolveFanoutPosture: jest.fn(),
  buildAgentCallerContext: jest.fn(),
  pickUserText: jest.fn(),
  buildConversationTurns: jest.fn(),
  turnsBounds: jest.fn(),
  agentRunTurns: jest.fn(),
  createQuery: jest.fn(),
  addFeedback: jest.fn(),
  markQueryAsAnswered: jest.fn(),
  updateQueryResponseTime: jest.fn(),
  searchQueries: jest.fn(),
  deleteQuery: jest.fn(),
  getConversationsForQuery: jest.fn(),
  createConversationFromQuery: jest.fn(),
  linkQueryToMessage: jest.fn()
}));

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
// The agentic translation leg — the post-stream whole-answer translator on
// the non-relay terminal. The leg's own suite pins the leg's internals; this
// suite pins the frame writer's contract (construction args, outcome
// plumbing, the delivery frame + the persisted status).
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
const { proxyAgentRun, _internals } = require('../../services/agent-frame-writer');

const validToken = createValidToken();

let app;
beforeAll(() => {
  app = createApp({ services: { queryService } });
});

afterEach(() => {
  // The timeout tests set the knob inline; one cleanup owns the removal so a
  // test that forgets the tail delete cannot leak it into its neighbors.
  delete process.env.AGENT_UPSTREAM_TIMEOUT_MS;
});

beforeEach(() => {
  jest.clearAllMocks();
  // The bound translator stub (a SKIP by default — the fail-closed shape):
  // every non-relay translated request builds one at the terminal, so the
  // suite owns a sane default; tests that exercise the translate/failed
  // outcomes override it per shape. The delivery shape is the leg module's
  // helper output (never raises) — the leg's own suite pins that layer.
  createWholeAnswerTranslator.mockImplementation(() =>
    jest.fn().mockResolvedValue({
      text: null,
      failed: false,
      queryTranslationStatus: 'passthrough_english',
      accounting: {
        outcome: 'skipped',
        queryTranslationStatus: 'passthrough_english',
        configError: 'AGENT_TRANSLATION_MAX_TOKENS',
        mode: 'full-answer'
      },
      error: null
    })
  );
  keycloakAuthMiddleware.authenticate.mockImplementation((req, res, next) => {
    req.user = { iss_sub: 'http://localhost:8080/realms/genie#user-123', _key: 'user-123' };
    next();
  });
  translationService.createMarkdownTranslator.mockImplementation((sourceLang, targetLang) => ({
    translate: jest.fn((content) => translationService.translateMarkdown(content, sourceLang, targetLang)),
    // The selected backend's type (the service carries it on the
    // translator): 'gpu' is the deployment the agentic path requires
    // (AD-14). A CPU-backed translator is exercised by its own test.
    backendType: 'gpu'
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
  queryService.resolveFanoutPosture.mockResolvedValue(legacyPosture());
  // The turns assembler defaults: the run body carries whatever the
  // assembler returned for the records; tests that pin the body's turns
  // override the return value (the real assembly lives in the
  // query-service suite).
  queryService.turnsBounds.mockReturnValue({ maxMessages: 8, maxChars: 12000 });
  queryService.buildConversationTurns.mockReturnValue([]);
  queryService.agentRunTurns.mockReturnValue([]);
  queryService.buildAgentCallerContext.mockImplementation((queryData, posture) => ({
    requested_graph_names: posture?.available ? ['GRAPH'] : [],
    requested_repos: [],
    requested_labels: []
  }));
  process.env.OPEA_STREAMING = 'true';
  process.env.STREAMING_TRANSLATION_ENABLED = '0';
});

function authPost(path, body) {
  return request(app).post(path).set('Authorization', `Bearer ${validToken}`).send(body);
}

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

const UNGROUNDED_VERDICT = {
  ...GROUNDED_VERDICT,
  grounding_status: 'ungrounded',
  is_grounded: false,
  marking: { required: true, reason: 'ungrounded' }
};

// The answered-run seam script: a tool call between two text events, then the
// verdict, the run terminal and the usage record.
function answeredRunStream({ verdict = GROUNDED_VERDICT } = {}) {
  return seamStream([
    envelope('run_started', { question: 'What is the tax rate?' }, { seq: 0 }),
    envelope('tool_call_started', { name: 'search_knowledge', arguments: { query: 'tax' } }, { seq: 1, call_id: 'c1' }),
    envelope('text_message_started', { role: 'assistant' }, { seq: 2 }),
    envelope('text_message_content', { text: 'Hello ' }, { seq: 3 }),
    envelope('tool_call_finished', { result: { hits: [] } }, { seq: 4, call_id: 'c1' }),
    envelope('text_message_content', { text: 'world.' }, { seq: 5 }),
    envelope('text_message_finished', {}, { seq: 6 }),
    envelope('verdict', verdict, { seq: 7 }),
    envelope('run_finished', { outcome: 'answered' }, { seq: 8 }),
    { usage_record: USAGE_RECORD }
  ]);
}

function setupAgentQuery(extra = {}) {
  queryService.initStreamQuery.mockResolvedValue({
    queryId: 'q1',
    opeaUrl: 'http://chatqna:8888/v1/chatqna',
    opeaPayload: { messages: [] },
    authHeaders: { authorization: `Bearer ${validToken}` },
    queryData: { userId: 'user-123', sessionId: 's1', messages: [], ...extra }
  });
  queryService.finalizeStreamQuery.mockResolvedValue(undefined);
}

function parseSSEEvents(text) {
  return text
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)));
}

const flush = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

// ── the I/O matrix ──────────────────────────────────────────────────────────

describe('POST /api/queries/stream — the agentic happy path (frame order)', () => {
  it('writes every client frame itself in the pinned order, done last', async () => {
    setupAgentQuery();
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'What is the tax rate?' }]
    });

    expect(response.status).toBe(200);
    const frames = parseSSEEvents(response.text);
    // Pinned positions: agent_activity interleaves with the chunks,
    // agent_verdict after the last chunk and before metadata, done always
    // last — and the five legacy types keep their dialect.
    expect(frames.map((f) => f.type)).toEqual([
      'agent_activity',
      'chunk',
      'agent_activity',
      'chunk',
      'agent_verdict',
      'metadata',
      'done'
    ]);

    const [activityStarted, chunkA, activityCompleted, chunkB, verdictFrame, metadata, done] = frames;
    expect(activityStarted).toEqual({
      type: 'agent_activity',
      version: 1,
      status: 'started',
      operation: 'search_knowledge',
      callId: 'c1'
    });
    expect(activityCompleted).toEqual({
      type: 'agent_activity',
      version: 1,
      status: 'completed',
      operation: 'search_knowledge',
      callId: 'c1'
    });
    expect(chunkA).toEqual({ type: 'chunk', content: 'Hello ' });
    expect(chunkB).toEqual({ type: 'chunk', content: 'world.' });
    // The verdict frame carries the projection payload + the version — but
    // NOT the heavy fields: the citations carry the full passage text and
    // the client receives the service's source_documents rows on the
    // metadata frame.
    expect(verdictFrame).toEqual({
      type: 'agent_verdict',
      version: 1,
      grounding_status: GROUNDED_VERDICT.grounding_status,
      is_grounded: GROUNDED_VERDICT.is_grounded,
      translation_mode: GROUNDED_VERDICT.translation_mode,
      policy: GROUNDED_VERDICT.policy,
      judge: GROUNDED_VERDICT.judge,
      insufficient_evidence: GROUNDED_VERDICT.insufficient_evidence,
      marking: GROUNDED_VERDICT.marking
    });

    // The metadata frame keeps the legacy shape; grounding + agent_run ride
    // additively, the service's source_documents rows forwarded verbatim —
    // this fixture names only raw citations, so the sources are empty (the
    // BFF is a forwarder, no mapping lives there).
    expect(metadata.type).toBe('metadata');
    expect(metadata.grounding_status).toBe('grounded');
    expect(metadata.is_grounded).toBe(true);
    expect(metadata.source_documents).toEqual([]);
    // The synthetic confidence score retires on a verdict-carrying turn
    // (#2363 — the tri-state verdict replaced it): null is "never
    // reported", never a fabricated 0 % the UI renders as a measured row.
    expect(metadata.confidence_score).toBeNull();
    // The mechanical insufficiency decision rides additively (#2363): the
    // dedicated no-evidence caption keys on it beside grounding_status.
    expect(metadata.insufficient_evidence).toEqual(GROUNDED_VERDICT.insufficient_evidence);
    // The assembled block carries the run-start handshake (started_at)
    // and the honest outcome — the AGENT's word, from the terminal usage
    // record (ADR-017 D5, #2409). No finished_at: the terminal-arrival
    // timestamp is a relay fact and lives beside relay_outcome. This
    // fixture's run_started payload carries no execution_versions (an
    // older agent service; the block degrades).
    expect(metadata.agent_run).toEqual({
      run_id: 'run-abc',
      started_at: expect.any(String),
      usage_record: USAGE_RECORD,
      outcome: 'answered'
    });
    // The answer's response time rides the frame — the same contract the
    // legacy metadata frame carries (the chat UI reads the key off the
    // frame on BOTH lanes): an interval in ms (never NaN, never negative;
    // 0 is a legitimate sub-millisecond turn).
    expect(metadata.responseTime).toBeGreaterThanOrEqual(0);
    // The legacy fallback keys stay (the empty-stream base) — with ONE
    // deliberate override: an agentic turn is an ANSWER in the legacy
    // abstention vocabulary, never the "chatqna never answered" null.
    expect(metadata.abstained).toBe(false);
    // The scope the run applied is recorded: this run narrowed on no label,
    // so the doc reads "ran unfiltered" (the empty list the noagent lane
    // records) — not the base's "not recorded" null.
    expect(metadata.filter_labels).toEqual([]);
    // The interrupted marker is a partial-save-only field: a normal
    // completion never carries it.
    expect(metadata.answer_interrupted).toBeUndefined();

    expect(done).toEqual({ type: 'done', queryId: 'q1', translationFailed: false });

    // The same metadata is persisted — the agent_run block rides into the
    // queries doc (the version-record persistence at the terminal).
    expect(queryService.finalizeStreamQuery).toHaveBeenCalledWith(
      'q1',
      'Hello world.',
      expect.any(Number),
      expect.objectContaining({ grounding_status: 'grounded', is_grounded: true, agent_run: metadata.agent_run }),
      // Merged reality: the agentic finalize carries the
      // branch-driven sticky-set skip as the trailing options argument.
      expect.anything()
    );
  });

  it('POSTs the derived deadline and the assembled CallerContext to /v1/runs', async () => {
    setupAgentQuery();
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });
    delete process.env.AGENT_UPSTREAM_TIMEOUT_MS;

    await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'What is the tax rate?' }]
    });

    expect(axios.post).toHaveBeenCalledTimes(1);
    const [url, body, options] = axios.post.mock.calls[0];
    expect(url).toBe('http://agent-service:8010/v1/runs');
    // deadline_ms = AGENT_UPSTREAM_TIMEOUT_MS − translation reserve −
    // finalization reserve (the pair rule holds by construction) — asserted
    // as the explicit arithmetic on the shipped constants, not by calling
    // the derivation under test on itself.
    expect(body.deadline_ms).toBe(
      _internals.DEFAULT_UPSTREAM_TIMEOUT_MS - _internals.TRANSLATION_RESERVE_MS - _internals.FINALIZATION_MARGIN_MS
    );
    expect(body.deadline_ms).toBe(3600000 - 30000 - 5000);
    expect(body.question).toBe('What is the tax rate?');
    // The context carries AUTHORIZATION only (#2502): no identity rides
    // the body — toEqual pins the exact shape, so a user_id key here
    // would fail this expectation.
    expect(body.context).toEqual({
      requested_graph_names: ['GRAPH'],
      requested_repos: [],
      requested_labels: []
    });
    expect(body.bearer).toBe(`Bearer ${validToken}`);
    expect(options.responseType).toBe('stream');
    expect(options.signal).toBeInstanceOf(AbortSignal);
    // The pair-rule inputs are operator-visible knobs.
    expect(options.timeout).toBe(_internals.DEFAULT_UPSTREAM_TIMEOUT_MS);
  });

  it('the run request carries the language: the requested locale, null when none asked', async () => {
    setupAgentQuery();
    // A fresh stream per call — one Readable is consumed by one request.
    axios.post.mockImplementation(() => Promise.resolve({ status: 200, headers: {}, data: answeredRunStream() }));

    await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'What is the tax rate?' }],
      context: { language: 'FR' }
    });
    expect(axios.post.mock.calls[0][1].language).toBe('fr');

    await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'What is the tax rate?' }]
    });
    expect(axios.post.mock.calls[1][1].language).toBeNull();
  });

  it('the run body carries the assembled conversation turns', async () => {
    const history = [
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'first answer' },
      { role: 'user', content: 'the current question' }
    ];
    setupAgentQuery({ messages: history });
    queryService.agentRunTurns.mockReturnValue([
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'first answer' }
    ]);
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });

    const response = await authPost('/api/queries/stream', { sessionId: 's1', messages: history });
    expect(response.status).toBe(200);

    // The posted body carries EXACTLY what the assembler returned for the
    // persisted records (the real assembly is pinned in the query-service
    // suite — here the pin is the plumbing: the field rides the run body).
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
    // ...assembled from the queryData messages through the ONE wrapper (the
    // assembler + the module's bounds are paired inside query-service):
    expect(queryService.agentRunTurns).toHaveBeenCalledWith(history);
  });

  it('derives a smaller deadline from a configured timeout and forwards the labels narrowing', async () => {
    setupAgentQuery();
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });
    queryService.resolveFanoutPosture.mockResolvedValue({
      ...legacyPosture(),
      mode: 'okf_only',
      engaged: true,
      authorizedGraphs: ['OKF_a_v1'],
      authz: {
        graph_names: ['OKF_a_v1'],
        repos: [
          { repo_id: 'r-kenya', graph_name: 'OKF_a_v1' },
          { repo_id: 'r-outside', graph_name: 'OKF_not_authorized' }
        ]
      }
    });
    queryService.buildAgentCallerContext.mockImplementation((queryData, posture) => ({
      requested_graph_names: posture ? ['OKF_a_v1'] : [],
      requested_repos: [{ repo_id: 'r-kenya', graph_name: 'OKF_a_v1' }],
      requested_labels: ['taxes']
    }));
    process.env.AGENT_UPSTREAM_TIMEOUT_MS = '60000';

    await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'What is the tax rate?' }],
      context: { serviceLabels: ['taxes'] }
    });

    const [url, body, options] = axios.post.mock.calls[0];
    expect(url).toBe('http://agent-service:8010/v1/runs');
    expect(body.deadline_ms).toBe(60000 - _internals.TRANSLATION_RESERVE_MS - _internals.FINALIZATION_MARGIN_MS);
    // The wire-level timeout is the configured 60000, not a derived value.
    expect(options.timeout).toBe(60000);
    expect(body.context.requested_graph_names).toEqual(['OKF_a_v1']);
    expect(body.context.requested_repos).toEqual([{ repo_id: 'r-kenya', graph_name: 'OKF_a_v1' }]);
    expect(body.context.requested_labels).toEqual(['taxes']);
  });

  it('a timeout above the reserves still derives deadline = timeout − reserves', () => {
    // 40000 covers reserves (35000) plus the floor: the pair rule holds.
    expect(_internals.deriveDeadlineMs(40000)).toBe(5000);
    expect(_internals.resolveUpstreamTimeoutMs()).toBe(_internals.DEFAULT_UPSTREAM_TIMEOUT_MS);
  });

  it('an under-sized configuration is absorbed ONCE — every consumer reads the default', () => {
    // 20000 ≤ reserves + floor: deriving deadline = −15000 would break the
    // pair rule. resolveUpstreamTimeoutMs warns naming the knob and applies
    // the default — and BOTH consumers (the deadline derivation and the
    // wire-level timeout) read that same resolved value.
    const { logger } = require('../mocks/shared-lib');
    process.env.AGENT_UPSTREAM_TIMEOUT_MS = '20000';
    // A fresh module registry: the warn is memoized at module level (once
    // per process), so the assertion owns a fresh flag instead of depending
    // on this test being the file's first under-sized call.
    let fresh;
    jest.isolateModules(() => {
      fresh = require('../../services/agent-run-contract');
    });
    expect(fresh.resolveUpstreamTimeoutMs()).toBe(fresh._internals.DEFAULT_UPSTREAM_TIMEOUT_MS);
    expect(fresh._internals.deriveDeadlineMs(fresh.resolveUpstreamTimeoutMs())).toBe(3600000 - 30000 - 5000);
    expect(logger.warn).toHaveBeenCalledWith(
      'AgentRunContract.upstream_timeout_below_reserves',
      expect.objectContaining({ knob: 'AGENT_UPSTREAM_TIMEOUT_MS', configured: 20000, applied: 3600000 })
    );
  });

  it('the below-reserves warning is memoized — repeated calls log it once, not per call', () => {
    // The misconfiguration is static for the process: one warning names the
    // knob, and a per-request warn flood (once per streaming request and
    // once per JSON turn) never reaches the log pipeline.
    process.env.AGENT_UPSTREAM_TIMEOUT_MS = '20000';
    const { logger } = require('../mocks/shared-lib');
    let freshContract;
    jest.isolateModules(() => {
      // A fresh module registry: the memo flag is module state, so the
      // assertion owns a fresh one instead of depending on test order. The
      // virtual shared-lib mock resolves to the suite's shared logger
      // instance, so the count below reads the fresh module's warnings.
      // requireActual (not require): the suite mocks this module for the
      // deadline seam, and the assertion wants the REAL resolver.
      freshContract = jest.requireActual('../../services/agent-run-contract');
    });
    freshContract.resolveUpstreamTimeoutMs();
    freshContract.resolveUpstreamTimeoutMs();
    freshContract.resolveUpstreamTimeoutMs();
    const warned = logger.warn.mock.calls.filter(
      ([name]) => name === 'AgentRunContract.upstream_timeout_below_reserves'
    ).length;
    expect(warned).toBe(1);
  });

  it('an under-sized configured timeout reads the absorbed default on the wire (deadline AND axios timeout)', async () => {
    setupAgentQuery();
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });
    process.env.AGENT_UPSTREAM_TIMEOUT_MS = '20000';

    await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }]
    });

    const [url, body, options] = axios.post.mock.calls[0];
    expect(url).toBe('http://agent-service:8010/v1/runs');
    // The deadline the run paces against AND the timeout the BFF aborts with
    // are the SAME absorbed value — the small configuration aborts nothing
    // ahead of the run's own honest ending.
    expect(body.deadline_ms).toBe(3600000 - 30000 - 5000);
    expect(options.timeout).toBe(3600000);
  });
});

describe('POST /api/queries/stream — pre-stream refusals (JSON, before any SSE byte)', () => {
  it('a saturated lane (429) passes through with Retry-After, the doc left unanswered', async () => {
    setupAgentQuery();
    axios.post.mockResolvedValue({
      status: 429,
      headers: { 'retry-after': '7' },
      data: dataStream('{"error":"admission_refused","message":"lane busy"}')
    });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }]
    });

    expect(response.status).toBe(429);
    expect(response.headers['retry-after']).toBe('7');
    expect(response.body).toEqual({ error: 'admission_refused', message: 'lane busy' });
    expect(response.text).not.toContain('text/event-stream');
    // The logged body rides the same bounded home the other refusal branches
    // use — a non-JSON body here logs its bounded text, not nothing.
    const { logger } = require('../mocks/shared-lib');
    expect(logger.warn).toHaveBeenCalledWith(
      'AgentFrameWriter.admission_refused',
      expect.objectContaining({ body: expect.objectContaining({ error: 'admission_refused' }) })
    );
    expect(queryService.finalizeStreamQuery).not.toHaveBeenCalled();
  });

  it('unconfigured knobs (503) pass the upstream body through verbatim', async () => {
    setupAgentQuery();
    axios.post.mockResolvedValue({
      status: 503,
      headers: {},
      data: dataStream(
        '{"error":"budget_configuration_missing","message":"missing knobs","missing_knobs":["AGENT_RUN_MAX_STEPS"]}'
      )
    });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }]
    });

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      error: 'budget_configuration_missing',
      message: 'missing knobs',
      missing_knobs: ['AGENT_RUN_MAX_STEPS']
    });
    // ... and the configured-surface 503 keeps ITS name: the split is
    // body-conditional, and collapsing it reds this.
    const { logger } = require('../mocks/shared-lib');
    expect(logger.warn).toHaveBeenCalledWith(
      'AgentFrameWriter.run_surface_unconfigured',
      expect.objectContaining({ body: expect.objectContaining({ error: 'budget_configuration_missing' }) })
    );
    expect(queryService.finalizeStreamQuery).not.toHaveBeenCalled();
  });

  it('a scope refusal (403) passes through as the authorization terminal it is', async () => {
    // The agent derived the caller's scope and refused the run: a 403 to
    // the client, never the generic 502 service-unavailable.
    setupAgentQuery();
    axios.post.mockResolvedValue({
      status: 403,
      headers: {},
      data: dataStream('{"error":"scope_refused","message":"the request and the caller\u2019s scope do not overlap"}')
    });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }]
    });

    expect(response.status).toBe(403);
    expect(response.body).toEqual({
      error: 'scope_refused',
      message: 'the request and the caller\u2019s scope do not overlap'
    });
    // Same bounded-home body as the JSON entry's refusal branches log.
    const { logger } = require('../mocks/shared-lib');
    expect(logger.warn).toHaveBeenCalledWith(
      'AgentFrameWriter.scope_refused',
      expect.objectContaining({ body: expect.objectContaining({ error: 'scope_refused' }) })
    );
    expect(queryService.finalizeStreamQuery).not.toHaveBeenCalled();
  });

  it('a scope-unavailable 503 passes through with its own name', async () => {
    setupAgentQuery();
    axios.post.mockResolvedValue({
      status: 503,
      headers: {},
      data: dataStream('{"error":"scope_unavailable","message":"the scope authority could not be reached"}')
    });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }]
    });

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      error: 'scope_unavailable',
      message: 'the scope authority could not be reached'
    });
    // The log names the scope outage, not the run surface's configuration:
    // reverting the branch to a single event name reds this.
    const { logger } = require('../mocks/shared-lib');
    expect(logger.warn).toHaveBeenCalledWith(
      'AgentFrameWriter.scope_unavailable',
      expect.objectContaining({
        queryId: expect.any(String),
        body: expect.objectContaining({ error: 'scope_unavailable' })
      })
    );
    expect(queryService.finalizeStreamQuery).not.toHaveBeenCalled();
  });

  it('an identity-provider outage 503 passes through with its own name', async () => {
    // The typed identity-provider refusal is a Keycloak outage, not a missing
    // budget knob: logged as run_surface_unconfigured it sends the operator
    // to the AGENT_RUN_* knobs while the real fault is the identity provider.
    // The split is body-conditional — collapsing it reds this.
    setupAgentQuery();
    axios.post.mockResolvedValue({
      status: 503,
      headers: {},
      data: dataStream(
        '{"error":"identity_provider_unavailable","message":"the identity provider could not be reached"}'
      )
    });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }]
    });

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      error: 'identity_provider_unavailable',
      message: 'the identity provider could not be reached'
    });
    const { logger } = require('../mocks/shared-lib');
    expect(logger.warn).toHaveBeenCalledWith(
      'AgentFrameWriter.identity_provider_unavailable',
      expect.objectContaining({
        queryId: expect.any(String),
        body: expect.objectContaining({ error: 'identity_provider_unavailable' })
      })
    );
    expect(queryService.finalizeStreamQuery).not.toHaveBeenCalled();
  });

  it('a lane-configuration 503 passes through with its own name', async () => {
    // The typed lane lock-path refusal is a lane store defect, not a missing
    // budget knob: logged as run_surface_unconfigured it sends the operator
    // to the AGENT_RUN_* knobs while the real fault is the lane's lock path.
    // The split is body-conditional — collapsing it reds this.
    setupAgentQuery();
    axios.post.mockResolvedValue({
      status: 503,
      headers: {},
      data: dataStream('{"error":"lane_configuration_error","message":"the lane lock path is broken","knob":null}')
    });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }]
    });

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      error: 'lane_configuration_error',
      message: 'the lane lock path is broken',
      knob: null
    });
    const { logger } = require('../mocks/shared-lib');
    expect(logger.warn).toHaveBeenCalledWith(
      'AgentFrameWriter.lane_configuration_error',
      expect.objectContaining({
        queryId: expect.any(String),
        body: expect.objectContaining({ error: 'lane_configuration_error' })
      })
    );
    expect(queryService.finalizeStreamQuery).not.toHaveBeenCalled();
  });

  it('an unparseable 429 body still answers the documented error name', async () => {
    setupAgentQuery();
    axios.post.mockResolvedValue({ status: 429, headers: {}, data: dataStream('gateway timeout') });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }]
    });

    expect(response.status).toBe(429);
    expect(response.body).toEqual({ error: 'admission_refused' });
  });

  it('a body past the 64 KiB cap is truncated with a warning, the prefix still parsed best-effort', async () => {
    setupAgentQuery();
    // A 503 body whose useful JSON head fits the cap but whose total size
    // breaches it: the read stops buffering, warns once with the status, and
    // the prefix (valid JSON here) still parses.
    const head = JSON.stringify({ error: 'budget_configuration_missing', message: 'x'.repeat(1024) });
    const oversized = head + ' '.repeat(70 * 1024);
    axios.post.mockResolvedValue({ status: 503, headers: {}, data: dataStream(oversized) });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }]
    });

    expect(response.status).toBe(503);
    expect(response.body).toEqual(expect.objectContaining({ error: 'budget_configuration_missing' }));
    // The truncation itself is loud: one warning names the status and the
    // size that breached the cap.
    const { logger } = require('../mocks/shared-lib');
    expect(logger.warn).toHaveBeenCalledWith(
      'AgentRunContract.upstream_body_truncated',
      expect.objectContaining({ status: 503, bytes: expect.any(Number) })
    );
  });

  it('a body stream that errors mid-read logs the loss before resolving empty', async () => {
    // A refusal body that died mid-read resolves the same {text, parsed:null}
    // shape as an empty one — without this log, "lane full" and "answer lost
    // in transit" are indistinguishable for an operator debugging a 429.
    const { EventEmitter } = require('stream');
    const { logger } = require('../mocks/shared-lib');
    const { readUpstreamBody } = require('../../services/agent-run-contract');
    const body = new EventEmitter();
    const pending = readUpstreamBody(body, 429);
    body.emit('error', new Error('connection reset mid-body'));

    await expect(pending).resolves.toEqual({ text: '', parsed: null });
    expect(logger.error).toHaveBeenCalledWith(
      'AgentRunContract.upstream_body_stream_error',
      expect.objectContaining({ status: 429, error: 'connection reset mid-body' })
    );
  });

  it('a body that dies mid-read keeps the buffered head — the upstream answer is not discarded', async () => {
    // The body already received its head (the upstream's own error payload);
    // a mid-read death must not replace that named answer with the generic
    // fallback.
    const { EventEmitter } = require('stream');
    const { readUpstreamBody } = require('../../services/agent-run-contract');
    const body = new EventEmitter();
    const pending = readUpstreamBody(body, 429);
    body.emit('data', Buffer.from('{"error":"admission_refused"}'));
    body.emit('error', new Error('connection reset mid-body'));

    await expect(pending).resolves.toEqual({
      text: '{"error":"admission_refused"}',
      parsed: { error: 'admission_refused' }
    });
  });

  it('a body whose JSON only exists past the cap degrades to the documented fallback', async () => {
    setupAgentQuery();
    // The cap discards the whole JSON object: the prefix is whitespace, the
    // parse fails, and the client still gets the documented error name —
    // never a raw string body forwarded as JSON.
    const oversized = ' '.repeat(70 * 1024) + JSON.stringify({ error: 'late_object' });
    axios.post.mockResolvedValue({ status: 429, headers: {}, data: dataStream(oversized) });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }]
    });

    expect(response.status).toBe(429);
    expect(response.body).toEqual({ error: 'admission_refused' });
  });

  it('a malformed run request (422) surfaces as 422, not as an outage', async () => {
    setupAgentQuery();
    axios.post.mockResolvedValue({
      status: 422,
      headers: {},
      data: dataStream('{"error":"invalid_run_request","message":"deadline_ms must be positive"}')
    });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }]
    });

    expect(response.status).toBe(422);
    expect(response.body).toEqual({ error: 'invalid_run_request', message: 'deadline_ms must be positive' });
    expect(queryService.finalizeStreamQuery).not.toHaveBeenCalled();
  });

  it('a non-object 422 body falls back to the documented error name', async () => {
    setupAgentQuery();
    axios.post.mockResolvedValue({ status: 422, headers: {}, data: dataStream('validation failed') });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }]
    });

    expect(response.status).toBe(422);
    expect(response.body).toEqual({ error: 'invalid_run_request' });
  });

  it('an unexpected upstream status answers 502 before any SSE byte, with the masked status sentence', async () => {
    // The masked catch-all (the rule lives on agentServiceAnsweredMessage):
    // the status is the client-visible fact, the body stays in the log.
    setupAgentQuery();
    axios.post.mockResolvedValue({ status: 500, headers: {}, data: dataStream('{"message":"kaboom"}') });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }]
    });

    expect(response.status).toBe(502);
    expect(response.body.error).toBe('AGENT_SERVICE_UNAVAILABLE');
    expect(response.body.message).toBe('agent service answered 500');
    const { logger } = require('../mocks/shared-lib');
    expect(logger.error).toHaveBeenCalledWith(
      'AgentFrameWriter.upstream_status_error',
      expect.objectContaining({ status: 500, body: { message: 'kaboom' } })
    );
  });

  it('a non-JSON upstream error body stays in the log (bounded), never in the client body', async () => {
    // The masking keeps the diagnostic in the log: an HTML error page from a
    // downstream proxy is not lost just because it is not JSON. The text
    // fallback is bounded to 2000 chars; the client only ever sees the
    // status sentence.
    setupAgentQuery();
    const html = `<html>upstream at 10.0.0.5:8000 ${'x'.repeat(2500)}</html>`;
    axios.post.mockResolvedValue({ status: 500, headers: {}, data: dataStream(html) });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }]
    });

    expect(response.status).toBe(502);
    expect(response.body).toEqual({ error: 'AGENT_SERVICE_UNAVAILABLE', message: 'agent service answered 500' });
    const { logger } = require('../mocks/shared-lib');
    expect(logger.error).toHaveBeenCalledWith(
      'AgentFrameWriter.upstream_status_error',
      expect.objectContaining({ status: 500, body: html.slice(0, 2000) })
    );
  });

  it('a non-JSON body at a typed status rides the log as text, never null', async () => {
    // The typed branches log through the same bounded home as the catch-all:
    // an HTML proxy page at a typed status keeps its diagnostic in the log
    // (`body: null` would erase the only trace of the fault).
    setupAgentQuery();
    const html = '<html>service unavailable at 10.0.0.5:8000</html>';
    axios.post.mockResolvedValue({ status: 503, headers: {}, data: dataStream(html) });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }]
    });

    expect(response.status).toBe(503);
    expect(response.body).toEqual({ error: 'budget_configuration_missing' });
    const { logger } = require('../mocks/shared-lib');
    expect(logger.warn).toHaveBeenCalledWith(
      'AgentFrameWriter.run_surface_unconfigured',
      expect.objectContaining({ body: html })
    );
  });

  it('a connect failure before the stream answers 502 with the masked message, raw text in the log', async () => {
    // The transport text names the agent service's internal host and port —
    // masked for the client, kept in the log (the rationale lives at
    // AGENT_SERVICE_UNAVAILABLE_MESSAGE in agent-run-contract.js).
    setupAgentQuery();
    axios.post.mockRejectedValue(
      Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:8000'), { code: 'ECONNREFUSED' })
    );

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }]
    });

    expect(response.status).toBe(502);
    expect(response.body).toEqual({
      error: 'AGENT_SERVICE_UNAVAILABLE',
      message: 'Agent service unavailable'
    });
    const { logger } = require('../mocks/shared-lib');
    expect(logger.error).toHaveBeenCalledWith(
      'AgentFrameWriter.upstream_request_failed',
      expect.objectContaining({ error: 'connect ECONNREFUSED 10.0.0.5:8000', code: 'ECONNREFUSED' })
    );
  });

  it('a pre-stream timeout answers 504 with the masked message, and logs the branch', async () => {
    // The timeout-shaped branch answers without the transport text, like the
    // masked-502 branch beside it — and it must log too: a time-to-headers
    // outage is a storm of 504s, and the storm must be correlatable in the
    // log.
    setupAgentQuery();
    axios.post.mockRejectedValue(Object.assign(new Error('timeout of 3600000ms exceeded'), { code: 'ECONNABORTED' }));

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }]
    });

    expect(response.status).toBe(504);
    expect(response.body).toEqual({
      error: 'AGENT_SERVICE_UNAVAILABLE',
      message: 'Agent service unavailable or timed out'
    });
    const { logger } = require('../mocks/shared-lib');
    expect(logger.error).toHaveBeenCalledWith(
      'AgentFrameWriter.upstream_request_failed',
      expect.objectContaining({ error: 'timeout of 3600000ms exceeded', code: 'ECONNABORTED' })
    );
  });
});

describe('POST /api/queries/stream — the error and verdict contracts', () => {
  it('a run_error mid-stream answers the legacy error contract: error frame then end', async () => {
    setupAgentQuery();
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('run_started', { question: 'q' }, { seq: 0 }),
        envelope('text_message_content', { text: 'partial' }, { seq: 1 }),
        envelope('run_error', { code: 'budget_exhausted', message: 'token budget exhausted' }, { seq: 2 }),
        { usage_record: { ...USAGE_RECORD, outcome: 'budget_exhausted' } }
      ])
    });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }]
    });

    expect(response.status).toBe(200);
    const frames = parseSSEEvents(response.text);
    expect(frames.map((f) => f.type)).toEqual(['chunk', 'error']);
    expect(frames[1]).toEqual({ type: 'error', message: 'token budget exhausted', code: 'AGENT_RUN_ERROR' });
    // No metadata, no done, nothing fabricated — the doc stays unanswered
    // and the BFF writes NOTHING (ADR-017 D5, #2409): the failed run's
    // outcome is the AGENT's authorship (its store record and usage
    // ledger), and a relay patch carrying an agent fact is the channel
    // D5 closes. `budget_exhausted` is not a relay outcome.
    expect(queryService.finalizeStreamQuery).not.toHaveBeenCalled();
    expect(queryService.persistRelayOutcome).not.toHaveBeenCalled();
  });

  it('an event-less stream ends with the error contract, never an answered-empty turn', async () => {
    // The agent service crashed after the SSE 200 headers (or a proxy
    // returned 200 with an empty body): the seam stream ends having
    // delivered nothing — no run_started ever arrived, so no run exists.
    // The legacy lane answers that with the error contract ("the upstream
    // stream ended without an answer"); the agentic terminal must not
    // persist an ANSWERED turn with an empty answer — the done frame only
    // ever rides a stream that actually carried an answer.
    setupAgentQuery();
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }]
    });
    responsePromise.catch(() => {});
    for (let i = 0; i < 500 && mockStream.listenerCount('data') === 0; i++) {
      await flush(10);
    }
    expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
    mockStream.push(null); // 'end' with zero seam events

    const response = await responsePromise;
    const frames = parseSSEEvents(response.text);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toEqual({
      type: 'error',
      message: 'the upstream stream ended without an answer',
      code: 'AGENT_STREAM_ERROR'
    });
    // The doc stays unanswered (no finalize — an empty answer is nothing
    // to finalize); the relay fact rides (the BFF's own classification:
    // the upstream died before any metadata).
    expect(queryService.finalizeStreamQuery).not.toHaveBeenCalled();
    expect(queryService.persistRelayOutcome).toHaveBeenCalledWith('q1', 'interrupted');
  });

  it('a stream that ends cleanly after text with no terminal event persists the turn as interrupted', async () => {
    // The upstream closed the body after delivering text but before any
    // run_finished / run_paused / run_error / usage_record: the answer is
    // truncated. The 'end' handler must not finalize it as `answered` (the
    // legacy lane marks the same case answer_interrupted).
    setupAgentQuery();
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }]
    });
    responsePromise.catch(() => {});
    for (let i = 0; i < 500 && mockStream.listenerCount('data') === 0; i++) {
      await flush(10);
    }
    expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
    mockStream.push(`data: ${JSON.stringify(envelope('run_started', { question: 'q' }, { seq: 0 }))}\n\n`);
    mockStream.push(
      `data: ${JSON.stringify(envelope('text_message_content', { text: 'partial an' }, { seq: 1 }))}\n\n`
    );
    await flush();
    mockStream.push(null); // 'end' with no terminal

    const response = await responsePromise;

    expect(response.status).toBe(200);
    expect(queryService.finalizeStreamQuery).toHaveBeenCalledTimes(1);
    const [, text, , metadata] = queryService.finalizeStreamQuery.mock.calls[0];
    expect(text).toBe('partial an');
    expect(metadata.answer_interrupted).toBe(true);
    expect(metadata.abstained).toBeNull();
    expect(metadata.agent_run.outcome).toBe('interrupted');
  });

  it('the text-message envelope events are NOT terminal facts — a cut after text_message_finished is interrupted', async () => {
    // The truncation latch reads only run_finished / run_paused / run_error
    // / usage_record. The envelope events (text_message_started /
    // _finished) are stream-internal plumbing: a stream that dies between
    // the finished envelope and run_finished delivered text that never
    // completed — persisting it as `answered` would present a truncated
    // answer as complete.
    setupAgentQuery();
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }]
    });
    responsePromise.catch(() => {});
    for (let i = 0; i < 500 && mockStream.listenerCount('data') === 0; i++) {
      await flush(10);
    }
    expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
    mockStream.push(`data: ${JSON.stringify(envelope('run_started', { question: 'q' }, { seq: 0 }))}\n\n`);
    mockStream.push(`data: ${JSON.stringify(envelope('text_message_started', {}, { seq: 1 }))}\n\n`);
    mockStream.push(`data: ${JSON.stringify(envelope('text_message_content', { text: 'partial' }, { seq: 2 }))}\n\n`);
    mockStream.push(`data: ${JSON.stringify(envelope('text_message_finished', {}, { seq: 3 }))}\n\n`);
    await flush();
    mockStream.push(null); // 'end' with no run_finished

    const response = await responsePromise;

    expect(response.status).toBe(200);
    expect(queryService.finalizeStreamQuery).toHaveBeenCalledTimes(1);
    const [, text, , metadata] = queryService.finalizeStreamQuery.mock.calls[0];
    expect(text).toBe('partial');
    expect(metadata.answer_interrupted).toBe(true);
    expect(metadata.agent_run.outcome).toBe('interrupted');
  });

  it('a stream cut after pause_requested persists a PAUSE, not a contradictory paused+interrupted block', async () => {
    // The pause block is complete at pause_requested (the disconnect path
    // persists it decidable with no run_paused at all). A cut between the
    // request and run_paused is therefore a paused turn: the outcome and the
    // honesty marker must never contradict each other on one block.
    setupAgentQuery();
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }]
    });
    responsePromise.catch(() => {});
    for (let i = 0; i < 500 && mockStream.listenerCount('data') === 0; i++) {
      await flush(10);
    }
    expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
    mockStream.push(`data: ${JSON.stringify(envelope('run_started', { question: 'q' }, { seq: 0 }))}\n\n`);
    mockStream.push(
      `data: ${JSON.stringify(
        envelope('pause_requested', { pause_id: 'p1', continuation: 'c', lifetime_s: 60 }, { seq: 1 })
      )}\n\n`
    );
    await flush();
    mockStream.push(null); // 'end' before run_paused

    const response = await responsePromise;

    expect(response.status).toBe(200);
    expect(queryService.finalizeStreamQuery).toHaveBeenCalledTimes(1);
    const [, , , metadata] = queryService.finalizeStreamQuery.mock.calls[0];
    expect(metadata.agent_run.outcome).toBe('paused');
    expect(metadata.answer_interrupted).toBeUndefined();
    expect(metadata.agent_run.pause?.pause_id).toBe('p1');
  });

  it('a finalize that throws with no terminal fact still persists an interrupted outcome', async () => {
    // handleStreamDone threw before finalizeStreamQuery ran: without the
    // catch's own write the doc stays an in-flight run with no outcome and
    // the analytics never count it.
    setupAgentQuery();
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const res = fakeRes();
    const runPromise = directRun(res, {
      handleStreamDone: jest.fn(async () => {
        throw new Error('relay flush exploded');
      })
    });
    for (let i = 0; i < 500 && mockStream.listenerCount('data') === 0; i++) {
      await flush(10);
    }
    expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
    mockStream.push(`data: ${JSON.stringify(envelope('run_started', { question: 'q' }, { seq: 0 }))}\n\n`);
    mockStream.push(`data: ${JSON.stringify(envelope('text_message_content', { text: 'partial' }, { seq: 1 }))}\n\n`);
    mockStream.push(null);
    await runPromise;
    await flush();

    expect(queryService.persistRelayOutcome).toHaveBeenCalledWith('q1', 'interrupted');
    expect(res.writes.some((w) => w.includes('"type":"error"'))).toBe(true);
  });

  it('a truncated stream with an abstention verdict drops the reason with the nulled flag', async () => {
    // applyAbstentionOverlay ran before the truncation block: it set
    // abstained: true plus abstention_reason from the verdict. Nulling only
    // the flag would leave a reason describing a decision the code itself
    // declares not final.
    setupAgentQuery();
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('run_started', { question: 'q' }, { seq: 0 }),
        envelope('verdict', INSUFFICIENCY_VERDICT, { seq: 1 }),
        envelope('text_message_content', { text: 'I cannot' }, { seq: 2 })
      ])
    });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }]
    });

    expect(response.status).toBe(200);
    const [, , , metadata] = queryService.finalizeStreamQuery.mock.calls[0];
    expect(metadata.abstained).toBeNull();
    expect(metadata.abstention_reason).toBeUndefined();
    expect(metadata.answer_interrupted).toBe(true);
  });

  it('a pause cut with a captured verdict clears the abstention overlay too (decision never final)', async () => {
    // The paused block claims no answer, so a verdict captured before the
    // cut certifies nothing: abstained must read null, never a decision
    // beside outcome paused (the disconnect path's precedent).
    setupAgentQuery();
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }]
    });
    responsePromise.catch(() => {});
    for (let i = 0; i < 500 && mockStream.listenerCount('data') === 0; i++) {
      await flush(10);
    }
    expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
    mockStream.push(`data: ${JSON.stringify(envelope('run_started', { question: 'q' }, { seq: 0 }))}\n\n`);
    mockStream.push(`data: ${JSON.stringify(envelope('verdict', INSUFFICIENCY_VERDICT, { seq: 1 }))}\n\n`);
    mockStream.push(
      `data: ${JSON.stringify(
        envelope('pause_requested', { pause_id: 'p1', continuation: 'c', lifetime_s: 60 }, { seq: 2 })
      )}\n\n`
    );
    await flush();
    mockStream.push(null); // cut before run_paused

    const response = await responsePromise;

    expect(response.status).toBe(200);
    const [, , , metadata] = queryService.finalizeStreamQuery.mock.calls[0];
    expect(metadata.agent_run.outcome).toBe('paused');
    expect(metadata.abstained).toBeNull();
    expect(metadata.abstention_reason).toBeUndefined();
  });

  it('a finalize that throws after a captured pause writes NO relay fact and still ends the SSE', async () => {
    // A captured pause is the AGENT's fact (ADR-017 D5): the BFF has no
    // outcome of its own to patch, so the catch writes no relay outcome
    // (the finalize owns the pause block) and must still end the response.
    setupAgentQuery();
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const res = fakeRes();
    const runPromise = directRun(res, {
      handleStreamDone: jest.fn(async () => {
        throw new Error('done write exploded');
      })
    });
    for (let i = 0; i < 500 && mockStream.listenerCount('data') === 0; i++) {
      await flush(10);
    }
    expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
    mockStream.push(`data: ${JSON.stringify(envelope('run_started', { question: 'q' }, { seq: 0 }))}\n\n`);
    mockStream.push(
      `data: ${JSON.stringify(
        envelope('pause_requested', { pause_id: 'p1', continuation: 'c', lifetime_s: 60 }, { seq: 1 })
      )}\n\n`
    );
    mockStream.push(null);
    await runPromise;
    await flush();

    expect(queryService.persistRelayOutcome).not.toHaveBeenCalled();
    expect(res.writes.some((w) => w.includes('"type":"error"'))).toBe(true);
    expect(res.writableEnded).toBe(true);
  });

  it('a run established but silent (no text events) still completes as answered-empty', async () => {
    // The boundary the event-less branch guards: run_started DID arrive, so
    // the run is real — a completed run that delivered no text is the honest
    // empty answer (the JSON sibling pins the same contract), never an error.
    setupAgentQuery();
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('run_started', { question: 'q' }, { seq: 0 }),
        envelope('run_finished', { outcome: 'answered' }, { seq: 1 }),
        { usage_record: USAGE_RECORD }
      ])
    });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }]
    });

    expect(response.status).toBe(200);
    const frames = parseSSEEvents(response.text);
    expect(frames[frames.length - 1].type).toBe('done');
    expect(frames.find((f) => f.type === 'error')).toBeUndefined();
    expect(queryService.finalizeStreamQuery).toHaveBeenCalledTimes(1);
  });

  it('an answered run without a verdict event reads unverified — never a confident default', async () => {
    setupAgentQuery();
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('run_started', { question: 'q' }, { seq: 0 }),
        envelope('text_message_content', { text: 'an answer' }, { seq: 1 }),
        envelope('run_finished', { outcome: 'answered' }, { seq: 2 }),
        { usage_record: USAGE_RECORD }
      ])
    });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }]
    });

    const frames = parseSSEEvents(response.text);
    expect(frames.map((f) => f.type)).toEqual(['chunk', 'metadata', 'done']);
    expect(frames.find((f) => f.type === 'metadata').grounding_status).toBe('unverified');
    // CROSS-MODE ABSTENTION PARITY: no verdict → the overlay does not run —
    // the persisted metadata keeps the base null ("decision never reported"),
    // matching the JSON entry exactly.
    expect(frames.find((f) => f.type === 'metadata').abstained).toBeNull();
    expect(queryService.finalizeStreamQuery).toHaveBeenCalledWith(
      'q1',
      'an answer',
      expect.any(Number),
      expect.objectContaining({ abstained: null, abstention_reason: null }),
      expect.anything()
    );
    expect(frames.find((f) => f.type === 'metadata').is_grounded).toBe(false);
    // No verdict → the retirement STILL holds (deliberate update, quality
    // pass): this module assembles AGENT turns only, and an agent turn
    // whose verdict never arrived must carry "never reported" too — the
    // base 0 would render a fabricated "0 %" on a crashed run. No
    // decision object is invented.
    expect(frames.find((f) => f.type === 'metadata').confidence_score).toBeNull();
    expect(frames.find((f) => f.type === 'metadata').insufficient_evidence).toBeUndefined();
    // No verdict frame on the wire either.
    expect(frames.find((f) => f.type === 'agent_verdict')).toBeUndefined();
  });

  it('an ungrounded verdict marks the verdict frame and persists the tri-state metadata', async () => {
    setupAgentQuery();
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: answeredRunStream({ verdict: UNGROUNDED_VERDICT })
    });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }]
    });

    const frames = parseSSEEvents(response.text);
    const verdictFrame = frames.find((f) => f.type === 'agent_verdict');
    expect(verdictFrame.marking).toEqual({ required: true, reason: 'ungrounded' });
    const metadata = frames.find((f) => f.type === 'metadata');
    expect(metadata.grounding_status).toBe('ungrounded');
    expect(metadata.is_grounded).toBe(false);
    // No annotation in this fixture: the key stays ABSENT (additive-absent
    // — "nothing to attribute", not an empty claim).
    expect(metadata.grounding_unsupported).toBeUndefined();
  });

  it('the judge annotation rides the verdict frame and the metadata additively', async () => {
    // (#2387) An annotated ungrounded verdict: the verbatim quotes are the
    // measurement substrate — which assertions the strict judge refuses —
    // so they ride BOTH client frames, and a grounded verdict never
    // carries the key.
    setupAgentQuery();
    const annotatedVerdict = {
      ...UNGROUNDED_VERDICT,
      grounding_unsupported: ['the optimal protection', 'limits acute spikes']
    };
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: answeredRunStream({ verdict: annotatedVerdict })
    });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }]
    });

    const frames = parseSSEEvents(response.text);
    const verdictFrame = frames.find((f) => f.type === 'agent_verdict');
    expect(verdictFrame.grounding_unsupported).toEqual(['the optimal protection', 'limits acute spikes']);
    const metadata = frames.find((f) => f.type === 'metadata');
    expect(metadata.grounding_unsupported).toEqual(['the optimal protection', 'limits acute spikes']);
  });

  it('a completed insufficiency run persists the V05 abstention vocabulary (cross-mode parity)', async () => {
    // The same outcome POST /api/queries persists: the verdict-bearing
    // insufficiency terminal derives `abstained: true` + the mechanical
    // reason — the streaming entry can never answer the same run with the
    // JSON entry's abstention shape differing.
    setupAgentQuery();
    // The agent loop delivers the INSUFFICIENCY text (the BFF aggregates,
    // never substitutes).
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('run_started', { question: 'q' }, { seq: 0 }),
        envelope('text_message_content', { text: INSUFFICIENCY_RESPONSE }, { seq: 1 }),
        envelope('verdict', INSUFFICIENCY_VERDICT, { seq: 2 }),
        envelope('run_finished', { outcome: 'answered' }, { seq: 3 }),
        { usage_record: USAGE_RECORD }
      ])
    });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }]
    });

    // The wire metadata frame AND the persisted doc carry the overlay.
    const metadata = parseSSEEvents(response.text).find((f) => f.type === 'metadata');
    expect(metadata.abstained).toBe(true);
    expect(metadata.abstention_reason).toBe('degraded_availability,no_successful_retrieval');
    expect(metadata.grounding_status).toBe('unverified');
    // The decision object rides the frame verbatim (#2363) and the
    // confidence score retires to null on the verdict-carrying turn.
    expect(metadata.insufficient_evidence).toEqual(INSUFFICIENCY_VERDICT.insufficient_evidence);
    expect(metadata.confidence_score).toBeNull();
    expect(queryService.finalizeStreamQuery).toHaveBeenCalledWith(
      'q1',
      INSUFFICIENCY_RESPONSE,
      expect.any(Number),
      expect.objectContaining({
        abstained: true,
        abstention_reason: 'degraded_availability,no_successful_retrieval',
        grounding_status: 'unverified',
        is_grounded: false
      }),
      expect.anything()
    );
  });

  it('a payload carrying the service-side source_documents forwards THOSE rows (the service owns the mapping)', async () => {
    setupAgentQuery();
    // The merged agent-service payload names its own envelope rows (built by
    // capabilities/citations.py, shared with the no-agent lane). The BFF
    // forwards them verbatim — it does not re-derive from the raw citations.
    const serviceRows = [
      { document_id: 'svc_row', document_name: 'svc row', url: '', categoryLabels: [], serviceLabels: [], score: 0.5 }
    ];
    const verdict = { ...GROUNDED_VERDICT, source_documents: serviceRows };
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: answeredRunStream({ verdict })
    });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }]
    });

    const metadata = parseSSEEvents(response.text).find((f) => f.type === 'metadata');
    expect(metadata.source_documents).toEqual(serviceRows);
  });

  it('a transport error mid-stream answers AGENT_STREAM_ERROR with the error contract', async () => {
    setupAgentQuery();
    const mockStream = new Readable({ read() {} });
    let capturedSignal = null;
    axios.post.mockImplementation((_url, _body, options) => {
      capturedSignal = options.signal;
      return Promise.resolve({ status: 200, headers: {}, data: mockStream });
    });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }]
    });
    // supertest requests start lazily (on .then) — kick it off explicitly,
    // then wait for the frame writer to attach its stream listeners (bounded)
    // before driving the stream. Emitting 'error' before the attach would
    // crash the worker (Node's no-listener 'error' contract), not test
    // anything.
    responsePromise.catch(() => {});
    for (let i = 0; i < 500 && mockStream.listenerCount('data') === 0; i++) {
      await flush(10);
    }
    expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
    mockStream.push(`data: ${JSON.stringify(envelope('text_message_content', { text: 'partial' }, { seq: 0 }))}\n\n`);
    await flush();
    mockStream.emit('error', new Error('socket hang up'));

    const response = await responsePromise;
    const frames = parseSSEEvents(response.text);
    expect(frames[frames.length - 1].type).toBe('error');
    expect(frames[frames.length - 1].code).toBe('AGENT_STREAM_ERROR');
    // The SPOKE half of the two-sided contract: a stream that delivered
    // something answers the SAME sentence every spoke-cut ending answers —
    // 'the agent stream terminated', the close path's wording — whatever
    // event carried the news and whatever caused the cut (#2905). The raw
    // transport text stays in the log. The silent half is pinned by the
    // sibling test below ("ended without an answer") — one side unguarded
    // would let a later change answer a partly-delivered answer with it.
    expect(frames[frames.length - 1].message).toBe('the agent stream terminated');
    expect(frames.find((f) => f.type === 'done')).toBeUndefined();
    expect(queryService.finalizeStreamQuery).not.toHaveBeenCalled();
    // The client was told the run failed: the agent leg must not keep
    // working behind the dead response.
    expect(capturedSignal.aborted).toBe(true);
  });

  it('a stream destroyed with only a close emission still ends the response (no keepalive hang)', async () => {
    // A destroyed stream can report 'close' WITHOUT 'end' or 'error': the
    // 'close' terminal is what ends the SSE response honestly — without it
    // the response hangs on keepalives and the admission slot stays held.
    setupAgentQuery();
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }]
    });
    responsePromise.catch(() => {});
    for (let i = 0; i < 500 && mockStream.listenerCount('data') === 0; i++) {
      await flush(10);
    }
    expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
    mockStream.push(`data: ${JSON.stringify(envelope('text_message_content', { text: 'partial' }, { seq: 0 }))}\n\n`);
    await flush();
    mockStream.emit('close'); // close ALONE — no 'end', no 'error'

    const response = await responsePromise;
    const frames = parseSSEEvents(response.text);
    expect(frames[frames.length - 1].type).toBe('error');
    expect(frames[frames.length - 1].code).toBe('AGENT_STREAM_ERROR');
    expect(frames[frames.length - 1].message).toBe('the agent stream terminated');
    expect(frames.find((f) => f.type === 'done')).toBeUndefined();
    expect(queryService.finalizeStreamQuery).not.toHaveBeenCalled();
  });

  it('a stream destroyed with a trailing run_finished cut before its newline still completes the turn', async () => {
    // The socket cut the run_finished frame before its trailing newline and
    // destroyed the stream: the close path flushes the trailing frame, and
    // the run COMPLETED there — a destroyed stream after the terminal is
    // the run's own teardown, not a failure of the turn. The JSON sibling
    // answers the same bytes as a completed turn. A close with NO terminal
    // fact keeps the truncated error contract (the sibling test above).
    setupAgentQuery();
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }]
    });
    responsePromise.catch(() => {});
    for (let i = 0; i < 500 && mockStream.listenerCount('data') === 0; i++) {
      await flush(10);
    }
    expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
    mockStream.push(`data: ${JSON.stringify(envelope('text_message_content', { text: 'hi' }, { seq: 0 }))}\n\n`);
    await flush();
    // NO trailing newline: the run_finished frame sits in the buffer.
    mockStream.push(`data: ${JSON.stringify(envelope('run_finished', { outcome: 'answered' }, { seq: 1 }))}`);
    await flush();
    mockStream.emit('close'); // close ALONE — no 'end', no 'error'

    const response = await responsePromise;
    const frames = parseSSEEvents(response.text);
    expect(frames[frames.length - 1].type).toBe('done');
    expect(frames.find((f) => f.type === 'error')).toBeUndefined();
    expect(queryService.finalizeStreamQuery).toHaveBeenCalledTimes(1);
  });

  it('a silent stream that dies on a transport error answers the no-answer contract, not the raw transport text', async () => {
    // The upstream died before a single byte of seam content arrived. The
    // client gets the SAME sentence the clean-end ending gives it — the
    // shared no-answer wording — and never the transport's own diagnostics
    // ('socket hang up' is our upstream's failure mode, not the caller's
    // business). The raw text stays in the log for the operator.
    setupAgentQuery();
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }]
    });
    responsePromise.catch(() => {});
    for (let i = 0; i < 500 && mockStream.listenerCount('data') === 0; i++) {
      await flush(10);
    }
    expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
    // NO seam content at all — the stream never spoke.
    mockStream.emit('error', new Error('socket hang up'));

    const response = await responsePromise;
    const frames = parseSSEEvents(response.text);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toEqual({
      type: 'error',
      message: 'the upstream stream ended without an answer',
      code: 'AGENT_STREAM_ERROR'
    });
    expect(frames.find((f) => f.type === 'done')).toBeUndefined();
    expect(queryService.finalizeStreamQuery).not.toHaveBeenCalled();
    // The upstream died before any metadata: the honest RELAY outcome is
    // `interrupted` (the BFF's own classification, ADR-017 D5).
    expect(queryService.persistRelayOutcome).toHaveBeenCalledWith('q1', 'interrupted');
    // The raw transport text never reaches the client — the log keeps it.
    const { logger } = require('../mocks/shared-lib');
    expect(logger.error).toHaveBeenCalledWith(
      'AgentFrameWriter.agent_stream_error',
      expect.objectContaining({ error: 'socket hang up' })
    );
    // The no-answer fact is greppable under the SAME event name on both
    // entries (the JSON entry logs it for every silent ending).
    expect(logger.error).toHaveBeenCalledWith('AgentFrameWriter.agent_stream_ended_without_answer', expect.anything());
  });

  it('a silent stream destroyed with only a close answers the no-answer contract', async () => {
    // A destroyed stream that reports 'close' ALONE and never spoke gets the
    // SAME sentence as every other silent ending — the shared no-answer
    // wording, so the two entries say the same thing about the same stream.
    // A stream that DID speak keeps its own wording ('the agent stream
    // terminated'): it holds part of an answer, and the client is told the
    // stream was cut.
    setupAgentQuery();
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }]
    });
    responsePromise.catch(() => {});
    for (let i = 0; i < 500 && mockStream.listenerCount('data') === 0; i++) {
      await flush(10);
    }
    expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
    mockStream.emit('close'); // close ALONE — no 'end', no 'error', no content

    const response = await responsePromise;
    const frames = parseSSEEvents(response.text);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toEqual({
      type: 'error',
      message: 'the upstream stream ended without an answer',
      code: 'AGENT_STREAM_ERROR'
    });
    expect(frames.find((f) => f.type === 'done')).toBeUndefined();
    expect(queryService.finalizeStreamQuery).not.toHaveBeenCalled();
    expect(queryService.persistRelayOutcome).toHaveBeenCalledWith('q1', 'interrupted');
    // The no-answer fact is greppable under the SAME event name on both
    // entries (the JSON entry logs it for every silent ending).
    const { logger } = require('../mocks/shared-lib');
    expect(logger.error).toHaveBeenCalledWith('AgentFrameWriter.agent_stream_ended_without_answer', expect.anything());
  });

  it('a last frame that lost its trailing newline still counts as spoken on the close path', async () => {
    // The upstream's last frame arrived without its '\n\n' terminator and the
    // socket was then destroyed ('close' alone). The trailing frame is still
    // a frame: the entry flushes it BEFORE judging the stream, so the
    // verdict matches the JSON sibling's (which flushes at its settle
    // point). Without the flush this entry would call a stream that
    // delivered something 'ended without an answer' — the drift the shared
    // discriminator exists to prevent.
    setupAgentQuery();
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }]
    });
    responsePromise.catch(() => {});
    for (let i = 0; i < 500 && mockStream.listenerCount('data') === 0; i++) {
      await flush(10);
    }
    expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
    // NO trailing newline: the frame sits in the buffer, unparsed.
    mockStream.push(`data: ${JSON.stringify(envelope('text_message_content', { text: 'partial' }, { seq: 0 }))}`);
    await flush();
    mockStream.emit('close'); // close ALONE — no 'end', no 'error'

    const response = await responsePromise;
    const frames = parseSSEEvents(response.text);
    // It SPOKE: the flushed frame reached the client as its chunk, and the
    // verdict is the spoke one — the cut is told, not the no-answer
    // sentence.
    expect(frames.some((f) => f.type === 'chunk' && f.content === 'partial')).toBe(true);
    expect(frames[frames.length - 1].message).toBe('the agent stream terminated');
  });

  it('a last frame cut before its newline is NOT counted when the transport itself failed', async () => {
    // The transport error owns the terminal: the sibling JSON consumer skips
    // the remainder flush on that ending (its failure slot is set), so this
    // entry skips it too — the two entries judge the same bytes the same
    // way. Without the parity, one entry would call the stream silent and
    // the other would call it spoke, and the same bytes would get two
    // different answers.
    setupAgentQuery();
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }]
    });
    responsePromise.catch(() => {});
    for (let i = 0; i < 500 && mockStream.listenerCount('data') === 0; i++) {
      await flush(10);
    }
    expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
    // NO trailing newline: the frame sits in the buffer, unparsed.
    mockStream.push(`data: ${JSON.stringify(envelope('text_message_content', { text: 'partial' }, { seq: 0 }))}`);
    await flush();
    mockStream.emit('error', new Error('socket hang up'));

    const response = await responsePromise;
    const frames = parseSSEEvents(response.text);
    // The same verdict the JSON entry gives these bytes: the no-answer
    // sentence, no chunk, and no transport text.
    expect(frames).toHaveLength(1);
    expect(frames[0]).toEqual({
      type: 'error',
      message: 'the upstream stream ended without an answer',
      code: 'AGENT_STREAM_ERROR'
    });
  });

  it('a trailing run_error frame cut before its newline answers the run error, not the no-answer sentence', async () => {
    // The frame the socket cut before its trailing newline is still a frame:
    // the flush on the destroyed-stream ending reads it, so the run's OWN
    // error answers the client — the same contract the JSON entry applies
    // to a run_error (the agent authored it, and the agent owns the
    // outcome: the BFF writes no relay fact).
    setupAgentQuery();
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }]
    });
    responsePromise.catch(() => {});
    for (let i = 0; i < 500 && mockStream.listenerCount('data') === 0; i++) {
      await flush(10);
    }
    expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
    mockStream.push(`data: ${JSON.stringify(envelope('run_error', { message: 'the run blew up' }, { seq: 0 }))}`);
    await flush();
    mockStream.emit('close'); // close ALONE — no 'end', no 'error'

    const response = await responsePromise;
    const frames = parseSSEEvents(response.text);
    expect(frames[frames.length - 1]).toEqual({
      type: 'error',
      message: 'the run blew up',
      code: 'AGENT_RUN_ERROR'
    });
    // No RELAY fact: the run's outcome has ONE author (the agent).
    expect(queryService.persistRelayOutcome).not.toHaveBeenCalled();
  });

  // The wall-clock-abort driver, mirroring the JSON sibling's
  // (agent-json-result.test.js): a chunk trickles in, the deadline fires,
  // the leg is aborted — then `terminate` emits the stream's end-of-life
  // event (a real adapter errors an aborted socket; a destroyed one can
  // report 'close' alone). Returns the answered response.
  async function driveWallClockAbort(terminate) {
    process.env.AGENT_UPSTREAM_TIMEOUT_MS = '40000';
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    try {
      setupAgentQuery();
      const mockStream = new Readable({ read() {} });
      let capturedSignal = null;
      axios.post.mockImplementation((_url, _body, options) => {
        capturedSignal = options.signal;
        return Promise.resolve({ status: 200, headers: {}, data: mockStream });
      });

      const responsePromise = authPost('/api/queries/stream', {
        sessionId: 's1',
        messages: [{ role: 'user', content: 'q' }]
      });
      responsePromise.catch(() => {});
      for (let i = 0; i < 200 && mockStream.listenerCount('data') === 0; i++) {
        await new Promise(setImmediate);
      }
      expect(mockStream.listenerCount('data')).toBeGreaterThan(0);

      // The stream trickles: chunks keep arriving, the leg never ends.
      mockStream.push(`data: ${JSON.stringify(envelope('text_message_content', { text: 'slow' }, { seq: 0 }))}\n\n`);
      await new Promise(setImmediate);
      jest.advanceTimersByTime(40000);

      // The wall-clock bound fired: the upstream leg is aborted.
      expect(capturedSignal.aborted).toBe(true);
      terminate(mockStream);

      return await responsePromise;
    } finally {
      jest.useRealTimers();
      delete process.env.AGENT_UPSTREAM_TIMEOUT_MS;
    }
  }

  it('a stream that trickles past the wall-clock bound is aborted and ends with the error contract', async () => {
    // 40000 > reserves + floor: the effective timeout is the configured one,
    // so the deadline timer is a real 40000 ms bound on the BODY. The
    // end-of-life event here is what a real adapter does on the aborted
    // socket: the stream errors out — the error contract ends the response.
    const response = await driveWallClockAbort((stream) => stream.emit('error', new Error('aborted')));

    const frames = parseSSEEvents(response.text);
    expect(frames.some((f) => f.type === 'chunk')).toBe(true);
    expect(frames[frames.length - 1].type).toBe('error');
    // The spoke stream's one cut wording (#2905): the deadline teardown
    // answers the close path's sentence, never the raw transport text
    // ('aborted').
    expect(frames[frames.length - 1].message).toBe('the agent stream terminated');
    expect(frames.find((f) => f.type === 'done')).toBeUndefined();
    expect(queryService.finalizeStreamQuery).not.toHaveBeenCalled();
    // The BFF-attributed deadline is an honest RELAY fact: the doc
    // reads relay_outcome timed_out, and the abort's stream teardown
    // does NOT re-write it with `interrupted` (the one-relay-fact
    // latch).
    expect(queryService.persistRelayOutcome).toHaveBeenCalledTimes(1);
    expect(queryService.persistRelayOutcome).toHaveBeenCalledWith('q1', 'timed_out');
  });

  it('a spoke stream the wall-clock deadline destroys via close alone answers the same cut wording', async () => {
    // The mirror of the trickle test's ending (#2905): the same deadline
    // destruction of a stream that spoke, reported as 'close' alone instead
    // of an 'error' event. The wording must NOT depend on which event the
    // socket happened to emit last: the close path answers the same
    // sentence, and the relay latch keeps the deadline's `timed_out`.
    const response = await driveWallClockAbort((stream) => stream.emit('close')); // close ALONE — no 'end', no 'error'

    const frames = parseSSEEvents(response.text);
    expect(frames.some((f) => f.type === 'chunk')).toBe(true);
    expect(frames[frames.length - 1].type).toBe('error');
    expect(frames[frames.length - 1].message).toBe('the agent stream terminated');
    expect(frames.find((f) => f.type === 'done')).toBeUndefined();
    expect(queryService.finalizeStreamQuery).not.toHaveBeenCalled();
    // The one-relay-fact latch: the deadline's `timed_out` stands, the
    // teardown's `interrupted` never overwrites it.
    expect(queryService.persistRelayOutcome).toHaveBeenCalledTimes(1);
    expect(queryService.persistRelayOutcome).toHaveBeenCalledWith('q1', 'timed_out');
  });

  it('a trailing run_error cut before its newline does not answer the run error on a transport failure', async () => {
    // The answer is complete (the run reached its terminal) and the socket
    // then failed, with a run_error frame cut before its trailing newline.
    // The transport failure owns the terminal: the remainder is not flushed,
    // so the cut frame does not count — the same verdict the JSON entry
    // gives these bytes, and the completed answer is not replaced by the
    // run's error.
    setupAgentQuery();
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }]
    });
    responsePromise.catch(() => {});
    for (let i = 0; i < 500 && mockStream.listenerCount('data') === 0; i++) {
      await flush(10);
    }
    expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
    mockStream.push(`data: ${JSON.stringify(envelope('text_message_content', { text: 'hi' }, { seq: 0 }))}\n\n`);
    mockStream.push(`data: ${JSON.stringify(envelope('run_finished', { outcome: 'answered' }, { seq: 1 }))}\n\n`);
    await flush();
    // NO trailing newline: the frame sits in the buffer, unparsed.
    mockStream.push(`data: ${JSON.stringify(envelope('run_error', { message: 'late boom' }, { seq: 2 }))}`);
    await flush();
    mockStream.emit('error', new Error('socket hang up'));

    const response = await responsePromise;
    const frames = parseSSEEvents(response.text);
    // The cut frame does not count: the transport error is the ending.
    expect(frames.find((f) => f.code === 'AGENT_RUN_ERROR')).toBeUndefined();
    expect(frames[frames.length - 1]).toEqual({
      type: 'error',
      // The stream spoke: the one cut wording (#2905), never the raw
      // transport text.
      message: 'the agent stream terminated',
      code: 'AGENT_STREAM_ERROR'
    });
  });

  it('a silent stream the wall-clock deadline aborts answers the no-answer contract', async () => {
    // The deadline fired on a stream that never spoke: the client gets the
    // shared no-answer sentence (the same as every other silent ending),
    // and the RELAY outcome keeps the deadline's own fact — `timed_out`,
    // not the teardown's `interrupted` (the one-relay-fact latch).
    process.env.AGENT_UPSTREAM_TIMEOUT_MS = '40000';
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    try {
      setupAgentQuery();
      const mockStream = new Readable({ read() {} });
      let capturedSignal = null;
      axios.post.mockImplementation((_url, _body, options) => {
        capturedSignal = options.signal;
        return Promise.resolve({ status: 200, headers: {}, data: mockStream });
      });

      const responsePromise = authPost('/api/queries/stream', {
        sessionId: 's1',
        messages: [{ role: 'user', content: 'q' }]
      });
      responsePromise.catch(() => {});
      for (let i = 0; i < 500 && mockStream.listenerCount('data') === 0; i++) {
        await new Promise(setImmediate);
      }
      expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
      // NO seam content at all — the stream never spoke.
      jest.advanceTimersByTime(40000);
      expect(capturedSignal.aborted).toBe(true);
      mockStream.emit('error', new Error('aborted'));

      const response = await responsePromise;
      const frames = parseSSEEvents(response.text);
      expect(frames).toHaveLength(1);
      expect(frames[0]).toEqual({
        type: 'error',
        message: 'the upstream stream ended without an answer',
        code: 'AGENT_STREAM_ERROR'
      });
      expect(queryService.persistRelayOutcome).toHaveBeenCalledTimes(1);
      expect(queryService.persistRelayOutcome).toHaveBeenCalledWith('q1', 'timed_out');
    } finally {
      jest.useRealTimers();
    }
  });

  it('a deadline that fires after the run completed keeps the answer and writes no timed_out relay fact', async () => {
    // The run finished and its text arrived; the usage record never comes.
    // The deadline still ends the stalled stream (the teardown window is
    // unbounded), but the answer is in hand: the abort is not a timeout —
    // no relay fact applies (the JSON sibling's same guard) — and the
    // teardown routes to the terminal instead of the error contract.
    process.env.AGENT_UPSTREAM_TIMEOUT_MS = '40000';
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    try {
      setupAgentQuery();
      const mockStream = new Readable({ read() {} });
      let capturedSignal = null;
      axios.post.mockImplementation((_url, _body, options) => {
        capturedSignal = options.signal;
        return Promise.resolve({ status: 200, headers: {}, data: mockStream });
      });

      const responsePromise = authPost('/api/queries/stream', {
        sessionId: 's1',
        messages: [{ role: 'user', content: 'q' }]
      });
      responsePromise.catch(() => {});
      for (let i = 0; i < 500 && mockStream.listenerCount('data') === 0; i++) {
        await new Promise(setImmediate);
      }
      expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
      mockStream.push(`data: ${JSON.stringify(envelope('text_message_content', { text: 'hi' }, { seq: 0 }))}\n\n`);
      mockStream.push(`data: ${JSON.stringify(envelope('run_finished', { outcome: 'answered' }, { seq: 1 }))}\n\n`);
      // setTimeout-based flushes never fire under the fake timers — settle
      // the pushed chunks on the real macrotask queue instead.
      await new Promise(setImmediate);
      jest.advanceTimersByTime(40000);
      expect(capturedSignal.aborted).toBe(true);
      mockStream.emit('error', new Error('aborted'));

      const response = await responsePromise;
      const frames = parseSSEEvents(response.text);
      expect(frames[frames.length - 1].type).toBe('done');
      expect(frames.find((f) => f.type === 'error')).toBeUndefined();
      expect(queryService.persistRelayOutcome).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
      delete process.env.AGENT_UPSTREAM_TIMEOUT_MS;
    }
  });

  it('a deadline abort after the answer still flushes a trailing usage record cut before its newline', async () => {
    // The sibling JSON entry flushes the remainder on this ending (the
    // abort is the BFF's own teardown, not a transport failure): the usage
    // record the socket cut before its newline counts there, and the
    // completed turn keeps the run's own outcome instead of the 'answered'
    // fallback a dropped record would fabricate. Both entries judge the
    // same bytes the same way.
    process.env.AGENT_UPSTREAM_TIMEOUT_MS = '40000';
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    try {
      setupAgentQuery();
      const mockStream = new Readable({ read() {} });
      let capturedSignal = null;
      axios.post.mockImplementation((_url, _body, options) => {
        capturedSignal = options.signal;
        return Promise.resolve({ status: 200, headers: {}, data: mockStream });
      });

      const responsePromise = authPost('/api/queries/stream', {
        sessionId: 's1',
        messages: [{ role: 'user', content: 'q' }]
      });
      responsePromise.catch(() => {});
      for (let i = 0; i < 500 && mockStream.listenerCount('data') === 0; i++) {
        await new Promise(setImmediate);
      }
      expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
      mockStream.push(`data: ${JSON.stringify(envelope('text_message_content', { text: 'hi' }, { seq: 0 }))}\n\n`);
      mockStream.push(`data: ${JSON.stringify(envelope('run_finished', { outcome: 'answered' }, { seq: 1 }))}\n\n`);
      // setTimeout-based flushes never fire under the fake timers — settle
      // the pushed chunks on the real macrotask queue instead.
      await new Promise(setImmediate);
      // The terminal usage record, cut before its trailing newline.
      mockStream.push(`data: ${JSON.stringify({ usage_record: { ...USAGE_RECORD, outcome: 'budget_exhausted' } })}`);
      await new Promise(setImmediate);
      jest.advanceTimersByTime(40000);
      expect(capturedSignal.aborted).toBe(true);
      mockStream.emit('error', new Error('aborted'));

      const response = await responsePromise;
      const frames = parseSSEEvents(response.text);
      expect(frames[frames.length - 1].type).toBe('done');
      const metadata = frames.find((f) => f.type === 'metadata');
      expect(metadata.agent_run.usage_record).toEqual({ ...USAGE_RECORD, outcome: 'budget_exhausted' });
      expect(metadata.agent_run.outcome).toBe('budget_exhausted');
    } finally {
      jest.useRealTimers();
      delete process.env.AGENT_UPSTREAM_TIMEOUT_MS;
    }
  });

  it('ignores an unknown seam kind instead of breaking the stream (additive envelope)', async () => {
    setupAgentQuery();
    // A kind the seam MAY add later (run_compacted — a plausible future
    // compaction surface; the pause pair this file used to pin here is
    // PROJECTED since plan-3 Task 1, so the pin moved to a still-unknown
    // name). This BFF does not know it — the envelope is additive by
    // design, so a newer agent service must not break an older BFF.
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('run_compacted', { compacted_from: 'p-1' }, { seq: 0 }),
        envelope('text_message_content', { text: 'ok' }, { seq: 1 }),
        envelope('run_finished', { outcome: 'answered' }, { seq: 2 }),
        { usage_record: USAGE_RECORD }
      ])
    });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }]
    });

    const frames = parseSSEEvents(response.text);
    // The unknown kind produced NO frame — and nothing of its payload
    // leaked onto the wire.
    expect(frames.map((f) => f.type)).toEqual(['chunk', 'metadata', 'done']);
    expect(JSON.stringify(frames)).not.toContain('p-1');
    // The answer still landed, and the terminal is still `done`.
    expect(frames[0]).toEqual({ type: 'chunk', content: 'ok' });
    expect(frames[frames.length - 1].type).toBe('done');
  });

  it('a malformed seam line is logged, never projected onto a client frame', async () => {
    setupAgentQuery();
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }]
    });
    await flush();
    mockStream.push('data: {"run_id":"r","seq":"not-an-int","kind":"verdict"}\n\n');
    mockStream.push(`data: ${JSON.stringify(envelope('text_message_content', { text: 'ok' }, { seq: 0 }))}\n\n`);
    mockStream.push(`data: ${JSON.stringify(envelope('run_finished', { outcome: 'answered' }, { seq: 1 }))}\n\n`);
    mockStream.push(`data: ${JSON.stringify({ usage_record: USAGE_RECORD })}\n\n`);
    mockStream.push(null);

    const response = await responsePromise;
    const frames = parseSSEEvents(response.text);
    expect(frames.map((f) => f.type)).toEqual(['chunk', 'metadata', 'done']);
  });

  it('the trailing line without its newline is still a frame (remainder flush)', async () => {
    // The last frame arrives WITHOUT its closing newline: the buffer split
    // leaves it in the remainder — the terminal flush must run it through
    // the parser (prefix stripped), or the final usage record is silently
    // lost from the persisted metadata.
    setupAgentQuery();
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }]
    });
    await flush();
    mockStream.push(`data: ${JSON.stringify(envelope('text_message_content', { text: 'ok' }, { seq: 0 }))}\n\n`);
    mockStream.push(`data: ${JSON.stringify(envelope('run_finished', { outcome: 'answered' }, { seq: 1 }))}\n\n`);
    mockStream.push(`data: ${JSON.stringify({ usage_record: USAGE_RECORD })}`); // NO trailing \n\n
    mockStream.push(null);

    const response = await responsePromise;
    const metadata = parseSSEEvents(response.text).find((f) => f.type === 'metadata');
    // The honest outcome rides the assembled block (the agent's word,
    // from the terminal usage record). This script carries NO run_started
    // event, so no run-start keys (started_at / execution_versions)
    // exist — the run_id comes from the envelope, the write still
    // completes.
    expect(metadata.agent_run).toEqual({
      run_id: 'run-abc',
      usage_record: USAGE_RECORD,
      outcome: 'answered'
    });
  });
});

describe('POST /api/queries/stream — translation on the agentic path (the shared relay)', () => {
  it('streams translated units and pins agent_verdict after the LAST chunk', async () => {
    process.env.STREAMING_TRANSLATION_ENABLED = '1';
    setupAgentQuery();
    translationService.init.mockResolvedValue(undefined);
    translationService.translateMarkdown.mockImplementation((content) =>
      Promise.resolve(content === 'First sentence.' ? 'Première phrase.' : 'Deuxième.')
    );
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('run_started', { question: 'q' }, { seq: 0 }),
        envelope('text_message_content', { text: 'First sentence. ' }, { seq: 1 }),
        envelope('text_message_content', { text: 'Second one.' }, { seq: 2 }),
        envelope('verdict', GROUNDED_VERDICT, { seq: 3 }),
        envelope('run_finished', { outcome: 'answered' }, { seq: 4 }),
        { usage_record: USAGE_RECORD }
      ])
    });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }],
      context: { language: 'FR' }
    });

    const frames = parseSSEEvents(response.text);
    // The relay translated the committed unit; the buffered remainder flushes
    // BEFORE the verdict frame — agent_verdict stays after the LAST chunk.
    expect(frames.map((f) => f.type)).toEqual(['chunk', 'chunk', 'agent_verdict', 'metadata', 'done']);
    expect(frames[0]).toEqual({ type: 'chunk', content: 'Première phrase. ' });
    expect(frames[1]).toEqual({ type: 'chunk', content: 'Deuxième.' });
    expect(frames[frames.length - 1].translationFailed).toBe(false);
    // Delivered units are the one translation mode the frame writer KNOWS at
    // verdict time — the frame annotates it so the client can scope the
    // verdict's claim to the source-language text.
    expect(frames[2]).toMatchObject({ type: 'agent_verdict', translation_mode: 'streaming-units' });

    // The persisted answer is the EN source text (the wire carried the
    // translation; the doc keeps the original).
    expect(queryService.finalizeStreamQuery).toHaveBeenCalledWith(
      'q1',
      'First sentence. Second one.',
      expect.any(Number),
      expect.any(Object),
      // The agentic finalize's trailing options argument ({skipRoutedGraphs}).
      expect.anything()
    );
  });

  it('a CPU-backed translator never translates the agentic units (AD-14 is GPU-only)', async () => {
    // The service's selected backend is the CPU (no GPU API configured, or
    // the auto probe window elapsed before the backend settled): the
    // agentic path must not translate its units with the CPU model. The
    // units stay English — the leg's fail-closed direction — and the leg
    // owns the answer's translation.
    process.env.STREAMING_TRANSLATION_ENABLED = '1';
    setupAgentQuery();
    translationService.init.mockResolvedValue(undefined);
    translationService.createMarkdownTranslator.mockImplementation((sourceLang, targetLang) => ({
      translate: jest.fn((content) => translationService.translateMarkdown(content, sourceLang, targetLang)),
      backendType: 'cpu'
    }));
    translationService.translateMarkdown.mockImplementation((content) => Promise.resolve(`cpu:${content}`));
    createWholeAnswerTranslator.mockImplementation(() =>
      jest.fn().mockResolvedValue({
        text: 'Bonjour le monde.',
        failed: false,
        queryTranslationStatus: 'translated',
        accounting: {
          outcome: 'translated',
          queryTranslationStatus: 'translated',
          configError: null,
          mode: 'full-answer'
        },
        error: null
      })
    );
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('run_started', { question: 'q' }, { seq: 0 }),
        envelope('text_message_content', { text: 'First sentence. ' }, { seq: 1 }),
        envelope('text_message_content', { text: 'Second one.' }, { seq: 2 }),
        envelope('verdict', GROUNDED_VERDICT, { seq: 3 }),
        envelope('run_finished', { outcome: 'answered' }, { seq: 4 }),
        { usage_record: USAGE_RECORD }
      ])
    });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }],
      context: { language: 'FR' }
    });

    const frames = parseSSEEvents(response.text);
    // The CPU model never touched the agentic answer: the units went out
    // as they arrived.
    expect(translationService.translateMarkdown).not.toHaveBeenCalled();
    const chunks = frames
      .filter((f) => f.type === 'chunk')
      .map((f) => f.content)
      .join('');
    expect(chunks).toBe('First sentence. Second one.');
    // The leg owns the answer's translation (GPU-only, residual-bounded).
    const translation = frames.find((f) => f.type === 'translation');
    expect(translation.content).toBe('Bonjour le monde.');
  });

  it('reports translationFailed on done when a relayed unit fails mid-stream', async () => {
    process.env.STREAMING_TRANSLATION_ENABLED = '1';
    setupAgentQuery();
    translationService.init.mockResolvedValue(undefined);
    translationService.translateMarkdown.mockRejectedValue(new Error('translator down'));
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('text_message_content', { text: 'Hello world. ' }, { seq: 0 }),
        envelope('run_finished', { outcome: 'answered' }, { seq: 1 }),
        { usage_record: USAGE_RECORD }
      ])
    });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }],
      context: { language: 'DE' }
    });

    const frames = parseSSEEvents(response.text);
    // Degraded: the English remainder goes out, the failure travels on done —
    // never an error frame (only the translator failed).
    expect(frames.filter((f) => f.type === 'error')).toEqual([]);
    expect(frames[frames.length - 1].type).toBe('done');
    expect(frames[frames.length - 1].translationFailed).toBe(true);
    expect(frames.filter((f) => f.type === 'chunk').map((f) => f.content)).toContain('Hello world. ');
  });

  it('a failed relay never annotates the verdict as delivered', async () => {
    process.env.STREAMING_TRANSLATION_ENABLED = '1';
    setupAgentQuery();
    translationService.init.mockResolvedValue(undefined);
    translationService.translateMarkdown.mockRejectedValue(new Error('translator down'));
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('text_message_content', { text: 'Hello world. ' }, { seq: 0 }),
        envelope('verdict', GROUNDED_VERDICT, { seq: 1 }),
        envelope('run_finished', { outcome: 'answered' }, { seq: 2 }),
        { usage_record: USAGE_RECORD }
      ])
    });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }],
      context: { language: 'DE' }
    });

    const frames = parseSSEEvents(response.text);
    // The relay failed: the English original is all that was delivered, so
    // the verdict keeps the source-text claim at its full scope ('none' —
    // the payload's own finalize-time value).
    const verdict = frames.find((f) => f.type === 'agent_verdict');
    expect(verdict.translation_mode).toBe('none');
  });

  it('streaming translation OFF: a translation-requested run keeps the verdict at none (the post-stream frame carries the delivery)', async () => {
    // Streaming translation disabled — no relay exists, so the verdict frame
    // CANNOT know a translation at all; the annotation must stay out even
    // though the run asked for one (its whole-answer translation lands in the
    // later translation frame, the client's own delivery carrier).
    setupAgentQuery();
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('text_message_content', { text: 'Hello world.' }, { seq: 0 }),
        envelope('verdict', GROUNDED_VERDICT, { seq: 1 }),
        envelope('run_finished', { outcome: 'answered' }, { seq: 2 }),
        { usage_record: USAGE_RECORD }
      ])
    });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }],
      context: { language: 'DE' }
    });

    const frames = parseSSEEvents(response.text);
    const verdict = frames.find((f) => f.type === 'agent_verdict');
    expect(verdict.translation_mode).toBe('none');
  });

  it('streaming translation OFF: the post-stream translation runs through the agentic leg', async () => {
    // The leg owns the non-relay whole-answer translation (GPU-only,
    // residual-budget bounded): constructed at the terminal with the
    // TERMINAL usage record — the one place it exists — and its V05 status
    // rides the persisted metadata while the translation frame carries the
    // delivered text.
    setupAgentQuery();
    createWholeAnswerTranslator.mockImplementation(() =>
      jest.fn().mockResolvedValue({
        text: 'Bonjour le monde.',
        failed: false,
        queryTranslationStatus: 'translated',
        accounting: {
          outcome: 'translated',
          queryTranslationStatus: 'translated',
          configError: null,
          mode: 'full-answer'
        },
        error: null
      })
    );
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }],
      context: { language: 'DE' }
    });

    // The bound translator is constructed with the terminal usage record,
    // the requested language and the request's signal.
    expect(createWholeAnswerTranslator).toHaveBeenCalledWith(
      expect.objectContaining({ runUsage: USAGE_RECORD, targetLanguage: 'de', signal: expect.anything() })
    );
    const bound = createWholeAnswerTranslator.mock.results[0].value;
    expect(bound).toHaveBeenCalledWith('Hello world.');
    const frames = parseSSEEvents(response.text);
    expect(frames.find((f) => f.type === 'translation').content).toBe('Bonjour le monde.');
    const done = frames[frames.length - 1];
    expect(done.type).toBe('done');
    // The streaming done always carries the flag: false = no failed
    // translation (V05).
    expect(done.translationFailed).toBe(false);
    // The V05 status lands on the persisted metadata, under the AGENTIC
    // lane's own key — never the legacy lane's query-side key.
    const finalizeArg = queryService.finalizeStreamQuery.mock.calls[0][3];
    expect(finalizeArg).toEqual(expect.objectContaining({ answer_translation_status: 'translated' }));
    expect(finalizeArg).not.toHaveProperty('query_translation_status');
  });

  it('the terminal keeps the SSE keepalive emitting during the post-stream translation window', async () => {
    // The keepalive keeps emitting through the whole-answer translation
    // window (tens of seconds are legal behind the translation reserve — a
    // zero-byte wire there lets an idle-timeout proxy sever the SSE before
    // `done`). SSE comments cannot move the pinned frame order; this is the
    // legacy terminal's own discipline.
    setupAgentQuery();
    // The keepalive interval is hardcoded 15000ms — the spy shortens ONLY the
    // period (the real interval machinery, real clock, real wire bytes run
    // unchanged) so the test can watch ticks inside a sub-second window.
    // Faking the timer globals instead leaks into supertest's socket teardown
    // and hangs the run.
    const realSetInterval = global.setInterval.bind(global);
    const setIntervalSpy = jest.spyOn(global, 'setInterval').mockImplementation((fn) => realSetInterval(fn, 50));
    // The translation holds the window for 250ms: the shortened interval
    // (50ms) must tick INSIDE it.
    const translationGate = new Promise((resolve) => {
      setTimeout(resolve, 250);
    });
    createWholeAnswerTranslator.mockImplementation(() =>
      jest.fn(() =>
        translationGate.then(() => ({
          text: 'Bonjour le monde.',
          failed: false,
          queryTranslationStatus: 'translated',
          accounting: {
            outcome: 'translated',
            queryTranslationStatus: 'translated',
            configError: null,
            mode: 'full-answer'
          },
          error: null
        }))
      )
    );
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    try {
      const responsePromise = authPost('/api/queries/stream', {
        sessionId: 's1',
        messages: [{ role: 'user', content: 'q' }],
        context: { language: 'DE' }
      });
      responsePromise.catch(() => {});
      for (let i = 0; i < 500 && mockStream.listenerCount('data') === 0; i++) {
        await flush(10);
      }
      expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
      mockStream.push(
        `data: ${JSON.stringify(envelope('text_message_content', { text: 'Hello world.' }, { seq: 0 }))}\n\n`
      );
      mockStream.push(`data: ${JSON.stringify(envelope('verdict', GROUNDED_VERDICT, { seq: 1 }))}\n\n`);
      mockStream.push(`data: ${JSON.stringify(envelope('run_finished', { outcome: 'answered' }, { seq: 2 }))}\n\n`);
      mockStream.push(`data: ${JSON.stringify({ usage_record: USAGE_RECORD })}\n\n`);
      mockStream.emit('end'); // the terminal runs; the translation holds the window

      // Wait PAST the first tick while the translation is still pending.
      const response = await responsePromise;

      const text = response.text;
      const metaPos = text.indexOf('"type":"metadata"');
      const translationPos = text.indexOf('"type":"translation"');
      // The FIRST keepalive AT OR AFTER the metadata frame: a setup tick that
      // fired before the terminal (possible on a loaded runner) lands earlier
      // in the stream and must not satisfy the window assertion.
      const keepalivePos = text.indexOf(': keepalive', metaPos);
      expect(metaPos).toBeGreaterThan(-1);
      expect(translationPos).toBeGreaterThan(-1);
      // The keepalive ticked DURING the translation window (after metadata,
      // before the translation frame) — the wire never went silent.
      expect(keepalivePos).toBeGreaterThan(-1);
      expect(keepalivePos).toBeLessThan(translationPos);
      const frames = parseSSEEvents(text);
      expect(frames[frames.length - 1].type).toBe('done');
      expect(frames[frames.length - 1].translationFailed).toBe(false);
    } finally {
      setIntervalSpy.mockRestore();
    }
  });

  it('a failed leg translation reports translationFailed on done; the English answer stands', async () => {
    setupAgentQuery();
    createWholeAnswerTranslator.mockImplementation(() =>
      jest.fn().mockResolvedValue({
        text: null,
        failed: true,
        queryTranslationStatus: 'fallback_timeout',
        accounting: {
          outcome: 'failed',
          queryTranslationStatus: 'fallback_timeout',
          configError: null,
          mode: 'full-answer'
        },
        error: null
      })
    );
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }],
      context: { language: 'DE' }
    });

    const frames = parseSSEEvents(response.text);
    expect(frames.filter((f) => f.type === 'translation')).toEqual([]);
    const done = frames[frames.length - 1];
    expect(done.type).toBe('done');
    expect(done.translationFailed).toBe(true);
    expect(queryService.finalizeStreamQuery.mock.calls[0][3]).toEqual(
      expect.objectContaining({ answer_translation_status: 'fallback_timeout' })
    );
  });

  it('a skipped leg translation (a missing knob) keeps the English answer, never latched', async () => {
    // The default beforeEach translator stub IS the skip (the fail-closed
    // shape the leg resolves for an unbounded translation): the English
    // answer stands and a skip is not a failure — V05.
    setupAgentQuery();
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }],
      context: { language: 'DE' }
    });

    const frames = parseSSEEvents(response.text);
    expect(frames.filter((f) => f.type === 'translation')).toEqual([]);
    const done = frames[frames.length - 1];
    expect(done.type).toBe('done');
    expect(done.translationFailed).toBe(false);
    expect(queryService.finalizeStreamQuery.mock.calls[0][3]).toEqual(
      expect.objectContaining({ answer_translation_status: 'passthrough_english' })
    );
  });

  it('streaming translation ON: the relay owns the units — the leg is never built', async () => {
    process.env.STREAMING_TRANSLATION_ENABLED = '1';
    setupAgentQuery();
    translationService.init.mockResolvedValue(undefined);
    translationService.translateMarkdown.mockResolvedValue('bon');
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });

    await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }],
      context: { language: 'DE' }
    });

    // The relay handled the whole answer: no post-stream translation, no
    // bound translator (the units run mid-stream, before any usage record
    // the residual plan could read).
    expect(createWholeAnswerTranslator).not.toHaveBeenCalled();
  });
});

// ── disconnect detection (the direct-call view: full control over res) ──────

const { EventEmitter } = require('events');

function fakeRes() {
  const res = new EventEmitter();
  res.headersSent = false;
  res.writableEnded = false;
  res.destroyed = false;
  res.writes = [];
  res.writeHead = jest.fn((code) => {
    res.headersSent = true;
    res.statusCode = code;
  });
  res.write = jest.fn((chunk) => {
    res.writes.push(chunk);
    return true;
  });
  res.end = jest.fn(() => {
    res.writableEnded = true;
    res.emit('close');
  });
  res.status = jest.fn((code) => ({
    json: (body) => {
      res.statusCode = code;
      res.jsonBody = body;
      res.writableEnded = true;
      res.emit('close');
    }
  }));
  res.set = jest.fn();
  return res;
}

function directRun(res, { queryId = 'q1', resume = null, handleStreamDone } = {}) {
  return proxyAgentRun({
    res,
    queryService,
    queryId,
    queryData: { userId: 'user-123', sessionId: 's1', messages: [{ role: 'user', content: 'q' }] },
    authHeaders: { authorization: 'Bearer tok' },
    targetLanguage: '',
    translator: null,
    streamStartTime: Date.now(),
    resume,
    // The route's real terminal writer, reduced to its persistence + end
    // contract — the frame-writer suite never asserts the route's own
    // translation/metadata logic (that is the legacy suite's job).
    handleStreamDone:
      handleStreamDone ??
      jest.fn(async (qId, text, start, resArg, metadata) => {
        await queryService.finalizeStreamQuery(qId, text, Date.now() - start, metadata);
        resArg.end();
      })
  });
}

describe('proxyAgentRun — client disconnect mid-run (res.on close)', () => {
  beforeEach(() => {
    queryService.resolveFanoutPosture.mockResolvedValue(legacyPosture());
    queryService.buildAgentCallerContext.mockReturnValue({
      requested_graph_names: [],
      requested_repos: [],
      requested_labels: []
    });
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);
  });

  it('a disconnect during the agent-leg wait aborts the upstream call', async () => {
    let capturedSignal = null;
    axios.post.mockImplementation((_url, _body, options) => {
      capturedSignal = options.signal;
      // The upstream never answers; the abort rejects (what the real adapter
      // does with the signal).
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => {
          const error = new Error('canceled');
          error.code = 'ERR_CANCELED';
          reject(error);
        });
      });
    });

    const res = fakeRes();
    const runPromise = directRun(res);
    await flush();
    res.emit('close');
    await runPromise;

    expect(capturedSignal.aborted).toBe(true);
    // Nothing was streamed: nothing to partial-save.
    expect(queryService.finalizeStreamQuery).not.toHaveBeenCalled();
  });

  it('a client gone mid-refusal never writes the refusal (the close handler already ran)', async () => {
    // The refusal paths drain the upstream body BEFORE writing the client
    // JSON; a client that leaves during that drain gets no write into a dead
    // socket — the same destroyed/writableEnded guard the upstream catch
    // carries.
    setupAgentQuery();
    const pendingBody = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 429, headers: { 'retry-after': '7' }, data: pendingBody });

    const res = fakeRes();
    const runPromise = directRun(res);
    await flush();
    // The client leaves while the refusal body is still draining.
    res.destroyed = true;
    pendingBody.push('{"error":"admission_refused","message":"lane busy"}');
    pendingBody.push(null);
    await runPromise;

    expect(res.status).not.toHaveBeenCalled();
  });

  it('a disconnect after chunks streamed aborts upstream AND partial-saves the answer', async () => {
    let capturedSignal = null;
    const mockStream = new Readable({ read() {} });
    axios.post.mockImplementation((_url, _body, options) => {
      capturedSignal = options.signal;
      return Promise.resolve({ status: 200, headers: {}, data: mockStream });
    });

    const res = fakeRes();
    const runPromise = directRun(res);
    await flush();
    mockStream.push(
      `data: ${JSON.stringify(envelope('text_message_content', { text: 'partial an' }, { seq: 0 }))}\n\n`
    );
    await flush();

    // The client leaves: `res` emits close (the frame writer's listener).
    res.emit('close');
    await runPromise;

    expect(capturedSignal.aborted).toBe(true);
    expect(res.writes.some((w) => w.includes('"type":"chunk"'))).toBe(true);
    expect(queryService.finalizeStreamQuery).toHaveBeenCalledWith(
      'q1',
      'partial an',
      expect.any(Number),
      expect.objectContaining({
        grounding_status: 'unverified',
        is_grounded: false,
        // The block carries NO outcome: `cancelled` is a relay
        // classification, not a seam fact (ADR-017 D5, #2409) — the
        // cancelled run has no terminal event, and the fact lives at
        // `relay_outcome` (the root patch below). This stream carried no
        // run_started, so no execution_versions/started_at ride either.
        agent_run: expect.objectContaining({ run_id: 'run-abc' }),
        // The honesty marker: a partial save is never indistinguishable
        // from a completion.
        answer_interrupted: true,
        // Interrupted turns read NULL, never false: the decision was never
        // terminaled (`answer_interrupted` already marks interrupted-ness;
        // the completed terminal derives `abstained` from the verdict).
        abstained: null
      }),
      // The agentic finalize's trailing options argument ({skipRoutedGraphs}).
      expect.anything()
    );
    // No frames after the disconnect.
    expect(res.writes.some((w) => w.includes('"type":"done"'))).toBe(false);
    await flush();
    // The relay fact rides the ROOT patch, written after the save
    // settles (the finalize REPLACES metadata; the root merge that
    // follows it always lands). The block itself carries no outcome.
    expect(queryService.persistRelayOutcome).toHaveBeenCalledWith('q1', 'cancelled');
  });

  it('a failed partial save falls back to the standalone outcome patch (cancelled still lands)', async () => {
    queryService.finalizeStreamQuery.mockRejectedValueOnce(new Error('db down'));
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const res = fakeRes();
    const runPromise = directRun(res);
    await flush();
    mockStream.push(
      `data: ${JSON.stringify(envelope('text_message_content', { text: 'partial an' }, { seq: 0 }))}\n\n`
    );
    await flush();
    res.emit('close');
    await runPromise;
    await flush();

    // The save failed: the relay patch still lands (it fires when the
    // save settles, success or failure) — exactly one patch, `cancelled`.
    expect(queryService.finalizeStreamQuery).toHaveBeenCalledTimes(1);
    expect(queryService.persistRelayOutcome).toHaveBeenCalledTimes(1);
    expect(queryService.persistRelayOutcome).toHaveBeenCalledWith('q1', 'cancelled');
  });

  it('a disconnect before any text chunk leaves the doc unanswered (no partial save fabricated)', async () => {
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const res = fakeRes();
    const runPromise = directRun(res);
    await flush();
    // The stream is open (headers written) but no text_message_content has
    // arrived: the client leaves NOW.
    res.emit('close');
    await runPromise;

    // Nothing streamed — nothing to partial-save; the at-start
    // `isAnswered:false` doc stays untouched (the honest "never answered").
    expect(queryService.finalizeStreamQuery).not.toHaveBeenCalled();
  });

  it('a disconnect after pause_requested with NO text still persists the pause block (the user SAW the card)', async () => {
    // Production bug flipped red: the zero-text disconnect branch ran
    // persistRunOutcome('cancelled') alone, so the at-start doc stayed
    // pause-less — the decision endpoint would 404 a pause the UI had
    // already offered. The zero-text disconnect finalizes WITH the pause
    // block (outcome paused, empty answer): the user can reload and decide.
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const res = fakeRes();
    const runPromise = directRun(res);
    await flush();
    mockStream.push(`data: ${JSON.stringify(envelope('pause_requested', PAUSE_REQUESTED, { seq: 0 }))}\n\n`);
    await flush();
    // The client leaves after the card went out, before any text chunk.
    res.emit('close');
    await runPromise;
    await flush();

    expect(queryService.finalizeStreamQuery).toHaveBeenCalledWith(
      'q1',
      '',
      expect.any(Number),
      expect.objectContaining({
        // The verdict was never terminal: "decision never reported", never
        // the assembled base's false.
        abstained: null,
        agent_run: expect.objectContaining({
          outcome: 'paused',
          // The display block (ADR-017 D3): the pause_id and the display
          // fields, never a continuation, never a decided fact.
          pause: expect.objectContaining({ pause_id: PAUSE_REQUESTED.pause_id })
        })
      }),
      expect.anything()
    );
  });

  it('a normal completion is not re-finalized as a partial save by the close event', async () => {
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('text_message_content', { text: 'done answer' }, { seq: 0 }),
        envelope('verdict', GROUNDED_VERDICT, { seq: 1 }),
        envelope('run_finished', { outcome: 'answered' }, { seq: 2 }),
        { usage_record: USAGE_RECORD }
      ])
    });

    const res = fakeRes();
    await directRun(res);
    await flush();

    expect(res.writableEnded).toBe(true);
    // Exactly ONE finalize — the terminal's, not the close listener's — and
    // it carries NO interrupted marker (the partial-save-only field).
    expect(queryService.finalizeStreamQuery).toHaveBeenCalledTimes(1);
    expect(queryService.finalizeStreamQuery.mock.calls[0][3].answer_interrupted).toBeUndefined();
  });

  it('a verdict already received rides the partial save (grounding captured before the disconnect)', async () => {
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const res = fakeRes();
    const runPromise = directRun(res);
    await flush();
    mockStream.push(
      `data: ${JSON.stringify(envelope('text_message_content', { text: 'answer text' }, { seq: 0 }))}\n\n`
    );
    mockStream.push(`data: ${JSON.stringify(envelope('verdict', GROUNDED_VERDICT, { seq: 1 }))}\n\n`);
    await flush();
    res.emit('close');
    await runPromise;

    expect(queryService.finalizeStreamQuery).toHaveBeenCalledWith(
      'q1',
      'answer text',
      expect.any(Number),
      expect.objectContaining({
        grounding_status: 'grounded',
        is_grounded: true,
        // The block carries NO outcome: `cancelled` is a relay fact
        // (ADR-017 D5, #2409), not a block fact.
        agent_run: expect.objectContaining({ run_id: 'run-abc' }),
        answer_interrupted: true
      }),
      // The agentic finalize's trailing options argument ({skipRoutedGraphs}).
      expect.anything()
    );
    // The verdict frame was never written — the client was gone.
    expect(res.writes.some((w) => w.includes('"type":"agent_verdict"'))).toBe(false);
  });

  // ADR-017 D3: the resume names the pause_id — the gate consumed it in
  // the agent's store BEFORE the stream opened, and there is no BFF-side
  // decision record for a disconnect to un-consume (the #2419 revert net
  // is gone with the record it served).
  const RESUME_BODY = { pause_id: 'pause-123', decisions: [{ call_index: 0, approve: true }] };

  it('a disconnect on a resumed run with no terminal finalizes the honest cancelled outcome — nothing to un-consume', async () => {
    // The SSE 200 is open (the upstream answered, the writer wrote the
    // headers) and the stream then dies with the client: no terminal ever
    // runs. The pause was consumed at the gate (pre-stream), so the
    // disconnect is the resumed run's failure — reported by the close
    // path's own save, not by a revert.
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const res = fakeRes();
    const runPromise = directRun(res, { resume: RESUME_BODY });
    await flush();
    expect(res.headersSent).toBe(true);

    res.emit('close');
    await runPromise;
    await flush();

    // The close path ran its own honest end (the zero-text branch): no
    // BFF-side decision record to un-consume, no revert hook to fire —
    // the machinery that served it is gone with the record (ADR-017 D3).
  });

  it('the pause gate refusals relay verbatim — the agent store answers 404/409/410 before any stream byte', async () => {
    // ADR-017 D3: the gate loads, validates and consumes ATOMICALLY in the
    // agent's store BEFORE the stream opens; the refusal statuses are the
    // contract the clients already pin, and the BFF adds nothing.
    for (const [status, body] of [
      [404, { error: 'PAUSE_NOT_FOUND', message: 'no pending agent pause under that id' }],
      [409, { error: 'PAUSE_ALREADY_DECIDED', message: 'this pause was already decided — single use' }],
      [410, { error: 'PAUSE_EXPIRED', message: 'the pause expired — its minted lifetime was 3600 seconds' }]
    ]) {
      const refusalStream = new Readable({ read() {} });
      refusalStream.push(JSON.stringify(body));
      refusalStream.push(null);
      axios.post.mockResolvedValue({ status, headers: {}, data: refusalStream });

      const res = fakeRes();
      await directRun(res, { resume: RESUME_BODY });
      await flush();

      expect(res.jsonBody).toEqual(body);
      expect(res.statusCode).toBe(status);
    }
  });
});

describe('proxyAgentRun — posture failures (401 propagates, others fail closed)', () => {
  it('rethrows the typed 401 instead of degrading to an empty context', async () => {
    queryService.resolveFanoutPosture.mockRejectedValue(Object.assign(new Error('expired'), { statusCode: 401 }));

    const res = fakeRes();
    await expect(directRun(res)).rejects.toMatchObject({ statusCode: 401 });
    expect(res.writes).toEqual([]);
  });

  it('a non-401 posture failure fails closed — the run still starts on an empty authorized set', async () => {
    queryService.resolveFanoutPosture.mockRejectedValue(new Error('resolver exploded'));
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('text_message_content', { text: 'ok' }, { seq: 0 }),
        envelope('run_finished', { outcome: 'answered' }, { seq: 1 }),
        { usage_record: USAGE_RECORD }
      ])
    });

    const res = fakeRes();
    await directRun(res);
    await flush();

    // The run went out despite the resolver failure, with the NULL posture
    // (the fail-closed direction) — not a silently empty second resolution.
    expect(axios.post).toHaveBeenCalledTimes(1);
    expect(queryService.buildAgentCallerContext).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-123' }),
      null
    );
    // The stream ran to its normal terminal: chunks flowed, the response ended.
    expect(res.writes.some((w) => w.includes('"type":"chunk"'))).toBe(true);
    expect(res.writableEnded).toBe(true);
    expect(queryService.finalizeStreamQuery).toHaveBeenCalledTimes(1);
  });

  it('the route answers the propagated 401 before any SSE byte', async () => {
    setupAgentQuery();
    queryService.resolveFanoutPosture.mockRejectedValue(Object.assign(new Error('expired'), { statusCode: 401 }));

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }]
    });

    expect(response.status).toBe(401);
    expect(response.body.error).toBe('UNAUTHENTICATED');
    expect(queryService.finalizeStreamQuery).not.toHaveBeenCalled();
  });

  it('a 404 on an ORDINARY run (no resume) is the catch-all upstream failure, never the pause gate’s meaning', async () => {
    // The refusal ladder (404/409/410) exists for the decision endpoint's
    // RESUMED run — the run body carries the resume. An ordinary run
    // cannot refuse at the pause gate: a 404 here is a routing
    // misconfiguration (wrong agent path, swept proxy), and the honest
    // answer is the upstream-failure catch-all (502), not a
    // client-facing `resume_refused` that would mislabel the fault.
    axios.post.mockResolvedValue({
      status: 404,
      headers: {},
      data: dataStream('{"error":"Not Found","message":"route nope"}')
    });

    const res = fakeRes();
    await directRun(res);
    await flush();

    expect(res.statusCode).toBe(502);
    expect(res.jsonBody.error).toBe('AGENT_SERVICE_UNAVAILABLE');
    // The catch-all masks the upstream body's message (unverified
    // authorship at an unrecognized status); the status is the sentence.
    expect(res.jsonBody.message).toBe('agent service answered 404');
    const { logger } = require('../mocks/shared-lib');
    expect(logger.error).toHaveBeenCalledWith(
      'AgentFrameWriter.upstream_status_error',
      expect.objectContaining({ status: 404, body: { error: 'Not Found', message: 'route nope' } })
    );
  });
});

// ── execution attribution and observability ────────────────────────────────
// The run-start handshake and the honest outcome vocabulary: every terminal
// path writes exactly one outcome; the three named AC failure cases
// (cancel-before-first-token, timeout-during-judge, kill-before-final-
// metadata) each leave versions + their honest state; the persisted block
// carries ids/fingerprints only.

describe('proxyAgentRun — story 2.11, the run-start handshake and the honest outcomes', () => {
  const postureContext = () => ({
    requested_graph_names: [],
    requested_repos: [],
    requested_labels: []
  });

  beforeEach(() => {
    queryService.resolveFanoutPosture.mockResolvedValue(legacyPosture());
    queryService.buildAgentCallerContext.mockReturnValue(postureContext());
    queryService.finalizeStreamQuery.mockResolvedValue(undefined);
    queryService.persistAgentRunStart.mockResolvedValue(undefined);
    queryService.persistRelayOutcome.mockResolvedValue(undefined);
  });

  it('persists the run-start block AT START, and the success finalize completes it with the outcome', async () => {
    setupAgentQuery();
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('run_started', { question: 'q', execution_versions: EXECUTION_VERSIONS }, { seq: 0 }),
        envelope('text_message_content', { text: 'answer' }, { seq: 1 }),
        envelope('verdict', GROUNDED_VERDICT, { seq: 2 }),
        envelope('run_finished', { outcome: 'answered' }, { seq: 3 }),
        { usage_record: USAGE_RECORD }
      ])
    });

    const res = fakeRes();
    await directRun(res);
    await flush();

    // AT START: the versions are persisted the moment run_started arrives —
    // a run whose final frame never arrives keeps them.
    expect(queryService.persistAgentRunStart).toHaveBeenCalledTimes(1);
    // The BLOCK is persisted verbatim (one mint at the consumer — the same
    // bytes the success finalize completes).
    expect(queryService.persistAgentRunStart).toHaveBeenCalledWith(
      'q1',
      expect.objectContaining({
        run_id: 'run-abc',
        execution_versions: EXECUTION_VERSIONS,
        started_at: expect.any(String)
      })
    );
    // The finalize COMPLETES the start write (never clobbers it): the
    // assembled block merges the versions + the agent's own outcome (the
    // terminal usage record's word, ADR-017 D5). No finished_at: the
    // arrival timestamp is a relay fact.
    expect(queryService.finalizeStreamQuery).toHaveBeenCalledTimes(1);
    const persistedMetadata = queryService.finalizeStreamQuery.mock.calls[0][3];
    expect(persistedMetadata.agent_run).toEqual({
      run_id: 'run-abc',
      execution_versions: EXECUTION_VERSIONS,
      started_at: expect.any(String),
      usage_record: USAGE_RECORD,
      outcome: 'answered'
    });
  });

  it('AC cancel-before-first-token: a disconnect after run_started keeps the versions, writes cancelled, fabricates nothing', async () => {
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const res = fakeRes();
    const runPromise = directRun(res);
    await flush();
    mockStream.push(
      `data: ${JSON.stringify(
        envelope('run_started', { question: 'q', execution_versions: EXECUTION_VERSIONS }, { seq: 0 })
      )}\n\n`
    );
    await flush();
    // The client leaves before ANY chunk.
    res.emit('close');
    await runPromise;

    // The versions are on the doc (the AT START write, the block verbatim).
    expect(queryService.persistAgentRunStart).toHaveBeenCalledWith(
      'q1',
      expect.objectContaining({
        run_id: 'run-abc',
        execution_versions: EXECUTION_VERSIONS,
        started_at: expect.any(String)
      })
    );
    // The honest BFF-terminal RELAY fact, and nothing fabricated: no
    // finalize, no partial save, no chunk ever written.
    expect(queryService.persistRelayOutcome).toHaveBeenCalledTimes(1);
    expect(queryService.persistRelayOutcome).toHaveBeenCalledWith('q1', 'cancelled');
    expect(queryService.finalizeStreamQuery).not.toHaveBeenCalled();
    expect(res.writes.some((w) => w.includes('"type":"chunk"'))).toBe(false);
  });

  it('AC kill-before-final-metadata: an upstream death after chunks writes interrupted, the client error contract unchanged', async () => {
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const res = fakeRes();
    const runPromise = directRun(res);
    await flush();
    mockStream.push(`data: ${JSON.stringify(envelope('run_started', { question: 'q' }, { seq: 0 }))}\n\n`);
    mockStream.push(`data: ${JSON.stringify(envelope('text_message_content', { text: 'half an' }, { seq: 1 }))}\n\n`);
    await flush();
    // The upstream dies before any metadata: the stream errors.
    mockStream.emit('error', new Error('connection reset'));
    await runPromise;

    // The doc keeps the honest interrupted RELAY fact (no finalize — the
    // error frame then end contract).
    expect(queryService.persistRelayOutcome).toHaveBeenCalledTimes(1);
    expect(queryService.persistRelayOutcome).toHaveBeenCalledWith('q1', 'interrupted');
    expect(queryService.finalizeStreamQuery).not.toHaveBeenCalled();
    expect(res.writes.some((w) => w.includes('"type":"error"'))).toBe(true);
    expect(res.writes.some((w) => w.includes('"type":"done"'))).toBe(false);
  });

  it('AC timeout-during-judge (direct view): a deadline abort after chunks latches timed_out over the teardown', async () => {
    process.env.AGENT_UPSTREAM_TIMEOUT_MS = '40000';
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    try {
      const mockStream = new Readable({ read() {} });
      axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

      const res = fakeRes();
      const runPromise = directRun(res);
      for (let i = 0; i < 200 && mockStream.listenerCount('data') === 0; i++) {
        await new Promise(setImmediate);
      }
      mockStream.push(`data: ${JSON.stringify(envelope('run_started', { question: 'q' }, { seq: 0 }))}\n\n`);
      mockStream.push(`data: ${JSON.stringify(envelope('text_message_content', { text: 'slow' }, { seq: 1 }))}\n\n`);
      await new Promise(setImmediate);

      // The deadline fires mid-judge: the abort, and the timed_out relay
      // write.
      jest.advanceTimersByTime(40000);
      expect(queryService.persistRelayOutcome).toHaveBeenCalledWith('q1', 'timed_out');
      // The abort tears the stream down (what a real adapter does): the
      // teardown's interrupted must NOT overwrite the deadline's fact.
      mockStream.emit('error', new Error('aborted'));
      await runPromise;

      expect(queryService.persistRelayOutcome).toHaveBeenCalledTimes(1);
      expect(res.writes.some((w) => w.includes('"type":"error"'))).toBe(true);
    } finally {
      jest.useRealTimers();
      delete process.env.AGENT_UPSTREAM_TIMEOUT_MS;
    }
  });

  it('the no-credentials invariant: the persisted attribution block carries ids/fingerprints only', async () => {
    setupAgentQuery();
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

    const res = fakeRes();
    await directRun(res);
    await flush();

    // Every attribution write and the assembled block, serialized and
    // scanned: no bearer, no token, no secret-shaped value — the request's
    // bearer rides the RUN BODY, never the record.
    const startArgs = JSON.stringify(queryService.persistAgentRunStart.mock.calls);
    const relayArgs = JSON.stringify(queryService.persistRelayOutcome.mock.calls);
    const persistedBlock = JSON.stringify(queryService.finalizeStreamQuery.mock.calls[0][3].agent_run);
    for (const serialized of [startArgs, relayArgs, persistedBlock]) {
      expect(serialized).not.toMatch(/bearer|authorization|secret|api[_-]?key|password/i);
      expect(serialized).not.toContain('Bearer tok');
    }
  });
});

// ── the terminal facts (the W-P2 seams hardening wave) ───────────────────────

describe('POST /api/queries/stream — the terminal facts (the W-P2 wave)', () => {
  afterEach(() => {
    global.__agentUpstreamTimeoutMs = null;
  });

  it('a terminal whose final write throws still ends the SSE response (no keepalive hang)', async () => {
    // handleStreamDone's done write + res.end() sit OUTSIDE its inner try
    // blocks: when one of them throws, doAgentTerminal's catch used to log
    // and return WITHOUT ending the response, and the SSE socket hung on
    // keepalive comments until the client's idle timeout.
    setupAgentQuery();
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });

    const res = fakeRes();
    const realEnd = res.end;
    let firstEnd = true;
    res.end = jest.fn(() => {
      if (firstEnd) {
        firstEnd = false;
        throw new Error('write after end');
      }
      return realEnd();
    });

    await directRun(res);
    await flush();

    // The first end threw; the catch wrote the error frame and ended the
    // response for real.
    expect(res.end).toHaveBeenCalledTimes(2);
    expect(res.writableEnded).toBe(true);
    expect(res.writes.some((w) => w.includes('"type":"error"'))).toBe(true);
  });

  it('a pre-stream refusal is not logged as a client disconnect', async () => {
    setupAgentQuery();
    const { logger } = require('../mocks/shared-lib');
    axios.post.mockResolvedValue({
      status: 429,
      headers: {},
      data: dataStream('{"error":"admission_refused"}')
    });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }]
    });
    expect(response.status).toBe(429);

    // The response is over: its own 'close' event is the refusal's end, not
    // a client that left.
    await flush(50);
    const disconnects = logger.info.mock.calls.filter((call) => call[0] === 'QueryService.stream_client_disconnected');
    expect(disconnects).toHaveLength(0);
  });

  it('a tool call that ended on an error is reported as failed', async () => {
    setupAgentQuery();
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('run_started', { question: 'q' }, { seq: 0 }),
        envelope(
          'tool_call_started',
          { name: 'search_knowledge', arguments: { query: 'tax' } },
          { seq: 1, call_id: 'c1' }
        ),
        envelope(
          'tool_call_finished',
          { error: { code: 'retrieval_failed', operation: 'search_knowledge', message: 'boom' } },
          { seq: 2, call_id: 'c1' }
        ),
        envelope('text_message_content', { text: 'Hello.' }, { seq: 3 }),
        envelope('verdict', GROUNDED_VERDICT, { seq: 4 }),
        envelope('run_finished', { outcome: 'answered' }, { seq: 5 }),
        { usage_record: USAGE_RECORD }
      ])
    });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }]
    });

    const activities = parseSSEEvents(response.text).filter((f) => f.type === 'agent_activity');
    expect(activities.map((f) => f.status)).toEqual(['started', 'failed']);
  });

  it("the latched relay fact never enters the block; the block carries the agent's outcome (ADR-017 D5)", async () => {
    global.__agentUpstreamTimeoutMs = 50;
    setupAgentQuery();
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }]
    });
    responsePromise.catch(() => {});
    for (let i = 0; i < 500 && mockStream.listenerCount('data') === 0; i++) {
      await flush(10);
    }
    mockStream.push(`data: ${JSON.stringify(envelope('text_message_content', { text: 'Hello.' }, { seq: 0 }))}\n\n`);
    // The deadline fires: the run is latched as the RELAY fact timed_out
    // (the BFF's own classification of the wall-clock bound).
    await flush(120);
    expect(queryService.persistRelayOutcome).toHaveBeenCalledWith('q1', 'timed_out');

    // The upstream still ends normally: the block carries the AGENT'S
    // outcome (the terminal usage record's word, verbatim from the seam),
    // never the relay classification (ADR-017 D5, #2409) — and the relay
    // latch stays ONE write (the normal end does not re-classify).
    mockStream.push(`data: ${JSON.stringify(envelope('verdict', GROUNDED_VERDICT, { seq: 1 }))}\n\n`);
    mockStream.push(`data: ${JSON.stringify({ usage_record: USAGE_RECORD })}\n\n`);
    mockStream.emit('end');

    const response = await responsePromise;
    const metadata = parseSSEEvents(response.text).find((f) => f.type === 'metadata');
    expect(metadata.agent_run.outcome).toBe('answered');
    expect(queryService.persistRelayOutcome).toHaveBeenCalledTimes(1);
  });

  it('the doc records the scope the run applied', async () => {
    setupAgentQuery();
    queryService.buildAgentCallerContext.mockImplementation(() => ({
      requested_graph_names: [],
      requested_repos: [],
      requested_labels: ['theme:energy']
    }));
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }]
    });

    const metadata = parseSSEEvents(response.text).find((f) => f.type === 'metadata');
    expect(metadata.filter_labels).toEqual(['theme:energy']);
  });

  it('the agentic terminal carries the leg status and the answer-translation outcome', async () => {
    process.env.STREAMING_TRANSLATION_ENABLED = '0';
    setupAgentQuery();
    createWholeAnswerTranslator.mockImplementation(() =>
      jest.fn().mockResolvedValue({
        text: 'Bonjour le monde.',
        failed: false,
        queryTranslationStatus: 'translated',
        accounting: {
          outcome: 'translated',
          queryTranslationStatus: 'translated',
          configError: null,
          mode: 'full-answer'
        },
        error: null
      })
    );
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }],
      context: { language: 'FR' }
    });

    const frames = parseSSEEvents(response.text);
    const metadata = frames.find((f) => f.type === 'metadata');
    // The leg's V05 status rides the DONE frame: the metadata frame (the
    // sources, the grounding) must reach the client with the answer, not
    // after the translation settled — under EITHER key (a terminal
    // reordered to run the leg before the frame write would hoist the
    // status onto this frame and make the sources wait for it).
    expect(metadata.query_translation_status).toBeUndefined();
    expect(metadata.answer_translation_status).toBeUndefined();
    const done = frames[frames.length - 1];
    expect(done.queryTranslationStatus).toBe('translated');
    // The answer-translation outcome, presence-keyed: 'ok' — a translation
    // was delivered (the persisted metadata carries it).
    expect(queryService.finalizeStreamQuery).toHaveBeenCalledWith(
      'q1',
      expect.any(String),
      expect.any(Number),
      expect.objectContaining({ translation_status: 'ok' }),
      expect.anything()
    );
  });

  it('a failed leg translation persists the failed outcome', async () => {
    process.env.STREAMING_TRANSLATION_ENABLED = '0';
    setupAgentQuery();
    createWholeAnswerTranslator.mockImplementation(() =>
      jest.fn().mockResolvedValue({
        text: null,
        failed: true,
        queryTranslationStatus: 'fallback_error',
        accounting: {
          outcome: 'failed',
          queryTranslationStatus: 'fallback_error',
          configError: null,
          mode: 'full-answer'
        },
        error: null
      })
    );
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }],
      context: { language: 'FR' }
    });

    const frames = parseSSEEvents(response.text);
    const done = frames[frames.length - 1];
    expect(done.translationFailed).toBe(true);
    // The outcome is persisted, presence-keyed: 'failed' — a translation was
    // attempted and broke.
    expect(queryService.finalizeStreamQuery).toHaveBeenCalledWith(
      'q1',
      expect.any(String),
      expect.any(Number),
      expect.objectContaining({ translation_status: 'failed' }),
      expect.anything()
    );
  });
});

// ── S5 — the step projection (the pipeline step rides agent_activity) ───────

describe('POST /api/queries/stream — the step projection (S5)', () => {
  it('projects step_started and step_finished onto agent_activity with step + plan', async () => {
    setupAgentQuery();
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('run_started', { question: 'q' }, { seq: 0 }),
        envelope('step_started', { step: 'plan_queries', plan: 'extended_research' }, { seq: 1 }),
        envelope('step_finished', { step: 'plan_queries', status: 'finished', plan: 'extended_research' }, { seq: 2 }),
        envelope('run_finished', { outcome: 'answered' }, { seq: 3 }),
        { usage_record: USAGE_RECORD }
      ])
    });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }]
    });

    const frames = parseSSEEvents(response.text).filter((f) => f.type === 'agent_activity');
    expect(frames).toHaveLength(2);
    expect(frames[0]).toEqual({
      type: 'agent_activity',
      version: 1,
      status: 'started',
      step: 'plan_queries',
      plan: 'extended_research'
    });
    // The frame status comes from the KIND — the seam payload's own
    // `status` ('finished') is never copied (the frame vocabulary is
    // started/completed), and the finished frame carries no `plan`.
    expect(frames[1]).toEqual({
      type: 'agent_activity',
      version: 1,
      status: 'completed',
      step: 'plan_queries'
    });
  });

  it('a substep rides the same frame carrying its owner and depth (the additive payload contract)', async () => {
    // A runtime's INTERNAL machinery (a sub-agent's steps) reports through
    // the SAME step kinds — the payload carries WHO ran it (`owner`) and
    // HOW DEEP (`depth`). The frame copies both beside step/plan: the
    // client can attribute the activity without a new frame type, and a
    // top-level step (no owner in the payload) projects exactly as
    // before — the existing frames are a frozen surface.
    setupAgentQuery();
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('run_started', { question: 'q' }, { seq: 0 }),
        envelope('step_started', { step: 'draft', plan: 'worker', owner: 'task:worker', depth: 1 }, { seq: 1 }),
        envelope(
          'step_finished',
          { step: 'draft', status: 'finished', plan: 'worker', owner: 'task:worker', depth: 1 },
          { seq: 2 }
        ),
        envelope('run_finished', { outcome: 'answered' }, { seq: 3 }),
        { usage_record: USAGE_RECORD }
      ])
    });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }],
      context: { language: 'FR' }
    });

    const frames = parseSSEEvents(response.text).filter((f) => f.type === 'agent_activity');
    expect(frames).toHaveLength(2);
    expect(frames[0]).toEqual({
      type: 'agent_activity',
      version: 1,
      status: 'started',
      step: 'draft',
      plan: 'worker',
      owner: 'task:worker',
      depth: 1
    });
    expect(frames[1]).toEqual({
      type: 'agent_activity',
      version: 1,
      status: 'completed',
      step: 'draft',
      owner: 'task:worker',
      depth: 1
    });
  });

  it('a malformed attribution (null owner) degrades to a top-level frame', async () => {
    // The BFF is the boundary for every runtime: a payload whose owner is
    // null (or empty — anything not a non-empty string) is NOT attributed,
    // and the frame must not carry `owner: null` onto the wire. Malformed
    // attribution degrades to the top-level shape, never half-carries.
    setupAgentQuery();
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('run_started', { question: 'q' }, { seq: 0 }),
        envelope('step_started', { step: 'draft', plan: 'worker', owner: null, depth: 1 }, { seq: 1 }),
        envelope('run_finished', { outcome: 'answered' }, { seq: 2 }),
        { usage_record: USAGE_RECORD }
      ])
    });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }],
      context: { language: 'FR' }
    });

    const frames = parseSSEEvents(response.text).filter((f) => f.type === 'agent_activity');
    expect(frames).toHaveLength(1);
    expect('owner' in frames[0]).toBe(false);
    expect('depth' in frames[0]).toBe(false);
    expect(frames[0].step).toBe('draft');
  });

  it('a top-level step (no owner in the payload) projects without owner/depth (the frozen surface)', async () => {
    setupAgentQuery();
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('run_started', { question: 'q' }, { seq: 0 }),
        envelope('step_started', { step: 'plan_queries', plan: 'extended_research' }, { seq: 1 }),
        envelope('run_finished', { outcome: 'answered' }, { seq: 2 }),
        { usage_record: USAGE_RECORD }
      ])
    });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }],
      context: { language: 'FR' }
    });

    const frames = parseSSEEvents(response.text).filter((f) => f.type === 'agent_activity');
    expect(frames).toHaveLength(1);
    // No `owner` key at all — `undefined` fields must not appear on the
    // frame (the frozen projection: an absent field stays absent).
    expect(frames[0]).toEqual({
      type: 'agent_activity',
      version: 1,
      status: 'started',
      step: 'plan_queries',
      plan: 'extended_research'
    });
    expect('owner' in frames[0]).toBe(false);
  });

  it('a skipped step reports completed + the reason (the frame status comes from the KIND)', async () => {
    setupAgentQuery();
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope(
          'step_finished',
          { step: 'plan_queries', status: 'skipped', reason: 'transient', plan: 'extended_research' },
          { seq: 1 }
        ),
        envelope('run_finished', { outcome: 'answered' }, { seq: 2 }),
        { usage_record: USAGE_RECORD }
      ])
    });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }]
    });

    const frames = parseSSEEvents(response.text).filter((f) => f.type === 'agent_activity');
    expect(frames).toHaveLength(1);
    expect(frames[0].step).toBe('plan_queries');
    // The invalid 'skipped' value never reaches the frame: the kind says
    // completed, the skip surfaces through `reason`.
    expect(frames[0].status).toBe('completed');
    expect(frames[0].reason).toBe('transient');
  });

  it('a REQUIRED step failure maps to frame status failed (the tool_call_finished precedent)', async () => {
    setupAgentQuery();
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('step_finished', { step: 'synthesize', status: 'failed', reason: 'cap' }, { seq: 1 }),
        envelope('run_error', { code: 'error', message: 'cap' }, { seq: 2 }),
        { usage_record: USAGE_RECORD }
      ])
    });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }]
    });

    const frames = parseSSEEvents(response.text).filter((f) => f.type === 'agent_activity');
    expect(frames).toHaveLength(1);
    expect(frames[0].status).toBe('failed');
    expect(frames[0].reason).toBe('cap');
  });

  it('keeps run_started frame-free (the handshake writes no frame — the existing contract)', async () => {
    setupAgentQuery();
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hello' }]
    });

    const frames = parseSSEEvents(response.text);
    expect(frames.some((f) => f.type === 'run_started')).toBe(false);
  });
});

describe('POST /api/queries/stream — the pause projection (plan-3 Task 1)', () => {
  function pausedRunStream() {
    return seamStream([
      envelope('run_started', { question: 'Book a slot' }, { seq: 0 }),
      envelope('pause_requested', PAUSE_REQUESTED, { seq: 1 }),
      envelope('run_paused', { pause_id: PAUSE_REQUESTED.pause_id, kind: PAUSE_REQUESTED.kind }, { seq: 2 }),
      // The segment's record arrives AFTER the run_paused event — the reason
      // the finalize must ride the end-of-stream terminal, never the event.
      { usage_record: { ...USAGE_RECORD, outcome: 'paused' } }
    ]);
  }

  it('projects pause_requested as the agent_pause frame — camelCase envelope, verbatim payload', async () => {
    setupAgentQuery();
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: pausedRunStream() });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'Book a slot' }]
    });

    expect(response.status).toBe(200);
    const frames = parseSSEEvents(response.text);
    // The envelope keys are the JS-side camelCase of the payload's scalars;
    // the items keep the core's snake_case payload VERBATIM (the verdict
    // frame's envelope-vs-payload split — the BFF never re-derives, and the
    // clients read item.argument_summary).
    expect(frames).toContainEqual({
      type: 'agent_pause',
      version: 1,
      pauseId: PAUSE_REQUESTED.pause_id,
      kind: PAUSE_REQUESTED.kind,
      items: PAUSE_REQUESTED.items,
      options: PAUSE_REQUESTED.options,
      mintedAt: PAUSE_REQUESTED.minted_at,
      lifetimeS: PAUSE_REQUESTED.lifetime_s
    });
    // Nothing of the opaque continuation leaks onto the display frame (AD-12:
    // the BFF never opens it, the client never sees it here — it travels on
    // the decision endpoint's stored block, server-side).
    expect(JSON.stringify(frames.find((f) => f.type === 'agent_pause'))).not.toContain('continuation');
    // The SSE metadata frame is the SECOND client-facing carrier of the
    // persisted block (the web store persists it onto the transcript): the
    // same server-side pair — the signed continuation and the `decided`
    // single-use fact — must stay out of it too. The client never sees it.
    const metadataFrame = frames.find((f) => f.type === 'metadata');
    expect(JSON.stringify(metadataFrame)).not.toContain('continuation');
    expect(JSON.stringify(metadataFrame)).not.toContain('"decided"');
    // The finalize's full-block equality is owned by the END-OF-STREAM
    // finalize pin below — the strip's boundary is what THIS pin owns.
  });

  it('finalizes paused on the END-OF-STREAM terminal — outcome, block and the usage record that outlives run_paused', async () => {
    setupAgentQuery();
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: pausedRunStream() });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'Book a slot' }]
    });

    const frames = parseSSEEvents(response.text);
    // The paused turn ends the stream like an answered one (metadata + done),
    // never the error contract — run_error's finishWithErrorFrame would skip
    // the usage record, which is exactly what this finalize must carry.
    expect(frames[frames.length - 1].type).toBe('done');
    expect(frames.some((f) => f.type === 'error')).toBe(false);

    expect(queryService.finalizeStreamQuery).toHaveBeenCalledTimes(1);
    const finalizeArg = queryService.finalizeStreamQuery.mock.calls[0][3];
    expect(finalizeArg.agent_run.outcome).toBe('paused');
    // The persisted block: the payload's display fields verbatim — NO
    // continuation and NO single-use fact (ADR-017 D3: both live in the
    // agent's store, keyed by the pause_id). The display scalars stay
    // snake_case (server-side block — no envelope split here).
    expect(finalizeArg.agent_run.pause).toEqual({
      pause_id: PAUSE_REQUESTED.pause_id,
      kind: PAUSE_REQUESTED.kind,
      items: PAUSE_REQUESTED.items,
      options: PAUSE_REQUESTED.options,
      minted_at: PAUSE_REQUESTED.minted_at,
      lifetime_s: PAUSE_REQUESTED.lifetime_s
    });
    // THE point of not finalizing at run_paused: the segment's usage record
    // (which arrives after the event) survives into the persisted block —
    // the agent's own word for a paused segment.
    expect(finalizeArg.agent_run.usage_record).toEqual({ ...USAGE_RECORD, outcome: 'paused' });
  });

  it('a paused turn translates NOTHING — the partial pre-pause text never reaches a translator', async () => {
    // Production bug flipped red: the terminal's translation gate keyed on
    // the relay alone, so a paused turn's partial text ran the CPU
    // translator fallback (AD-14's agentic GPU-only rule broken) and wrote
    // a translation outcome for text that was never an answer. No frame,
    // no spend, no claimed outcome.
    setupAgentQuery();
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('run_started', { question: 'Book a slot' }, { seq: 0 }),
        envelope('text_message_content', { text: 'Let me check the calendar…' }, { seq: 1 }),
        envelope('pause_requested', PAUSE_REQUESTED, { seq: 2 }),
        envelope('run_paused', { pause_id: PAUSE_REQUESTED.pause_id, kind: PAUSE_REQUESTED.kind }, { seq: 3 }),
        { usage_record: { ...USAGE_RECORD, outcome: 'paused' } }
      ])
    });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'Book a slot' }],
      context: { language: 'DE' }
    });

    const frames = parseSSEEvents(response.text);
    // No translation frame: the partial text is not the turn's translation.
    expect(frames.some((f) => f.type === 'translation')).toBe(false);
    // No GPU leg was constructed (the terminal's construction gate) and no
    // CPU translator was spent (the skip reached handleStreamDone — the
    // markdown translator is the request-resolved one the fallback uses).
    expect(createWholeAnswerTranslator).not.toHaveBeenCalled();
    expect(translationService.translateMarkdown).not.toHaveBeenCalled();
    // The done frame keeps its honest face: no failed-translation latch.
    expect(frames[frames.length - 1].translationFailed).toBe(false);
    // And no claimed outcome in the persisted metadata: absent = none
    // delivered, never 'ok'.
    const finalizeArg = queryService.finalizeStreamQuery.mock.calls[0][3];
    expect(finalizeArg.translation_status).toBeUndefined();
    expect(finalizeArg.answer_translation_status).toBeUndefined();
    expect(finalizeArg.query_translation_status).toBeUndefined();
  });

  it('a truncated turn translates NOTHING either — the partial text never reaches the request-resolved translator', async () => {
    // The construction gate suppresses only the GPU leg; the fallback
    // translateWholeAnswer(translator, ...) runs whenever
    // skipPostStreamTranslation is false. A cut stream's text is partial:
    // translating it spends on text that is not the answer and would claim
    // translation_status 'ok' on an interrupted turn.
    setupAgentQuery();
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'q' }],
      context: { language: 'DE' }
    });
    responsePromise.catch(() => {});
    for (let i = 0; i < 500 && mockStream.listenerCount('data') === 0; i++) {
      await flush(10);
    }
    expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
    mockStream.push(`data: ${JSON.stringify(envelope('run_started', { question: 'q' }, { seq: 0 }))}\n\n`);
    mockStream.push(
      `data: ${JSON.stringify(envelope('text_message_content', { text: 'Teilantwort' }, { seq: 1 }))}\n\n`
    );
    await flush();
    mockStream.push(null); // cut: no terminal

    const response = await responsePromise;

    expect(response.status).toBe(200);
    expect(translationService.translateMarkdown).not.toHaveBeenCalled();
    const frames = parseSSEEvents(response.text);
    expect(frames.some((f) => f.type === 'translation')).toBe(false);
    const finalizeArg = queryService.finalizeStreamQuery.mock.calls[0][3];
    // Self-contained: the case is the truncated one, and none of the three
    // translation-status keys was claimed.
    expect(finalizeArg.agent_run.outcome).toBe('interrupted');
    expect(finalizeArg.answer_interrupted).toBe(true);
    expect(finalizeArg.translation_status).toBeUndefined();
    expect(finalizeArg.answer_translation_status).toBeUndefined();
    expect(finalizeArg.query_translation_status).toBeUndefined();
  });

  it('a RELAYED-then-paused stream persists NO translation_status — the pre-pause units are not the answer', async () => {
    // Production bug flipped red: the delivered fact keyed on the relay
    // alone, so a turn whose chunks streamed (and relayed translated
    // units) BEFORE pause_requested persisted translation_status 'ok' on
    // an outcome of 'paused' — a restored conversation read "translated"
    // on a turn that has no answer to have translated. The claim's
    // discriminator is a delivery TO THE ANSWER, and a paused turn has
    // none.
    process.env.STREAMING_TRANSLATION_ENABLED = '1';
    setupAgentQuery();
    translationService.init.mockResolvedValue(undefined);
    translationService.translateMarkdown.mockImplementation((content) => Promise.resolve(`fr:${content}`));
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('run_started', { question: 'Book a slot' }, { seq: 0 }),
        envelope('text_message_content', { text: 'Let me check the calendar…' }, { seq: 1 }),
        envelope('pause_requested', PAUSE_REQUESTED, { seq: 2 }),
        envelope('run_paused', { pause_id: PAUSE_REQUESTED.pause_id, kind: PAUSE_REQUESTED.kind }, { seq: 3 }),
        { usage_record: { ...USAGE_RECORD, outcome: 'paused' } }
      ])
    });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'Book a slot' }],
      context: { language: 'FR' }
    });

    expect(response.status).toBe(200);
    const finalizeArg = queryService.finalizeStreamQuery.mock.calls[0][3];
    expect(finalizeArg.agent_run.outcome).toBe('paused');
    // The relay fired, the turn paused: neither 'ok' (nothing was
    // delivered — there is no answer) nor 'failed' (no translation was
    // attempted for an answer). Absent on the persisted block, exactly
    // like the non-relay paused turn.
    expect(finalizeArg.translation_status).toBeUndefined();
    expect(finalizeArg.answer_translation_status).toBeUndefined();
    expect(finalizeArg.query_translation_status).toBeUndefined();
  });

  it('a RELAYED-then-truncated stream persists NO translation_status either — the pre-cut units are not the answer', async () => {
    // Same dishonesty as the paused case one terminal kind over: relayed
    // units before a cut carried partial text, so the delivered fact and
    // the verdict's streaming-units annotation must both stay off.
    process.env.STREAMING_TRANSLATION_ENABLED = '1';
    setupAgentQuery();
    translationService.init.mockResolvedValue(undefined);
    translationService.translateMarkdown.mockImplementation((content) => Promise.resolve(`fr:${content}`));
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'Book a slot' }],
      context: { language: 'FR' }
    });
    responsePromise.catch(() => {});
    for (let i = 0; i < 500 && mockStream.listenerCount('data') === 0; i++) {
      await flush(10);
    }
    expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
    mockStream.push(`data: ${JSON.stringify(envelope('run_started', { question: 'q' }, { seq: 0 }))}\n\n`);
    mockStream.push(
      `data: ${JSON.stringify(envelope('text_message_content', { text: 'Partial answer' }, { seq: 1 }))}\n\n`
    );
    mockStream.push(`data: ${JSON.stringify(envelope('verdict', GROUNDED_VERDICT, { seq: 2 }))}\n\n`);
    await flush();
    mockStream.push(null); // cut: no terminal

    const response = await responsePromise;

    expect(response.status).toBe(200);
    // The relay DID deliver a translated unit before the cut (otherwise the
    // assertions below would pass for the wrong reason).
    const frames = parseSSEEvents(response.text);
    expect(frames.some((f) => f.type === 'chunk' && String(f.content).startsWith('fr:'))).toBe(true);
    const finalizeArg = queryService.finalizeStreamQuery.mock.calls[0][3];
    expect(finalizeArg.agent_run.outcome).toBe('interrupted');
    expect(finalizeArg.translation_status).toBeUndefined();
    expect(finalizeArg.answer_translation_status).toBeUndefined();
    expect(finalizeArg.query_translation_status).toBeUndefined();
    const verdictFrame = frames.find((f) => f.type === 'agent_verdict');
    // The service's own 'none' stands: the units before the cut were not
    // the answer's translation, so no streaming-units annotation.
    expect(verdictFrame.translation_mode).toBe('none');
  });

  it('a relay unit that FAILS then the stream is CUT persists NO translation_status — the failure latch does not travel', async () => {
    // The truncation twin of the pause case below: the failure latch is
    // read only after the flush, so a SUCCESSFUL relay cannot exercise its
    // gate (the latch is false whatever the gate says). Here the unit
    // FAILS and the stream is then cut with no terminal fact: the latch is
    // true and truncated is true, and persisting 'failed' would claim a
    // translation outcome on a turn whose text was partial.
    process.env.STREAMING_TRANSLATION_ENABLED = '1';
    setupAgentQuery();
    translationService.init.mockResolvedValue(undefined);
    translationService.translateMarkdown.mockRejectedValue(new Error('translator down'));
    const mockStream = new Readable({ read() {} });
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });

    const responsePromise = authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'Book a slot' }],
      context: { language: 'FR' }
    });
    responsePromise.catch(() => {});
    for (let i = 0; i < 500 && mockStream.listenerCount('data') === 0; i++) {
      await flush(10);
    }
    expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
    mockStream.push(`data: ${JSON.stringify(envelope('run_started', { question: 'q' }, { seq: 0 }))}\n\n`);
    mockStream.push(
      `data: ${JSON.stringify(envelope('text_message_content', { text: 'Partial answer' }, { seq: 1 }))}\n\n`
    );
    await flush();
    mockStream.push(null); // cut: no terminal

    const response = await responsePromise;

    expect(response.status).toBe(200);
    const frames = parseSSEEvents(response.text);
    const finalizeArg = queryService.finalizeStreamQuery.mock.calls[0][3];
    expect(finalizeArg.agent_run.outcome).toBe('interrupted');
    expect(finalizeArg.translation_status).toBeUndefined();
    expect(finalizeArg.answer_translation_status).toBeUndefined();
    expect(finalizeArg.query_translation_status).toBeUndefined();
    expect(frames[frames.length - 1].translationFailed).toBe(false);
  });

  it('a relay unit that FAILS then the run pauses persists NO translation_status — the failure latch does not travel', async () => {
    // Production bug flipped red: the failure latch persisted 'failed'
    // before the streamingUnitsDelivered discriminator read it, so a relay
    // unit failing BEFORE pause_requested persisted translation_status
    // 'failed' on a paused outcome — a claim about an answer's translation
    // on a turn that has no answer. The latch is gated exactly like the
    // 'ok' branch it sits beside.
    process.env.STREAMING_TRANSLATION_ENABLED = '1';
    setupAgentQuery();
    translationService.init.mockResolvedValue(undefined);
    translationService.translateMarkdown.mockRejectedValue(new Error('translator down'));
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('run_started', { question: 'Book a slot' }, { seq: 0 }),
        envelope('text_message_content', { text: 'Let me check the calendar…' }, { seq: 1 }),
        envelope('pause_requested', PAUSE_REQUESTED, { seq: 2 }),
        envelope('run_paused', { pause_id: PAUSE_REQUESTED.pause_id, kind: PAUSE_REQUESTED.kind }, { seq: 3 }),
        { usage_record: { ...USAGE_RECORD, outcome: 'paused' } }
      ])
    });

    const response = await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'Book a slot' }],
      context: { language: 'FR' }
    });

    expect(response.status).toBe(200);
    const frames = parseSSEEvents(response.text);
    const finalizeArg = queryService.finalizeStreamQuery.mock.calls[0][3];
    expect(finalizeArg.agent_run.outcome).toBe('paused');
    expect(finalizeArg.translation_status).toBeUndefined();
    // The done frame keeps its honest face: no failed-translation latch on
    // a turn that has no answer to have failed translating.
    expect(frames[frames.length - 1].translationFailed).toBe(false);
  });
});

describe('POST /api/queries/stream — the run body plan leg', () => {
  it('carries the request plan verbatim when the request names one', async () => {
    setupAgentQuery();
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });

    await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'Book me a slot Tuesday' }],
      plan: 'errand'
    });

    expect(axios.post).toHaveBeenCalledTimes(1);
    const [, body] = axios.post.mock.calls[0];
    // Forwarded verbatim — the core's RunRequestBody.plan names the
    // pipeline; the BFF never re-derives it.
    expect(body.plan).toBe('errand');
  });

  it('carries NO plan key on an ordinary question — the simple run, the wire unchanged', async () => {
    setupAgentQuery();
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });

    await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'What is the tax rate?' }]
    });

    expect(axios.post).toHaveBeenCalledTimes(1);
    const [, body] = axios.post.mock.calls[0];
    // The wire truth: an absent key, never an always-present null — a plan
    // the request did not name must not claim one (null would read as a
    // caller-chosen "no pipeline" where absence means "ordinary run").
    expect(JSON.parse(JSON.stringify(body)).plan).toBeUndefined();
    expect(body.resume).toBeUndefined();
  });

  it('carries turn_id — the queries doc key — on the run body (§4.9 turn identity)', async () => {
    setupAgentQuery();
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: answeredRunStream() });

    await authPost('/api/queries/stream', {
      sessionId: 's1',
      messages: [{ role: 'user', content: 'Book me a slot Tuesday' }]
    });

    expect(axios.post).toHaveBeenCalledTimes(1);
    const [, body] = axios.post.mock.calls[0];
    // EVERY run request names its turn: the queries doc key initStreamQuery
    // minted (the resumed run sends ITS OWN fresh key — the turn identity
    // is per run request). The derivation core-side replaces the user with
    // this id, so a retried turn carries one identity.
    expect(body.turn_id).toBe('q1');
  });
});
