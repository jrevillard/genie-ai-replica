const { aql } = require('arangojs');
const { logger, dbService, isExpectedAbsence } = require('../../../shared-lib');
const { parsePositiveInt } = require('../../../shared-lib');
const { assertPort } = require('../../domain/port-check');
const { NotFoundError, ValidationError } = require('../../domain/errors');
const { pickUserText } = require('../../domain/chat/pick-user-text');
const { runAgentJsonTurn } = require('../../../services/agent-json-result');
const { clientFacingMetadata, RELAY_OUTCOMES } = require('../../../services/agent-run-contract');
const retrievalConfigClient = require('./retrieval-config-client');
const { PORT_MEMBERS: CONVERSATION_STORE_MEMBERS } = require('../../ports/conversation-store');
const { PORT_MEMBERS: QUERY_DISCOVERY_MEMBERS } = require('../../ports/query-discovery');
const { PORT_MEMBERS: QUERY_EDGES_MEMBERS } = require('../../ports/query-edges');
const { PORT_MEMBERS: QUERY_STORE_MEMBERS } = require('../../ports/query-store');
const { PORT_MEMBERS: SCOPE_CATALOG_MEMBERS } = require('../../ports/scope-catalog');
const { PORT_MEMBERS: USER_DIRECTORY_MEMBERS } = require('../../ports/user-directory');

// The wrapper service's surface (it is not the chat-history port itself: the
// connector contract lives in src/ports/chat-history.js).
const CHAT_HISTORY_SERVICE_METHODS = ['createConversationFromQuery', 'linkQueryToConversation', 'findMessagesForQuery'];

// The user-visible question stored in queries.text for the Query Inspector is
// picked by src/domain/chat/pick-user-text (its header states the contract).
//
// Returned values are always trimmed strings (never raw, never null).
// The index of the LAST user-role entry carrying non-empty text, scanning
// from the end — pickUserText's mechanism 2 and the turns assembler's
// exclusion rule are ONE scan: the run body's `question` and the `turns`
// must never disagree about which entry is the current question.
function lastUserIndex(messages) {
  if (!Array.isArray(messages)) return -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    const content = m && typeof m.content === 'string' ? m.content.trim() : '';
    if (m && m.role === 'user' && content) return i;
  }
  return -1;
}

// The prior conversation turns carried to the agent run request (the `turns`
// field of POST /v1/runs). Assembled from the records the BFF already
// persists — `queryData.messages`. Every dialogue message (role `user` |
// `assistant`, non-empty string content) qualifies EXCEPT the current
// question: the LAST user-role entry scanning from the end, exactly the one
// `pickUserText`'s mechanism 2 picks. The dual-prompt swap REPLACED that
// entry with a hidden persona prompt, so excluding it is exactly right there
// too (a hidden prompt must never ride as a visible turn).
//
// Caveat (pickUserText's mechanism 3): when `messages` carries NO user-role
// entry at all (a defensive fallback the deployed path never hits —
// queryData always carries the user question), nothing is excluded and the
// tail rides BOTH as the last turn and as the run body's `question`.
// Accepted, kept for symmetry with pickUserText's scan.
//
// Pre-trim only (keep the most recent, drop from the OLDEST end — the same
// rule the service's apply_turn_bounds applies): the SERVICE re-bounds
// authoritatively, this trim keeps the payload small. No other validation
// lives here — a value the service would reject is the service's 422, not
// a re-implementation of its rule.
//
// The exclusion ASSUMES the current question IS the last user-role entry
// (the deployed invariant: the query record is built with the question in
// `messages` before the run dispatches). A caller whose `userQuestion`
// names a text that is NOT in `messages` would have its newest PRIOR turn
// excluded instead — accepted: the only caller is this BFF, which always
// persists the question first.
function buildConversationTurns(messages, { maxMessages, maxChars }) {
  if (!Array.isArray(messages)) return [];
  const currentQuestionIndex = lastUserIndex(messages);
  const dialogue = [];
  for (let i = 0; i < messages.length; i++) {
    if (i === currentQuestionIndex) continue;
    const m = messages[i];
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    if (typeof m.content !== 'string' || !m.content.trim()) continue;
    dialogue.push({ role: m.role, content: m.content });
  }
  let bounded = dialogue;
  if (maxMessages > 0 && dialogue.length > maxMessages) {
    bounded = dialogue.slice(dialogue.length - maxMessages);
  } else if (maxMessages <= 0) {
    // the service returns () for a sub-1 message bound — the mirror here
    bounded = [];
  }
  // the SAME floor the service's apply_turn_bounds keeps: the most recent
  // turn survives a char drain — a single oversized turn must not erase the
  // whole history.
  let totalChars = bounded.reduce((sum, turn) => sum + turn.content.length, 0);
  while (bounded.length > 1 && totalChars > maxChars) {
    totalChars -= bounded[0].content.length;
    bounded = bounded.slice(1);
  }
  return bounded;
}

// The BFF-side bounds for the turns pre-trim — the SAME defaults the agent
// service ships (AGENT_TURNS_MAX_MESSAGES / AGENT_TURNS_MAX_CHARS; the
// defaults' documented home: docs/agentic-wire-contract.md §1 — change both
// sides together); the service's re-bound is authoritative, these only size
// the payload.
function turnsBounds() {
  return {
    // min: 1 mirrors the service-side contract (a read below 1 falls back to
    // the default): "0" must not drain the dialogue here while the service
    // would honour its own default.
    maxMessages: parsePositiveInt(process.env.AGENT_TURNS_MAX_MESSAGES, 8, { min: 1 }),
    maxChars: parsePositiveInt(process.env.AGENT_TURNS_MAX_CHARS, 12000, { min: 1 })
  };
}

// The one thing a run-body site needs: the turns pre-trimmed with the
// deployment's own bounds. ONE pairing of the assembler and the bounds —
// a call site cannot pair the assembler with the wrong bounds.
function agentRunTurns(messages) {
  return buildConversationTurns(messages, turnsBounds());
}

// The answered-ness rule BOTH persistence tails share (the streaming
// finalize and the JSON createQuery tail): a paused turn is not answered
// (the metadata's pause block is the truth — response '' + isAnswered true
// would read as an empty answered turn), and neither is an interrupted one
// (the marker says the text was partial — a truncated agent stream, a
// client disconnect — and analytics filtering on isAnswered must not count
// it as complete). ONE home so the two tails cannot drift.
function isAnsweredMetadata(metadata) {
  return !(metadata && metadata.agent_run && metadata.agent_run.pause) && !(metadata && metadata.answer_interrupted);
}

// The typed refusal an agent-pause endpoint answers with: the route's
// catch reads statusCode + code and renders the machine-readable body —
// the same typed-error contract the streaming entry maps.
function agentPauseError(statusCode, code, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

class QueryService {
  constructor() {
    this.dbService = dbService; // Store the service reference instead of the promise
    this.db = null;
    this.scopeCatalog = null;
    this.queryDiscovery = null;
    this.queryStore = null;
    this.userDirectory = null;
    this.queryEdges = null;
    this.conversationStore = null;
    this.analyticsService = null; // Will be set via dependency injection
    this.chatHistoryService = null; // Will be set via dependency injection
    this.initialized = false;
    logger.info('QueryService constructor called');
  }

  /**
   * Inject the arangodb store connectors (the composition root does this
   * before init). Each is shape-checked here, at the injection point.
   */
  setScopeCatalog(connector) {
    assertPort(connector, 'scope-catalog', SCOPE_CATALOG_MEMBERS);
    this.scopeCatalog = connector;
  }

  setQueryDiscovery(connector) {
    assertPort(connector, 'query-discovery', QUERY_DISCOVERY_MEMBERS);
    this.queryDiscovery = connector;
  }

  setQueryStore(connector) {
    assertPort(connector, 'query-store', QUERY_STORE_MEMBERS);
    this.queryStore = connector;
  }

  setUserDirectory(connector) {
    assertPort(connector, 'user-directory', USER_DIRECTORY_MEMBERS);
    this.userDirectory = connector;
  }

  setQueryEdges(connector) {
    assertPort(connector, 'query-edges', QUERY_EDGES_MEMBERS);
    this.queryEdges = connector;
  }

  setConversationStore(connector) {
    assertPort(connector, 'conversation-store', CONVERSATION_STORE_MEMBERS);
    this.conversationStore = connector;
  }

  /**
   * Normalize a request's context to the one contract both query paths
   * speak. A bare serviceLabels string is ONE label (never a sequence of
   * characters, never an EMPTY scope — dropping it would send the query
   * out with no filter at all); categoryLabel stays null when the request
   * declares no category (never 'General' — that label names no entity).
   */
  normalizeQueryContext(context) {
    const normalized = { ...(context || {}) };
    if (!Array.isArray(normalized.serviceLabels)) {
      // A bare string is ONE label — but a bare EMPTY string is NOTHING:
      // wrapping it into [''] would let the blank take the service branch
      // and eclipse the declared category downstream.
      normalized.serviceLabels =
        typeof normalized.serviceLabels === 'string' && normalized.serviceLabels !== ''
          ? [normalized.serviceLabels]
          : [];
    }
    if (normalized.categoryLabel === undefined) {
      normalized.categoryLabel = null;
    }
    // The upstream OPEA spelling of the category is a LIST. A bare string
    // is ONE label — the same rule serviceLabels follows. Dropping the
    // spelling instead of carrying it would answer from the whole corpus
    // while the caller believed it asked a category-scoped question.
    if (typeof normalized.categoryLabels === 'string') {
      if (normalized.categoryLabels !== '') {
        normalized.categoryLabels = [normalized.categoryLabels];
      } else {
        delete normalized.categoryLabels;
      }
    }
    return normalized;
  }

  /**
   * Resolve the wire's EN labels to the entities they name, for the query
   * record's links (analytics). The EN translation is the SSOT; the
   * document's cached `nameEN` is the FALLBACK for entities imported
   * outside the write path (no translation row at all). The WIRE itself
   * is untouched: the retriever filters on what the client sent.
   */
  async resolveScopeIds(context = {}) {
    // The category and the service resolutions are INDEPENDENT - the one
    // never feeds the other - so they run in PARALLEL instead of paying
    // both Arango round-trip latencies back to back. The caller narrows the
    // context to what it needs: a field it omits is never looked up.
    const fromCatalogCategory = async () => {
      if (!context.categoryLabel) return null;
      try {
        return await this.scopeCatalog.resolveCategoryId(context.categoryLabel);
      } catch (error) {
        logger.error(`Error resolving categoryId: ${error.message}`);
        return null;
      }
    };
    const fromCatalogServices = async () => {
      if (!context.serviceLabels?.length) return [];
      try {
        return await this.scopeCatalog.resolveServiceIds(context.serviceLabels);
      } catch (error) {
        logger.error(`Error resolving serviceIds: ${error.message}`);
        return [];
      }
    };
    const [categoryId, serviceIds] = await Promise.all([fromCatalogCategory(), fromCatalogServices()]);
    return { categoryId, serviceIds };
  }

  /**
   * The shared scope policy of both send paths: resolve ONLY what the
   * request does not already carry — a lookup whose result would be
   * thrown away is Arango queries per send for nothing — and take both
   * ids out of ONE resolveScopeIds call (two calls meant up to four
   * queries per send).
   */
  async resolveMissingScopeIds(queryData) {
    let categoryId = queryData.categoryId || null;
    let serviceIds = queryData.serviceId ? [queryData.serviceId] : [];
    const needCategory = !categoryId && Boolean(queryData.context?.categoryLabel);
    const needServices = queryData.context?.serviceLabels?.length > 0 && serviceIds.length === 0;
    if (needCategory || needServices) {
      // Only what is needed is named: the resolver looks up nothing else.
      const resolved = await this.resolveScopeIds({
        categoryLabel: needCategory ? queryData.context?.categoryLabel : null,
        serviceLabels: needServices ? queryData.context?.serviceLabels : undefined
      });
      if (needCategory) {
        categoryId = resolved.categoryId;
        if (!categoryId) {
          logger.warn(`Category not found for label: ${queryData.context.categoryLabel}`);
        } else {
          logger.info(`Resolved categoryLabel "${queryData.context.categoryLabel}" to categoryId: ${categoryId}`);
        }
      }
      if (needServices) {
        serviceIds = resolved.serviceIds;
        if (serviceIds.length === 0) {
          logger.warn(`No services found for labels: ${queryData.context.serviceLabels.join(', ')}`);
        } else {
          logger.info(`Resolved serviceLabels to serviceIds: ${serviceIds.join(', ')}`);
        }
      }
    }
    return { categoryId, serviceIds };
  }

  /**
   * Initialize the QueryService
   * @returns {Promise<void>}
   */
  async init() {
    if (this.initialized) {
      logger.debug('QueryService already initialized, skipping');
      return;
    }
    try {
      this.db = await this.dbService.getConnection('default');

      // The store connectors are injected by the composition root (setStores).
      const missing = [
        'scopeCatalog',
        'queryDiscovery',
        'queryStore',
        'userDirectory',
        'queryEdges',
        'conversationStore'
      ].filter((key) => !this[key]);
      if (missing.length > 0) {
        throw new Error(`QueryService: connectors were not injected: ${missing.join(', ')}`);
      }

      // The sticky lookup's compound index (#2434) is created by the
      // migrate tier (scripts/provision/ddl/backend.js), never here: a
      // boot-time ensure needs DDL rights the least-privilege serving
      // credential does not hold (#2457) - ArangoDB refuses index creation
      // with error 11. The DDL and the 002 migration entry carry the same
      // five keys, pinned equal by the suite (ensureIndex-by-name silently
      // keeps a mismatched definition if the surfaces drift).
      this.initialized = true;
      logger.info('QueryService initialized successfully');
    } catch (error) {
      logger.error(`Error initializing QueryService: ${error.message}`, { stack: error.stack });
      throw error;
    }
  }

  /**
   * Set the analytics service
   * @param {Object} analyticsService - Analytics service instance
   */
  setAnalyticsService(analyticsService) {
    this.analyticsService = analyticsService;
    logger.info('QueryService.analytics_service_set');
  }

  /**
   * Set the chat history service
   * @param {Object} chatHistoryService - Chat history service instance
   */
  setChatHistoryService(chatHistoryService) {
    // The injected connector must satisfy the chat-history port. Synchronous
    // on purpose: the caller in index.js does not await, so a throw here is a
    // startup error, not an unhandled rejection.
    // The wrapper service, not the connector: its port is the arangodb
    // chat-history adapter checked in ChatHistoryService itself.
    assertPort(chatHistoryService, 'chat-history-service', CHAT_HISTORY_SERVICE_METHODS);
    this.chatHistoryService = chatHistoryService;
    logger.info('QueryService.chat_history_service_set');
  }

  /**
   * Initialize a streaming query — validate and save to DB.
   * Returns early without calling the agent service (the caller runs the turn).
   * @param {Object} queryData - Query data from the request
   * @param {Object} authHeaders - Auth headers to forward to the agent service
   * @param {Object} [opts] - `{ resumedFrom }`: the origin `queries` doc key of a
   *   resumed segment (ADR-017 D16) — passed by the decision endpoint only,
   *   never read from the request body.
   * @returns {Promise<Object>} { queryId, authHeaders, queryData }
   */
  async initStreamQuery(queryData, authHeaders, { resumedFrom } = {}) {
    logger.info('QueryService.init_stream_query_start');

    // Validation (reuse same logic as createQuery)
    const missingFields = [];
    if (!queryData.userId) missingFields.push('userId');
    if (!queryData.sessionId) missingFields.push('sessionId');

    if (!Array.isArray(queryData.messages) || queryData.messages.length === 0) {
      if (queryData.text) {
        queryData.messages = [{ role: 'user', content: queryData.text }];
      } else {
        missingFields.push('messages');
      }
    }

    queryData.context = this.normalizeQueryContext(queryData.context);

    if (missingFields.length > 0) {
      // A TYPED caller error: the request is invalid, and it names what
      // the caller must fix. The route renders it with its own status —
      // an invalid request is never an upstream failure, and its message
      // is the caller's to read.
      throw new ValidationError(`Missing required query data. Fields: ${missingFields.join(', ')}`);
    }

    const queryText = pickUserText(queryData.messages, queryData.userQuestion, logger);
    if (!queryText) {
      logger.warn('QueryService.init_stream_no_extractable_text', {
        sessionId: queryData.sessionId,
        messagesLen: Array.isArray(queryData.messages) ? queryData.messages.length : 0,
        hasUserQuestion: queryData.userQuestion != null
      });
    }

    // Resolve the wire's EN labels to the entities they name (the
    // query record's links). The wire itself is untouched. The shared
    // policy of both send paths lives in resolveMissingScopeIds: only
    // what the request does not already carry is looked up — a request
    // that carries its own categoryId still gets its service links.
    const { categoryId, serviceIds } = await this.resolveMissingScopeIds(queryData);

    const backendMode = process.env.CONTEXT_OPTION || 'conversation-with-context-labels';

    const basicQueryDoc = {
      userId: queryData.userId,
      sessionId: queryData.sessionId,
      timestamp: queryData.timestamp || new Date().toISOString(),
      isAnswered: false,
      categoryId,
      serviceId: serviceIds.length > 0 ? serviceIds : null,
      responseTime: 0,
      contextOption: backendMode,
      messages: queryData.messages,
      context: queryData.context,
      text: queryText
    };
    // The plan leg: a run that names a pipeline carries it beside the
    // question, so the decision endpoint can replay it into the resume body
    // of a paused turn. Absent on ordinary questions — the key is not
    // written, the doc stays the simple-run shape.
    if (queryData.plan !== undefined) {
      basicQueryDoc.plan = queryData.plan;
    }
    // The resume link (ADR-017 D16): the resumed segment is its own turn and
    // its own doc, so the doc names the paused turn it continues. Additive —
    // an ordinary question writes no key. Taken from the SERVER-side `opts`,
    // never the request body (initStreamQuery is also the ordinary send
    // path: a body-supplied origin would forge the link).
    if (resumedFrom) {
      basicQueryDoc.resumed_from = resumedFrom;
    }

    const query = await this.queryStore.saveQuery(basicQueryDoc);
    const queryId = query._key;
    logger.info('QueryService.stream_query_created', { queryId });

    return { queryId, authHeaders, queryData };
  }

  /**
   * Resolve the fan-out posture: the
   * deployment's retrieval mode, the server's `engaged` flag, and (when
   * engaged) the caller's authorized OKF graph set plus the session's sticky
   * set. ONE home for the resolution, consumed by the agent `CallerContext`
   * assembly — one resolution per request, no double upstream calls.
   *
   * The okf-server is the source of truth: the `engaged` flag is the
   * AUTHORITATIVE engagement gate (mode ∈ {okf_only, hybrid} AND ≥1 serving
   * graph for this caller, computed server-side) and is never re-computed
   * here.
   *
   * Errors propagate: the caller decides the fail-closed direction (a 401
   * always propagates — the request itself is invalid).
   *
   * @param {Object} authHeaders - {authorization: 'Bearer ...'} of the caller.
   * @param {Object} opts - { queryId, correlationId, queryData }. The first
   *   two are the frame's fields for correlation; `queryData` is the
   *   caller's validated request object, and it is the ONE home the sticky
   *   binding reads `sessionId`/`userId` from — a per-field signature let a
   *   caller thread one without the other and silently null-bind the lookup
   *   (#2082, #2874, #2974). A caller that owns the correlation id passes it
   *   in; absent, one is generated here.
   * @returns {Promise<Object>} The posture:
   *   `{ available, mode, engaged, warnings, postureUnknown,
   *      postureFromLastKnownGood, authorizedGraphs, authz, stickyGraphs,
   *      legacyGraph, correlationId }`. `available` is
   *   false only when no bearer was presented (the authz endpoints are
   *   unreachable for such a caller) — the resolved fields then carry the
   *   legacy default. `postureFromLastKnownGood` says the mode comes from
   *   the client's last-known-good copy (the deployment's own mode, read at
   *   its last successful upstream read) rather than from a local default.
   */
  async resolveFanoutPosture(authHeaders, { queryId, correlationId = null, queryData = {} } = {}) {
    // The legacy graph the GRAPH-injection rule uses — one computation for
    // both returns of this resolution.
    const legacyGraph = process.env.ARANGO_GRAPH_NAME || 'GRAPH';
    // The sticky binding's two halves, read from the ONE validated object
    // both entry points hold: a caller cannot thread one without the other,
    // so the half-binding miss class (#2082, #2874) has no way back in.
    const sessionId = queryData?.sessionId || null;
    const userId = queryData?.userId || null;
    const bearer = authHeaders?.authorization;
    if (!bearer) {
      return {
        available: false,
        mode: 'legacy',
        engaged: false,
        warnings: [],
        postureUnknown: false,
        postureFromLastKnownGood: false,
        authorizedGraphs: [],
        authz: null,
        stickyGraphs: [],
        legacyGraph,
        correlationId
      };
    }
    // A caller-owned correlation id (the carrier generates one before the
    // resolution) or a fresh one — from here on it is THE correlation id of
    // this resolution.
    correlationId = correlationId || crypto.randomUUID();
    const config = await retrievalConfigClient.getRetrievalConfig(bearer, { correlationId, queryId });
    const mode = config?.config?.mode || 'legacy';
    // The SERVER's engaged flag is the gate — read, never re-derived.
    const engaged = config?.engaged === true;
    const warnings = Array.isArray(config?.warnings) ? config.warnings : [];
    // The single discriminant for "this answer was composed locally because
    // the deployment's posture could not be read" — read once, used by the
    // warning below and by the okf_only branch's genuine-zero-serving gate.
    const postureUnknown = retrievalConfigClient.isPostureUnknown(config);
    // The client's own last-known-good copy: the mode the deployment
    // published at its last successful upstream read, trusted until the
    // client's horizon passes. It is the ONE unreadable posture that still
    // carries the deployment's real mode — the local default (no copy
    // survived) carries the client's own legacy mode instead.
    const postureFromLastKnownGood = retrievalConfigClient.isLastKnownGood(config);
    logger.info('QueryService.fanout_config_resolved', {
      queryId,
      correlationId,
      mode,
      engaged,
      source: config?.source,
      serving_graph_count: config?.serving_graph_count,
      serving_graphs: Array.isArray(config?.serving_graphs) ? config.serving_graphs.length : 0,
      warnings: warnings.length
    });
    if (postureUnknown) {
      // ONE emission site for the whole "the deployment's posture could not
      // be read" fact: an unreachable upstream or a garbled body —
      // whatever mode the local fallback carries. The warning code is the
      // same; `source` and `mode` in the payload say which fallback is
      // being served and why, so a dashboard cannot read the outage as
      // "the deployment serves zero graphs" or "the deployment runs
      // legacy/hybrid", and can tell a transport outage from a broken
      // upstream payload. The by-design defaults (OKF parked, a caller
      // without okf scopes) never reach this: their legacy answer IS the
      // correct posture.
      logger.warn('QueryService.fanout_warning', {
        queryId,
        correlationId,
        fanout: { warning: 'posture_unknown', mode, engaged },
        source: config?.source,
        synthesis_reason: config?.synthesis_reason
      });
    }

    // Per-call authz — only when the server engaged the fan-out.
    // The sticky lookup (below) needs engaged+sessionId+userId and
    // is INDEPENDENT of the authz call, so both start together: one fewer
    // sequential ArangoDB round-trip per engaged chat query (review
    // 2026-10-29). The userId is part of the gate because the lookup BINDS
    // it: a session-only binding can never match a persisted query document
    // (`q.userId == null`), so it would pay the indexed read for a set that
    // is silently empty (#2973, the #2874 shape).
    let stickyGraphs = [];
    const stickyBinding = engaged && sessionId && userId;
    const stickyPromise = stickyBinding
      ? this._loadStickyGraphs(sessionId, userId, queryId).catch((stickyErr) => {
          // Sticky is an optimization — a lookup problem must never break the query.
          logger.warn('QueryService.sticky_load_failed', { queryId, correlationId, error: stickyErr?.message });
          return [];
        })
      : null;
    if (engaged && sessionId && !stickyBinding) {
      // The lookup binds the userId, so an incomplete binding is skipped
      // instead of run against a set it can never match. Named, so an
      // operator debugging a lost sticky set can tell a skip from an empty
      // result (#2973).
      logger.debug('QueryService.sticky_skipped_incomplete_binding', { queryId, correlationId });
    }

    let authorizedGraphs = [];
    let authz = null;
    if (engaged) {
      authz = await retrievalConfigClient.getAuthorizedGraphs(bearer, { correlationId, queryId });
      authorizedGraphs = Array.isArray(authz?.graph_names)
        ? authz.graph_names.filter((g) => typeof g === 'string' && g.trim())
        : [];
    }

    // Sticky conversation-continuity set: the routed graphs that
    // produced previous answers in THIS conversation. Authorization still
    // wins: the sticky set is intersected with the authorized graphs and the
    // legacy graph is never sticky.
    if (stickyPromise) {
      stickyGraphs = await stickyPromise;
    }

    return {
      available: true,
      mode,
      engaged,
      warnings,
      postureUnknown,
      postureFromLastKnownGood,
      authorizedGraphs,
      authz,
      stickyGraphs,
      legacyGraph,
      correlationId
    };
  }

  /**
   * The graph set the AGENT may search — the search SCOPE.
   *
   * An EMPTY set means the request names NO corpus, and the agent refuses
   * it: an empty request is an empty intersection, and an empty intersection
   * is a refusal (ADR agentic-017 D9/D15 — an unreadable scope is never a
   * wider one). The okf_only posture's not-engaged state is that refusal, by
   * design: with no serving repo there is no corpus to name.
   *
   * The rule, by mode (the deployment's own scope rule — the legacy corpus
   * is in scope unless the mode excludes it):
   *   - legacy (or unknown) mode → the legacy graph: the legacy corpus IS
   *     the corpus of that deployment;
   *   - hybrid → the legacy graph, plus the OKF graphs when the fan-out is
   *     engaged;
   *   - okf_only → the OKF graphs only, NEVER the legacy graph — and nothing
   *     at all while the fan-out is not engaged (that mode excludes the
   *     legacy corpus by definition).
   *
   * A posture that could NOT be read names no graph either — unless it
   * carries the deployment's last-known-good mode (the guard below) — and a
   * posture the caller could not be resolved for names none.
   *
   * @param {Object|null} posture - A resolveFanoutPosture result, or null.
   * @returns {string[]}
   */
  _agentGraphSet(posture) {
    // A posture that could NOT be read names NO graph (ADR agentic-017 D15:
    // the fail-open is deleted). The request then names no corpus, and the
    // agent refuses it — an empty intersection is an empty scope (ADR
    // agentic-017 D9), so a scope that could not be read is never the
    // legacy corpus, and never any corpus at all.
    if (!posture) {
      return [];
    }
    // An UNAVAILABLE posture names no graph: the caller presented no
    // bearer, so the per-caller scope could not be resolved for it, and
    // the posture carries the legacy default instead of a read scope. The
    // request is refused, never answered from a corpus nobody named (ADR
    // agentic-017 D9/D15).
    if (posture.available === false) {
      return [];
    }
    // A posture that could NOT be READ names no graph either — UNLESS it
    // carries the deployment's own last-known-good mode: that copy WAS read
    // (at the last successful upstream read) and stays trusted until the
    // client's horizon passes, so its mode is the deployment's, not the
    // client's local default. The local default (the upstream unreachable
    // with no copy to fall back on) carries the CLIENT's legacy mode:
    // reading it as a posture answers a run from a corpus the deployment
    // may not even serve — the fail-open ADR agentic-017 D15 deletes
    // (#2544).
    //
    // The polarity is fail-closed: only an EXPLICIT `postureUnknown:
    // false` says the posture was read. A posture that does not say so
    // (a producer that forgot the flag, a refactor that dropped it) names
    // no graph — a scope that could not be read is never a wider one.
    if (posture.postureUnknown !== false && posture.postureFromLastKnownGood !== true) {
      return [];
    }
    const legacyGraph = posture.legacyGraph || process.env.ARANGO_GRAPH_NAME || 'GRAPH';
    const engaged = posture.engaged === true;
    const mode = posture.mode;
    const authorized = Array.isArray(posture.authorizedGraphs) ? posture.authorizedGraphs : [];
    if (mode === 'okf_only') {
      return engaged ? [...new Set(authorized)] : [];
    }
    if (mode === 'hybrid') {
      return [...new Set(engaged ? [legacyGraph, ...authorized] : [legacyGraph])];
    }
    return [legacyGraph];
  }

  /**
   * The agent scope REQUEST the run body carries: what the caller asks
   * the agent to search, and the ceiling the agent's own derived scope is
   * narrowed by (ADR agentic-017 D9, ADR agentic-018 T12).
   *
   * Built from the SHARED posture resolution (no second upstream read).
   * The agent derives the caller's own scope at its ingress and
   * intersects it with this request; the request never grants anything.
   *   - `requested_graph_names` — the graphs the request names
   *     (`_agentGraphSet`);
   *   - `requested_repos` — the authz-resolver's repo↔graph rows, kept only
   *     when the row's graph is IN the requested set (the mapping may never
   *     widen the scope it resolves into) and each repo id appears once;
   *   - `requested_labels` — the request's own narrowing (serviceLabels);
   *     context-only, it cannot widen a search.
   *
   * A null/unavailable posture (no bearer, or a resolver failure) yields
   * NO graph and NO repository: the request names NO corpus, and the agent
   * refuses it — an empty request is an empty intersection (ADR agentic-017
   * D9), never a silent fallback to a corpus nobody named. The legacy
   * corpus is NOT a fallback (ADR agentic-017 D15 — the fail-open is
   * deleted): a scope that could not be read is never the wider scope.
   *
   * @param {Object} queryData - The request (context.serviceLabels).
   * @param {Object|null} posture - A resolveFanoutPosture result, or null.
   * @returns {Object} `{ requested_graph_names, requested_repos,
   *   requested_labels }` — a REQUEST, not an authorization, and no identity
   *   (#2502): the agent derives the caller's identity from the validated
   *   bearer, and a body carrying a user_id would be refused as an unknown
   *   field.
   */
  buildAgentCallerContext(queryData, posture) {
    const graphSet = this._agentGraphSet(posture);
    const graphSetMembers = new Set(graphSet);
    const seenRepoIds = new Set();
    const requestedRepos = [];
    const repos = Array.isArray(posture?.authz?.repos) ? posture.authz.repos : [];
    for (const repo of repos) {
      const repoId = repo?.repo_id;
      const graphName = repo?.graph_name;
      if (typeof repoId !== 'string' || !repoId || seenRepoIds.has(repoId)) continue;
      if (typeof graphName !== 'string' || !graphSetMembers.has(graphName)) continue;
      seenRepoIds.add(repoId);
      requestedRepos.push({ repo_id: repoId, graph_name: graphName });
    }
    const labels = Array.isArray(queryData?.context?.serviceLabels) ? queryData.context.serviceLabels : [];
    const requestedLabels = [...new Set(labels.filter((label) => typeof label === 'string' && label.trim()))];
    return {
      requested_graph_names: graphSet,
      requested_repos: requestedRepos,
      requested_labels: requestedLabels
    };
  }

  /**
   * Load the sticky (conversation-continuity) graph set for a
   * session: the routed graphs persisted on the most recent query of this
   * session that carries one. Single indexed-enough lookup; empty when the
   * conversation has no prior OKF answer (first query → fresh routing only).
   * @param {string} sessionId - The conversation/session id
   * @param {string} queryId - Correlation for logs
   * @returns {Promise<string[]>} Sticky graph names (possibly empty)
   */
  async _loadStickyGraphs(sessionId, userId, queryId) {
    // The connector owns the "most recent PERSISTED set, empty included" rule
    // (see the query-edges port): loading "most recent NON-empty" glued a
    // session to a graph that had stopped serving. The userId filter stays in
    // the query: a session id alone must not read another user's routing.
    const sticky = await this.queryEdges.findStickyGraphs(sessionId, userId);
    logger.info('QueryService.sticky_loaded', { queryId, sessionId, sticky_count: sticky.length });
    return sticky;
  }

  /**
   * Finalize a streaming query — update DB with response and metadata.
   * @param {string} queryId - The query ID
   * @param {string} responseText - The full accumulated response text
   * @param {number} responseTime - Response time in milliseconds
   * @param {Object} metadata - Metadata object (source_documents, confidence_score)
   */
  async finalizeStreamQuery(queryId, responseText, responseTime, metadata) {
    logger.info('QueryService.finalize_stream_query_start', { queryId });

    const updateData = {
      response: responseText,
      responseTime,
      // A paused turn is not an answered one, and neither is an interrupted
      // one (see isAnsweredMetadata).
      isAnswered: isAnsweredMetadata(metadata),
      metadata
    };
    const updatedQuery = await this.queryStore.updateQuery(queryId, updateData);

    // Record analytics
    if (this.analyticsService) {
      try {
        await this.analyticsService.recordQuery(updatedQuery);
      } catch (error) {
        logger.error('QueryService.stream_analytics_failed', { queryId, error: error.message });
      }
    }

    logger.info('QueryService.finalize_stream_query_complete', { queryId, responseTime });
  }

  /**
   * Persist the run-start attribution block into the `queries`
   * doc AT START (the run-start handshake): `metadata.agent_run =
   * {run_id, execution_versions, started_at}`. The doc was minted by
   * initStreamQuery/createQuery before the agent leg ran, so a cancelled,
   * timed-out or crashed run keeps its versions the same way a completed
   * one does. Best-effort by contract: callers fire-and-forget with a
   * catch — an attribution write failure must never break the answer path.
   *
   * @param {string} queryId - The `queries` doc key the entry minted.
   * @param {Object} runStart - The captured run-start block
   *   (`captureRunStart` in agent-run-contract.js: `{run_id,
   *   execution_versions, started_at}`, minted ONCE at the consumer so the
   *   start write and the finalize write carry the same bytes). An older
   *   agent service that sends no record still yields run_id + started_at.
   * @returns {Promise<void>}
   */
  async persistAgentRunStart(queryId, runStart) {
    logger.info('QueryService.agent_run_start_persist', { queryId });
    const block = runStart && typeof runStart === 'object' ? runStart : {};
    const patch = { run_id: block.run_id ?? null, started_at: block.started_at || new Date().toISOString() };
    if (
      block.execution_versions &&
      typeof block.execution_versions === 'object' &&
      !Array.isArray(block.execution_versions)
    ) {
      patch.execution_versions = block.execution_versions;
    }
    await this._mergeQueryMetadata(queryId, patch);
  }

  /**
   * Persist a RELAY fact: `metadata.relay_outcome` + `relay_finished_at`,
   * at the METADATA ROOT, beside the agent_run block (ADR-017 D5, #2409).
   *
   * The relay facts are the BFF's OWN authorship — the disconnect, cancel
   * and deadline classifications the stream surface made while relaying a
   * run (`timed_out | cancelled | interrupted`). The agent_run block is
   * the verbatim read model of the seam events, and the BFF never authors
   * into it: the run's outcome has ONE author (the agent, in its own
   * store record), so a write carrying an agent outcome is the authorship
   * violation D5 closes and is refused by name here.
   *
   * @param {string} queryId - The `queries` doc key.
   * @param {string} relayOutcome - The relay vocabulary (timed_out |
   *   cancelled | interrupted).
   * @returns {Promise<void>}
   */
  async persistRelayOutcome(queryId, relayOutcome) {
    if (!RELAY_OUTCOMES.has(relayOutcome)) {
      throw new Error(
        `${relayOutcome} is not a relay outcome (timed_out | cancelled | interrupted): ` +
          'the run outcome has one author - the agent - and the BFF never writes it into the read model'
      );
    }
    logger.info('QueryService.relay_outcome_persist', { queryId, relayOutcome });
    await this._mergeQueryMetadata(
      queryId,
      { relay_outcome: relayOutcome, relay_finished_at: new Date().toISOString() },
      null
    );
  }

  /**
   * The read-merge-write home BOTH attribution writes share: the doc may
   * already carry other metadata, and the block itself may already carry
   * the start write — a patch replaces only the keys it names, never the
   * siblings. The merge runs SERVER-SIDE (one AQL UPDATE over the doc's
   * current state): a fire-and-forget patch whose network round-trip
   * stalls past the success finalize must not write back a stale
   * pre-finalize metadata over the assembled answer (the client-side
   * read-merge-write had exactly that window).
   * @param {string} queryId - The `queries` doc key.
   * @param {Object} patch - The keys to merge.
   * @param {string|null} at - The metadata subtree: 'agent_run' (the
   *   verbatim block) or null (the metadata ROOT — the relay facts' home,
   *   ADR-017 D5).
   * @returns {Promise<void>}
   */
  async _mergeQueryMetadata(queryId, patch, at = 'agent_run') {
    if (at === null) {
      await this.db.query(aql`
        FOR doc IN queries
          FILTER doc._key == ${queryId}
          UPDATE doc WITH {
            metadata: MERGE(doc.metadata || {}, ${patch})
          } IN queries
      `);
      return;
    }
    await this.db.query(aql`
      FOR doc IN queries
        FILTER doc._key == ${queryId}
        UPDATE doc WITH {
          metadata: MERGE(doc.metadata || {}, { agent_run: MERGE(doc.metadata.agent_run || {}, ${patch}) })
        } IN queries
    `);
  }

  /**
   * Resolve the agent pause a decision endpoint addresses: read the turn's
   * doc, verify the caller owns it, and return the pause block plus the
   * facts the resumed run needs (the session, the original question, the
   * stored plan).
   *
   * The refusals, in the endpoint's order:
   * - a missing doc and a doc owned by someone else share ONE answer
   *   (404 QUERY_NOT_FOUND) — a mismatched userId must be indistinguishable
   *   from a missing queryId, existence is never revealed;
   * - a turn that carries no pause block, or a pauseId that names no pause
   *   on it, share ONE answer too (404 PAUSE_NOT_FOUND) — pause ids cannot
   *   be enumerated either.
   *
   * @param {string} queryId - The `queries` doc key the caller addresses.
   * @param {string} userId - The authenticated caller (the doc's userId).
   * @param {string} pauseId - The pause the caller names in the path.
   * @returns {Promise<Object>} `{sessionId, question, plan, messages, context, pause}` —
   *   `pause` is the persisted DISPLAY block (`agentPauseBlock`'s shape —
   *   the decision surface; the continuation itself lives in the agent's
   *   own store now, keyed by `pause_id`, and the route's resume body
   *   names only the id, ADR-017 D3); `context` is the request's narrowing
   *   (basicQueryDoc.context), replayed into the resumed run body so the
   *   scope the turn was narrowed by survives the pause; `plan` is
   *   undefined on a simple run; `messages`
   *   is the ORIGINAL request's dialogue (basicQueryDoc.messages — the
   *   prior turns plus the current question, what the run body's `turns`
   *   pre-trim reads) or null when the doc predates the persisted
   *   messages.
   */
  async resolveAgentPause(queryId, userId, pauseId) {
    // The ownership-filtered read: the comparison runs INSIDE the database,
    // so a foreign query and a missing one both arrive as null and share
    // ONE answer (#2423) — the read does the same work for both, so the
    // 404 does not tell them apart. A transport-class failure (an ArangoDB
    // outage) propagates unchanged (the route's error mapping answers
    // 5xx), never disguised as a query that does not exist.
    let doc;
    try {
      doc = await this.getOwnedQuery(queryId, userId);
    } catch (error) {
      // The store's absent read is the domain 404: a missing doc and a
      // foreign one share ONE answer, so it becomes the pause endpoint's
      // own QUERY_NOT_FOUND. Any other failure is an outage and propagates.
      if (!(error instanceof NotFoundError)) throw error;
      doc = null;
    }
    if (!doc) {
      logger.warn('QueryService.agent_pause_not_owned', { queryId });
      throw agentPauseError(404, 'QUERY_NOT_FOUND', 'query not found');
    }
    const pause = doc?.metadata?.agent_run?.pause;
    if (!pause || typeof pause !== 'object' || pause.pause_id !== pauseId) {
      logger.warn('QueryService.agent_pause_not_found', { queryId });
      throw agentPauseError(404, 'PAUSE_NOT_FOUND', 'no pending agent pause under that id on this query');
    }
    return {
      sessionId: doc.sessionId,
      question: doc.text,
      plan: doc.plan,
      // The original request's dialogue, persisted at start (basicQueryDoc
      // .messages): the resume body replays it so the resumed segment keeps
      // the bounded prior dialogue. null on a doc that predates the
      // persisted messages — the route falls back to the question alone.
      messages: Array.isArray(doc.messages) && doc.messages.length > 0 ? doc.messages : null,
      // The original request's narrowing (basicQueryDoc.context), replayed
      // into the resume body the same way: the resumed run's CallerContext
      // derives `requested_labels` from it, so the scope the turn was
      // narrowed by survives the pause. null keeps the route's {} fallback.
      context: doc.context && typeof doc.context === 'object' && !Array.isArray(doc.context) ? doc.context : null,
      pause
    };
  }

  /**
   * Create a new query
   * @param {Object} queryData - Query data
   * @param {Object|null} headers - `{authorization}` for the posture
   *   resolution.
   * @param {Object} [options] - The translation input `{targetLanguage}` —
   *   the route resolves it (the same resolution that refuses an unsupported
   *   language); the whole-answer translation itself runs through the agentic
   *   translation leg inside the turn.
   * @returns {Promise<Object>} The created query
   */
  async createQuery(queryData, headers = null, options = {}) {
    const startTime = Date.now();
    try {
      logger.info('QueryService.create_query_start');
      // The request is NEVER logged: its messages are the user's chat content
      // and the log store keeps them for the whole retention period. The
      // validation lines below name fields, never values.

      const backendMode = process.env.CONTEXT_OPTION || 'conversation-with-context-labels';
      logger.info(`[DEBUG] Backend is configured in "${backendMode}" mode.`);

      logger.info('[DEBUG] Starting validation of incoming data...');
      const missingFields = [];

      if (!queryData.userId) {
        logger.warn('[DEBUG] Validation FAILED: userId is missing.');
        missingFields.push('userId');
      } else {
        logger.info('[DEBUG] Validation PASSED: userId is present.');
      }

      if (!queryData.sessionId) {
        logger.warn('[DEBUG] Validation FAILED: sessionId is missing.');
        missingFields.push('sessionId');
      } else {
        logger.info('[DEBUG] Validation PASSED: sessionId is present.');
      }

      // --- FIX: START messages VALIDATION ---
      if (!Array.isArray(queryData.messages) || queryData.messages.length === 0) {
        // Fallback: Check for the legacy 'text' field
        if (queryData.text) {
          logger.warn('[DEBUG] Validation: messages array is missing. Synthesizing from legacy "text" field.');
          // Create the messages array from the text field
          queryData.messages = [{ role: 'user', content: queryData.text }];
          logger.info(`[DEBUG] Validation PASSED: messages array synthesized with 1 item.`);
        } else {
          // Only fail if BOTH messages and text are missing
          logger.warn(
            '[DEBUG] Validation FAILED: messages array is missing or empty and no legacy "text" field found.'
          );
          missingFields.push('messages');
        }
      } else {
        logger.info(`[DEBUG] Validation PASSED: messages array is present with ${queryData.messages.length} items.`);
      }
      // --- FIX: END messages VALIDATION ---

      // --- FIX: START context VALIDATION ---
      // The SAME normalization the stream path applies: the two paths are
      // one contract, written once.
      queryData.context = this.normalizeQueryContext(queryData.context);
      // --- FIX: END context VALIDATION ---

      if (missingFields.length > 0) {
        const errorMsg = `Missing required query data from frontend. Fields: ${missingFields.join(', ')}`;
        // An expected caller outcome, not a fault: the admin error-rate tile
        // counts ERROR lines. The same event is a warn on the other entry.
        logger.warn('QueryService.missing_required_data', { missingFields: missingFields.join(', ') });
        // A TYPED caller error: the request is invalid and the message names
        // what to fix. The route renders it with its own 400, never the 500
        // "unexpected server fault" class.
        throw new ValidationError(errorMsg);
      }
      logger.info('[DEBUG] All validations passed successfully.');

      // Derive text from the last message for backward compatibility and analytics
      const queryText = pickUserText(queryData.messages, queryData.userQuestion, logger);
      if (!queryText) {
        logger.warn('No extractable text from messages; analytics may be affected.');
      }

      // Resolve the wire's EN labels to the entities they name — the
      // shared policy of both send paths (see resolveMissingScopeIds):
      // only what the request does not already carry, both ids out of
      // ONE call.
      const { categoryId, serviceIds } = await this.resolveMissingScopeIds(queryData);

      const basicQueryDoc = {
        userId: queryData.userId,
        sessionId: queryData.sessionId,
        timestamp: queryData.timestamp || new Date().toISOString(),
        isAnswered: false, // Will be updated after response
        categoryId: categoryId,
        serviceId: serviceIds.length > 0 ? serviceIds : null, // Store as array or null
        responseTime: 0, // Will be updated after response
        contextOption: backendMode,
        messages: queryData.messages,
        context: queryData.context,
        text: queryText
      };
      // The plan leg: a run that names a pipeline carries it beside the
      // question, exactly like initStreamQuery — the decision endpoint
      // replays the stored plan into the resume body of a paused turn,
      // whatever entry triggered it. Absent on ordinary questions — the
      // key is not written, the doc stays the simple-run shape.
      if (queryData.plan !== undefined) {
        basicQueryDoc.plan = queryData.plan;
      }

      // Field names only: the doc carries the user's messages and text.
      logger.debug('QueryService.saving_query_document', { fields: Object.keys(basicQueryDoc) });
      const query = await this.queryStore.saveQuery(basicQueryDoc);
      const queryId = query._key;
      logger.info('QueryService.query_created', { queryId });

      const turnStartTime = Date.now();
      logger.info('QueryService.create_query_agentic_branch', { queryId });
      const turn = await runAgentJsonTurn({
        queryService: this,
        queryData,
        queryId,
        headers,
        targetLanguage: options.targetLanguage,
        // The turn starts AFTER the doc mint — the anchor the persisted
        // responseTime reads from.
        turnStartTime
      });
      const agentResponse = turn.response;
      const agentMetadata = turn.metadata;
      const agentResponseTime = turn.responseTime;
      const jsonTranslationFailed = turn.translationFailed === true;
      const jsonPausedPayload = turn.paused ? turn.pause : null;

      const updateData = {
        response: agentResponse,
        responseTime: agentResponseTime,
        // The finalize's rule (the stream lane's twin): a paused turn is not
        // an answered one, and neither is an interrupted one (see
        // isAnsweredMetadata).
        isAnswered: isAnsweredMetadata(agentMetadata),
        metadata: agentMetadata
      };
      const persistedQuery = await this.queryStore.updateQuery(queryId, updateData);

      // Record the query in analytics
      if (this.analyticsService) {
        await this.analyticsService.recordQuery(persistedQuery ?? (await this.queryStore.findQuery(queryId)));
      }

      const totalDuration = Date.now() - startTime;
      logger.info('QueryService.create_query_complete', {
        queryId,
        mode: backendMode,
        responseTime: agentResponseTime,
        totalDuration
      });

      const result = {
        queryId,
        response: agentResponse,
        // The body's metadata is the CLIENT projection: the persisted doc
        // took the display block above (the continuation itself and its
        // single-use fact live in the agent's own store now, keyed by
        // pause_id — ADR-017 D3); a metadata without a pause rides back as
        // the same reference.
        metadata: clientFacingMetadata(agentMetadata),
        responseTime: agentResponseTime
      };
      if (jsonTranslationFailed) {
        // Additive only: present when the whole-answer translation failed.
        result.translationFailed = true;
      }
      if (jsonPausedPayload) {
        // Additive only, the translationFailed sibling: the paused render
        // keys ride beside the answer shape, and the response is empty (a
        // paused turn is not an answer). The producer's return carries the
        // FULL block (the one persisted copy's twin); the display-safe
        // projection is applied HERE, at the egress. ONE projection, ONE
        // policy: the pause carrier reads the metadata's already-projected
        // copy (clientFacingMetadata above strips it), so both carriers can
        // never disagree. The signed `continuation` and the `decided`
        // single-use fact never reach a client byte (AD-12).
        // A normalized-away payload (agentPauseBlock nulls non-objects)
        // leaves the projection undefined: the block is withheld rather
        // than rendered as a paused turn with nothing to act on.
        result.paused = true;
        const displayPause = result.metadata?.agent_run?.pause;
        if (displayPause !== undefined) {
          result.pause = displayPause;
        }
      }
      return result;
    } catch (error) {
      const totalDuration = Date.now() - startTime;
      logger.error('QueryService.create_query_failed', {
        error: error.message,
        stack: error.stack,
        durationMs: totalDuration
      });
      throw error;
    }
  }

  /**
   * Add feedback to a query
   * @param {String} queryId - Query ID
   * @param {Object} feedback - Feedback data
   * @returns {Promise<Object>} The updated query
   */
  async addFeedback(queryId, feedback) {
    const startTime = Date.now();
    try {
      logger.info('QueryService.add_feedback_start', { queryId });

      // Ensure feedback has required fields
      if (feedback.rating === undefined) {
        logger.warn('QueryService.feedback_rating_required', { queryId });
        throw new ValidationError('Feedback rating is required');
      }

      // Prepare feedback object
      const userFeedback = {
        rating: feedback.rating,
        comment: feedback.comment || '',
        providedAt: new Date().toISOString()
      };

      // Update the query with feedback
      const updatedQuery = await this.queryStore.updateQuery(queryId, { userFeedback });

      // Update analytics if service is set
      if (this.analyticsService) {
        try {
          await this.analyticsService.recordFeedback(queryId, userFeedback);
          logger.info('QueryService.analytics_feedback_updated', { queryId });
        } catch (error) {
          logger.error('QueryService.update_analytics_feedback_failed', {
            queryId,
            error: error.message
          });
          // Continue even if analytics update fails
        }
      }

      logger.info('QueryService.feedback_added', {
        queryId,
        durationMs: Date.now() - startTime
      });
      return updatedQuery;
    } catch (error) {
      logger.error('QueryService.add_feedback_failed', {
        queryId,
        error: error.message,
        stack: error.stack,
        durationMs: Date.now() - startTime
      });

      // The write re-fetches the doc the route's ownership gate already read:
      // if it vanished in between (concurrent purge/cleanup) the driver
      // answers an expected absence. That is the missing query, not a server
      // fault, so it shares markQueryAsAnswered's typed 404 instead of a
      // bare 500. The predicate is the canonical shared one: every miss
      // shape the driver produces is classified in one place.
      if (isExpectedAbsence(error)) {
        throw new NotFoundError('Query not found');
      }

      throw error;
    }
  }

  /**
   * The caller's OWN `queries` doc, or null.
   *
   * ONE ownership-filtered read: the comparison runs INSIDE the database, so
   * a foreign doc and a missing one arrive as the SAME empty answer — and
   * the work behind the two 404 paths is the same. The resolve-then-compare
   * shape (#2423) fetched the whole document before the ownership
   * comparison: the answers were byte-identical, the work was not, and the
   * difference was observable in the response time.
   *
   * @param {String} queryId - The `queries` doc key the caller addresses.
   * @param {String} userId - The authenticated caller (`req.user.iss_sub`).
   * @returns {Promise<Object|null>} The caller's own doc, or null when the
   *   doc does not exist or belongs to somebody else.
   */
  async getOwnedQuery(queryId, userId) {
    const startTime = Date.now();
    try {
      logger.info('QueryService.get_owned_query_start', { queryId });
      // Ownership is filtered IN THE STORE (#2423): a fetch-then-compare
      // would make a foreign key distinguishable from a missing one by
      // response time. A foreign doc and a missing one share ONE answer.
      const query = await this.queryStore.findOwnedQuery(queryId, userId);
      logger.info('QueryService.owned_query_retrieved', {
        queryId,
        found: Boolean(query),
        durationMs: Date.now() - startTime
      });
      return query || null;
    } catch (error) {
      // A transport-class failure (an ArangoDB outage) propagates
      // unchanged, never disguised as a query that does not exist — an
      // outage is not a not-found.
      logger.error('QueryService.get_owned_query_failed', {
        queryId,
        error: error.message,
        stack: error.stack,
        durationMs: Date.now() - startTime
      });
      throw error;
    }
  }

  /**
   * Update the response time for a query
   * @param {String} queryId - Query ID
   * @param {Number} responseTime - Response time in milliseconds
   * @returns {Promise<Object>} The updated query
   */
  async updateQueryResponseTime(queryId, responseTime) {
    const startTime = Date.now();
    try {
      logger.info('QueryService.update_query_response_time_start', { queryId, responseTime });

      // Validate responseTime
      if (typeof responseTime !== 'number' || responseTime < 0) {
        logger.warn('QueryService.invalid_response_time', { queryId, responseTime });
        throw new Error('Invalid response time');
      }

      // Update the query with response time
      const updatedQuery = await this.queryStore.updateQuery(queryId, {
        responseTime,
        updatedAt: new Date().toISOString()
      });

      logger.info('QueryService.query_response_time_updated', {
        queryId,
        durationMs: Date.now() - startTime
      });
      return updatedQuery;
    } catch (error) {
      logger.error('QueryService.update_query_response_time_failed', {
        queryId,
        error: error.message,
        stack: error.stack,
        durationMs: Date.now() - startTime
      });

      // The write re-fetches the doc the route's ownership gate already read:
      // if it vanished in between (concurrent purge/cleanup) the driver
      // answers an expected absence. That is the missing query, not a server
      // fault, so it shares markQueryAsAnswered's typed 404 instead of a
      // bare 500. The predicate is the canonical shared one: every miss
      // shape the driver produces is classified in one place.
      if (isExpectedAbsence(error)) {
        throw new NotFoundError('Query not found');
      }

      throw error;
    }
  }

  /**
   * Set query category and service
   * @param {String} queryId - Query ID
   * @param {String} categoryId - Category ID
   * @param {String} serviceId - Service ID (optional)
   * @returns {Promise<Object>} The updated query
   */
  async setQueryCategory(queryId, categoryId, serviceId = null) {
    const startTime = Date.now();
    try {
      logger.info('QueryService.set_query_category_start', { queryId, categoryId, serviceId });

      // Update the query with category and service
      const updateData = { categoryId };
      if (serviceId) {
        updateData.serviceId = serviceId;
      }

      const updatedQuery = await this.queryStore.updateQuery(queryId, updateData);

      // Update or create edge between query and category
      try {
        const { created } = await this.queryEdges.upsertCategoryEdge(queryId, categoryId);
        logger.debug(
          created ? 'QueryService.creating_query_category_edge' : 'QueryService.updating_query_category_edge',
          {
            queryId
          }
        );
      } catch (error) {
        logger.error('QueryService.update_query_category_edge_failed', {
          queryId,
          error: error.message
        });
        // Continue even if edge update fails
      }

      logger.info('QueryService.category_set', {
        queryId,
        durationMs: Date.now() - startTime
      });
      return updatedQuery;
    } catch (error) {
      logger.error('QueryService.set_query_category_failed', {
        queryId,
        error: error.message,
        stack: error.stack,
        durationMs: Date.now() - startTime
      });
      throw error;
    }
  }

  /**
   * Search for queries based on criteria
   * @param {Object} criteria - Search criteria
   * @param {Number} limit - Maximum number of results (default: 20)
   * @param {Number} offset - Offset for pagination (default: 0)
   * @returns {Promise<Object>} Search results
   */
  async searchQueries(criteria, limit = 20, offset = 0) {
    const startTime = Date.now();
    try {
      logger.info('QueryService.search_queries_start', { criteria, limit, offset });

      const { queries, totalCount } = await this.queryStore.searchQueries(criteria, { limit, offset });

      logger.info('QueryService.search_queries_completed', {
        resultCount: queries.length,
        totalCount,
        durationMs: Date.now() - startTime
      });
      return {
        queries,
        pagination: {
          total: totalCount,
          limit,
          offset,
          pages: Math.ceil(totalCount / limit),
          currentPage: Math.floor(offset / limit) + 1
        }
      };
    } catch (error) {
      logger.error('QueryService.search_queries_failed', {
        criteria,
        error: error.message,
        stack: error.stack,
        durationMs: Date.now() - startTime
      });
      throw error;
    }
  }

  /**
   * Delete a query
   * @param {String} queryId - Query ID
   * @returns {Promise<Object>} Deletion result
   */
  async deleteQuery(queryId) {
    const startTime = Date.now();
    try {
      logger.info('QueryService.delete_query_start', { queryId });

      // The document removal runs first: it is the authority on existence
      // (a missing or foreign id is the typed 404), so a bad id aborts before
      // any edge is touched.
      const result = await this.queryStore.removeQuery(queryId);

      // Delete edges connected to the query
      try {
        await this.queryEdges.removeQueryEdges(queryId);
        logger.info('QueryService.edges_deleted', { queryId });
      } catch (error) {
        logger.error('QueryService.delete_edges_failed', {
          queryId,
          error: error.message
        });
        // Continue even if edge deletion fails
      }

      logger.info('QueryService.query_deleted', {
        queryId,
        durationMs: Date.now() - startTime
      });
      return result;
    } catch (error) {
      logger.error('QueryService.delete_query_failed', {
        queryId,
        error: error.message,
        stack: error.stack,
        durationMs: Date.now() - startTime
      });
      throw error;
    }
  }

  /**
   * Get similar queries
   * @param {String} queryText - Query text to find similar queries
   * @param {Number} limit - Maximum number of similar queries to return
   * @returns {Promise<Array>} Similar queries
   */
  async getSimilarQueries(queryText, limit = 5) {
    const startTime = Date.now();
    try {
      logger.info('QueryService.get_similar_queries_start', { queryText });

      const lowerQueryText = queryText.toLowerCase();
      const stopWords = ['the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for', 'with', 'by'];
      const words = lowerQueryText.split(/\s+/).filter((word) => word.length > 2 && !stopWords.includes(word));

      if (words.length === 0) {
        logger.info('QueryService.no_significant_words', { queryText });
        return [];
      }

      const similarQueries = await this.queryDiscovery.findSimilarQueries(words, limit);
      logger.info('QueryService.similar_queries_found', {
        count: similarQueries.length,
        durationMs: Date.now() - startTime
      });
      return similarQueries;
    } catch (error) {
      logger.error('QueryService.get_similar_queries_failed', {
        queryText,
        error: error.message,
        stack: error.stack,
        durationMs: Date.now() - startTime
      });
      return [];
    }
  }

  /**
   * Save a query with its criteria for future recall
   * @param {Object} queryData - Query data with criteria
   * @returns {Promise<Object>} The saved query
   */
  async saveQueryWithCriteria(queryData) {
    const startTime = Date.now();
    try {
      logger.info('QueryService.save_query_with_criteria_start', { dataLength: JSON.stringify(queryData).length });

      if (!queryData.userId || !queryData.text) {
        logger.warn('QueryService.missing_required_data', { queryData });
        throw new Error('Missing required query data');
      }

      const basicQueryDoc = {
        userId: queryData.userId,
        text: queryData.text,
        timestamp: queryData.timestamp || new Date().toISOString()
      };

      if (queryData.categoryId) basicQueryDoc.categoryId = queryData.categoryId;
      if (queryData.serviceId) basicQueryDoc.serviceId = queryData.serviceId;

      basicQueryDoc.metadata = {
        criteria: queryData.criteria || '',
        tags: Array.isArray(queryData.tags) ? queryData.tags : [],
        isSaved: true,
        name: queryData.name || `Query ${new Date().toISOString()}`,
        description: queryData.description || ''
      };

      // Field names only: the doc carries the user's messages and text.
      logger.debug('QueryService.saving_query_with_criteria', { fields: Object.keys(basicQueryDoc) });
      const query = await this.queryStore.saveQuery(basicQueryDoc);
      logger.info('QueryService.query_saved', {
        queryId: query._key,
        durationMs: Date.now() - startTime
      });

      return query;
    } catch (error) {
      logger.error('QueryService.save_query_with_criteria_failed', {
        error: error.message,
        stack: error.stack,
        durationMs: Date.now() - startTime
      });
      throw error;
    }
  }

  /**
   * Get saved queries for a user
   * @param {String} userId - User ID
   * @param {Number} limit - Maximum number of queries to return
   * @param {Number} offset - Offset for pagination
   * @returns {Promise<Object>} Saved queries with pagination
   */
  async getSavedQueries(userId, limit = 20, offset = 0) {
    const startTime = Date.now();
    try {
      logger.info('QueryService.get_saved_queries_start', { userId });

      const { queries, totalCount } = await this.queryDiscovery.findSavedQueries(userId, { limit, offset });

      logger.info('QueryService.saved_queries_retrieved', {
        userId,
        count: queries.length,
        totalCount,
        durationMs: Date.now() - startTime
      });
      return {
        queries,
        pagination: {
          total: totalCount,
          limit,
          offset,
          pages: Math.ceil(totalCount / limit),
          currentPage: Math.floor(offset / limit) + 1
        }
      };
    } catch (error) {
      logger.error('QueryService.get_saved_queries_failed', {
        userId,
        error: error.message,
        stack: error.stack,
        durationMs: Date.now() - startTime
      });
      throw error;
    }
  }

  /**
   * Get query recommendations based on user history
   * @param {String} userId - User ID
   * @param {Number} limit - Maximum number of recommendations
   * @returns {Promise<Array>} Recommended queries
   */
  async getQueryRecommendations(userId, limit = 5) {
    const startTime = Date.now();
    try {
      logger.info('QueryService.get_query_recommendations_start', { userId });

      const recentQueries = await this.queryDiscovery.findRecentQueries(userId, 10);

      if (recentQueries.length === 0) {
        logger.info('QueryService.no_recent_queries', { userId });
        const popularQueries = await this.getPopularQueries(limit);
        return popularQueries.map((q) => q.text);
      }

      const categories = recentQueries.filter((q) => q.categoryId).map((q) => q.categoryId);

      const services = recentQueries.filter((q) => q.serviceId).map((q) => q.serviceId);

      if (categories.length === 0 && services.length === 0) {
        logger.info('QueryService.no_categories_or_services', { userId });
        const popularQueries = await this.getPopularQueries(limit);
        return popularQueries.map((q) => q.text);
      }

      const recommendations = await this.queryDiscovery.findRecommendedTexts({
        userId,
        categories,
        services,
        limit
      });

      if (recommendations.length < limit) {
        logger.info('QueryService.insufficient_recommendations', {
          count: recommendations.length,
          limit
        });
        const popularQueries = await this.getPopularQueries(limit - recommendations.length);
        return [...recommendations, ...popularQueries.map((q) => q.text)];
      }

      logger.info('QueryService.query_recommendations_found', {
        userId,
        count: recommendations.length,
        durationMs: Date.now() - startTime
      });
      return recommendations;
    } catch (error) {
      logger.error('QueryService.get_query_recommendations_failed', {
        userId,
        error: error.message,
        stack: error.stack,
        durationMs: Date.now() - startTime
      });
      return await this.getPopularQueries(limit).then((queries) => queries.map((q) => q.text));
    }
  }

  /**
   * Get popular queries
   * @param {Number} limit - Maximum number of queries to return
   * @returns {Promise<Array>} Popular queries
   */
  async getPopularQueries(limit = 5) {
    const startTime = Date.now();
    try {
      logger.info('QueryService.get_popular_queries_start');
      const popularQueries = await this.queryDiscovery.findPopularQueries(limit);
      logger.info('QueryService.popular_queries_found', {
        count: popularQueries.length,
        durationMs: Date.now() - startTime
      });
      return popularQueries;
    } catch (error) {
      logger.error('QueryService.get_popular_queries_failed', {
        error: error.message,
        stack: error.stack,
        durationMs: Date.now() - startTime
      });
      return [];
    }
  }

  /**
   * Create a conversation from a query
   * @param {String} queryId - Query ID
   * @param {Object} options - Additional options
   * @param {String} userId - Caller identity (`req.user.iss_sub`), forwarded so
   *   ChatHistoryService's ownership gate decides on the CALLER, never on the
   *   record's own userId (a foreign query then shares the missing one's 404)
   * @returns {Promise<Object>} Created conversation data
   */
  async createConversationFromQuery(queryId, options = {}, userId) {
    const startTime = Date.now();
    try {
      logger.info('QueryService.create_conversation_from_query_start', { queryId });

      if (!this.chatHistoryService) {
        logger.error('QueryService.chat_history_service_not_set');
        throw new Error('Chat history service is not set');
      }

      if (!userId) {
        // Loud refusal instead of the silent owner-vs-undefined 404 the
        // downstream gate would produce for a two-arg caller. Checked after
        // the wiring fault so an unwired service is still diagnosed as one.
        throw new Error('caller userId is required');
      }

      // The ownership-filtered read: a foreign query and a missing one both
      // arrive as null and share ONE 404 (#2423) — the read does the same
      // work for both, so the 404 does not tell them apart.
      const query = await this.getOwnedQuery(queryId, userId);

      if (!query) {
        logger.warn('QueryService.query_not_found', { queryId });
        throw new NotFoundError('Query not found');
      }

      const conversation = await this.chatHistoryService.createConversationFromQuery(queryId, userId, {
        title: options.title || query.text,
        responseText: options.responseText,
        tags: options.tags || [],
        userKey: options.userKey
      });

      logger.info('QueryService.conversation_created', {
        queryId,
        conversationId: conversation.conversation._key,
        durationMs: Date.now() - startTime
      });
      return conversation;
    } catch (error) {
      logger.error('QueryService.create_conversation_from_query_failed', {
        queryId,
        error: error.message,
        stack: error.stack,
        durationMs: Date.now() - startTime
      });
      throw error;
    }
  }

  /**
   * Get conversations for a query
   * @param {String} queryId - Query ID
   * @returns {Promise<Array>} Conversations associated with the query
   */
  async getConversationsForQuery(queryId, userId) {
    const startTime = Date.now();
    try {
      logger.info('QueryService.get_conversations_for_query_start', { queryId });

      if (!this.chatHistoryService) {
        logger.error('QueryService.chat_history_service_not_set');
        throw new Error('Chat history service is not set');
      }

      const relatedMessages = await this.chatHistoryService.findMessagesForQuery(queryId, userId);

      // Ownership gate: a foreign query and a missing one share ONE typed 404
      // (the #2401/#2416 idiom) — a 403 for the foreign one would confirm the
      // id exists and belongs to someone else.
      if (relatedMessages == null || relatedMessages.forbidden) {
        throw new NotFoundError('Query not found');
      }

      const conversationMap = new Map();
      for (const item of relatedMessages) {
        if (item.conversation && !conversationMap.has(item.conversation._key)) {
          conversationMap.set(item.conversation._key, {
            conversation: item.conversation,
            messages: []
          });
        }

        if (item.message) {
          const conversation = conversationMap.get(item.conversation._key);
          if (conversation) {
            conversation.messages.push(item.message);
          }
        }
      }

      const conversations = Array.from(conversationMap.values());
      logger.info('QueryService.conversations_found', {
        queryId,
        count: conversations.length,
        durationMs: Date.now() - startTime
      });
      return conversations;
    } catch (error) {
      logger.error('QueryService.get_conversations_for_query_failed', {
        queryId,
        error: error.message,
        stack: error.stack,
        durationMs: Date.now() - startTime
      });
      throw error;
    }
  }

  /**
   * Mark a query as answered
   * @param {String} queryId - Query ID
   * @param {Number} responseTime - Response time in milliseconds
   * @returns {Promise<Object>} Updated query
   */
  async markQueryAsAnswered(queryId, responseTime) {
    const startTime = Date.now();
    try {
      if (!queryId || queryId === 'undefined') {
        logger.warn('QueryService.mark_query_as_answered_invalid_id', { queryId });
        throw new Error('Invalid query ID provided');
      }

      logger.info('QueryService.mark_query_as_answered_start', { queryId, responseTime });

      const updateData = {
        isAnswered: true,
        responseTime,
        updatedAt: new Date().toISOString()
      };

      const updatedQuery = await this.queryStore.updateQuery(queryId, updateData);

      logger.info('QueryService.query_marked_as_answered', {
        queryId,
        responseTime,
        durationMs: Date.now() - startTime
      });

      // The updated document: the route decides what of it it publishes.
      return updatedQuery;
    } catch (error) {
      logger.error('QueryService.mark_query_as_answered_failed', {
        queryId,
        error: error.message,
        stack: error.stack,
        durationMs: Date.now() - startTime
      });

      // A missing query arrives already graded as the domain 404 by the
      // query-store connector; every other error keeps its own shape.
      throw error;
    }
  }

  /**
   * Link query to an existing conversation message
   * @param {String} queryId - Query ID
   * @param {String} messageId - Message ID
   * @param {Object} options - Additional options
   * @param {String} userKey - Caller's ArangoDB user key (`req.user._key`): the message's conversation must be the caller's own
   * @returns {Promise<Object>} Link details
   */
  async linkQueryToMessage(queryId, messageId, options = {}, userKey) {
    const startTime = Date.now();
    try {
      logger.info('QueryService.link_query_to_message_start', { queryId, messageId });

      if (!this.chatHistoryService) {
        logger.error('QueryService.chat_history_service_not_set');
        throw new Error('Chat history service is not set');
      }
      if (!this.conversationStore) {
        logger.error('QueryService.conversation_store_not_set');
        throw new Error('Conversation store is not set');
      }

      // The message half of the ownership gate: the addressed message is
      // reachable only through a conversation the caller owns. Ownership of
      // a conversation is the userConversations edge (the conversation
      // document carries no userId) — the same record getConversationOwnerId
      // and deleteConversation read. A foreign message shares the missing
      // one's 404 (existence never revealed) — without it, linking would
      // surface the victim's message through findMessagesForQuery and let
      // the link write into their conversation.
      const message = await this.conversationStore.findMessageConversation(messageId);

      if (!message) {
        logger.warn('QueryService.message_not_found', { messageId });
        throw new NotFoundError('Message not found');
      }

      // Normalize like chat-history-service does: addMessage persists the
      // caller's conversationId verbatim, so a full 'conversations/<key>'
      // value may be stored.
      const convKey = String(message.conversationId).includes('/')
        ? String(message.conversationId).split('/').pop()
        : String(message.conversationId);
      // OWNER-only (#2441): a shared viewer/editor edge is access, not
      // ownership - linking writes a query edge into the conversation, so a
      // mere participant must not reach it. The read is the connector's,
      // owner-role-filtered in AQL.
      const owned = await this.conversationStore.hasConversationOwnership(convKey, userKey);

      if (!owned) {
        // A foreign message shares the missing one's 404 — existence is
        // never revealed.
        logger.warn('QueryService.message_not_found', { messageId });
        throw new NotFoundError('Message not found');
      }

      // Pass the RAW stored conversationId: linkQueryToConversation re-reads
      // the message and compares against the stored value, so a full
      // 'conversations/<key>' id must not arrive normalized (convKey above is
      // only for the ownership edge).
      // The defaults belong to the callee (linkQueryToConversation): it
      // guards a confidence of 0 as legal, which a BFF-side `|| 1.0` would
      // have coerced away.
      const link = await this.chatHistoryService.linkQueryToConversation(
        queryId,
        message.conversationId,
        messageId,
        options
      );

      logger.info('QueryService.query_linked_to_message', {
        queryId,
        messageId,
        conversationId: message.conversationId,
        durationMs: Date.now() - startTime
      });
      return link;
    } catch (error) {
      logger.error('QueryService.link_query_to_message_failed', {
        queryId,
        messageId,
        error: error.message,
        stack: error.stack,
        durationMs: Date.now() - startTime
      });
      throw error;
    }
  }

  async getQueriesForInspector(options = {}) {
    const startTime = Date.now();
    try {
      const limit = parsePositiveInt(options.limit, 50, { min: 1, max: 100 });
      const offset = parsePositiveInt(options.offset, 0, { min: 0 });

      logger.info('QueryService.get_queries_for_inspector_start', { options });

      // The option parsing stays here; the AQL and the read-model projection
      // belong to the query-store connector.
      // The options are parsed here (an unparsable one filters nothing); the
      // AQL over the criteria is the query-store port's.
      const criteria = {};
      if (options.userId) criteria.userId = options.userId;
      if (options.startDate) {
        const startDate = new Date(options.startDate);
        if (!isNaN(startDate.getTime())) criteria.startDate = startDate.toISOString();
      }
      if (options.endDate) {
        const endDate = new Date(options.endDate);
        if (!isNaN(endDate.getTime())) criteria.endDate = endDate.toISOString();
      }
      if (options.minConfidence !== undefined && options.minConfidence !== '') {
        const minConf = parseFloat(options.minConfidence);
        if (!isNaN(minConf)) criteria.minConfidence = minConf;
      }
      if (options.maxConfidence !== undefined && options.maxConfidence !== '') {
        const maxConf = parseFloat(options.maxConfidence);
        if (!isNaN(maxConf)) criteria.maxConfidence = maxConf;
      }
      if (options.searchText) criteria.searchText = options.searchText;

      // The AQL over the criteria and the read-model projection belong to the
      // query-store connector (it filters answered rows and carries the same
      // filter on the count).
      const { queries: rawQueries, totalCount } = await this.queryStore.findInspectorQueries(criteria, {
        limit,
        offset
      });
      // The client-facing strip on every listed row: the pause block's
      // server-side pair never leaves the server (the same projection every
      // other `queries` carrier applies). Rows whose metadata has no pause
      // ride through unchanged (clientFacingMetadata returns the reference).
      const queries = rawQueries.map((q) => {
        const metadata = clientFacingMetadata(q.metadata);
        return metadata === q.metadata ? q : { ...q, metadata };
      });

      logger.info('QueryService.get_queries_for_inspector_complete', {
        resultCount: queries.length,
        totalCount,
        durationMs: Date.now() - startTime
      });

      return {
        success: true,
        data: {
          queries,
          pagination: {
            total: totalCount,
            limit,
            offset,
            pages: Math.ceil(totalCount / limit),
            currentPage: Math.floor(offset / limit) + 1
          }
        }
      };
    } catch (error) {
      logger.error('QueryService.get_queries_for_inspector_failed', {
        error: error.message,
        stack: error.stack,
        durationMs: Date.now() - startTime
      });
      throw error;
    }
  }

  async getQueryInspectorDetails(queryId) {
    const startTime = Date.now();
    try {
      logger.info('QueryService.get_query_inspector_details_start', { queryId });

      const queryDoc = await this.queryStore.findQuery(queryId);

      let userName = null;
      if (queryDoc.userId) {
        try {
          const user = await this.userDirectory.findUserIdentity(queryDoc.userId);
          if (user) {
            userName = user.fullName || user.email;
          }
        } catch (e) {
          logger.warn('QueryService.user_lookup_failed', { userId: queryDoc.userId, error: e.message });
        }
      }

      logger.info('QueryService.get_query_inspector_details_complete', {
        queryId,
        durationMs: Date.now() - startTime
      });

      return {
        success: true,
        data: {
          ...queryDoc,
          // The client-facing strip: the pause block's server-side pair (the
          // signed continuation and the decided single-use fact) never leaves
          // the server, even to an admin session (ADR-015 D3) — the inspector
          // stays functional, it just carries the display-safe projection.
          metadata: clientFacingMetadata(queryDoc.metadata),
          userName
        }
      };
    } catch (error) {
      logger.error('QueryService.get_query_inspector_details_failed', {
        queryId,
        error: error.message,
        stack: error.stack,
        durationMs: Date.now() - startTime
      });
      throw error;
    }
  }
}

// Singleton instance
const instance = new QueryService();
module.exports = instance;
// Attached for unit-test access. Pure helper, no instance state — safe to expose
// on the singleton object; do not refactor into a class method without also
// updating the unit tests (query-service.test.js: pickUserText suite).
module.exports.pickUserText = pickUserText;
// Attached for unit-test access (query-service.test.js: the
// buildConversationTurns / turnsBounds / agentRunTurns suites). Pure
// helpers, no instance state — the run bodies (agent-frame-writer.js,
// agent-json-result.js) call agentRunTurns through the injected service;
// buildConversationTurns and turnsBounds stay exported as the wrapper's
// two halves.
module.exports.buildConversationTurns = buildConversationTurns;
module.exports.turnsBounds = turnsBounds;
module.exports.agentRunTurns = agentRunTurns;
