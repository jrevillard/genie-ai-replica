'use strict';

const axios = require('axios');
const { trace } = require('@opentelemetry/api');
const { logger, spanAttrs } = require('../shared-lib');
const { agentRunUrl } = require('./agent-routing');
const { parseAgentSeamLine, seamSpoke } = require('./agent-seam-parser');
const {
  resolveUpstreamTimeoutMs,
  deriveDeadlineMs,
  RELAY_OUTCOMES,
  assembleAgentMetadata,
  captureRunStart,
  seamRunOutcome,
  SEAM_NO_ANSWER_MESSAGE,
  SEAM_SPOKE_CUT_MESSAGE,
  AGENT_SERVICE_UNAVAILABLE_MESSAGE,
  AGENT_SERVICE_TIMEOUT_MESSAGE,
  agentServiceAnsweredMessage,
  createAgentRunAttribution,
  readUpstreamBody,
  passthroughBody,
  loggableUpstreamBody,
  runRefusal503LogEvent,
  agentHttpAgent,
  agentHttpsAgent,
  _internals: contractInternals
} = require('./agent-run-contract');
const { writeSSEFrame } = require('./sse-frame');
// Cross-mode abstention parity: the completed terminal derives the same V05
// vocabulary the JSON consumer derives. Safe direction — agent-json-result
// requires the contract module, never this file.
const { applyAbstentionOverlay } = require('./agent-json-result');
const { wantsTranslation, streamingTranslationEnabled } = require('../src/domain/translation/language-request');
const { createStreamUnitRelay } = require('./translation/stream-unit-relay');
const { createWholeAnswerTranslator } = require('./translation/agentic-translation-leg');

// The BFF frame writer. The BFF parses the agent-service SEAM
// stream (POST /v1/runs, the `{run_id, call_id, seq, kind, payload}` envelope
// over SSE plus the terminal usage record) and writes EVERY client frame
// itself — chunk relay, agent_activity, agent_verdict, metadata (+ the
// agent_run persistence), translation injection, done/error. The agent
// service never writes a client frame.
//
// Frame contract (pinned positions):
//   - the five existing client types are byte-compatible with the legacy
//     dialect (chunk/metadata/translation/done/error, done always last);
//   - `agent_activity` (version 1) interleaves with the chunks — one frame
//     per tool-call lifecycle event (started/completed, operation name);
//   - `agent_verdict` (version 1) after the last chunk, before metadata;
//   - `agent_pause` (version 1) on the `pause_requested` seam event, before
//     the terminal metadata — the ENVELOPE keys are camelCase
//     (pauseId/mintedAt/lifetimeS) while the items inside stay the core's
//     snake_case payload VERBATIM (the same envelope-vs-payload split the
//     verdict frame makes); the paused turn ends metadata + done, never the
//     error contract;
//   - on a genuine failure the legacy error-frame contract applies: error
//     frame then end, no `done`, no metadata.
//
// Clients that ignore the additive types behave exactly as today.
//
// The deadline pair, the citation mapping, the metadata assembly and the
// upstream body reader are the SHARED contract module's (agent-run-contract.js)
// — this file is the streaming consumer; the non-streaming JSON
// consumer (agent-json-result.js) reads the same homes.

/**
 * Proxy one agentic streaming turn: POST /v1/runs, project the seam stream
 * onto client frames, detect the client disconnect on `res.on('close')` and
 * abort the upstream leg.
 *
 * Called by the streaming route INSTEAD of the chatqna relay, after
 * `initStreamQuery` (the `queries` doc exists; queryId continuity) and before
 * any SSE byte is written — a saturated lane (429) or an unconfigured run
 * surface (503) is answered as client JSON BEFORE the SSE headers.
 *
 * @param {Object} params
 * @param {Object} params.res - The Express response.
 * @param {Object} params.queryService - The injected query service (posture
 *   resolution + finalize/pickUserText).
 * @param {string} params.queryId - The `queries` doc key initStreamQuery minted.
 * @param {Object} params.queryData - The request body (+ userId).
 * @param {Object} params.authHeaders - `{authorization}` for the agent leg and
 *   the posture resolution.
 * @param {string} params.targetLanguage - The normalized requested language.
 * @param {Object|null} params.translator - The request-resolved translator.
 * @param {number} params.streamStartTime - Route-entry timestamp (ms).
 * @param {Function} params.handleStreamDone - The route's terminal writer
 *   (metadata frame → optional translation → finalize → done + end), REUSED
 *   verbatim so the terminal order is preserved by construction.
 * @param {Object|null} [params.resume] - The pause-resume body
 *   (`{pause_id, decisions}`, ADR-017 D3) — present only on the decision
 *   endpoint's resumed segment. Forwarded VERBATIM into the run body: the
 *   agent loads the record from its own store by the pause_id (the blob
 *   never travels), and the gate's single-use/expiry answers are the
 *   relayed refusal statuses (404/409/410); absent on an ordinary run.
 */
async function proxyAgentRun({
  res,
  queryService,
  queryId,
  queryData,
  authHeaders,
  targetLanguage,
  translator,
  streamStartTime,
  handleStreamDone,
  resume = null
}) {
  // The EFFECTIVE timeout — resolved once here, so the deadline derivation
  // and the wire-level timeout (and the stream wall-clock bound below) all
  // read the SAME value: an under-sized configuration is absorbed at this
  // one point, never partially.
  const effectiveTimeoutMs = resolveUpstreamTimeoutMs();
  const controller = new AbortController();
  const bearer = authHeaders?.authorization || null;

  // The streaming-translation relay: the SAME machinery the legacy path uses
  // (one home, translation behaves as today). The relay units run MID-STREAM
  // — before any terminal usage record exists — so the agentic translation
  // leg (whose residual plan reads that record) cannot serve them; the
  // request-resolved translator stays the streaming path's backend, and the
  // leg owns the POST-STREAM whole-answer translation
  // (streaming off, and the non-streaming JSON entry) where the terminal
  // record exists. Moving the usage record earlier in the seam is the
  // future decision that would let the leg bound the units too.
  //
  // AD-14 — the agentic path's translation is GPU-ONLY (story 2.10: the
  // backend selection is keyed on the routing decision; a GPU that is
  // unconfigured or fails means skip-with-recorded-status, never the CPU
  // model). The request-resolved translator is NOT keyed on that decision:
  // it is whichever backend the service selected at startup, and on a
  // deployment whose GPU probe failed inside the auto window that is the
  // CPU model. So the agentic units are translated ONLY while the
  // translator is GPU-backed; otherwise the units stay English (the leg's
  // fail-closed direction — the whole answer is then translated by the
  // leg, or skipped with its recorded reason). The legacy path keeps the
  // CPU model: AD-14 scopes the agentic path.
  const gpuBackedTranslator = translator?.backendType === 'gpu';
  const useStreamingTranslation =
    streamingTranslationEnabled() && wantsTranslation(targetLanguage) && gpuBackedTranslator;
  const streamRelay = useStreamingTranslation
    ? createStreamUnitRelay({ res, translator, targetLanguage, queryId, signal: controller.signal })
    : null;

  // ── stream state ──
  let keepalive = null;
  let buffer = '';
  let fullResponseText = '';
  let runId = null;
  let capturedVerdict = null;
  // The pause state: the `pause_requested` payload, captured at the event
  // (the verdict idiom) — the client frame goes out AT the event, and this
  // same capture feeds the END-OF-STREAM finalize's paused block. The
  // `run_paused` terminal never finalizes by itself: the segment's usage
  // record follows it on the stream, and the usage-record latch discards
  // anything that arrives after the stream is finished.
  let capturedPause = null;
  let usageRecord = null;
  // Whether the stream delivered ANY parsed seam content (a seam event or
  // the terminal usage record). The event-less end below reads it: a stream
  // that spoke never took the error contract, whatever it carried.
  let seamContentSeen = false;
  // Whether the run reached a TERMINAL fact (run_finished, run_paused,
  // run_error, or the terminal usage record). A stream that ends after
  // delivering text but with none of these is truncated, not complete: the
  // 'end' handler reads this latch to persist the turn as interrupted
  // instead of an ANSWERED one (the legacy lane's answer_interrupted
  // honesty, which the agentic lanes were missing).
  let terminalSeen = false;
  // The ANSWER is in hand: the run reached its terminal AND its text
  // arrived (the JSON sibling's same predicate). A deadline or a teardown
  // that fires after that ends a completed turn, not a failed one — the
  // ending handlers route it to the terminal instead of the error contract.
  const answerInHand = () => terminalSeen && /\S/.test(fullResponseText);
  // The attribution state. `runStart` is what the
  // `run_started` payload carried (persisted AT START, so a run whose final
  // frame never arrives keeps its versions); the writer pair below owns the
  // fire-and-forget discipline and the one-honest-outcome latch (the first
  // terminal fact wins — a deadline fire keeps `timed_out` even when the
  // abort's stream teardown then reports an error). The shared home is
  // createAgentRunAttribution in agent-run-contract.js.
  let runStart = null;
  // The caller's scope (the request's own narrowing). Declared HERE, with
  // the other stream state: the disconnect handler below can assemble
  // metadata before the posture resolution assigns it, and a `let` read
  // before its declaration would throw.
  let callerContext = null;
  const attribution = createAgentRunAttribution({
    queryService,
    queryId,
    logPrefix: 'AgentFrameWriter',
    gate: () => res.headersSent
  });
  // The RELAY facts (ADR-017 D5, #2409): the disconnect, cancel and
  // deadline classifications the BFF itself made while relaying. They
  // write `metadata.relay_outcome` at the root, NEVER into the agent_run
  // block. An agent outcome (the seam's own vocabulary) is the agent's
  // authorship — its store record and the verbatim read model carry it;
  // a relay patch would be the fact-laundering channel D5 closes.
  const persistRelayOutcome = (outcome) => {
    if (RELAY_OUTCOMES.has(outcome)) attribution.persistRelayOutcome(outcome);
  };
  // The stream is finished from the BFF's perspective (completed, errored or
  // disconnected): no further frames, no partial save. One flag owns the
  // terminal state — every terminal path sets it, every guard reads it.
  let streamFinished = false;
  const callNames = new Map(); // call_id → operation name (the finished event carries no name)

  const cleanupKeepalive = () => {
    if (keepalive !== null) {
      clearInterval(keepalive);
      keepalive = null;
    }
  };

  // The stream's wall-clock bound. Once the upstream response HEADERS have
  // arrived, the axios timeout degenerates to an inactivity bound — a
  // trickling upstream would hold the run (and its admission slot) forever.
  // The bound is the SAME effective timeout the leg was dialed with; on fire
  // the controller aborts and the stream's 'error' path ends the response
  // with the error contract.
  let streamDeadline = null;
  const clearStreamDeadline = () => {
    if (streamDeadline !== null) {
      clearTimeout(streamDeadline);
      streamDeadline = null;
    }
  };
  const armStreamDeadline = () => {
    clearStreamDeadline();
    streamDeadline = setTimeout(() => {
      streamDeadline = null;
      logger.warn('AgentFrameWriter.stream_deadline_exceeded', { queryId, timeoutMs: effectiveTimeoutMs });
      // A run whose ANSWER is in hand is NOT a timeout: the usage record is
      // what is missing (the agent service emits it after the terminal). The
      // abort still ends the stalled stream, but no relay fact applies — the
      // JSON sibling's same guard, so both entries keep the completed turn's
      // real outcome.
      if (answerInHand()) {
        if (!controller.signal.aborted) {
          controller.abort();
        }
        return;
      }
      // The BFF-attributed deadline is an honest terminal fact:
      // the run's doc keeps its versions and reads `timed_out`. Latched —
      // the abort's stream teardown below must not overwrite it.
      persistRelayOutcome('timed_out');
      if (!controller.signal.aborted) {
        controller.abort();
      }
    }, effectiveTimeoutMs);
  };

  const assembleMetadata = (outcome) =>
    assembleAgentMetadata({
      verdict: capturedVerdict,
      runId,
      usageRecord,
      runStart,
      // The outcome is the AGENT's, verbatim from the seam (the usage
      // record's outcome, or the terminal the envelope announced). The
      // latched RELAY fact (a deadline's `timed_out`) is NOT a block
      // fact anymore (ADR-017 D5): the relay classification lives at the
      // metadata root, and the block stays the read model of the seam.
      outcome,
      // The scope the run applied (the request's own narrowing) — the doc
      // states it instead of the base's "not recorded" null.
      filterLabels: callerContext?.requested_labels,
      // The captured pause payload: the paused finalize's block
      // (agent_pause's server-side twin), assembled in the ONE shape home.
      pause: capturedPause
    });

  // The disconnect signal: `res.on('close')`. Registered before any await, so
  // a client that leaves during the posture resolution or the agent-leg wait
  // aborts the upstream call too. `close` fires on EVERY response end
  // including the normal one — the `streamFinished` guard keeps a completed
  // or errored stream from being re-finalized as a partial save.
  res.on('close', () => {
    cleanupKeepalive();
    clearStreamDeadline();
    if (streamFinished) return;
    streamFinished = true;
    if (!controller.signal.aborted) {
      controller.abort();
      logger.info('QueryService.stream_client_disconnected', { queryId });
    }
    // A partial answer already streamed is partial-saved like the legacy
    // close path does — the agent-service cancels its in-flight work (its
    // contract; a cancelled run emits no terminal event). The save carries
    // the `answer_interrupted` honesty marker: a truncated
    // answer must never persist indistinguishable from a complete one, and
    // `abstained` reads NULL — an interrupted turn's decision is not final
    // (the verdict was never terminaled; the `false` rationale covers
    // COMPLETED turns only, and `answer_interrupted` already distinguishes
    // interrupted-ness). A disconnect before any text chunk leaves the
    // at-start doc unanswered — nothing is fabricated. `cancelled` is a
    // RELAY fact (ADR-017 D5): the block carries no outcome and the root
    // patch lands after the save settles.
    if (fullResponseText) {
      // The block assembles WITHOUT an outcome: `cancelled` is a relay
      // classification, not a seam fact (ADR-017 D5, #2409) — the agent's
      // cancelled run has no terminal event, so the read model carries no
      // outcome, and the fact lives at `relay_outcome` (written below,
      // after the save settles: the finalize REPLACES metadata, and the
      // root merge that follows it always lands).
      const metadata = assembleMetadata(null);
      metadata.answer_interrupted = true;
      metadata.abstained = null;
      queryService
        .finalizeStreamQuery(queryId, fullResponseText, Date.now() - streamStartTime, metadata, {
          // The agentic answer cannot name routed graphs — the sticky set is
          // left untouched (branch-driven skip).
          skipRoutedGraphs: true
        })
        .catch((err) => {
          logger.error('QueryService.partial_save_failed', { queryId, error: err.message });
        })
        .finally(() => {
          persistRelayOutcome('cancelled');
        });
    } else if (capturedPause) {
      // A disconnect after pause_requested with NO text: the user SAW the
      // decision card — the at-start doc must carry it, or the decision
      // endpoint would 404 a pause the UI had already offered. The
      // zero-text branch finalizes WITH the pause block (outcome paused,
      // empty answer — not an interrupted answer, so no answer_interrupted
      // marker): the user can reload and decide. The save-failure fallback
      // stays the honest cancelled patch.
      const metadata = assembleMetadata('paused');
      // A paused run never terminal a verdict — the abstention decision was
      // never reported (the same "never reported" the interrupted save
      // states; the assembled base's `false` would claim an answer).
      metadata.abstained = null;
      queryService
        .finalizeStreamQuery(queryId, '', Date.now() - streamStartTime, metadata, {
          skipRoutedGraphs: true
        })
        .catch((err) => {
          logger.error('QueryService.paused_disconnect_save_failed', { queryId, error: err.message });
          persistRelayOutcome('cancelled');
        });
    } else {
      persistRelayOutcome('cancelled');
    }
  });

  // The shared posture resolution (one home with the fan-out carrier — no
  // double upstream calls, no drift). Any resolver problem except a 401 (the
  // request itself is invalid — it propagates) degrades to the NULL
  // posture, and the NULL posture names NO graph (ADR agentic-017 D15: the
  // fail-open is deleted): a request that names no corpus is refused by the
  // agent (an empty intersection is an empty scope — ADR agentic-017 D9),
  // never answered from a corpus nobody named. The legacy corpus is never
  // a fallback for a scope that could not be read.
  // (`callerContext` is declared above, before the keepalive/close
  // handlers — the terminal reads it when it assembles the metadata.)
  try {
    const posture = await queryService.resolveFanoutPosture(authHeaders, {
      queryId,
      sessionId: queryData.sessionId ?? null,
      // The caller's identity rides the resolution like the carrier path's
      // does (#2874): the sticky lookup binds the sessionId WITH the userId,
      // and a null binding can never match a persisted query document.
      // The binding is preparatory: the agent CallerContext does not consume
      // posture.stickyGraphs yet (attaching sticky to the agent scope is a
      // decision owned agent-side, like the routed-graph skip below) — the
      // threading keeps the resolution honest without changing the cost.
      userId: queryData.userId ?? null
    });
    callerContext = queryService.buildAgentCallerContext(queryData, posture);
  } catch (error) {
    if (error?.statusCode === 401) {
      throw error;
    }
    logger.error('AgentFrameWriter.caller_context_unavailable', { queryId, error: error?.message });
    callerContext = queryService.buildAgentCallerContext(queryData, null);
  }

  const runBody = {
    question: queryService.pickUserText(queryData.messages, queryData.userQuestion),
    // The bounded prior dialogue, assembled from the persisted records (the
    // current question is excluded); the service re-bounds authoritatively,
    // this trim is payload hygiene.
    turns: queryService.agentRunTurns(queryData.messages),
    deadline_ms: deriveDeadlineMs(effectiveTimeoutMs),
    context: callerContext,
    // The named-locale display hint the preparation module consumes (beats
    // detection); null when this request is answered in English — the agent
    // always ANSWERS English, the run body never carries a language the run
    // should answer IN.
    language: wantsTranslation(targetLanguage) ? targetLanguage : null,
    bearer,
    // The plan leg: a request that names a pipeline carries it verbatim
    // (the core's RunRequestBody.plan); absent on an ordinary question —
    // the simple run, the key not written at all.
    ...(queryData.plan !== undefined ? { plan: queryData.plan } : {}),
    // The turn identity (§4.9): EVERY run request names the queries doc
    // key minted above — the resumed run sends ITS OWN fresh key (the
    // turn identity is per run request, never the paused doc's). The
    // core's idempotency derivation replaces the user with this id, so a
    // retried turn carries one identity.
    turn_id: queryId,
    // The pause-resume body (ADR-017 D3): present only on the decision
    // endpoint's resumed segment — the `pause_id` naming the agent store's
    // record and the one decision (the BFF never sees a continuation; the
    // agent store holds it).
    ...(resume ? { resume } : {})
  };

  // ── the upstream call: admission (429) and configuration (503) surface as
  // client JSON BEFORE any SSE byte ──
  // A client that left gets no write into a dead socket — the ONE predicate
  // the wait and every refusal drain check (the close handler has already
  // run and persisted the honest cancelled outcome).
  const clientGone = () => res.writableEnded || res.destroyed;
  let response;
  try {
    response = await axios.post(agentRunUrl(), runBody, {
      headers: {
        'Content-Type': 'application/json'
      },
      responseType: 'stream',
      timeout: effectiveTimeoutMs,
      signal: controller.signal,
      httpAgent: agentHttpAgent,
      httpsAgent: agentHttpsAgent,
      // The status is inspected here (429/503 passthrough) instead of thrown.
      validateStatus: () => true
    });
  } catch (error) {
    if (clientGone()) {
      return; // the client left during the wait; the close handler already ran
    }
    // The response is over: the pre-stream refusal IS the terminal. The
    // flag says so — without it the response's own 'close' event reads as a
    // client disconnect (a phantom one: the client is reading the refusal)
    // and logs it as such.
    streamFinished = true;
    // ONE log line for every upstream-request failure, whatever branch
    // answers the client: the transport text (it can name the agent
    // service's internal host and port) stays here for the operator, masked
    // from the client bodies below, and a time-to-headers outage — a storm
    // of 504s with no response body — stays correlatable in the log. The
    // code tells the timeout abort apart from a connect failure or a
    // cancelled wait.
    logger.error('AgentFrameWriter.upstream_request_failed', { queryId, error: error?.message, code: error?.code });
    if (error?.code === 'ECONNABORTED' || error?.code === 'ERR_CANCELED') {
      res.status(504).json({ error: 'AGENT_SERVICE_UNAVAILABLE', message: AGENT_SERVICE_TIMEOUT_MESSAGE });
      return;
    }
    res.status(502).json({ error: 'AGENT_SERVICE_UNAVAILABLE', message: AGENT_SERVICE_UNAVAILABLE_MESSAGE });
    return;
  }

  // The wall-clock bound arms HERE — before the status ladder: the axios
  // timeout covers time-to-headers only, and a trickling non-2xx body would
  // otherwise hold the request (and its admission slot) forever. Each
  // refusal path clears it after its body read; the success path re-arms
  // below (fresh window for the stream).
  armStreamDeadline();

  const status = response.status;
  // The refusal paths share ONE drain sequence: read the upstream body,
  // clear the stream deadline, then refuse to write when the client left
  // during the drain (the close handler has already run and persisted the
  // honest cancelled outcome). `left` is a flag, not the body: a body that
  // did not parse IS a null `parsed` and must still answer the client with
  // the documented fallback.
  const readRefusalBody = async (refusalStatus) => {
    const { text, parsed } = await readUpstreamBody(response.data, refusalStatus);
    clearStreamDeadline();
    return { left: clientGone(), text, parsed };
  };
  if (status === 429) {
    const { left, text, parsed } = await readRefusalBody(status);
    if (left) {
      return;
    }
    // The lane hint passes through (the caller retries on it); a body that
    // did not parse (or is not an object) falls back to the documented error
    // name.
    if (response.headers?.['retry-after'] !== undefined) {
      res.set('Retry-After', String(response.headers['retry-after']));
    }
    logger.warn('AgentFrameWriter.admission_refused', {
      queryId,
      body: loggableUpstreamBody(parsed, text)
    });
    // The refusal IS the terminal (see the catch branch above): the flag
    // keeps the response's own 'close' from reading as a client disconnect.
    streamFinished = true;
    return res.status(429).json(passthroughBody(parsed) || { error: 'admission_refused' });
  }
  if (status === 403) {
    // The caller's scope does not cover what the request asked for — an
    // authorization terminal, never an availability one (the agent derived
    // the scope and refused the run).
    const { left, text, parsed } = await readRefusalBody(status);
    if (left) {
      return;
    }
    logger.warn('AgentFrameWriter.scope_refused', {
      queryId,
      body: loggableUpstreamBody(parsed, text)
    });
    streamFinished = true;
    return res.status(403).json(passthroughBody(parsed) || { error: 'scope_refused' });
  }
  if (status === 503) {
    const { left, text, parsed } = await readRefusalBody(status);
    if (left) {
      return;
    }
    // The typed 503s keep their own log events, the catch-all covers the
    // rest — ONE home for the split (agent-run-contract.js), so the same
    // body classifies the same way on both consumers; the logged `body`
    // carries the parsed error or the bounded text (the JSDoc home owns the
    // parsed-vs-text rule).
    logger.warn(runRefusal503LogEvent('AgentFrameWriter', 'AgentFrameWriter.run_surface_unconfigured', parsed), {
      queryId,
      body: loggableUpstreamBody(parsed, text)
    });
    streamFinished = true;
    return res.status(503).json(passthroughBody(parsed) || { error: 'budget_configuration_missing' });
  }
  if (status === 422) {
    // A malformed run request is a request problem, not an outage — the
    // upstream's validation answer passes through (the fallback names it as
    // the BFF's own invalid request).
    const { left, text, parsed } = await readRefusalBody(status);
    if (left) {
      return;
    }
    logger.warn('AgentFrameWriter.run_request_invalid', { queryId, body: loggableUpstreamBody(parsed, text) });
    streamFinished = true;
    return res.status(422).json(passthroughBody(parsed) || { error: 'invalid_run_request' });
  }
  if (resume && (status === 404 || status === 409 || status === 410)) {
    // The pause gate's own refusals (ADR-017 D3): not-found, single-use
    // and expiry are the AGENT STORE's answers now, relayed VERBATIM —
    // the status and the body are the contract the clients already pin
    // (`PAUSE_ALREADY_DECIDED` / `PAUSE_EXPIRED` / `PAUSE_NOT_FOUND`).
    // There is no BFF-side decision record behind them anymore: nothing
    // to revert, the refusal IS the single-use fact. GATED on the resume:
    // an ORDINARY run cannot refuse at the pause gate — its 404 is a
    // routing fault, and the catch-all below classifies it honestly
    // instead of borrowing the gate's client-facing meaning (the same
    // split agent-json-result.js makes).
    const { left, text, parsed } = await readRefusalBody(status);
    if (left) {
      return;
    }
    logger.warn('AgentFrameWriter.pause_gate_refused', { queryId, status, body: loggableUpstreamBody(parsed, text) });
    streamFinished = true;
    return res.status(status).json(passthroughBody(parsed) || { error: 'resume_refused' });
  }
  if (status !== 200 || !response.data) {
    const { left, text, parsed } = await readRefusalBody(status);
    if (left) {
      return;
    }
    // The masked catch-all: the masking rule lives on agentServiceAnsweredMessage
    // (agent-run-contract.js) — the status is the client-visible fact, the
    // body stays in this log line.
    logger.error('AgentFrameWriter.upstream_status_error', {
      queryId,
      status,
      body: loggableUpstreamBody(parsed, text)
    });
    streamFinished = true;
    return res.status(502).json({ error: 'AGENT_SERVICE_UNAVAILABLE', message: agentServiceAnsweredMessage(status) });
  }

  const stream = response.data;

  // Stamp the correlation id on the handler span — the same join the legacy
  // path performs (see query-routes.js).
  if (queryId) {
    const activeSpan = trace.getActiveSpan();
    if (activeSpan && activeSpan.isRecording()) {
      activeSpan.setAttribute(spanAttrs.QUERY_ID_KEY, queryId);
    }
  }

  // SSE response headers — written only now: every pre-stream refusal above
  // is plain JSON, so the client never sees a 200 whose body is an error.
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });

  keepalive = setInterval(() => {
    if (res.writableEnded) {
      cleanupKeepalive();
      return;
    }
    res.write(': keepalive\n\n');
  }, 15000);

  const finishWithErrorFrame = (message, code, outcome) => {
    if (streamFinished || res.writableEnded) return;
    streamFinished = true;
    cleanupKeepalive();
    clearStreamDeadline();
    // The client was told the run failed: the agent leg must not keep making
    // model calls (and holding its admission slot) behind a dead response.
    if (!controller.signal.aborted) {
      controller.abort();
    }
    // Only a RELAY fact writes (ADR-017 D5, #2409): `interrupted` for an
    // upstream stream that died before the final metadata — the BFF's own
    // classification. A seam outcome (run_error's agent-authored
    // vocabulary) is NOT a relay fact and writes nothing: the agent's
    // store record owns the failed run's outcome and spend, and the
    // latch keeps a deadline fire's `timed_out` (written at the abort)
    // the one relay write the teardown never overwrites.
    persistRelayOutcome(outcome);
    writeSSEFrame(res, { type: 'error', message, code });
    res.end();
  };

  const doAgentTerminal = async () => {
    if (streamFinished || res.writableEnded || res.destroyed) return;
    streamFinished = true;
    // The keepalive stays emitting THROUGH the terminal: the post-stream
    // whole-answer translation below is bounded by the translation reserve
    // (tens of seconds are legal), and a zero-byte wire in that window lets
    // an idle-timeout proxy sever the SSE before `done`. SSE comments cannot
    // move the pinned frame order — this is the legacy terminal's discipline
    // (its interval runs through handleStreamDone and self-retires on the
    // writableEnded guard). Retired below once the response has ended.
    clearStreamDeadline();
    try {
      let alreadyFailedTranslation = false;
      // A stream that ended without any terminal fact is TRUNCATED: the run
      // delivered text but never finished, paused or errored (a dropped
      // upstream, a trimmed proxy body). Persisting it as `answered` would
      // present a truncated answer as complete, and translating it would
      // spend on partial text. The legacy lane's honesty applies: the
      // interrupted marker, no answer-translation.
      // A captured pause is its own terminal-ish fact: the disconnect path
      // persists it decidable with no run_paused at all (the pause block is
      // complete at pause_requested), so a stream cut after it is a paused
      // turn, not a truncated one — the two outcomes must never both be
      // claimed on one block.
      const truncated = !terminalSeen && !capturedPause;
      if (truncated) {
        logger.warn('AgentFrameWriter.agent_stream_ended_without_terminal', { queryId });
      }
      if (streamRelay) {
        // The queued translated units flush BEFORE the verdict frame: the
        // verdict is pinned after the LAST chunk on the wire, and a unit
        // still in the chain is a chunk the client has not seen yet.
        alreadyFailedTranslation = await streamRelay.flush();
      }
      if (capturedVerdict) {
        // The projection payload rides verbatim EXCEPT its own `type`/`version`
        // keys: a payload carrying them must not override the frame's
        // discriminator and version.
        const verdictProjection = { ...capturedVerdict };
        delete verdictProjection.type;
        delete verdictProjection.version;
        // The HEAVY fields do not ride the client frame: the citations carry
        // the full passage text (the ledger's delivered evidence) and the
        // findings repeat it. The client already receives the citation rows
        // as `source_documents` on the metadata frame; the full payload stays
        // server-side — the metadata assembly reads the captured verdict, not
        // this projection.
        delete verdictProjection.citations;
        delete verdictProjection.invalid_citations;
        delete verdictProjection.findings;
        // The verdict certifies the SOURCE-LANGUAGE text; the client marks the
        // distinction on the answer. The agent service cannot know whether a
        // translation was delivered — the finalize-time payload always says
        // 'none' — so the frame writer, which owns the delivery, annotates the
        // one mode it can know here: translated units relayed on the wire.
        // The post-stream whole-answer mode (streaming translation off) is
        // unknowable at this point — its translation frame lands after this
        // frame, and the client reads the delivery from that frame itself.
        // A relay that delivered units and THEN failed keeps 'none': the
        // annotation keys on the post-flush failure latch, so a mixed run
        // understates rather than overstates what was verified — never the
        // other way round. A truncated run keeps 'none' too: the units that
        // went out before the cut carried partial text, not the answer's
        // translation (the paused turn's same rule).
        if (streamRelay && !alreadyFailedTranslation && !truncated && /\S/.test(fullResponseText)) {
          verdictProjection.translation_mode = 'streaming-units';
        }
        writeSSEFrame(res, { type: 'agent_verdict', version: 1, ...verdictProjection });
      }
      // CROSS-MODE ABSTENTION PARITY: the completed terminal derives the
      // V05 abstention vocabulary from the verdict — exactly what the JSON
      // consumer applies — so an insufficiency run persists
      // `abstained: true` + reason on BOTH entries, an answered run false,
      // and a stream with NO verdict restores null ("decision never
      // reported"; the base's null rides untouched). The assembled
      // metadata merges the run-start block + the terminal outcome —
      // `paused` on a captured pause, `answered` otherwise — and the
      // finalize COMPLETES the start write, never clobbers it.
      //
      // The paused outcome finalizes HERE, on the end-of-stream terminal —
      // the run_finished sibling, deliberately NOT at the run_paused event
      // and NOT through run_error's finishWithErrorFrame: the segment's
      // usage record arrives after run_paused, and only this path persists
      // it alongside the pause block.
      // The block's outcome is the AGENT's (ADR-017 D5, #2409): the
      // terminal usage record's outcome when the seam delivered one,
      // else the envelope-classified fallback for an older agent
      // service that sends no record. EXCEPT when the run is truncated or
      // paused: an agent outcome certifies a run that reached its own
      // terminal, and a cut stream (no terminal fact) or a captured pause
      // has no answer to certify whatever record preceded it.
      const metadata = applyAbstentionOverlay(
        assembleMetadata(truncated ? 'interrupted' : capturedPause ? 'paused' : (usageRecord?.outcome ?? 'answered')),
        capturedVerdict
      );
      // Neither a truncated turn nor a paused one has an answer, so a
      // verdict captured before the cut certifies nothing this block can
      // claim: the abstention overlay is invalidated (flag AND reason move
      // together), and a truncated answer additionally carries the
      // partial-save marker of the disconnect path so it never persists
      // indistinguishable from a complete one.
      if (truncated || capturedPause) {
        metadata.abstained = null;
        delete metadata.abstention_reason;
        if (truncated) metadata.answer_interrupted = true;
      }
      // The post-stream whole-answer translation: the AGENTIC LEG owns it on
      // the non-relay terminal (GPU-only keyed on the routing decision,
      // bounded by the run's residual budget — the terminal usage record —
      // and the remaining end-to-end deadline, fail-closed on the REQUIRED
      // knobs). The relay path skips the post-stream translation entirely
      // (its units were the delivery) and never builds one. A paused turn
      // skips it too: there is no answer to translate — the partial text a
      // run may have streamed before the pause is not one. A truncated turn
      // skips it for the same reason: the text that arrived is partial.
      // The writability conditions are defense-in-depth — doAgentTerminal's
      // entry guard covers them (and construction is where a missing knob
      // logs its ERROR) — kept so the gate reads as one unit at the
      // construction.
      let translateFullAnswer = null;
      if (
        !streamRelay &&
        !capturedPause &&
        !truncated &&
        wantsTranslation(targetLanguage) &&
        fullResponseText &&
        !res.writableEnded &&
        !res.destroyed
      ) {
        translateFullAnswer = createWholeAnswerTranslator({
          runUsage: usageRecord,
          targetLanguage,
          deadlineStartMs: streamStartTime,
          timeoutMs: effectiveTimeoutMs,
          signal: controller.signal
        });
      }
      await handleStreamDone(queryId, fullResponseText, streamStartTime, res, metadata, {
        targetLanguage,
        translator,
        // The post-stream translation is skipped when the relay already
        // delivered in-stream (its units were the answer's translation) AND
        // when the run paused: the partial text streamed before the pause is
        // not an answer — translating it would spend a translator on a text
        // that is discarded and present the partial as the turn's
        // translation. The delivered fact rides separately
        // (`streamingUnitsDelivered`) — the 'ok' translation_status belongs
        // to a delivery, not to a skip — and a paused turn never counts:
        // units relayed BEFORE pause_requested carried the partial pre-pause
        // text, not the answer's translation, and the turn has no answer.
        // A claimed 'ok' there would persist onto a 'paused' outcome and a
        // restored conversation would read "translated" on a turn that has
        // nothing to read. A truncated turn skips it for the same reason:
        // the text that arrived is partial (the gate above only suppresses
        // the GPU leg's construction; the request-resolved translator would
        // still run here).
        skipPostStreamTranslation: Boolean(streamRelay) || Boolean(capturedPause) || truncated,
        // A truncated run delivered NO answer translation: the relayed units
        // before the cut were partial text (the 'ok' status's same rule).
        streamingUnitsDelivered: Boolean(streamRelay) && !capturedPause && !truncated,
        // The failure latch is the answer-translation outcome's twin (the
        // route's 'failed' branch reads it first): gated on the pause and
        // the truncation exactly like the delivered fact beside it. A relay
        // unit that failed BEFORE pause_requested (or before a cut)
        // attempted no answer's translation — persisting 'failed' (and the
        // done frame's translationFailed) would claim a translation outcome
        // on a turn that has no answer.
        alreadyFailedTranslation: alreadyFailedTranslation && !capturedPause && !truncated,
        translateFullAnswer,
        // The agentic lane records the answer-translation outcome in the
        // persisted metadata (the noagent lane's vocabulary); the legacy
        // lane's metadata keeps its deployed shape.
        agenticLane: true,
        // The agentic answer cannot name routed graphs — the sticky set is
        // left untouched (branch-driven skip).
        skipRoutedGraphs: true
      });
    } catch (error) {
      logger.error('AgentFrameWriter.stream_done_failed', { queryId, error: error.message });
      // With no terminal fact on the wire the finalize carried nothing
      // honest: the doc must not stay an in-flight run with no outcome.
      // A terminal fact arrived means the finalize (which precedes the
      // done write) already recorded its outcome, and a patch here could
      // only overwrite it. The latch keeps a first fact, so a deadline's
      // timed_out is never clobbered either way. The BFF's own words are
      // RELAY outcomes (ADR-017 D5): `interrupted` for a cut stream; a
      // captured pause has no relay fact to write (the pause block is the
      // agent's, persisted by the finalize).
      if (!terminalSeen && !capturedPause) {
        persistRelayOutcome('interrupted');
      }
      // handleStreamDone threw before its final done write + res.end() (those
      // sit outside its inner try blocks): without ending here the SSE socket
      // would hang on keepalive comments until the client's idle timeout, and
      // the admission slot is assumed released by the terminal. Guarded by
      // writableEnded; the error-frame contract ends it honestly.
      if (!res.writableEnded && !res.destroyed) {
        writeSSEFrame(res, {
          type: 'error',
          message: 'the answer could not be finalized',
          code: 'AGENT_STREAM_ERROR'
        });
        res.end();
      }
    }
    // handleStreamDone ends the response (every path: done, client-gone early
    // return) — retire the interval deterministically; its writableEnded
    // self-guard covers anything that slips past this line.
    cleanupKeepalive();
  };

  const onSeamEvent = (event) => {
    if (streamFinished) {
      // The stream is over on our side (terminal, error, disconnect): any
      // frame written now would land after `end` — write-after-end.
      return;
    }
    runId = event.run_id;
    switch (event.kind) {
      case 'run_started': {
        // No client frame; the payload IS the run-start handshake:
        // the execution-version record is persisted AT START,
        // so a run whose final frame never arrives keeps its versions.
        // Fire-and-forget: an attribution write failure must never break
        // the answer path. (captureRunStart is the ONE shape home — the
        // success finalize later completes the same bytes.)
        runStart = captureRunStart(event);
        attribution.persistRunStart(runStart);
        break;
      }
      case 'text_message_started':
      case 'text_message_finished':
        // No client frame: the text-message envelope is seam-internal (the
        // chunks themselves carry the answer). NOT a terminal fact: a stream
        // cut after the envelope but before run_finished is truncated.
        break;
      case 'run_finished':
        // No client frame: the run lifecycle is seam-internal. The one
        // terminal fact the truncation latch reads.
        terminalSeen = true;
        break;
      case 'text_message_content': {
        const text = event.payload?.text;
        if (typeof text !== 'string') {
          logger.warn('AgentFrameWriter.seam_text_event_malformed', { queryId, seq: event.seq });
          break;
        }
        fullResponseText += text;
        if (streamRelay) {
          streamRelay.onChunk(text);
        } else {
          writeSSEFrame(res, { type: 'chunk', content: text });
        }
        break;
      }
      case 'tool_call_started': {
        const name = typeof event.payload?.name === 'string' ? event.payload.name : null;
        if (event.call_id) {
          callNames.set(event.call_id, name);
        }
        writeSSEFrame(res, {
          type: 'agent_activity',
          version: 1,
          status: 'started',
          operation: name,
          callId: event.call_id
        });
        break;
      }
      case 'tool_call_finished': {
        // Auxiliary model calls (the grounding judge, preparation
        // translation) emit no agent_activity — only tool calls do.
        writeSSEFrame(res, {
          type: 'agent_activity',
          version: 1,
          // A tool call that ended on an error is `failed`, not
          // `completed`: the seam's error envelope rides the payload
          // (`{error: {code, operation, message}}`), and the client's
          // activity vocabulary has a status for it — reporting `completed`
          // would claim the call succeeded.
          status: event.payload?.error ? 'failed' : 'completed',
          operation: event.call_id ? (callNames.get(event.call_id) ?? null) : null,
          callId: event.call_id
        });
        break;
      }
      case 'step_started': {
        // The pipeline step's progress rides the EXISTING agent_activity
        // frame (AD-8): an optional `step` field beside the tool call's
        // `operation`. The frame status comes from the KIND — the seam
        // payload's own `status` (finished/skipped/failed) is never copied
        // (it would emit a value outside the frame's started/completed
        // vocabulary); a skipped step surfaces through `reason` on the
        // finished frame.
        const frame = {
          type: 'agent_activity',
          version: 1,
          status: 'started',
          step: event.payload?.step,
          plan: event.payload?.plan
        };
        // A SUBSTEP carries WHO ran it and HOW DEEP (`owner`/`depth` on the
        // payload — a runtime's internal machinery reports through the same
        // kinds). A top-level step's payload carries neither, and neither
        // appears on the frame: the frozen projection stays frozen. The
        // attribution must be REAL to ride (a non-empty string owner with a
        // numeric depth): a malformed one — null, empty, absent — degrades
        // to the top-level shape, never half-carries onto the wire.
        if (event.payload?.owner && Number.isFinite(event.payload?.depth)) {
          frame.owner = event.payload.owner;
          frame.depth = event.payload.depth;
        }
        writeSSEFrame(res, frame);
        break;
      }
      case 'step_finished': {
        const frame = {
          type: 'agent_activity',
          version: 1,
          status: event.payload?.status === 'failed' ? 'failed' : 'completed',
          step: event.payload?.step
        };
        if (event.payload?.owner && Number.isFinite(event.payload?.depth)) {
          frame.owner = event.payload.owner;
          frame.depth = event.payload.depth;
        }
        if (event.payload?.reason) {
          frame.reason = event.payload.reason;
        }
        writeSSEFrame(res, frame);
        break;
      }
      case 'verdict':
        // Captured, not written: the frame goes out at the terminal, after
        // the last chunk flushes and before the metadata frame.
        capturedVerdict = event.payload;
        break;
      case 'pause_requested': {
        // The display frame goes out NOW (the agent_activity idiom): the
        // client learns of the pending calls the moment the core reports
        // them. The envelope keys are the JS-side camelCase of the payload's
        // display-safe scalars; the items stay the core's snake_case payload
        // VERBATIM (label + bounded argument_summary — never a raw argument,
        // the BFF never re-derives). No continuation rides the frame and the
        // persisted block stores none: the continuation lives in the agent's
        // own store now, keyed by the payload's `pause_id` (ADR-017 D3).
        // The same payload stays captured above for the end-of-stream finalize.
        capturedPause = event.payload;
        const pauseFrame = {
          type: 'agent_pause',
          version: 1,
          pauseId: event.payload?.pause_id,
          kind: event.payload?.kind,
          items: event.payload?.items,
          mintedAt: event.payload?.minted_at,
          lifetimeS: event.payload?.lifetime_s
        };
        if (event.payload?.options !== undefined) {
          pauseFrame.options = event.payload.options;
        }
        writeSSEFrame(res, pauseFrame);
        break;
      }
      case 'run_paused':
        // The paused segment's terminal — the run_finished sibling. No
        // client frame (agent_pause already went out at pause_requested) and
        // deliberately NO finalize here: the segment's usage record follows
        // this event on the stream, and finalizing now would strand it
        // behind the usage-record latch. The paused finalize rides the
        // end-of-stream terminal (doAgentTerminal), which reads the captured
        // pause payload.
        terminalSeen = true;
        break;
      case 'run_error': {
        terminalSeen = true;
        // The legacy error contract: error frame then end — no metadata, no
        // done, nothing fabricated. The outcome is the agent's own verdict:
        // the event's code — which the loop keeps identical
        // to the usage record's outcome that follows on the stream — so the
        // doc reads `error` / `budget_exhausted` verbatim. The usage record
        // itself is not persisted here (the run failed; the doc stays
        // unanswered — today's contract). The resume refusals never reach
        // this switch: the gate consumes and refuses BEFORE the stream
        // opens (ADR-017 D3), so a refusal is the relayed pre-stream JSON
        // answer, never an in-stream marker.
        finishWithErrorFrame(
          typeof event.payload?.message === 'string' && event.payload.message
            ? event.payload.message
            : 'the agent run failed',
          'AGENT_RUN_ERROR',
          seamRunOutcome(event, usageRecord)
        );
        break;
      }
      default:
        // A seam kind this BFF does not know: ignored — a newer agent service
        // must not break an older BFF (the envelope is additive by design).
        logger.debug('AgentFrameWriter.seam_kind_unrecognized', { queryId, kind: event.kind, seq: event.seq });
    }
  };

  // One seam data line → frame projection or state capture. Shared by the
  // chunk handler and the end-of-stream remainder flush.
  const handleSeamDataLine = (dataContent) => {
    const parsed = parseAgentSeamLine(dataContent);
    // The shared depth predicate: ANY parsed seam content counts as spoken.
    seamContentSeen = seamContentSeen || seamSpoke(parsed);
    if (parsed.type === 'event') {
      onSeamEvent(parsed.event);
    } else if (parsed.type === 'usage_record') {
      // seamContentSeen is covered by the shared seamSpoke predicate above
      // (a usage record spoke — the JSON sibling's own boundary test pins
      // it); prd's terminalSeen marks the same record for the truncation
      // checks below.
      terminalSeen = true;
      // The failure latch: a usage record that arrives AFTER the terminal
      // (the stream's own teardown) must not overwrite the record the
      // terminal read — the JSON sibling's loop breaks on the same latch.
      if (streamFinished) return;
      usageRecord = parsed.record;
    } else {
      logger.warn('AgentFrameWriter.seam_parse_error', {
        queryId,
        // Bounded: a misbehaving upstream must not flood the log pipeline
        // with unbounded raw lines.
        raw: parsed.raw.slice(0, 200),
        rawLength: parsed.raw.length
      });
    }
  };

  // A trailing data line that never got its newline is still a frame — flush
  // the remainder through the parser before the terminal. The chunk handler's
  // guard applies: only a `data: ` line reaches the parser (a trailing SSE
  // comment is dropped, never a spurious seam_parse_error).
  //
  // The endings that flush it are the ones the sibling JSON consumer flushes
  // it on: a clean end and a destroyed stream. A transport FAILURE does not
  // — there the failure owns the terminal on both entries (the sibling
  // skips the flush once its failure slot is set), so the two entries judge
  // the same bytes the same way.
  const flushTrailingFrame = () => {
    const remainder = buffer.trim();
    if (remainder.startsWith('data: ')) {
      handleSeamDataLine(remainder.slice(6));
    }
    buffer = '';
  };

  // The ending verdict the 'error' and 'close' handlers share: the silent
  // stream answers the shared no-answer wording (the same sentence the JSON
  // entry answers with, logged under the one suffix both entries grep), and
  // a stream that DID speak answers the shared cut wording — the SAME
  // sentence whatever event carried the news and whatever caused the cut
  // (#2905; the raw transport text stays in the 'error' handler's log
  // event). The relay fact is `interrupted` on both paths (the one-shot
  // latch keeps a deadline's earlier `timed_out`).
  const finishStreamEnding = () => {
    if (!seamContentSeen) {
      // The no-answer fact under the event suffix the JSON entry and this
      // file's own 'end' path use — one suffix to grep on both entries.
      logger.error('AgentFrameWriter.agent_stream_ended_without_answer', { queryId });
    }
    finishWithErrorFrame(
      seamContentSeen ? SEAM_SPOKE_CUT_MESSAGE : SEAM_NO_ANSWER_MESSAGE,
      'AGENT_STREAM_ERROR',
      'interrupted'
    );
  };

  // Multi-byte UTF-8 characters can split across chunk boundaries — decode on
  // the stream, never per chunk.
  stream.setEncoding('utf8');
  armStreamDeadline();
  stream.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('data: ')) continue;

      handleSeamDataLine(trimmed.slice(6));
    }
  });

  stream.on('error', (error) => {
    // The keepalive is NOT cleaned here: the completed-turn terminal below
    // needs it emitting through the post-stream translation (a zero-byte
    // wire lets an idle-timeout proxy sever the SSE before done — the
    // doAgentTerminal comment), and every other path cleans it itself
    // (finishWithErrorFrame) or already finished (the close handler).
    if (streamFinished) {
      // E.g. the disconnect abort — already handled by the close handler.
      return;
    }
    logger.error('AgentFrameWriter.agent_stream_error', { error: error.message, queryId });
    // The BFF's own teardown of a run whose answer is in hand (the deadline
    // abort) ends a completed turn, not a failure of it — the JSON
    // sibling's answer-in-hand branch: the trailing frame is still flushed
    // and judged there (the flush skips only a genuine transport failure),
    // and the terminal reads what arrived. A GENUINE transport death keeps
    // the error contract, unflushed — the sibling's verdict, and the pinned
    // spoke half below.
    if (controller.signal.aborted && answerInHand()) {
      flushTrailingFrame();
      doAgentTerminal();
      return;
    }
    // NO flush on every other ending here: a transport failure owns the
    // terminal, and the sibling JSON consumer does not flush the remainder
    // on that ending either — both entries judge the same bytes the same
    // way (the canonical rationale lives at flushTrailingFrame above).
    finishStreamEnding();
  });

  stream.on('end', () => {
    if (streamFinished) return;
    // The trailing frame is still a frame — flush it through the parser
    // before the terminal.
    flushTrailingFrame();
    // An event-less stream — no PARSEABLE seam content arrived (a stream of
    // nothing but unparseable lines counts: nothing usable was delivered) —
    // means the agent service crashed after the SSE 200 headers, or a proxy
    // returned 200 with an empty body. The legacy lane's contract applies —
    // the error frame ends it honestly ("the upstream stream ended without
    // an answer"), the doc stays unanswered — because a terminal here would
    // persist an ANSWERED turn whose answer is the empty string. The done
    // frame only ever rides a stream that actually spoke: a run established
    // but silent (run_started captured, no text) goes to doAgentTerminal,
    // which persists it `interrupted` (no terminal fact = truncated), not an
    // answered-empty turn.
    if (!seamContentSeen) {
      logger.error('AgentFrameWriter.agent_stream_ended_without_answer', { queryId });
      finishWithErrorFrame(SEAM_NO_ANSWER_MESSAGE, 'AGENT_STREAM_ERROR', 'interrupted');
      return;
    }
    doAgentTerminal();
  });

  stream.on('close', () => {
    // A destroyed stream reporting 'close' ALONE never runs 'end' or
    // 'error': without this terminal the SSE response hangs on keepalives
    // forever and the admission slot stays held. The sibling discipline of
    // the JSON consumer — the error contract ends the response honestly.
    if (streamFinished) return;
    logger.error('AgentFrameWriter.agent_stream_close', { queryId });
    // The trailing frame is still a frame: flush it before the spoke/silent
    // decision, so this entry and the JSON sibling judge the SAME bytes.
    flushTrailingFrame();
    // EXCEPT when the flushed trailing frame COMPLETED the run (a run_finished
    // — or a usage record, or a run_paused — the socket cut before its
    // newline): the JSON sibling answers the same bytes as a completed turn —
    // a destroyed stream after the terminal is the run's own teardown, not a
    // failure of the turn. A stream with no ANSWER in hand keeps the error
    // contract: a truncated turn (or a textless terminal) is not a completed
    // answer, and the interrupted verdict below stays.
    if (answerInHand()) {
      doAgentTerminal();
      return;
    }
    finishStreamEnding();
  });
}

module.exports = {
  proxyAgentRun,
  // Exposed for the tests that pin them — production code reads nothing here.
  // The names are the shared contract module's (agent-run-contract.js, where
  // the definitions moved in 2.4b); the re-export keeps the frame-writer
  // suite's pin surface unchanged.
  _internals: contractInternals
};
