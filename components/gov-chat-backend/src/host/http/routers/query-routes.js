const express = require('express');
const router = express.Router();
const { keycloakAuthMiddleware } = require('../middleware/keycloak-auth-middleware');
const { logger } = require('../../../../shared-lib');
const translationService = require('../../chat/translation-service');
const { languageForLog } = require('../../../domain/translation/language-log');
const { isUnsupportedLanguage, unsupportedLanguageBody } = require('../../../domain/translation/unsupported-language');
const { proxyAgentRun } = require('../../../../services/agent-frame-writer');
const { AgentJsonTurnError } = require('../../../../services/agent-json-result');
const {
  emptyStreamMetadata,
  clientFacingMetadata,
  SEAM_NO_ANSWER_MESSAGE,
  AGENT_SERVICE_TIMEOUT_MESSAGE
} = require('../../../../services/agent-run-contract');
const { normalizeRequestedLanguage, wantsTranslation } = require('../../../domain/translation/language-request');
const { writeSSEFrame } = require('../../../domain/sse-frame');
const { parsePositiveInt } = require('../../../../shared-lib');
const { NotFoundError, isClientError } = require('../../../domain/errors');
const { respondInternalError } = require('../internal-error');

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
 * This is the language check of the non-streaming entry: its whole-answer
 * translation runs through the agentic translation leg inside the turn, so it
 * does not consume a request-resolved translator and preparing one here would
 * build one the path never uses.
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

// Metadata persisted when the agent stream sent no metadata event (stream
// error, or the answer ended before the envelope). One factory, so the two
// call sites cannot drift into storing different key sets for the same kind
// of query.
// The factory's ONE home is the shared agent-run contract module
// (services/agent-run-contract.js) — the non-streaming JSON consumer
// assembles the same base shape, so the definition moved there and this file
// imports it. The field conventions are documented beside the definition.

module.exports = (queryService) => {
  // Apply authentication middleware to all routes
  router.use(keycloakAuthMiddleware.authenticate);

  /**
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
  router.patch('/:queryId/responsetime', async (req, res) => {
    try {
      const userId = callerIdOr401(req, res);
      if (userId === null) {
        return;
      }
      const { queryId } = req.params;
      const { responseTime } = req.body;

      if (!responseTime && responseTime !== 0) {
        return res.status(400).json({ message: 'Response time is required' });
      }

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
   *               userQuestion:
   *                 type: string
   *                 description: Visible text of the last user turn, when messages carries a different (hidden) prompt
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
    // stream completion — including fan-out posture resolution, retrieval,
    // rerank and queueing.
    const streamStartTime = Date.now();
    const streamingEnabled = process.env.CHAT_STREAMING_ENABLED !== 'false';
    if (!streamingEnabled) {
      return res.status(501).json({
        error: 'STREAMING_DISABLED',
        message: 'SSE streaming is disabled. Set CHAT_STREAMING_ENABLED=true to enable.'
      });
    }

    const userId = req.user?.iss_sub;
    if (!userId) {
      return res.status(401).json({ error: 'UNAUTHENTICATED', message: 'User not authenticated' });
    }

    const queryData = { ...req.body, userId };

    // The language the client asked for, resolved once: the same resolution
    // decides whether the request is refused and translates the answer.
    const targetLanguage = requestedTargetLanguage(queryData);
    const { refusal, translator } = await resolveRequestLanguage(targetLanguage);
    if (refusal) {
      return res.status(400).json(refusal);
    }

    try {
      // The agent entry resolves the fan-out posture ONCE, in the frame
      // writer (the CallerContext assembly).
      const { queryId, authHeaders } = await queryService.initStreamQuery(queryData, {
        authorization: req.headers.authorization
      });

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
    } catch (error) {
      logger.error('QueryService.stream_setup_error', { error: error.message });
      if (res.writableEnded || res.destroyed) {
        // The client is already gone: the answer would be written to a
        // destroyed socket — an error nobody reads.
        return;
      }
      // The awaited run (proxyAgentRun) owns its own frame state and its own
      // wording on every path it handles; an escape reaching this catch
      // answers the no-answer sentence. A caller error keeps its own message.
      const message = SEAM_NO_ANSWER_MESSAGE;
      if (!res.headersSent) {
        if (error.statusCode === 401) {
          // An expired/invalid bearer caught during fan-out
          // resolution propagates as 401.
          res.status(401).json({ error: 'UNAUTHENTICATED', message: error.message });
        } else if (error.statusCode && error.code) {
          // Typed-error passthrough, the repo's general contract: the error
          // declares its own status and machine-readable code, so an
          // intentional, named state never renders as the 500
          // unexpected-fault class below.
          res.status(error.statusCode).json({ error: error.code, message: error.message });
        } else if (error.code === 'ECONNABORTED' || error.code === 'ERR_CANCELED') {
          res.status(504).json({ error: 'CHATQNA_UNAVAILABLE', message: AGENT_SERVICE_TIMEOUT_MESSAGE });
        } else if (respondTypedError(res, error, 'QueryService.stream_client_error')) {
          // A CALLER error (the 400 of an invalid request): it names what
          // the caller must fix. It is not an internal diagnostic and never
          // an upstream failure — the upstream was never called. (No query
          // id in the log: the failure precedes the query's own creation.)
        } else {
          res.status(500).json({ error: 'STREAM_ERROR', message });
        }
      } else {
        // The same contract on the SSE frame.
        writeSSEFrame(res, { type: 'error', message, code: 'STREAM_ERROR' });
        res.end();
      }
    }
  });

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
        { resumedFrom: queryId }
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

  async function handleStreamDone(
    queryId,
    fullResponseText,
    startTime,
    res,
    capturedMetadata,
    {
      targetLanguage = '',
      alreadyFailedTranslation = false,
      // The post-stream whole-answer translator, or null when the translation
      // must not run. Its presence is the trigger: the caller builds it only
      // for an answered, non-relayed turn a translation was asked for.
      translateFullAnswer = null,
      // The streaming-unit relay delivered the answer's translation
      // in-stream. The agentic frame writer passes it ONLY on an answered
      // turn — units relayed before a pause_requested carried the partial
      // pre-pause text, not the answer's translation, and a paused turn has
      // no answer to claim a delivery for. It is the 'ok'
      // translation_status's discriminator below — NOT the translation's
      // trigger: a paused turn translates nothing too, but nothing was
      // delivered, so no status may be claimed.
      streamingUnitsDelivered = false
    } = {}
  ) {
    if (res.writableEnded || res.destroyed) return;

    // Set by whichever translation path ran: a per-unit failure upstream, or the
    // post-stream attempt below. Either way the answer the client receives is
    // the English original and it is told so on `done`.
    let translationFailed = alreadyFailedTranslation;

    const responseTime = Date.now() - startTime;
    // Source documents + grounding come from the agent stream's metadata event
    // (reranker verdict + is_grounded), not from a backend-side retrieval.
    const metadata = capturedMetadata || emptyStreamMetadata();

    // A translation was asked for and the answer was not already delivered in
    // the target language: the whole answer is translated here. On the
    // non-relay terminal the AGENTIC LEG executes it (GPU-only,
    // residual-budget bounded); the translate → empty-check → catch core is
    // the leg's outcome mapping; the frame write and the logging stay here.
    const translationExpected = wantsTranslation(targetLanguage);
    const translateNow = Boolean(translateFullAnswer);

    // The answer-translation outcome, presence-keyed: 'ok' when a translation
    // was delivered, 'failed' when one was attempted and failed, absent when
    // none was asked for. Recorded so a restored conversation derives the same
    // fact the live stream carried.
    //
    // The RELAY path knows its outcome here (the translated units were the
    // delivery, or a unit failed); the leg path's outcome lands with its
    // result below.
    if (alreadyFailedTranslation) {
      metadata.translation_status = 'failed';
    } else if (streamingUnitsDelivered && translationExpected && /\S/.test(fullResponseText)) {
      metadata.translation_status = 'ok';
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
      // The leg's bound translator is fail-soft (its never-raises helper), so
      // no caller-side guard lives here: the English text stands on any failure
      // and the failure travels on `done`.
      const result = await translateFullAnswer(fullResponseText);
      if (result.accounting) {
        // The leg's accounting is the observable record of WHY the answer is
        // in its language, and the V05 status rides the DONE frame (the live
        // carrier) and the persisted doc (the durable one).
        logger.info('QueryService.agentic_translation_accounting', { queryId, accounting: result.accounting });
        // The ANSWER-side status under its own key: `query_translation_status`
        // is the persisted key for the QUERY-side fact (what the history
        // translator fed the embedder), and the two must never share a name in
        // the stored docs.
        metadata.answer_translation_status = result.queryTranslationStatus;
        // The leg's own spend (ADR-017 D5, #2409): the datum the leg
        // module now returns in its accounting, persisted at the metadata
        // root beside the block. Presence-keyed: a skipped or zero-call
        // leg persisted nothing.
        if (result.accounting.leg_usage) {
          metadata.translation_usage = result.accounting.leg_usage;
        }
      }
      if (result.failed) {
        metadata.translation_status = 'failed';
      } else if (result.text) {
        metadata.translation_status = 'ok';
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
          // The model returned nothing. The answer the client already has is
          // the English one; writing an empty translation frame would replace
          // it with nothing. The failure travels on `done` instead.
          logger.warn(
            `QueryService.stream_translation_empty: (lang=${languageForLog(targetLanguage)}, answerLen=${fullResponseText.length})`,
            { queryId }
          );
        }
        translationFailed = true;
      } else if (result.text && !res.writableEnded && !res.destroyed) {
        // The client may have gone while the translation ran: a frame
        // written to a response that is over is an error nobody reads. (A
        // skip delivers no translation frame — the English answer stays.)
        res.write(`data: ${JSON.stringify({ type: 'translation', content: result.text })}\n\n`);
      }
    }

    try {
      await queryService.finalizeStreamQuery(queryId, fullResponseText, responseTime, metadata);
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

    // The V05 status rides the DONE frame when the leg produced one: the
    // metadata frame was written before the translation settled (the sources
    // must not wait for it), so the done frame is the client's live carrier.
    // The persisted status lives under `answer_translation_status`.
    const doneFrame = { type: 'done', queryId, translationFailed };
    if (metadata.answer_translation_status) {
      doneFrame.queryTranslationStatus = metadata.answer_translation_status;
    }
    res.write(`data: ${JSON.stringify(doneFrame)}\n\n`);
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
   *               userQuestion:
   *                 type: string
   *                 description: Visible text of the last user turn, when messages carries a different (hidden) prompt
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
      const targetLanguage = requestedTargetLanguage(queryData);
      // Both entries only check the language here (an unsupported one is
      // refused): the JSON path translates the WHOLE ANSWER post-run through
      // the agentic translation leg (see runAgentJsonTurn), so a
      // request-resolved translator would be one the path never uses.
      const refusal = await refuseUnsupportedLanguage(targetLanguage);
      if (refusal) {
        return res.status(400).json(refusal);
      }
      logger.info(`Creating query for user ${userId}`);
      const query = await queryService.createQuery(
        queryData,
        { authorization: req.headers.authorization },
        { targetLanguage }
      );
      res.status(201).json(query);
    } catch (error) {
      // A caller error is an expected outcome, not a fault: the admin
      // error-rate tile counts ERROR lines.
      if (isClientError(error)) {
        logger.warn(`Error creating query: ${error.message}`);
      } else {
        logger.error(`Error creating query: ${error.message}`, { stack: error.stack });
      }
      // Review 2026-10-29 round 3: a bearer failure caught while resolving the
      // OKF fan-out posture (OkfAuthzUnauthorizedError, statusCode 401)
      // propagates — the same error already maps to 401 on the streaming path;
      // wrapping it in a 500 here mislabelled an invalid request as a server
      // fault.
      if (error.statusCode === 401) {
        return res.status(401).json({ error: 'UNAUTHENTICATED', message: error.message });
      }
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
   *       401:
   *         description: Unauthorized
   *       404:
   *         description: Query not found
   *       500:
   *         description: Server error
   */
  router.get('/:queryId', async (req, res) => {
    try {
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
  router.patch('/:queryId/answered', async (req, res) => {
    try {
      const userId = callerIdOr401(req, res);
      if (userId === null) {
        return;
      }
      const { queryId } = req.params;
      const { responseTime } = req.body;

      if (!responseTime && responseTime !== 0) {
        return res.status(400).json({ message: 'Response time is required' });
      }

      // The ownership gate before the write: a foreign query is refused with
      // the shared 404, never mutated.
      await ownedQueryOr404(queryId, userId);
      const updatedQuery = await queryService.markQueryAsAnswered(queryId, responseTime);

      // The documented shape of this endpoint (swagger): exactly these three.
      res.json({
        _key: updatedQuery._key,
        isAnswered: updatedQuery.isAnswered,
        responseTime: updatedQuery.responseTime
      });
    } catch (error) {
      if (respondTypedError(res, error, 'QueryService.answered_typed_error', req.params.queryId)) {
        return;
      }
      logger.error(`Error marking query ${req.params.queryId} as answered: ${error.message}`, { stack: error.stack });
      respondInternalError(res);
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
      // The strip on every listed row: the pause block's server-side pair
      // never leaves the server, ownership or not (ADR-015 D3).
      res.json({ ...results, queries: (results.queries || []).map(clientFacingQuery) });
    } catch (error) {
      logger.error(`Error searching queries: ${error.message}`, { stack: error.stack });
      respondInternalError(res);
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
   *       401:
   *         description: Unauthorized - missing identity
   *       404:
   *         description: Query not found (a foreign query answers the same 404 as a missing one)
   *       500:
   *         description: Server error
   */
  router.get('/:queryId/conversations', async (req, res) => {
    try {
      logger.info(`Getting conversations for query ${req.params.queryId}`);
      const userId = req.user?.iss_sub;
      if (!userId) {
        return res.status(401).json({ error: 'UNAUTHENTICATED', message: 'User not authenticated' });
      }
      const conversations = await queryService.getConversationsForQuery(req.params.queryId, userId);
      res.json(conversations);
    } catch (error) {
      // The service answers a foreign query and a missing one with the SAME
      // typed 404 (existence is never revealed) and a transport fault with
      // its own error class.
      if (respondTypedError(res, error, 'QueryService.query_conversations_typed_error', req.params.queryId)) {
        return;
      }
      logger.error(`Error getting conversations for query ${req.params.queryId}: ${error.message}`, {
        stack: error.stack
      });
      respondInternalError(res);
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
  router.post('/:queryId/conversation', async (req, res) => {
    try {
      const userId = req.user?.iss_sub;
      if (!userId) {
        return res.status(401).json({ error: 'UNAUTHENTICATED', message: 'User not authenticated' });
      }
      const { queryId } = req.params;
      // The ownership edge needs the user document key; the body does not carry it.
      const options = { ...req.body, userKey: req.user?._key };

      logger.info(`Creating conversation from query ${queryId} with options: ${JSON.stringify(options)}`);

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
  router.post('/:queryId/link/:messageId', async (req, res) => {
    try {
      const userId = req.user?.iss_sub;
      if (!userId) {
        return res.status(401).json({ error: 'UNAUTHENTICATED', message: 'User not authenticated' });
      }
      const { queryId, messageId } = req.params;
      const options = req.body;

      logger.info(`Linking query ${queryId} to message ${messageId} with options: ${JSON.stringify(options)}`);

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
    }
  });

  return router;
};
