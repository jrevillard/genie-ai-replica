const express = require('express');
const router = express.Router();
const axios = require('axios');
const http = require('http');
const https = require('https');
const { trace } = require('@opentelemetry/api');
const { keycloakAuthMiddleware } = require('../middleware/keycloak-auth-middleware');
const { logger, spanAttrs, tracingBaggage } = require('../../../../shared-lib');
const translationService = require('../../chat/translation-service');
<<<<<<< HEAD
const { createStreamUnitRelay } = require('../../../../services/translation/stream-unit-relay');
const { languageForLog } = require('../../../domain/translation/language-log');
const { isUnsupportedLanguage, unsupportedLanguageBody } = require('../../../domain/translation/unsupported-language');
const { translateWholeAnswer } = require('../../../../services/translation/whole-answer');
const { isAgentPathEnabled } = require('../../../../services/agent-routing');
const { proxyAgentRun } = require('../../../../services/agent-frame-writer');
const { AgentJsonTurnError } = require('../../../../services/agent-json-result');
const {
  emptyStreamMetadata,
  clientFacingMetadata,
  SEAM_NO_ANSWER_MESSAGE,
  LEGACY_SPOKE_CUT_MESSAGE
} = require('../../../../services/agent-run-contract');
const {
  normalizeRequestedLanguage,
  wantsTranslation,
  streamingTranslationEnabled
} = require('../../../domain/translation/language-request');
const { writeSSEFrame } = require('../../../../services/sse-frame');
const { parsePositiveInt } = require('../../../../shared-lib');
const { NotFoundError, isClientError } = require('../../../domain/errors');
=======
const { extractCommittableUnit } = require('../../../domain/translation/stream-boundary');
const { languageForLog } = require('../../../domain/translation/language-log');
const { isUnsupportedLanguage, unsupportedLanguageBody } = require('../../../domain/translation/unsupported-language');
const { normalizeRequestedLanguage } = require('../../../domain/translation/language-request');
const { parsePositiveInt } = require('../../../../shared-lib');
>>>>>>> origin/main

/**
 * @description The language the caller asked for, normalized.
 *
 * The language travels in the request body, so it is caller-controlled: it is
 * normalized once, here, by the shared helper (the same one the query
 * service uses when it forwards the language to OPEA), and the translator
 * checks it against the language map before it is used for anything. An empty
 * result means "no language asked for".
 *
 * @param {object} queryData - The parsed request body.
 * @returns {string} The normalized language code, or '' when none was asked for.
 */
function requestedTargetLanguage(queryData) {
  return normalizeRequestedLanguage(queryData?.context?.language);
}

/**
<<<<<<< HEAD
=======
 * Whether an answer has to be translated into the requested language.
 *
 * English is the language the answer is written in: there is no translation
 * to make, and nothing to refuse. "auto" is not a language either — it asks
 * the service to detect the language the conversation is written in, which
 * the chatqna service does on its own. Every decision that depends on "is a
 * translation wanted here" — the refusal check, the streaming translation,
 * the post-stream translation — reads this one rule, so the three cannot
 * disagree about the same request.
 *
 * @param {string} targetLanguage - The normalized language the caller asked for.
 * @returns {boolean} True when the answer has to be translated.
 */
function wantsTranslation(targetLanguage) {
  return Boolean(targetLanguage) && targetLanguage !== 'en' && targetLanguage !== 'auto';
}

/**
>>>>>>> origin/main
 * Resolves the language a request asked for — once.
 *
 * The language travels in the request body, so it is caller-controlled. The
 * language map is the contract: a language the map does not carry cannot be
 * answered in, and answering in another language — one the caller cannot see —
 * is what this boundary exists to prevent. The request is therefore refused
 * before anything is generated and before a stream is opened, with the same
 * 400 the translate routes answer.
 *
 * The same resolution serves the translation itself. A streamed answer is
 * translated unit by unit, and the languages cannot change between two units
 * of one request: one resolution therefore answers both questions — may this
 * request proceed, and in which language is it answered.
 *
 * The refusal is about the language, not about the translator. When the
 * translation service is not ready the check cannot run at all: the request
 * goes through, and the answer is delivered in English with the failure
 * reported on `done` — a broken translator is not the caller's mistake.
 *
 * @param {string} targetLanguage - The normalized language the caller asked for.
 * @returns {Promise<{refusal: object|null, translator: object|null}>} The
 *   refusal to answer with (null when the request may proceed) and, when the
 *   language was accepted, a translator bound to the resolved pair (null when
 *   there is nothing to translate, or when no translator could be prepared).
 */
async function resolveRequestLanguage(targetLanguage) {
  if (!wantsTranslation(targetLanguage)) {
    // English is the language the answer is written in: there is no
    // translation to make, and nothing to refuse.
    return { refusal: null, translator: null };
  }
  try {
    await translationService.init();
    return { refusal: null, translator: translationService.createMarkdownTranslator('en', targetLanguage) };
  } catch (error) {
    return { refusal: languageRefusalOrNull(error, targetLanguage), translator: null };
  }
}

/**
 * The refusal a failed language check answers with, or null when the request
 * may proceed.
 *
 * A language the map does not carry is the caller's mistake and is refused.
 * A translation service that is not ready is not: the check could not run,
 * so the request goes through and the answer is delivered in English with
 * the failure reported on `done`.
 *
 * @param {Error} error - The failure the language check raised.
 * @param {string} targetLanguage - The normalized language the caller asked for.
 * @returns {object|null} The body to refuse with, or null when the request
 *   may proceed.
 */
function languageRefusalOrNull(error, targetLanguage) {
  if (!isUnsupportedLanguage(error)) {
    logger.warn(`QueryService.language_check_failed: ${error.message}`);
    return null;
  }
  logger.warn(`QueryService.unsupported_language: (lang=${languageForLog(targetLanguage)})`);
  // The body is the one every refusal is answered with: it names the
  // refused side, never the value the caller sent (a value that came back
  // in the answer could be handed on to a model).
  return unsupportedLanguageBody(error);
}

/**
 * Refuses a request for a language the deployment cannot answer in — without
 * preparing a translator.
 *
<<<<<<< HEAD
 * This is the language check of the non-streaming entry, both branches: the
 * legacy branch's answer is translated by the chatqna service server-side,
 * and the agentic branch's whole-answer translation runs through the agentic
 * translation leg inside the turn — neither consumes a request-resolved
 * translator, so preparing one here would build one the path never uses.
=======
 * This is the check of the paths that do not translate in this service: the
 * answer of a non-streamed request is translated by the chatqna service, so
 * the backend only has to answer "may this request proceed". Preparing a
 * translator here would build one the path never uses.
>>>>>>> origin/main
 *
 * @param {string} targetLanguage - The normalized language the caller asked for.
 * @returns {Promise<object|null>} The body to refuse with, or null when the
 *   request may proceed.
 */
async function refuseUnsupportedLanguage(targetLanguage) {
  if (!wantsTranslation(targetLanguage)) {
    return null;
  }
  try {
    await translationService.init();
    // The language is resolved, not translated: the resolution is what
    // refuses a language the map does not carry.
    translationService.resolveLanguagePair('en', targetLanguage);
    return null;
  } catch (error) {
    return languageRefusalOrNull(error, targetLanguage);
  }
}

// Metadata persisted when chatqna never sent a metadata event (stream error,
// or the answer ended before the envelope). One factory, so the two call sites
// cannot drift into storing different key sets for the same kind of query.
<<<<<<< HEAD
// The factory's ONE home is the shared agent-run contract module
// (services/agent-run-contract.js) — the non-streaming JSON consumer
// assembles the same base shape, so the definition moved there and this file
// imports it. The field conventions are documented beside the definition.

// The partial-save metadata: the captured fields (or the empty-stream base
// when nothing arrived) plus the interrupted marker — one composition, both
// close paths and the end-without-completion-frame branch read it (ADR
// agentic-003).
const interruptedMetadata = (captured) => ({ ...(captured || emptyStreamMetadata()), answer_interrupted: true });

// The client's sentence for a broken legacy chatqna stream.
//
// The raw transport text (socket hang up, proxy wording, socket paths) is an
// operator diagnostic: it stays in the log and never reaches the client. The
// discriminator is what the CLIENT HOLDS, not how the stream ended — the same
// shape #2887 gave the agent seam:
//   - the client holds no answer → the shared no-answer sentence, the one this
//     lane's clean-end path already answers;
//   - the client holds part of an answer → the upstream died mid-answer: it
//     is told the stream terminated, never how the socket died, and never
//     that nothing arrived.
const streamFailureMessage = (clientHoldsAnswer) =>
  clientHoldsAnswer ? LEGACY_SPOKE_CUT_MESSAGE : SEAM_NO_ANSWER_MESSAGE;

// Did any answer text reach the CLIENT? The stream-error handler and the
// setup-error catch (#2938) ask the same question over the same bindings —
// one home for the discrimination (the fact itself is explained where the
// relay is built, below).
const clientHoldsAnswer = (relay, sourceText) => (relay ? relay.hasDeliveredContent() : sourceText !== '');

// Did the UPSTREAM answer (an HTTP response), as opposed to failing on the
// wire or before the call? Only an answer keeps its own prose on the wire
// (the recorded V02 contract: a 422 becomes an SSE error frame carrying the
// upstream's status).
//
// The test is AXIOS-SPECIFIC on purpose: the database's own errors carry a
// `response` too (arangojs's ArangoError carries the response body), and
// their text is an internal diagnostic like any other.
const upstreamAnswered = (error) => Boolean(error?.isAxiosError && error?.response);
=======
//
// "Not recorded" is encoded per field, following the parser convention in
// src/host/chat/query-service.js (parseChatQnASSELine):
// - Presence-keyed fields (self_confidence, query_translation_status) stay
//   ABSENT. The Inspector renders the self-confidence block on
//   hasOwnProperty, so an explicit null here would claim "feature was on,
//   no sentinel" on a turn chatqna never answered; absence reads as
//   "never reported" — the same meaning absence carries on the streamed
//   path. "chatqna never answered" itself is what `abstained: null` below
//   marks: no streamed path ever sets it to null.
// - Value-keyed fields carry the explicit null (or the value default) the
//   parser normalizes them to: `abstained` is null here, not false — false
//   would mean "chatqna answered and chose not to abstain" (a clean
//   low-confidence miss), this is "we never got an answer", and a post-hoc
//   AQL counting abstentions has to be able to tell them.
const emptyStreamMetadata = () => ({
  source_documents: [],
  confidence_score: 0,
  is_grounded: false,
  retrieval_confidence_score: null,
  abstained: null,
  abstention_reason: null,
  // No metadata event means the turn never reported a scope — null (the
  // Inspector's "not recorded" dash), not an empty list, which would claim
  // the query ran unfiltered.
  filter_labels: null
});
>>>>>>> origin/main

module.exports = (queryService) => {
  // Apply authentication middleware to all routes
  router.use(keycloakAuthMiddleware.authenticate);

  /**
<<<<<<< HEAD
   * The caller id, or null after answering 401. One shape for every write
   * route's preamble (the body stays identical to the GET route's).
   *
   * @param {Object} req - The request.
   * @param {Object} res - The response.
   * @returns {string|null} `req.user.iss_sub`, or null when unauthenticated.
   */
  function callerIdOr401(req, res) {
    const userId = req.user?.iss_sub;
    if (!userId) {
      res.status(401).json({ error: 'UNAUTHENTICATED', message: 'User not authenticated' });
      return null;
    }
    return userId;
  }

  /**
   * The ownership gate of a `queries` route, before any read or write: the
   * addressed doc must exist AND belong to the caller. A foreign doc and a
   * missing one share ONE answer (the typed 404) — existence is never
   * revealed. The doc read back is the caller's own, so a route may answer
   * from it without a second fetch.
   *
   * The read is ownership-FILTERED (one AQL, the comparison inside the
   * database): a foreign doc and a missing one then do the same work behind
   * the same answer, and the response time cannot tell them apart (#2423).
   *
   * @param {string} queryId - The `queries` doc key the caller addresses.
   * @param {string} userId - The authenticated caller (`req.user.iss_sub`).
   * @returns {Promise<Object>} The caller's own query doc.
   */
  async function ownedQueryOr404(queryId, userId) {
    const query = await queryService.getOwnedQuery(queryId, userId);
    if (!query) {
      throw new NotFoundError('Query not found');
    }
    return query;
  }

  /**
   * The client-facing projection of a `queries` doc: every carrier of one
   * goes through here, so no route can forget the pause-block strip (the
   * signed continuation and the decided single-use fact never leave the
   * server — see clientFacingMetadata in agent-run-contract.js). Rows with
   * nothing to strip ride back as the same reference.
   *
   * @param {Object} doc - A `queries` document.
   * @returns {Object} The client-facing doc.
   */
  function clientFacingQuery(doc) {
    const metadata = clientFacingMetadata(doc.metadata);
    return metadata === doc.metadata ? doc : { ...doc, metadata };
  }

  /**
   * Renders a typed error (an AppError) with its own status, or hands it to
   * the global middleware when it is not a client outcome.
   *
   * @param {Object} res - The response.
   * @param {Error} error - The caught error.
   * @param {string} tag - The warn-line event name.
   * @param {string} queryId - The addressed query, for the log.
   * @returns {Boolean} True when the error was rendered here.
   */
  function respondTypedError(res, error, tag, queryId) {
    if (!isClientError(error)) {
      return false;
    }
    logger.warn(`${tag} ${error.statusCode}`, { queryId });
    res.status(error.statusCode).json({ message: error.message });
    return true;
  }

  /**
   * The 500 fallback the query routes' catch blocks answer once their typed
   * arms are exhausted: one fixed sentence — the raw text is already in the
   * catch's own log line (the operator's diagnostic) and never reaches the
   * client.
   *
   * @param {Object} res - The response.
   * @returns {void}
   */
  function respondInternalError(res) {
    res.status(500).json({ message: 'Internal server error' });
  }

  /**
=======
>>>>>>> origin/main
   * @swagger
   * "/api/queries/{queryId}/responsetime":
   *   patch:
   *     summary: Update query response time
   *     description: Updates the response time of a specific query.
   *     tags: [Queries]
   *     security:
   *       - KeycloakOAuth2: ['openid']
   *     parameters:
   *       - in: path
   *         name: queryId
   *         required: true
   *         schema:
   *           type: string
   *         description: ID of the query to update.
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required:
   *               - responseTime
   *             properties:
   *               responseTime:
   *                 type: integer
   *                 description: Response time in milliseconds.
   *           example:
   *             responseTime: 250
   *     responses:
   *       200:
   *         description: Query response time updated successfully.
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 _id:
   *                   type: string
   *                 _key:
   *                   type: string
   *                 responseTime:
   *                   type: integer
   *                 updatedAt:
   *                   type: string
   *       400:
   *         description: Response time is required.
   *       401:
   *         description: Unauthorized - Invalid or missing authentication token.
   *       404:
   *         description: Query not found.
   *       500:
   *         description: Server error.
   */
<<<<<<< HEAD
  router.patch('/:queryId/responsetime', async (req, res) => {
    try {
      const userId = callerIdOr401(req, res);
      if (userId === null) {
        return;
      }
=======
  router.patch('/:queryId/responsetime', async (req, res, next) => {
    try {
>>>>>>> origin/main
      const { queryId } = req.params;
      const { responseTime } = req.body;

      if (!responseTime && responseTime !== 0) {
        return res.status(400).json({ message: 'Response time is required' });
      }

<<<<<<< HEAD
      // The ownership gate before the write: a foreign query is refused with
      // the shared 404, never mutated.
      await ownedQueryOr404(queryId, userId);
      const updatedQuery = await queryService.updateQueryResponseTime(queryId, responseTime);

      res.json(clientFacingQuery(updatedQuery));
    } catch (error) {
      if (respondTypedError(res, error, 'QueryService.query_update_typed_error', req.params.queryId)) {
        return;
      }
      logger.error(`Error updating response time for query ${req.params.queryId}: ${error.message}`, {
        stack: error.stack
      });
      respondInternalError(res);
=======
      const updatedQuery = await queryService.updateQueryResponseTime(queryId, responseTime);

      res.json(updatedQuery);
    } catch (error) {
      logger.error(`Error updating response time for query ${req.params.queryId}: ${error.message}`, {
        stack: error.stack
      });
      next(error);
>>>>>>> origin/main
    }
  });

  /**
   * @swagger
   * "/api/queries/stream":
   *   post:
   *     summary: Stream a query response via SSE
   *     description: |
   *       Creates a query and streams the LLM response as SSE events.
   *       Events: chunk, metadata, translation, done, error.
   *     tags: [Queries]
   *     security:
   *       - KeycloakOAuth2: ['openid']
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required:
   *               - sessionId
   *             properties:
   *               sessionId:
   *                 type: string
   *               messages:
   *                 type: array
   *                 items:
   *                   type: object
   *                   properties:
   *                     role:
   *                       type: string
   *                     content:
   *                       type: string
   *               context:
   *                 $ref: '#/components/schemas/QueryContext'
   *     responses:
   *       200:
   *         description: SSE stream of response chunks
   *         content:
   *           text/event-stream:
   *             schema:
   *               type: string
   *       400:
   *         description: |
   *           The requested language is not one the deployment can serve.
   *           The request is refused before anything is generated: the answer
   *           is never returned in another language than the one asked for.
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 error:
   *                   type: string
   *                   example: UNSUPPORTED_LANGUAGE
   *                 message:
   *                   type: string
   *                   example: Unsupported target language
   *       501:
   *         description: Streaming is disabled
   */
  router.post('/stream', async (req, res) => {
    // True end-to-end latency: measured from ROUTE ENTRY (request receipt) to
    // stream completion — including fan-out posture resolution, embedding,
    // retrieval, rerank and queueing. It was previously set after chatqna's
    // response headers arrived, which reported only the token-stream tail and
    // under-reported a 97s request as ~5s (live-caught 2026-10-06).
    const streamStartTime = Date.now();
    const streamingEnabled = process.env.OPEA_STREAMING !== 'false';
    if (!streamingEnabled) {
      return res.status(501).json({
        error: 'STREAMING_DISABLED',
        message: 'SSE streaming is disabled. Set OPEA_STREAMING=true to enable.'
      });
    }

    const userId = req.user?.iss_sub;
    if (!userId) {
      return res.status(401).json({ error: 'UNAUTHENTICATED', message: 'User not authenticated' });
    }

    const queryData = { ...req.body, userId };
    let opeaController = null;
    let keepalive = null;

    // The language the client asked for, resolved once: the same resolution
    // decides whether the request is refused and translates the answer.
    const targetLanguage = requestedTargetLanguage(queryData);
    const { refusal, translator } = await resolveRequestLanguage(targetLanguage);
    if (refusal) {
      return res.status(400).json(refusal);
    }

<<<<<<< HEAD
    // Stream state the setup-error catch reads — declared BEFORE the try so
    // a failure that escapes the block answers the delivered-content
    // discrimination over the same bindings the stream-error handler uses
    // (#2938). The agentic branch returns before either is assigned: the
    // frame writer owns its own frame state, so the catch there sees the
    // initial values — a client holding nothing.
    let fullResponseText = '';
    let streamRelay = null;

    try {
      // The agentic entry resolves the fan-out posture ONCE, in
      // the frame writer (the CallerContext assembly): initStreamQuery skips
      // the carrier there, so the posture is never read twice for one
      // request. The legacy entry keeps the carrier attach, unchanged.
      const agenticBranch = isAgentPathEnabled();
      const { queryId, opeaUrl, opeaPayload, authHeaders } = await queryService.initStreamQuery(
        queryData,
        { authorization: req.headers.authorization },
        agenticBranch ? { skipFanoutCarrier: true } : undefined
      );

      // The guarded agentic branch. The shared routing helper is
      // the ONLY way the agentic endpoint is exposed: when the flag is
      // off, the legacy chatqna relay below serves byte-identically. The
      // branch sits AFTER initStreamQuery — the `queries` doc exists with the
      // legacy shape and the same queryId completes it at finalize (queryId
      // continuity) — and BEFORE any SSE byte: the frame writer answers a
      // saturated lane (429) or an unconfigured run surface (503) as plain
      // JSON. handleStreamDone below is REUSED verbatim as the agentic
      // terminal, so the terminal order is preserved by construction.
      if (agenticBranch) {
        await proxyAgentRun({
          res,
          queryService,
          queryId,
          queryData,
          authHeaders,
          targetLanguage,
          translator,
          streamStartTime,
          handleStreamDone
        });
        return;
      }

      // Stream state the disconnect listener reads — declared BEFORE the
      // listener registration and before the chatqna await: a client that
      // leaves during the connect / time-to-first-byte window must find the
      // listener already armed, with no temporal-dead-zone bindings behind it.
      const doneState = { handled: false };
      // Metadata emitted by chatqna in-stream (reranker-grounded source docs + is_grounded),
      // forwarded to the client instead of running a separate backend-side retrieval.
      let capturedMetadata = null;
      opeaController = new AbortController();

      // Client disconnect. `req.on('close')` does not fire here — express.json()
      // consumes the request body before the route handler runs, so `req` has
      // already emitted 'close' by the time the first `await` resolves; the
      // signal is `res.on('close')`. The dead `req` listener this replaces
      // carried exactly the cleanup below (now on the living
      // object, armed BEFORE the upstream call so the connect window is
      // covered); `close` fires on EVERY response end, so the
      // `doneState.handled` guard keeps a normally completed stream from being
      // re-finalized as a partial save, and the stream-error branch marks
      // itself handled to keep the error contract (error frame then end — no
      // metadata, no done).
      res.on('close', () => {
        cleanupKeepalive();
        if (doneState.handled) return;
        doneState.handled = true;
        if (opeaController && !opeaController.signal.aborted) {
          opeaController.abort();
          logger.info('QueryService.stream_client_disconnected', { queryId });
          if (fullResponseText) {
            // The partial save carries the `answer_interrupted` honesty
            // marker — the same marker the agentic
            // disconnect path writes: one finalize, one honesty contract,
            // both paths.
            queryService
              .finalizeStreamQuery(
                queryId,
                fullResponseText,
                Date.now() - streamStartTime,
                interruptedMetadata(capturedMetadata),
                // The options object rides only when the skip is set (the
                // legacy terminal's same arity rule). No metadata frame
                // arrived: the save cannot name the session's routed
                // graphs, and persisting the derived empty set would RESET
                // a stickiness the session already earned — the sticky set
                // is left untouched instead. A captured metadata frame
                // carries the real set and persists (empty-set resets stay
                // honest for answers chatqna actually routed).
                ...(capturedMetadata ? [] : [{ skipRoutedGraphs: true }])
              )
              .catch((err) => logger.error('QueryService.partial_save_failed', { queryId, error: err.message }));
          }
        }
=======
    try {
      const { queryId, opeaUrl, opeaPayload, authHeaders } = await queryService.initStreamQuery(queryData, {
        authorization: req.headers.authorization
>>>>>>> origin/main
      });

      // SSE response headers
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      });

      const streamTimeout = parseInt(process.env.CHATQNA_STREAM_TIMEOUT, 10) || 3600000;
<<<<<<< HEAD
=======
      opeaController = new AbortController();
>>>>>>> origin/main

      // Stamp the correlation id on the span covering THIS handler — the server
      // span for the incoming request — so a trace whose chatqna side never got
      // far enough to stamp anything is still joinable to the stored query.
      // getActiveSpan() is the right handle: the Express span is active for the
      // whole handler. When queryId is absent nothing is written; an absent
      // correlation id stays distinguishable from an empty one.
      if (queryId) {
        const activeSpan = trace.getActiveSpan();
        if (activeSpan && activeSpan.isRecording()) {
          activeSpan.setAttribute(spanAttrs.QUERY_ID_KEY, queryId);
        }
      }

      // One options object for both branches below. Duplicating it made the two
      // paths able to drift apart silently — the same request would carry
      // different headers depending on whether a query id happened to exist.
      const opeaRequestOptions = {
        headers: {
          'Content-Type': 'application/json',
          ...(authHeaders?.authorization && {
            Authorization: authHeaders.authorization
          })
        },
        responseType: 'stream',
        timeout: streamTimeout,
        signal: opeaController.signal,
        httpAgent: new http.Agent({ keepAlive: true }),
        httpsAgent: new https.Agent({ keepAlive: true })
      };

      // Carry the query id into the trace so a trace joins to the stored query
      // document. When queryId is absent the request simply carries no baggage
      // and every service leaves the attribute unset — never a placeholder.
      //
      // The OPEA upstream is deployment configuration (OPEA_HOST/OPEA_PORT), never
      // request data. The SSRF rule cannot see that: the taint reaches opeaUrl
      // through initStreamQuery's return object, whose sibling field opeaPayload
      // IS request-derived, and a tainted call result is tracked whole. The
      // invariant is pinned by a test in __tests__/services/query-service.test.js.
      const opeaResponse = queryId
        ? await tracingBaggage.withBaggage(spanAttrs.QUERY_ID_KEY, queryId, () =>
            // nosemgrep: nodejs_scan.javascript-ssrf-rule-node_ssrf
            axios.post(opeaUrl, opeaPayload, opeaRequestOptions)
          )
        : await axios.post(opeaUrl, opeaPayload, opeaRequestOptions); // nosemgrep: nodejs_scan.javascript-ssrf-rule-node_ssrf

      const stream = opeaResponse.data;
      // Decode across chunk boundaries: a raw chunk coerced on its own
      // splits multi-byte characters into U+FFFD in the forwarded answer
      // (#2781).
      stream.setEncoding('utf8');
<<<<<<< HEAD
      let buffer = '';
=======
      let fullResponseText = '';
      let buffer = '';
      const doneState = { handled: false };
      // Metadata emitted by chatqna in-stream (reranker-grounded source docs + is_grounded),
      // forwarded to the client instead of running a separate backend-side retrieval.
      let capturedMetadata = null;
>>>>>>> origin/main

      function cleanupKeepalive() {
        if (keepalive !== null) {
          clearInterval(keepalive);
          keepalive = null;
        }
      }

<<<<<<< HEAD
      // Streaming translation: when enabled and the UI language is not
      // English, buffer the EN answer and stream-translate complete units (sentence/
      // paragraph boundaries) so the user sees the target language WHILE streaming,
      // instead of an English stream that flips at the end. The unit machinery
      // (buffer, ordered chain, failure latch) lives in the shared relay module
      // — one home, consumed by this path and by the agentic frame writer.
      // The language was resolved above, before the stream opened: the
      // translator behind it works in the language the caller asked for.
      const useStreamingTranslation = streamingTranslationEnabled() && wantsTranslation(targetLanguage);
      streamRelay = useStreamingTranslation
        ? createStreamUnitRelay({ res, translator, targetLanguage, queryId, signal: opeaController.signal })
        : null;

      const doHandleStreamDone = async (skipRoutedGraphs = false) => {
        if (doneState.handled || res.writableEnded) return;
        doneState.handled = true;
        // Only the skipRoutedGraphs KEY rides conditionally (the arity
        // rule the legacy terminal's call and its mocks pin) — the options
        // object itself always rides.
        const skipOpt = skipRoutedGraphs ? { skipRoutedGraphs: true } : {};
        try {
          if (streamRelay) {
            // Degraded or not: flush() orders every queued unit BEFORE the
            // terminal and returns the failure latch AFTER the flush — the
            // value `alreadyFailedTranslation` rides on `done` with.
            const alreadyFailedTranslation = await streamRelay.flush();
=======
      // Streaming translation (issue #829): when enabled and the UI language is not
      // English, buffer the EN answer and stream-translate complete units (sentence/
      // paragraph boundaries) so the user sees the target language WHILE streaming,
      // instead of an English stream that flips at the end.
      const streamingTranslationEnabled = ['1', 'true'].includes(
        (process.env.STREAMING_TRANSLATION_ENABLED || '').toLowerCase()
      );
      // The language was resolved above, before the stream opened: the
      // translator behind it works in the language the caller asked for.
      const useStreamingTranslation = streamingTranslationEnabled && wantsTranslation(targetLanguage);

      let pendingEn = '';
      let translationChain = Promise.resolve();
      // A language that was accepted but has no translator behind it — the
      // translation service was not ready when the request arrived — cannot be
      // translated at all: the answer stays in English for its whole length,
      // and the failure is reported on `done` like any other one.
      let streamingTranslationFailed = useStreamingTranslation && !translator;
      let loggedStreamTranslateActive = false;

      // Translate one COMPLETE unit (see src/domain/translation/stream-boundary.js)
      // using the AST-based markdown translator the request resolved. The
      // translator parses the unit as markdown, translates ONLY the text leaf
      // nodes, and reassembles the AST — so structure WITHIN the unit (bold,
      // lists, inner paragraphs) is preserved by the skeleton, never left to the
      // model. `separator` is the exact trailing whitespace that followed the
      // unit in the source; we pass it through verbatim, so structure BETWEEN
      // units (the "\n\n" paragraph breaks, line breaks) survives too. This is
      // what keeps formatting intact during streaming translation (issue #829).
      const scheduleUnitTranslation = (content, separator) => {
        translationChain = translationChain.then(async () => {
          if (res.writableEnded) return;
          if (streamingTranslationFailed) {
            // The translation failed for an earlier unit: the answer stays in
            // English for the remainder, so the unit goes out as it is. The
            // translator is not asked again — from here on the answer is the
            // English stream, and a unit that came back translated would
            // disagree with the ones around it.
            if (!res.writableEnded) {
              res.write(`data: ${JSON.stringify({ type: 'chunk', content: `${content}${separator}` })}\n\n`);
            }
            return;
          }
          try {
            const translated = await translator.translate(content);
            // An empty translation is a failed translation: the answer stays
            // in English, and the client is told so on `done`. Handing back the
            // English unit as if it were the translation would present an
            // untranslated answer as a translated one — the failure the flag
            // exists for. From here on the answer is the English stream: the
            // units that were translated keep their translation, and the ones
            // that follow stay in English.
            const empty = !translated || !translated.trim();
            if (empty) {
              logger.warn(
                `QueryService.stream_translation_empty: (lang=${languageForLog(targetLanguage)}, unitLen=${content.length})`,
                { queryId }
              );
              streamingTranslationFailed = true;
            }
            const body = empty ? `${content}${separator}` : `${translated.trim()}${separator}`;
            // Debug instrumentation for the streaming-translation path: the unit
            // content the real chatqna stream produced, its separator, and the
            // translator's output (head/tail). Emitted at debug level only —
            // silent in production (LOG_LEVEL=info), toggle debug to investigate
            // formatting/structure issues without a redeploy.
            logger.debug(
              `[STREAM-TRANSLATE] IN=${JSON.stringify(content)} sep=${JSON.stringify(separator)} OUT_head=${JSON.stringify(
                (translated || '').slice(0, 60)
              )} OUT_tail=${JSON.stringify((translated || '').slice(-60))}`,
              { queryId }
            );
            if (!res.writableEnded) {
              // An SSE frame, never an HTML document: JSON.stringify escapes
              // quotes and newlines, so a value cannot terminate the `data:`
              // frame or inject a second event. The client renders message
              // content through DOMPurify (ChatBotComponent.vue).
              // nosemgrep: nodejs_scan.javascript-xss-rule-express_xss
              res.write(`data: ${JSON.stringify({ type: 'chunk', content: body })}\n\n`);
            }
          } catch (error) {
            // The language is caller-controlled: the log carries a bounded,
            // printable form of it, never the raw value.
            logger.warn(
              `QueryService.stream_translation_unit_failed: ${error.message} (lang=${languageForLog(targetLanguage)}, unitLen=${content.length}, unitPreview=${content.slice(0, 80)})`,
              { queryId }
            );
            if (!res.writableEnded) {
              res.write(`data: ${JSON.stringify({ type: 'chunk', content: `${content}${separator}` })}\n\n`);
            }
            streamingTranslationFailed = true;
          }
        });
      };

      const doHandleStreamDone = async () => {
        if (doneState.handled || res.writableEnded) return;
        doneState.handled = true;
        try {
          if (useStreamingTranslation) {
            if (streamingTranslationFailed) {
              // Degraded: the units already queued are emitted first, in the
              // order they were committed, then the remaining English directly
              // (bypass translation). The chain is awaited before the flush: a
              // queued unit that has not run yet would otherwise write its
              // content after the remainder — and after the response ended, which
              // drops it.
              await translationChain;
              if (pendingEn && !res.writableEnded) {
                res.write(`data: ${JSON.stringify({ type: 'chunk', content: pendingEn })}\n\n`);
                pendingEn = '';
              }
            } else {
              if (pendingEn.trim()) {
                scheduleUnitTranslation(pendingEn, '');
                pendingEn = '';
              }
              // Each scheduled unit swallows its own errors (see scheduleUnitTranslation),
              // so the chain never rejects; awaiting it just orders completion before 'done'.
              await translationChain;
            }
>>>>>>> origin/main
            await handleStreamDone(queryId, fullResponseText, streamStartTime, res, capturedMetadata, {
              targetLanguage,
              translator,
              skipPostStreamTranslation: true,
<<<<<<< HEAD
              alreadyFailedTranslation,
              ...skipOpt
=======
              alreadyFailedTranslation: streamingTranslationFailed
>>>>>>> origin/main
            });
          } else {
            // The post-stream translation runs here, and the client may be
            // gone by the time it answers.
            await handleStreamDone(queryId, fullResponseText, streamStartTime, res, capturedMetadata, {
              targetLanguage,
<<<<<<< HEAD
              translator,
              ...skipOpt
=======
              translator
>>>>>>> origin/main
            });
          }
        } catch (error) {
          // The promise is not left dangling: a rejection nobody handles takes
          // the process down, and the answer the client has is already
          // complete.
          logger.error('QueryService.stream_done_failed', { queryId, error: error.message });
        }
      };

      stream.on('data', (chunk) => {
        buffer += chunk.toString();
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith('data: ')) continue;

          const dataContent = trimmed.slice(6);
          const parsed = queryService.parseChatQnASSELine(dataContent);

          if (parsed.type === 'chunk') {
            fullResponseText += parsed.content;
<<<<<<< HEAD
            if (streamRelay) {
              // Buffer EN; commit complete units to the translator at
              // boundaries (the relay owns the buffer, the ordered chain and
              // the failure latch).
              streamRelay.onChunk(parsed.content);
            } else {
              writeSSEFrame(res, { type: 'chunk', content: parsed.content });
=======
            if (useStreamingTranslation && !streamingTranslationFailed) {
              // Buffer EN; commit complete units to the translator at boundaries.
              // A language the models do not cover does NOT change this: the
              // units keep being committed and written in order (the chain
              // writes them in English), so the buffered tail stays in place
              // and cannot overtake the units that precede it.
              if (!loggedStreamTranslateActive) {
                loggedStreamTranslateActive = true;
                // Debug: confirms the streaming-translation path is active for
                // this request (absent => flag/path not triggering).
                logger.debug(`[STREAM-TRANSLATE] active lang=${languageForLog(targetLanguage)}`, { queryId });
              }
              pendingEn += parsed.content;
              let extracted = extractCommittableUnit(pendingEn);
              while (extracted) {
                pendingEn = extracted.remainder;
                scheduleUnitTranslation(extracted.content, extracted.separator);
                extracted = extractCommittableUnit(pendingEn);
              }
            } else {
              // The answer is English for the remainder (the translation
              // failed). The English that is already buffered is OLDER than
              // this chunk: it goes out first, because flushed at the end of
              // the stream it would land after the chunks that follow it, and
              // the answer would read out of order.
              if (pendingEn) {
                res.write(`data: ${JSON.stringify({ type: 'chunk', content: pendingEn })}\n\n`);
                pendingEn = '';
              }
              res.write(`data: ${JSON.stringify({ type: 'chunk', content: parsed.content })}\n\n`);
>>>>>>> origin/main
            }
          } else if (parsed.type === 'metadata') {
            // Forward the parser's object whole (minus the event discriminator).
            // parseChatQnASSELine owns normalisation and defaulting; restating
            // the field list here meant a diagnostic field chatqna added would
            // be parsed and then silently dropped at this line — which is how
            // retrieval_confidence_score and self_confidence were lost.
            // self_confidence in particular is presence-keyed, and spreading
            // preserves that: absent when LLM_SELF_CONFIDENCE_ENABLED is off,
            // null when the feature is on but the sentinel was malformed.
            const metadata = { ...parsed };
            delete metadata.type;
            capturedMetadata = metadata;
          } else if (parsed.type === 'done') {
            doHandleStreamDone();
          } else if (parsed.type === 'error') {
<<<<<<< HEAD
            // V05 §9 item 3, DISPOSITION (accept-with-owner, 2026-12-01):
            // an upstream error LINE is swallowed on purpose — the client
            // sees no error frame, and when a done follows, the query
            // finalizes with whatever accumulated (pinned by the SSE
            // swallow test in query-routes.test.js). When the swallowed
            // line was the stream's ONLY content and no done follows, the
            // end handler below answers its own 502 contract and does NOT
            // finalize — the empty answer is nothing to finalize.
            // Forwarding the line as an error frame is a separate decision
            // (operator): it would change the legacy chat path's wire
            // behaviour mid-campaign.
=======
>>>>>>> origin/main
            logger.warn('QueryService.sse_parse_error', { raw: parsed.raw });
          }
        }
      });

      stream.on('error', (error) => {
        cleanupKeepalive();
<<<<<<< HEAD
        // The leg is dead: the abort fires the relay's signal so the
        // in-flight streaming translation stops spending model calls on the
        // dead response (#2940). The upstream request is already failed —
        // the abort is its terminal state, not a new failure.
        if (opeaController && !opeaController.signal.aborted) {
          opeaController.abort();
        }
        logger.error('QueryService.opea_stream_error', { error: error.message, queryId });
        // The raw transport text stays in the log above (the operator's
        // diagnostic); the client answers the lane's user-facing vocabulary —
        // the shared no-answer sentence when it holds no answer, the
        // terminated sentence when it holds part of one.
        // Did any answer text reach the CLIENT? The two paths answer the
        // question differently: without the relay every chunk is written as it
        // arrives, so the answer text IS what the client holds; with the relay
        // the English source is buffered until a unit boundary completes, so
        // the upstream can have spoken while the client holds nothing (the
        // buffered text is dropped when the stream breaks before the flush).
        // The broken stream's sentence turns on this fact, never on what the
        // upstream said.
        const message = streamFailureMessage(clientHoldsAnswer(streamRelay, fullResponseText));
        if (!res.headersSent) {
          // The deployed order writes the SSE headers before the upstream
          // call, so the response is already an SSE stream here; the branch
          // is the guard for a future reorder, and it answers the same
          // sentence.
          res.status(502).json({ error: 'CHATQNA_STREAM_ERROR', message });
        } else {
          // Marked handled: the error frame IS the terminal (error frame then
          // end — no metadata, no done), and the `res.on('close')` listener
          // above must not turn the already-errored stream into a partial
          // save.
          doneState.handled = true;
          writeSSEFrame(res, { type: 'error', message, code: 'CHATQNA_STREAM_ERROR' });
=======
        logger.error('QueryService.opea_stream_error', { error: error.message, queryId });
        if (!res.headersSent) {
          res.status(502).json({ error: 'CHATQNA_STREAM_ERROR', message: error.message });
        } else {
          res.write(
            `data: ${JSON.stringify({ type: 'error', message: error.message, code: 'CHATQNA_STREAM_ERROR' })}\n\n`
          );
>>>>>>> origin/main
          res.end();
        }
      });

      stream.on('end', () => {
<<<<<<< HEAD
        if (fullResponseText && res.writableEnded === false) {
          // The stream ended without a `done` frame (a truncated upstream —
          // generator abort, proxy trim): this finalize is a partial save and
          // carries the same `answer_interrupted` honesty marker as the
          // close paths. A `done` frame already handled
          // leaves the metadata untouched — the marker must never leak into
          // a normally completed answer.
          // The sticky-graph decision reads the CAPTURED state — before the
          // interruption marker replaces a missing metadata frame with a
          // truthy object — so a truncated stream that never saw a metadata
          // frame leaves the session's routed-graph stickiness untouched, the
          // same arity rule the `res.on('close')` path applies.
          const hadCapturedMetadata = capturedMetadata !== null;
          if (!doneState.handled) {
            capturedMetadata = interruptedMetadata(capturedMetadata);
          }
          doHandleStreamDone(!hadCapturedMetadata);
        } else if (!doneState.handled && res.writableEnded === false) {
          // An upstream answer can end without a single content frame (error or
          // metadata frames only). The client still needs the response end —
          // leaving the stream open would hold the request slot and write
          // keepalive comments forever. The upstream ended cleanly with NO
          // chunk and NO `done` frame: the terminal never ran, so the error
          // contract ends it honestly — the same shape the stream-error path
          // uses (error frame, then end; no metadata, no done). The doc stays
          // unanswered: an empty answer is nothing to finalize.
          doneState.handled = true;
          writeSSEFrame(res, {
            type: 'error',
            message: SEAM_NO_ANSWER_MESSAGE,
            code: 'CHATQNA_STREAM_ERROR'
          });
          res.end();
=======
        // An upstream answer can end without a single content frame (error or
        // metadata frames only). The client still needs the metadata + done
        // frames and the response end — leaving the stream open would hold the
        // request slot and write keepalive comments forever.
        if (res.writableEnded === false) {
          doHandleStreamDone();
        }
      });

      // NOTE: this listener does not fire. express.json() consumes the request body
      // before the route handler runs, so `req` has already emitted 'close' by
      // the time the first `await` resolves and this is registered. The
      // disconnect signal is `res.on('close')`. Tracked separately — nothing in
      // here runs today, so do not read the metadata handling below as the
      // client-disconnect path.
      req.on('close', () => {
        cleanupKeepalive();
        if (opeaController && !opeaController.signal.aborted) {
          opeaController.abort();
          logger.info('QueryService.stream_client_disconnected', { queryId });
          if (fullResponseText) {
            queryService
              .finalizeStreamQuery(
                queryId,
                fullResponseText,
                Date.now() - streamStartTime,
                capturedMetadata || emptyStreamMetadata()
              )
              .catch((err) => logger.error('QueryService.partial_save_failed', { queryId, error: err.message }));
          }
>>>>>>> origin/main
        }
      });

      keepalive = setInterval(() => {
        if (res.writableEnded) {
          cleanupKeepalive();
          return;
        }
        res.write(': keepalive\n\n');
      }, 15000);
    } catch (error) {
      if (keepalive !== null) clearInterval(keepalive);
      logger.error('QueryService.stream_setup_error', { error: error.message });
<<<<<<< HEAD
      if (res.writableEnded || res.destroyed) {
        // The client is already gone (e.g. it disconnected during the chatqna
        // connect window and the close listener aborted the leg): the answer
        // would be written to a destroyed socket — an error nobody reads.
        return;
      }
      // The upstream ANSWERED (chatqna refused the turn): the recorded
      // V02 contract has the client see the upstream's status prose — a
      // 422 becomes an SSE error frame with it. Every other failure
      // (transport, setup, the database) never reaches the client with
      // its raw text: the lane's user-facing sentence answers. The
      // sentence turns on what the CLIENT HOLDS — the same discrimination
      // the stream-error handler applies (#2938). The discrimination here
      // is honest only for the legacy bindings: the awaited agentic run
      // (proxyAgentRun) streams SSE frames inside this try but owns its
      // own frame state, so an escape from it answers the no-answer
      // sentence — the frame writer already answers its own delivered /
      // nothing wording on its paths, and its rethrow reaching this catch
      // is the net, not the wording's owner.
      const message = upstreamAnswered(error)
        ? error.message
        : streamFailureMessage(clientHoldsAnswer(streamRelay, fullResponseText));

      if (!res.headersSent) {
        if (error.statusCode === 401) {
          // An expired/invalid bearer caught during fan-out
          // resolution propagates as 401 — never silently degraded to the
          // legacy path (the request itself is invalid).
          res.status(401).json({ error: 'UNAUTHENTICATED', message: error.message });
        } else if (error.statusCode && error.code) {
          // Typed-error passthrough, the repo's general contract: the error
          // declares its own status and machine-readable code, so an
          // intentional, named state never renders as the 500
          // unexpected-fault class below.
          res.status(error.statusCode).json({ error: error.code, message: error.message });
        } else if (error.code === 'ECONNABORTED' || error.code === 'ERR_CANCELED') {
          res.status(504).json({ error: 'CHATQNA_UNAVAILABLE', message: 'ChatQnA service unavailable or timed out' });
        } else if (respondTypedError(res, error, 'QueryService.stream_client_error')) {
          // A CALLER error (the 400 of an invalid request): it names what
          // the caller must fix. It is not an internal diagnostic and never
          // an upstream failure — the upstream was never called. (No query
          // id in the log: the failure precedes the query's own creation.)
        } else {
          res.status(500).json({ error: 'STREAM_ERROR', message });
        }
      } else {
        // The same contract on the SSE frame: the upstream's answer keeps its
        // recorded prose, every other failure answers the lane's vocabulary.
        writeSSEFrame(res, { type: 'error', message, code: 'STREAM_ERROR' });
=======
      if (!res.headersSent) {
        if (error.statusCode === 401) {
          // Story 1.1: an expired/invalid bearer caught during fan-out
          // resolution propagates as 401 — never silently degraded to the
          // legacy path (the request itself is invalid).
          res.status(401).json({ error: 'UNAUTHENTICATED', message: error.message });
        } else if (error.code === 'ECONNABORTED' || error.code === 'ERR_CANCELED') {
          res.status(504).json({ error: 'CHATQNA_UNAVAILABLE', message: 'ChatQnA service unavailable or timed out' });
        } else {
          res.status(500).json({ error: 'STREAM_ERROR', message: error.message });
        }
      } else {
        res.write(`data: ${JSON.stringify({ type: 'error', message: error.message, code: 'STREAM_ERROR' })}\n\n`);
>>>>>>> origin/main
        res.end();
      }
    }
  });

<<<<<<< HEAD
  /**
   * @swagger
   * "/api/queries/{queryId}/agent-pause/{pauseId}/decision":
   *   post:
   *     summary: Decide a paused agent turn
   *     description: |
   *       Records the caller's decision on the pause the turn persisted and
   *       starts the resumed run, relaying its SSE stream back as the
   *       response — the resumed run IS the response body, rendered by the
   *       same client machinery a normal streamed answer uses.
   *     tags: [Queries]
   *     security:
   *       - KeycloakOAuth2: ['openid']
   *     parameters:
   *       - in: path
   *         name: queryId
   *         required: true
   *         schema:
   *           type: string
   *         description: ID of the paused turn's query.
   *       - in: path
   *         name: pauseId
   *         required: true
   *         schema:
   *           type: string
   *         description: ID of the pause being decided.
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required:
   *               - decision
   *             properties:
   *               decision:
   *                 type: object
   *                 required:
   *                   - call_index
   *                 properties:
   *                   call_index:
   *                     type: integer
   *                     description: The pending call the decision addresses.
   *                   approve:
   *                     type: boolean
   *                     description: The approval kinds' decision.
   *                   chosen_option:
   *                     type: string
   *                     description: The choice kinds' selected option.
   *     responses:
   *       200:
   *         description: SSE stream of the resumed run.
   *         content:
   *           text/event-stream:
   *             schema:
   *               type: string
   *       400:
   *         description: The decision body is malformed (no call_index).
   *       401:
   *         description: Unauthenticated.
   *       404:
   *         description: |
   *           The query does not exist, is owned by someone else, or names
   *           no pause under the given id (the first two share one answer,
   *           existence is never revealed), or the agent store answers
   *           not-found for the pause (ADR-017 D3 — swept past its grace).
   *       409:
   *         description: The pause was already decided (single use — the
   *           agent store's own answer, relayed verbatim).
   *       410:
   *         description: The pause's minted lifetime has passed (the agent
   *           store's own answer, relayed verbatim).
   *       422:
   *         description: |
   *           Two shapes. `PAUSE_ARITY_UNSUPPORTED`: the pause does not carry
   *           exactly one pending call, the one decision this endpoint
   *           records (the core mints one call per pause; zero is refused
   *           too). `resume_refused`: the agent's store gate refused the
   *           resume BEFORE its stream opened (a foreign binding, a
   *           pipeline mismatch, a decision-coverage gap, or an option
   *           outside the set) — a refusal consumes nothing, so a repaired
   *           retry can succeed.
   *       502:
   *         description: |
   *           Agent service unavailable. A start failure this early means
   *           the resumed run never opened its stream — nothing was
   *           consumed, and the pause can be decided again once the
   *           service recovers.
   */
  router.post('/:queryId/agent-pause/:pauseId/decision', async (req, res) => {
    const streamStartTime = Date.now();
    const userId = req.user?.iss_sub;
    if (!userId) {
      return res.status(401).json({ error: 'UNAUTHENTICATED', message: 'User not authenticated' });
    }
    const { queryId, pauseId } = req.params;
    const { decision } = req.body || {};
    if (!decision || typeof decision !== 'object' || Array.isArray(decision)) {
      return res.status(400).json({ error: 'DECISION_REQUIRED', message: 'A decision object is required' });
    }
    if (!Number.isInteger(decision.call_index) || decision.call_index < 0) {
      return res
        .status(400)
        .json({ error: 'DECISION_CALL_INDEX_REQUIRED', message: 'decision.call_index must be a non-negative integer' });
    }

    try {
      // The OWNERSHIP 404s stay the BFF's (ADR-017 D3: the session door):
      // a foreign query and a missing one share one 404, the pause's
      // existence and its id match share another. The single-use fact is
      // NOT the BFF's anymore — the agent's store gate consumes and
      // refuses atomically BEFORE its stream opens (ADR-017 D3), and its
      // 404/409/410/422 answers are relayed verbatim by the writer's
      // refusal ladder. There is no start-failure revert to run: the BFF
      // holds no single-use fact to revert. A start failure that never
      // reached the gate consumed nothing; one that died mid-gate is the
      // documented residual window (docs/agentic-wire-contract.md, the
      // residual-window note) — consumed, bounded by the TTL erasure.
      const pauseContext = await queryService.resolveAgentPause(queryId, userId, pauseId);

      // The arity honesty: this endpoint records ONE decision, and the core
      // mints one call per pause today. A pause carrying more pending calls
      // is refused naming the arity — never silently deciding the first
      // call of a set. Zero is refused too: a decision on it would burn
      // the single use before the agent's resume validation refuses the
      // coverage gap anyway (a 422-after-record round-trip for a pause that
      // can never be legally decided).
      const pendingCalls = Array.isArray(pauseContext.pause.items) ? pauseContext.pause.items.length : 0;
      if (pendingCalls !== 1) {
        return res.status(422).json({
          error: 'PAUSE_ARITY_UNSUPPORTED',
          message: `this endpoint records ONE decision and the pause carries ${pendingCalls} pending calls`
        });
      }

      // The resumed turn starts like a normal one: a fresh queries doc (the
      // paused turn's doc keeps its paused outcome and the display block),
      // the ORIGINAL question and the stored plan replayed into the run
      // body, and the SSE relayed back by the same frame machinery — the
      // response IS the resumed run's stream. No language rides the decision
      // request, so no translation legs arm: the resumed answer streams in
      // the agent's answer language (English), like an untranslated turn.
      //
      // The prior dialogue rides too: the paused doc persisted the ORIGINAL
      // request's messages (initStreamQuery's basicQueryDoc.messages), so
      // the resumed segment keeps the bounded prior dialogue instead of
      // starting from a single turn. userQuestion pins the run body's
      // question to the original text — the replayed array's last user entry
      // can be a dual-prompt swap, and the explicit question outranks the
      // scan (pickUserText's mechanism 1).
      const resumeMessages =
        Array.isArray(pauseContext.messages) && pauseContext.messages.length > 0
          ? pauseContext.messages
          : [{ role: 'user', content: pauseContext.question }];
      const resumeQueryData = {
        userId,
        sessionId: pauseContext.sessionId,
        messages: resumeMessages,
        userQuestion: pauseContext.question,
        // The ORIGINAL request's narrowing, replayed (the doc carries it —
        // basicQueryDoc.context): initStreamQuery persists it on the fresh
        // doc and buildAgentCallerContext derives `requested_labels` from
        // it, so the resumed run searches with the scope the original turn
        // was narrowed by. Empty {} (the previous literal) sent the resumed
        // run out unfiltered — an answer scoped away from by the original
        // request.
        context: pauseContext.context || {},
        ...(pauseContext.plan !== undefined ? { plan: pauseContext.plan } : {})
      };
      const { queryId: resumedQueryId, authHeaders } = await queryService.initStreamQuery(
        resumeQueryData,
        { authorization: req.headers.authorization },
        // The resume link (ADR-017 D16): the fresh doc names the paused turn
        // it continues, so analytics stop counting two unlinked documents
        // for one answer. Server-derived (the path's queryId), never the body.
        { skipFanoutCarrier: true, resumedFrom: queryId }
      );
      try {
        await proxyAgentRun({
          res,
          queryService,
          queryId: resumedQueryId,
          queryData: resumeQueryData,
          authHeaders,
          targetLanguage: '',
          translator: null,
          streamStartTime,
          handleStreamDone,
          // ADR-017 D3: the resume names the pause_id — the agent loads the
          // record from its own store, validates against it and consumes it
          // atomically BEFORE its stream opens. A refusal (404/409/410/422)
          // is the relayed JSON answer; a store outage (503) means the
          // consume never committed — both leave the pause decidable.
          resume: { pause_id: pauseId, decisions: [decision] }
        });
      } finally {
        // Any outcome where the SSE never opened leaves the JUST-CREATED
        // resumed doc as a phantom unanswered turn — a double-click or a
        // retry on a decided pause would accumulate one per attempt: a
        // pre-stream JSON refusal (non-200), a client that vanished before
        // the relay wrote anything, or a throw before any header. Delete
        // the doc THIS request created (a racing winner created and keeps
        // a different key; a retry recreates a fresh doc, so deletion can
        // never strand a retry behind a stale one).
        const unstreamed = !res.headersSent || (res.statusCode && res.statusCode !== 200);
        if (unstreamed) {
          try {
            await queryService.deleteQuery(resumedQueryId);
          } catch (cleanupError) {
            logger.warn(`could not delete the refused resumed doc ${resumedQueryId}: ${cleanupError.message}`);
          }
        }
      }
    } catch (error) {
      logger.error(`Error deciding agent pause for query ${req.params.queryId}: ${error.message}`, {
        stack: error.stack
      });
      if (res.headersSent) {
        // The relay manages its own SSE/JSON contract once headers went out;
        // there is nothing safe to write from here.
        return;
      }
      if (error.statusCode === 401) {
        // A typed auth refusal (the bearer is invalid or expired): its own
        // message is the client's to read.
        res.status(401).json({ error: 'UNAUTHENTICATED', message: error.message });
      } else if (error.statusCode && error.code) {
        res.status(error.statusCode).json({ error: error.code, message: error.message });
      } else {
        respondInternalError(res);
      }
    }
  });

=======
>>>>>>> origin/main
  async function handleStreamDone(
    queryId,
    fullResponseText,
    startTime,
    res,
    capturedMetadata,
<<<<<<< HEAD
    {
      targetLanguage = '',
      translator = null,
      skipPostStreamTranslation = false,
      alreadyFailedTranslation = false,
      translateFullAnswer = null,
      // The streaming-unit relay delivered the answer's translation
      // in-stream. The agentic frame writer passes it ONLY on an answered
      // turn — units relayed before a pause_requested carried the partial
      // pre-pause text, not the answer's translation, and a paused turn has
      // no answer to claim a delivery for. It is the 'ok'
      // translation_status's discriminator below — NOT the skip flag: a
      // paused turn skips the post-stream translation too, but nothing was
      // delivered, so no status may be claimed.
      streamingUnitsDelivered = false,
      skipRoutedGraphs = false,
      // The agentic lane (the frame writer's terminal): it records the
      // answer-translation outcome in the persisted metadata, the noagent
      // lane's vocabulary. The legacy lane keeps its deployed shape.
      agenticLane = false
    } = {}
=======
    { targetLanguage = '', translator = null, skipPostStreamTranslation = false, alreadyFailedTranslation = false } = {}
>>>>>>> origin/main
  ) {
    if (res.writableEnded || res.destroyed) return;

    // Set by whichever translation path ran: a per-unit failure upstream, or the
    // post-stream attempt below. Either way the answer the client receives is
    // the English original and it is told so on `done`.
    let translationFailed = alreadyFailedTranslation;

    const responseTime = Date.now() - startTime;
    // Source documents + grounding come from chatqna's in-stream metadata event
    // (reranker verdict + is_grounded), not from a backend-side retrieval.
    const metadata = capturedMetadata || emptyStreamMetadata();

<<<<<<< HEAD
    // A translation was asked for and the answer was not already delivered in
    // the target language: the whole answer is translated here. On the
    // agentic non-relay terminal the AGENTIC LEG executes it (the caller
    // passes `translateFullAnswer` — GPU-only, residual-budget bounded); the
    // legacy terminal keeps the request-resolved translator. The translate →
    // empty-check → catch core is the shared whole-answer helper (legacy) /
    // the leg's outcome mapping (agentic); the frame write and the logging
    // stay here (delivery-mode specific).
    const translationExpected = wantsTranslation(targetLanguage);
    const translateNow = !skipPostStreamTranslation && translationExpected && Boolean(fullResponseText);

    // The answer-translation outcome, presence-keyed (the noagent lane's
    // vocabulary): 'ok' when a translation was delivered, 'failed' when one
    // was attempted and failed, absent when none was asked for. The agentic
    // lane records it, so a restored conversation derives the same fact the
    // live stream carried. The legacy lane's metadata keeps its deployed
    // shape.
    //
    // The RELAY path knows its outcome here (the translated units were the
    // delivery, or a unit failed); the leg path's outcome lands with its
    // result below.
    if (agenticLane) {
      if (alreadyFailedTranslation) {
        metadata.translation_status = 'failed';
      } else if (streamingUnitsDelivered && translationExpected && /\S/.test(fullResponseText)) {
        metadata.translation_status = 'ok';
      }
    }

    // The metadata frame comes FIRST: the sources, the confidence and the
    // grounding status must reach the client with the answer, not after the
    // translation settled (the leg's window is the translation reserve —
    // tens of seconds are legal). The leg's V05 status therefore rides the
    // DONE frame below, and the persisted doc carries it too.
    //
    // The frame carries the CLIENT projection of the metadata: the pause
    // state's server-side pair (the continuation, keyed by `pause_id`, and
    // the single-use fact) lives in the agent's own store — never on the
    // wire, never in the persisted doc (ADR-017 D3). The `metadata` object
    // itself keeps the display block: finalizeStreamQuery below persists
    // it, so the strip must never mutate it.
    res.write(`data: ${JSON.stringify({ type: 'metadata', ...clientFacingMetadata(metadata), responseTime })}\n\n`);

    if (translateNow) {
      // Both delivery cores are fail-soft — translateWholeAnswer (legacy) by
      // its own contract, the leg's bound translator by the leg module's
      // never-raises helper — so no caller-side guard lives here: the English
      // text stands on any failure and the failure travels on `done`.
      const result = translateFullAnswer
        ? await translateFullAnswer(fullResponseText)
        : await translateWholeAnswer(translator, fullResponseText);
      if (result.accounting) {
        // The leg's accounting is the observable record of WHY the answer is
        // in its language, and the V05 status rides the DONE frame (the live
        // carrier) and the persisted doc (the durable one). Its presence
        // alone discriminates the leg path: the legacy core never returns one.
        logger.info('QueryService.agentic_translation_accounting', { queryId, accounting: result.accounting });
        // The ANSWER-side status under its own key: `query_translation_status`
        // is the legacy lane's persisted key for the QUERY-side fact (what
        // the history translator fed the embedder), and the two must never
        // share a name in the stored docs. The done frame's live carrier
        // keeps its key (agentic-only: the legacy done frame never carries a
        // translation status).
        metadata.answer_translation_status = result.queryTranslationStatus;
        // The leg's own spend (ADR-017 D5, #2409): the datum the leg
        // module now returns in its accounting, persisted at the metadata
        // root beside the block. Presence-keyed: a skipped or zero-call
        // leg persisted nothing.
        if (result.accounting.leg_usage) {
          metadata.translation_usage = result.accounting.leg_usage;
        }
      }
      if (agenticLane) {
        if (result.failed) {
          metadata.translation_status = 'failed';
        } else if (result.text) {
          metadata.translation_status = 'ok';
        }
      }
      if (result.failed) {
        const reason = result.error
          ? result.error.message
          : result.accounting
            ? `${result.accounting.outcome} (${result.queryTranslationStatus})`
            : null;
        if (reason) {
          // Not an `error` frame. The client treats that as terminal and stops
          // reading, and reports the whole system as down — neither is true when
          // only the translator failed and the answer is complete in English.
          // The outcome travels on `done` instead, where the client already
          // expects the stream to end.
          logger.warn('QueryService.stream_translation_failed', { queryId, error: reason });
        } else {
=======
    res.write(`data: ${JSON.stringify({ type: 'metadata', ...metadata, responseTime })}\n\n`);

    // A translation was asked for and the answer was not already delivered in
    // the target language: the whole answer is translated here. The translator
    // is the one the request resolved — the languages cannot change between
    // the start of a request and the end of its answer.
    const translationExpected = wantsTranslation(targetLanguage);
    if (!skipPostStreamTranslation && translationExpected && fullResponseText) {
      try {
        if (!translator) {
          throw new Error('no translator was prepared for the requested language');
        }
        const translated = await translator.translate(fullResponseText);
        if (!translated || !translated.trim()) {
>>>>>>> origin/main
          // The model returned nothing. The answer the client already has is
          // the English one; writing an empty translation frame would replace
          // it with nothing. The failure travels on `done` instead.
          logger.warn(
            `QueryService.stream_translation_empty: (lang=${languageForLog(targetLanguage)}, answerLen=${fullResponseText.length})`,
            { queryId }
          );
<<<<<<< HEAD
        }
        translationFailed = true;
      } else if (result.text && !res.writableEnded && !res.destroyed) {
        // The client may have gone while the translation ran: a frame
        // written to a response that is over is an error nobody reads. (A
        // skip delivers no translation frame — the English answer stays.)
        res.write(`data: ${JSON.stringify({ type: 'translation', content: result.text })}\n\n`);
=======
          translationFailed = true;
        } else if (!res.writableEnded && !res.destroyed) {
          // The client may have gone while the translation ran: a frame
          // written to a response that is over is an error nobody reads.
          res.write(`data: ${JSON.stringify({ type: 'translation', content: translated })}\n\n`);
        }
      } catch (error) {
        // Not an `error` frame. The client treats that as terminal and stops
        // reading, and reports the whole system as down — neither is true when
        // only the translator failed and the answer is complete in English.
        // The outcome travels on `done` instead, where the client already
        // expects the stream to end.
        logger.warn('QueryService.stream_translation_failed', { queryId, error: error.message });
        translationFailed = true;
>>>>>>> origin/main
      }
    }

    try {
<<<<<<< HEAD
      // The options object rides only when the skip is set — the legacy
      // terminal's call keeps its exact legacy arity (the flag-off surface
      // stays byte-parity, mocks included).
      await queryService.finalizeStreamQuery(
        queryId,
        fullResponseText,
        responseTime,
        metadata,
        ...(skipRoutedGraphs ? [{ skipRoutedGraphs }] : [])
      );
=======
      await queryService.finalizeStreamQuery(queryId, fullResponseText, responseTime, metadata);
>>>>>>> origin/main
    } catch (error) {
      logger.error('QueryService.stream_finalize_failed', { queryId, error: error.message });
    }

    if (res.writableEnded || res.destroyed) {
      // The response is over — the client gave up while the answer was being
      // translated. Nothing is left to write, and writing anyway is an error
      // nobody reads.
      logger.info('QueryService.stream_client_gone', { queryId });
      return;
    }

<<<<<<< HEAD
    // The V05 status rides the DONE frame when the leg produced one: the
    // metadata frame was written before the translation settled (the sources
    // must not wait for it), so the done frame is the client's live carrier.
    // Only the agentic lane runs the leg; the persisted status lives under
    // `answer_translation_status` (the lane's own key — `query_translation_status`
    // stays the legacy lane's query-side fact). The legacy done frame stays
    // byte-identical.
    const doneFrame = { type: 'done', queryId, translationFailed };
    if (agenticLane && metadata.answer_translation_status) {
      doneFrame.queryTranslationStatus = metadata.answer_translation_status;
    }
    res.write(`data: ${JSON.stringify(doneFrame)}\n\n`);
=======
    res.write(`data: ${JSON.stringify({ type: 'done', queryId, translationFailed })}\n\n`);
>>>>>>> origin/main
    res.end();
    logger.info('QueryService.stream_complete', { queryId, responseTime });
  }

  /**
   * @swagger
   * "/api/queries":
   *   post:
   *     summary: Create a new query
   *     description: Creates a new query and records it in analytics. Supports single-message or full conversation modes.
   *     tags: [Queries]
   *     security:
   *       - KeycloakOAuth2: ['openid']
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required:
   *               - sessionId
   *             properties:
   *               sessionId:
   *                 type: string
   *                 description: ID of the current session
   *               text:
   *                 type: string
   *                 description: The query text (required for single-message mode)
   *               messages:
   *                 type: array
   *                 items:
   *                   type: object
   *                   properties:
   *                     role:
   *                       type: string
   *                       enum: [user, assistant]
   *                     content:
   *                       type: string
   *                 description: Full conversation history (required for conversation mode)
   *               context:
   *                 $ref: '#/components/schemas/QueryContext'
   *               contextOption:
   *                 type: string
   *                 enum: [single-message, conversation-with-context-labels]
   *                 default: single-message
   *                 description: Query mode (defaults to env or single-message)
   *               categoryId:
   *                 type: string
   *                 description: Category ID for the query
   *               serviceId:
   *                 type: string
   *                 description: Service ID for the query
   *               timestamp:
   *                 type: string
   *                 format: date-time
   *                 description: Timestamp for the query (defaults to now)
   *     responses:
   *       201:
   *         description: Query created successfully
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 _key:
   *                   type: string
   *                 userId:
   *                   type: string
   *                 sessionId:
   *                   type: string
   *                 timestamp:
   *                   type: string
   *                 isAnswered:
   *                   type: boolean
   *                 categoryId:
   *                   type: string
   *                 serviceId:
   *                   type: string
   *                 responseTime:
   *                   type: integer
   *                 contextOption:
   *                   type: string
   *                 text:
   *                   type: string
   *                 response:
   *                   type: string
   *       400:
   *         description: |
   *           Missing required fields, invalid contextOption, or a language
   *           the deployment cannot serve. A refused language stops the
   *           request before anything is generated: the answer is never
   *           returned in another language than the one asked for.
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 error:
   *                   type: string
   *                   example: UNSUPPORTED_LANGUAGE
   *                 message:
   *                   type: string
   *                   example: Unsupported target language
   *       500:
   *         description: Server error
   */
  router.post('/', async (req, res) => {
    try {
      const userId = req.user?.iss_sub;
      if (!userId) {
        return res.status(401).json({ error: 'UNAUTHENTICATED', message: 'User not authenticated' });
      }
      const queryData = { ...req.body, userId };
<<<<<<< HEAD
      const targetLanguage = requestedTargetLanguage(queryData);
      // The guarded agentic branch decides the language
      // resolution. BOTH entries only check the language here (an
      // unsupported one is refused): the agentic JSON path translates the
      // WHOLE ANSWER post-run through the agentic translation leg (see
      // runAgentJsonTurn), and the legacy path's answer is translated by the
      // chatqna service server-side — a request-resolved translator would be
      // one neither path uses. The routing helper is the ONLY way the agentic
      // entry is exposed.
      const refusal = await refuseUnsupportedLanguage(targetLanguage);
      if (refusal) {
        return res.status(400).json(refusal);
      }
      const agenticEntry = isAgentPathEnabled();
      logger.info(`Creating query for user ${userId}`);
      // ONE call: the options exist only on the agentic entry (undefined = no
      // options — the flag-off call reads exactly as before).
      const options = agenticEntry ? { targetLanguage } : undefined;
      const query = await queryService.createQuery(queryData, { authorization: req.headers.authorization }, options);
      res.status(201).json(query);
    } catch (error) {
      // A caller error is an expected outcome, not a fault: the admin
      // error-rate tile counts ERROR lines.
      if (isClientError(error)) {
        logger.warn(`Error creating query: ${error.message}`);
      } else {
        logger.error(`Error creating query: ${error.message}`, { stack: error.stack });
      }
=======
      // The language the client asked for, checked before the query is
      // created: a language the deployment cannot serve is refused, not
      // answered in another language. The answer of this path is translated
      // by the chatqna service, so the backend only checks the language.
      const refusal = await refuseUnsupportedLanguage(requestedTargetLanguage(queryData));
      if (refusal) {
        return res.status(400).json(refusal);
      }
      logger.info(`Creating query for user ${userId}`);
      const query = await queryService.createQuery(queryData, { authorization: req.headers.authorization });
      res.status(201).json(query);
    } catch (error) {
      logger.error(`Error creating query: ${error.message}`, { stack: error.stack });
>>>>>>> origin/main
      // Review 2026-10-29 round 3: a bearer failure caught while resolving the
      // OKF fan-out posture (OkfAuthzUnauthorizedError, statusCode 401)
      // propagates — the same error already maps to 401 on the streaming path;
      // wrapping it in a 500 here mislabelled an invalid request as a server
      // fault.
      if (error.statusCode === 401) {
        return res.status(401).json({ error: 'UNAUTHENTICATED', message: error.message });
      }
<<<<<<< HEAD
      // The agentic JSON errors are typed (AgentJsonTurnError):
      // the passthrough statuses (429/503/422), the 504 upstream-timeout
      // answer and the 502s carry their exact JSON error contract in `body`
      // and are answered verbatim. The CLASS gate, not a statusCode+body
      // shape check: a future legacy typed error carrying statusCode+body
      // (the VlUnavailableError pattern) must keep the legacy 500 shape, not
      // be answered verbatim by accident.
      if (error instanceof AgentJsonTurnError) {
        for (const [header, value] of Object.entries(error.headers || {})) {
          res.set(header, String(value));
        }
        return res.status(error.statusCode).json(error.body);
      }
      // The general typed-error passthrough (the streaming path
      // applies the same mapping): the error declares its own status and
      // machine-readable code — an intentional, named state never renders
      // as the 500 "unexpected server fault" class below. Second, after the
      // class gate: the two captures are disjoint (AgentJsonTurnError
      // carries `body`, never `code`).
      if (error.statusCode && error.code) {
        return res.status(error.statusCode).json({ error: error.code, message: error.message });
      }
      // A CALLER error without a machine code (a ValidationError): it names
      // what the caller must fix, so it keeps its own status and message.
      // No query id exists yet: the failure precedes the query's creation.
      if (respondTypedError(res, error, 'QueryService.create_query_client_error')) {
        return;
      }
      respondInternalError(res);
=======
      res.status(500).json({ message: error.message });
>>>>>>> origin/main
    }
  });

  /**
   * @swagger
   * "/api/queries/{queryId}":
   *   get:
   *     summary: Get query by ID
   *     description: Retrieves a query by its unique identifier
   *     tags: [Queries]
   *     security:
   *       - KeycloakOAuth2: ['openid']
   *     parameters:
   *       - in: path
   *         name: queryId
   *         required: true
   *         schema:
   *           type: string
   *         description: Query ID
   *     responses:
   *       200:
   *         description: Query retrieved successfully
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 _key:
   *                   type: string
   *                 userId:
   *                   type: string
   *                 sessionId:
   *                   type: string
   *                 timestamp:
   *                   type: string
   *                 isAnswered:
   *                   type: boolean
   *                 categoryId:
   *                   type: string
   *                 serviceId:
   *                   type: string
   *                 responseTime:
   *                   type: integer
   *                 contextOption:
   *                   type: string
   *                 text:
   *                   type: string
   *                 response:
   *                   type: string
<<<<<<< HEAD
   *       401:
   *         description: Unauthorized
=======
>>>>>>> origin/main
   *       404:
   *         description: Query not found
   *       500:
   *         description: Server error
   */
  router.get('/:queryId', async (req, res) => {
    try {
<<<<<<< HEAD
      const userId = req.user?.iss_sub;
      if (!userId) {
        return res.status(401).json({ error: 'UNAUTHENTICATED', message: 'User not authenticated' });
      }
      logger.info(`Fetching query with ID: ${req.params.queryId}`);
      const query = await ownedQueryOr404(req.params.queryId, userId);
      res.json(clientFacingQuery(query));
    } catch (error) {
      // A typed client outcome (the service's own NotFoundError for a
      // genuine miss) renders its own statusCode and message; anything
      // else stays the 500 unexpected-fault class.
      if (respondTypedError(res, error, 'QueryService.query_get_typed_error', req.params.queryId)) {
        return;
      }
      logger.error(`Error getting query ${req.params.queryId}: ${error.message}`, { stack: error.stack });
      // A client-range statusCode (the store's typed 404, a bearer failure
      // that is not an AppError) is kept - the swagger documents it. A 5xx
      // stays the fault class: a server error must not dress itself as its
      // own answer.
      if (error.statusCode && error.statusCode < 500) {
        return res.status(error.statusCode).json({ message: error.message });
      }
      respondInternalError(res);
=======
      logger.info(`Fetching query with ID: ${req.params.queryId}`);
      const query = await queryService.getQuery(req.params.queryId);
      res.json(query);
    } catch (error) {
      logger.error(`Error getting query ${req.params.queryId}: ${error.message}`, { stack: error.stack });
      // The store answers a typed 404: keep it (the swagger documents it).
      if (error.statusCode) return res.status(error.statusCode).json({ message: error.message });
      res.status(500).json({ message: error.message });
>>>>>>> origin/main
    }
  });

  /**
   * @swagger
   * "/api/queries/{queryId}/feedback":
   *   post:
   *     summary: Add feedback to a query
   *     description: Adds user feedback to a query and records it in analytics
   *     tags: [Queries]
   *     security:
   *       - KeycloakOAuth2: ['openid']
   *     parameters:
   *       - in: path
   *         name: queryId
   *         required: true
   *         schema:
   *           type: string
   *         description: Query ID
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required:
   *               - rating
   *             properties:
   *               rating:
   *                 type: number
   *                 minimum: 1
   *                 maximum: 5
   *                 description: Rating from 1 to 5
   *               comment:
   *                 type: string
   *                 description: Optional feedback comment
   *     responses:
   *       200:
   *         description: Feedback added successfully
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 _key:
   *                   type: string
   *                 userId:
   *                   type: string
   *                 sessionId:
   *                   type: string
   *                 timestamp:
   *                   type: string
   *                 isAnswered:
   *                   type: boolean
   *                 categoryId:
   *                   type: string
   *                 serviceId:
   *                   type: string
   *                 responseTime:
   *                   type: integer
   *                 contextOption:
   *                   type: string
   *                 text:
   *                   type: string
   *                 response:
   *                   type: string
   *                 feedback:
   *                   type: object
   *                   properties:
   *                     rating:
   *                       type: number
   *                     comment:
   *                       type: string
   *       400:
   *         description: Missing required fields
   *       404:
   *         description: Query not found
   *       500:
   *         description: Server error
   */
<<<<<<< HEAD
  router.post('/:queryId/feedback', async (req, res) => {
    try {
      const userId = callerIdOr401(req, res);
      if (userId === null) {
        return;
      }
      logger.info(`Adding feedback to query ${req.params.queryId}`);
      // The ownership gate before the write: a foreign query is refused with
      // the shared 404, never mutated.
      await ownedQueryOr404(req.params.queryId, userId);
      const query = await queryService.addFeedback(req.params.queryId, req.body);
      res.json(clientFacingQuery(query));
    } catch (error) {
      if (respondTypedError(res, error, 'QueryService.feedback_typed_error', req.params.queryId)) {
        return;
      }
      logger.error(`Error adding feedback to query ${req.params.queryId}: ${error.message}`, { stack: error.stack });
      respondInternalError(res);
=======
  router.post('/:queryId/feedback', async (req, res, next) => {
    try {
      logger.info(`Adding feedback to query ${req.params.queryId}`);
      const query = await queryService.addFeedback(req.params.queryId, req.body);
      res.json(query);
    } catch (error) {
      logger.error(`Error adding feedback to query ${req.params.queryId}: ${error.message}`, { stack: error.stack });
      next(error);
>>>>>>> origin/main
    }
  });

  /**
   * @swagger
   * "/api/queries/{queryId}/answered":
   *   patch:
   *     summary: Mark query as answered
   *     description: Marks a query as answered and updates response time
   *     tags: [Queries]
   *     security:
   *       - KeycloakOAuth2: ['openid']
   *     parameters:
   *       - in: path
   *         name: queryId
   *         required: true
   *         schema:
   *           type: string
   *         description: ID of the query to update.
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required:
   *               - responseTime
   *             properties:
   *               responseTime:
   *                 type: integer
   *                 description: Response time in milliseconds.
   *           example:
   *             responseTime: 250
   *     responses:
   *       200:
   *         description: Query marked as answered successfully.
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 _key:
   *                   type: string
   *                 isAnswered:
   *                   type: boolean
   *                 responseTime:
   *                   type: integer
   *       400:
   *         description: Response time is required.
   *       404:
   *         description: Query not found.
   *       500:
   *         description: Server error.
   */
<<<<<<< HEAD
  router.patch('/:queryId/answered', async (req, res) => {
    try {
      const userId = callerIdOr401(req, res);
      if (userId === null) {
        return;
      }
=======
  router.patch('/:queryId/answered', async (req, res, next) => {
    try {
>>>>>>> origin/main
      const { queryId } = req.params;
      const { responseTime } = req.body;

      if (!responseTime && responseTime !== 0) {
        return res.status(400).json({ message: 'Response time is required' });
      }

<<<<<<< HEAD
      // The ownership gate before the write: a foreign query is refused with
      // the shared 404, never mutated.
      await ownedQueryOr404(queryId, userId);
=======
>>>>>>> origin/main
      const updatedQuery = await queryService.markQueryAsAnswered(queryId, responseTime);

      // The documented shape of this endpoint (swagger): exactly these three.
      res.json({
        _key: updatedQuery._key,
        isAnswered: updatedQuery.isAnswered,
        responseTime: updatedQuery.responseTime
      });
    } catch (error) {
<<<<<<< HEAD
      if (respondTypedError(res, error, 'QueryService.answered_typed_error', req.params.queryId)) {
        return;
      }
      logger.error(`Error marking query ${req.params.queryId} as answered: ${error.message}`, { stack: error.stack });
      respondInternalError(res);
=======
      logger.error(`Error marking query ${req.params.queryId} as answered: ${error.message}`, { stack: error.stack });
      next(error);
>>>>>>> origin/main
    }
  });

  /**
   * @swagger
   * "/api/queries":
   *   get:
   *     summary: Search queries
   *     description: Searches queries based on various criteria with pagination
   *     tags: [Queries]
   *     security:
   *       - KeycloakOAuth2: ['openid']
   *     parameters:
   *       - in: query
   *         name: limit
   *         schema:
   *           type: integer
   *           default: 20
   *         description: Number of queries per page
   *       - in: query
   *         name: offset
   *         schema:
   *           type: integer
   *           default: 0
   *         description: Offset for pagination
   *       - in: query
   *         name: sessionId
   *         schema:
   *           type: string
   *         description: Filter by session ID
   *       - in: query
   *         name: text
   *         schema:
   *           type: string
   *         description: Filter by text content
   *       - in: query
   *         name: categoryId
   *         schema:
   *           type: string
   *         description: Filter by category ID
   *       - in: query
   *         name: serviceId
   *         schema:
   *           type: string
   *         description: Filter by service ID
   *       - in: query
   *         name: isAnswered
   *         schema:
   *           type: boolean
   *         description: Filter by answered status
   *       - in: query
   *         name: startDate
   *         schema:
   *           type: string
   *           format: date-time
   *         description: Filter by start date
   *       - in: query
   *         name: endDate
   *         schema:
   *           type: string
   *           format: date-time
   *         description: Filter by end date
   *     responses:
   *       200:
   *         description: Search results with pagination
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 queries:
   *                   type: array
   *                   items:
   *                     type: object
   *                     properties:
   *                       _key:
   *                         type: string
   *                       userId:
   *                         type: string
   *                       sessionId:
   *                         type: string
   *                       timestamp:
   *                         type: string
   *                       isAnswered:
   *                         type: boolean
   *                       categoryId:
   *                         type: string
   *                       serviceId:
   *                         type: string
   *                       responseTime:
   *                         type: integer
   *                       contextOption:
   *                         type: string
   *                       text:
   *                         type: string
   *                       response:
   *                         type: string
   *                 pagination:
   *                   type: object
   *                   properties:
   *                     total:
   *                       type: integer
   *                     limit:
   *                       type: integer
   *                     offset:
   *                       type: integer
   *                     pages:
   *                       type: integer
   *                     currentPage:
   *                       type: integer
   *       500:
   *         description: Server error
   */
  router.get('/', async (req, res) => {
    try {
      const userId = req.user?.iss_sub;
      if (!userId) {
        return res.status(401).json({ error: 'UNAUTHENTICATED', message: 'User not authenticated' });
      }
      const { limit, offset, ...criteria } = req.query;
      criteria.userId = userId;
      const parsedLimit = parsePositiveInt(limit, 20, { min: 1, max: 100 });
      const parsedOffset = parsePositiveInt(offset, 0, { min: 0 });
      logger.info(`Searching queries for user ${userId}, limit: ${parsedLimit}, offset: ${parsedOffset}`);
      const results = await queryService.searchQueries(criteria, parsedLimit, parsedOffset);
<<<<<<< HEAD
      // The strip on every listed row: the pause block's server-side pair
      // never leaves the server, ownership or not (ADR-015 D3).
      res.json({ ...results, queries: (results.queries || []).map(clientFacingQuery) });
    } catch (error) {
      logger.error(`Error searching queries: ${error.message}`, { stack: error.stack });
      respondInternalError(res);
=======
      res.json(results);
    } catch (error) {
      logger.error(`Error searching queries: ${error.message}`, { stack: error.stack });
      res.status(500).json({ message: error.message });
>>>>>>> origin/main
    }
  });

  /**
   * @swagger
   * "/api/queries/{queryId}/conversations":
   *   get:
   *     summary: Get conversations for a query
   *     description: Retrieves all conversations associated with a specific query
   *     tags: [Queries]
   *     security:
   *       - KeycloakOAuth2: ['openid']
   *     parameters:
   *       - in: path
   *         name: queryId
   *         required: true
   *         schema:
   *           type: string
   *         description: Query ID
   *     responses:
   *       200:
   *         description: Conversations associated with the query
   *         content:
   *           application/json:
   *             schema:
   *               type: array
   *               items:
   *                 type: object
<<<<<<< HEAD
   *       401:
   *         description: Unauthorized - missing identity
   *       404:
   *         description: Query not found (a foreign query answers the same 404 as a missing one)
   *       500:
   *         description: Server error
   */
  router.get('/:queryId/conversations', async (req, res) => {
=======
   *       404:
   *         description: Query not found
   *       500:
   *         description: Server error
   */
  router.get('/:queryId/conversations', async (req, res, next) => {
>>>>>>> origin/main
    try {
      logger.info(`Getting conversations for query ${req.params.queryId}`);
      const userId = req.user?.iss_sub;
      if (!userId) {
<<<<<<< HEAD
        return res.status(401).json({ error: 'UNAUTHENTICATED', message: 'User not authenticated' });
=======
        return res.status(400).json({
          success: false,
          message: 'User ID is required'
        });
>>>>>>> origin/main
      }
      const conversations = await queryService.getConversationsForQuery(req.params.queryId, userId);
      res.json(conversations);
    } catch (error) {
<<<<<<< HEAD
      // The service answers a foreign query and a missing one with the SAME
      // typed 404 (existence is never revealed) and a transport fault with
      // its own error class.
      if (respondTypedError(res, error, 'QueryService.query_conversations_typed_error', req.params.queryId)) {
        return;
=======
      if (error.message === 'Access denied') {
        return res.status(403).json({ success: false, message: 'Access denied' });
>>>>>>> origin/main
      }
      logger.error(`Error getting conversations for query ${req.params.queryId}: ${error.message}`, {
        stack: error.stack
      });
<<<<<<< HEAD
      respondInternalError(res);
=======
      next(error);
>>>>>>> origin/main
    }
  });

  /**
   * @swagger
   * "/api/queries/{queryId}/conversation":
   *   post:
   *     summary: Create conversation from query
   *     description: Creates a new conversation based on an existing query
   *     tags: [Queries]
   *     security:
   *       - KeycloakOAuth2: ['openid']
   *     parameters:
   *       - in: path
   *         name: queryId
   *         required: true
   *         schema:
   *           type: string
   *         description: Query ID
   *     requestBody:
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               title:
   *                 type: string
   *                 description: Optional title for the conversation
   *               responseText:
   *                 type: string
   *                 description: Optional response text to include
   *               tags:
   *                 type: array
   *                 items:
   *                   type: string
   *                 description: Optional tags for the conversation
   *     responses:
   *       201:
   *         description: Conversation created successfully
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 conversation:
   *                   type: object
   *       404:
   *         description: Query not found
   *       500:
   *         description: Server error
   */
<<<<<<< HEAD
  router.post('/:queryId/conversation', async (req, res) => {
    try {
      const userId = req.user?.iss_sub;
      if (!userId) {
        return res.status(401).json({ error: 'UNAUTHENTICATED', message: 'User not authenticated' });
      }
=======
  router.post('/:queryId/conversation', async (req, res, next) => {
    try {
>>>>>>> origin/main
      const { queryId } = req.params;
      // The ownership edge needs the user document key; the body does not carry it.
      const options = { ...req.body, userKey: req.user?._key };

      logger.info(`Creating conversation from query ${queryId} with options: ${JSON.stringify(options)}`);

<<<<<<< HEAD
      // The ownership gate lives in the service chain: the caller's id
      // travels down and the FIRST gate is the ownership-filtered read in
      // QueryService.createConversationFromQuery (#2423), where a foreign
      // query and a missing one share ONE 404 (the #2401/#2416 idiom) — the
      // victim's text never reaches the caller's conversation.
      const result = await queryService.createConversationFromQuery(queryId, options, userId);
      res.status(201).json(result);
    } catch (error) {
      if (respondTypedError(res, error, 'QueryService.conversation_create_typed_error', req.params.queryId)) {
        return;
      }
      logger.error(`Error creating conversation from query ${req.params.queryId}: ${error.message}`, {
        stack: error.stack
      });
      respondInternalError(res);
=======
      const result = await queryService.createConversationFromQuery(queryId, options);
      res.status(201).json(result);
    } catch (error) {
      logger.error(`Error creating conversation from query ${req.params.queryId}: ${error.message}`, {
        stack: error.stack
      });
      next(error);
>>>>>>> origin/main
    }
  });

  /**
   * @swagger
   * "/api/queries/{queryId}/link/{messageId}":
   *   post:
   *     summary: Link query to message
   *     description: Creates a link between a query and an existing message
   *     tags: [Queries]
   *     security:
   *       - KeycloakOAuth2: ['openid']
   *     parameters:
   *       - in: path
   *         name: queryId
   *         required: true
   *         schema:
   *           type: string
   *         description: Query ID
   *       - in: path
   *         name: messageId
   *         required: true
   *         schema:
   *           type: string
   *         description: Message ID
   *     requestBody:
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               responseType:
   *                 type: string
   *                 default: primary
   *                 description: Type of response (primary, followup, etc.)
   *               confidenceScore:
   *                 type: number
   *                 default: 1.0
   *                 description: Confidence score for the relationship
   *     responses:
   *       200:
   *         description: Link created successfully
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *       404:
   *         description: Query or message not found
   *       500:
   *         description: Server error
   */
<<<<<<< HEAD
  router.post('/:queryId/link/:messageId', async (req, res) => {
    try {
      const userId = req.user?.iss_sub;
      if (!userId) {
        return res.status(401).json({ error: 'UNAUTHENTICATED', message: 'User not authenticated' });
      }
=======
  router.post('/:queryId/link/:messageId', async (req, res, next) => {
    try {
>>>>>>> origin/main
      const { queryId, messageId } = req.params;
      const options = req.body;

      logger.info(`Linking query ${queryId} to message ${messageId} with options: ${JSON.stringify(options)}`);

<<<<<<< HEAD
      // The ownership gate before the link write: a foreign query and a
      // missing one share ONE 404 (the #2401/#2416 idiom), behind the same
      // work — the gate is the router's shared one, so the link route does
      // not resolve-then-compare on its own (#2423).
      await ownedQueryOr404(queryId, userId);

      const result = await queryService.linkQueryToMessage(queryId, messageId, options, req.user._key);
      res.json(result);
    } catch (error) {
      if (respondTypedError(res, error, 'QueryService.query_link_typed_error', req.params.queryId)) {
        return;
      }
      logger.error(`Error linking query ${req.params.queryId} to message ${req.params.messageId}: ${error.message}`, {
        stack: error.stack
      });
      respondInternalError(res);
=======
      const result = await queryService.linkQueryToMessage(queryId, messageId, options);
      res.json(result);
    } catch (error) {
      logger.error(`Error linking query ${req.params.queryId} to message ${req.params.messageId}: ${error.message}`, {
        stack: error.stack
      });
      next(error);
>>>>>>> origin/main
    }
  });

  return router;
};
