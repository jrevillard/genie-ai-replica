'use strict';

const axios = require('axios');
const { logger } = require('../shared-lib');
const { agentRunUrl } = require('./agent-routing');
const { parseAgentSeamLine, seamSpoke } = require('./agent-seam-parser');
const {
  resolveUpstreamTimeoutMs,
  deriveDeadlineMs,
  RELAY_OUTCOMES,
  assembleAgentMetadata,
  captureRunStart,
  SEAM_NO_ANSWER_MESSAGE,
  SEAM_SPOKE_CUT_MESSAGE,
  AGENT_SERVICE_UNAVAILABLE_MESSAGE,
  AGENT_SERVICE_TIMEOUT_MESSAGE,
  agentServiceCatchAllMessage,
  upstreamFailureStatus,
  createAgentRunAttribution,
  readUpstreamBody,
  passthroughBody,
  loggableUpstreamBody,
  runRefusal503LogEvent,
  agentHttpAgent,
  agentHttpsAgent
} = require('./agent-run-contract');
const { wantsTranslation } = require('../src/domain/translation/language-request');
const { createWholeAnswerTranslator } = require('./translation/agentic-translation-leg');

// The non-streaming JSON consumer of the agent-service seam.
// The streaming entry (agent-frame-writer.js) projects the seam onto client
// frames; THIS module aggregates the same stream into the legacy JSON result
// one `POST /api/queries` request returns: posture resolution → CallerContext
// → POST /v1/runs → seam aggregation (text / verdict / usage record) →
// whole-answer translation through the agentic translation leg (GPU-only,
// residual-budget bounded — the terminal usage record exists here) → the
// assembled metadata + the V05-derived abstention overlay.
//
// Insufficiency is NOT an error here: a verdict-bearing run that required the
// insufficiency response answers the SUCCESS contract (201, the
// INSUFFICIENCY text as the response, `abstained: true` + `abstention_reason`
// in the metadata) — the same V05 §3 vocabulary the legacy metadata carries.
// A paused run is not an error either: it renders the additive
// `{paused: true, pause: {...}}` keys with NO answer text (the response is
// empty — a paused turn is not an answer). Only genuine failures (upstream
// errors, authorization failures, timeouts, a mid-run `run_error`) surface
// as the JSON error contract, thrown as typed errors the route's existing
// mapping renders (`statusCode` + `body`).

/**
 * A typed agent-turn failure: the route's catch reads `statusCode` + `body`
 * and answers them verbatim (plus `headers`, for the 429's `Retry-After`
 * passthrough). Legacy errors never carry a `body`, so the mapping is
 * additive — the flag-off contract is untouched.
 */
class AgentJsonTurnError extends Error {
  /**
   * @param {number} statusCode - The HTTP status the route answers.
   * @param {Object} body - The JSON body the route answers.
   * @param {Object} [headers] - Extra response headers (name → value).
   */
  constructor(statusCode, body, headers) {
    super((body && body.message) || body?.error || 'agent turn failed');
    this.name = 'AgentJsonTurnError';
    this.statusCode = statusCode;
    this.body = body;
    this.headers = headers;
  }
}

// The agent-unavailable error code has several sites in this file; the
// reusable unit is the code — the status and the message are the caller's
// (the WHO-failed status rule lives on agent-run-contract.js, beside the
// other client-visible vocabularies).
const unavailable = (message, statusCode = 504) =>
  new AgentJsonTurnError(statusCode, { error: 'AGENT_SERVICE_UNAVAILABLE', message });

// The error shapes the BFF's OWN abort produces on the response stream:
// axios's CanceledError (the http adapter emits it when the signal fires)
// or a native AbortError. Anything else is the transport's own failure,
// whatever the abort flag says (#2970).
const isOwnAbort = (error) =>
  error?.name === 'AbortError' ||
  error?.name === 'CanceledError' ||
  error?.code === 'ABORT_ERR' ||
  error?.code === 'ERR_CANCELED';

/**
 * The V05-derived abstention overlay — a small pure function over the
 * verdict, so a later change that surfaces abstention on the streaming path
 * reuses this mapping instead of inventing a second one (the verdict frame
 * carries `insufficient_evidence` verbatim; the JSON metadata carries the
 * V05 vocabulary):
 *   - a verdict-bearing run sets `abstained` from
 *     `insufficient_evidence.required` — false = answered, chose not to
 *     abstain (V05 §3 semantics);
 *   - when the run required the insufficiency response, `abstention_reason`
 *     carries the mechanical reasons (`insufficient_evidence.reasons`,
 *     comma-joined — the V05 field is one machine-readable string; the
 *     Inspector renders unknown codes generically);
 *   - NO verdict (or a decision field that never reported a boolean
 *     `required`) → the JSON entry restores `abstained: null` ("decision
 *     never reported") over the assembled `false` base (the
 *     streaming normalization — this entry's V05 vocabulary is stricter:
 *     without a reported decision, `false` would claim one).
 *
 * @param {Object} metadata - The assembled metadata (mutated in place).
 * @param {Object|null} verdict - The captured verdict payload.
 * @returns {Object} The same metadata object.
 */
function applyAbstentionOverlay(metadata, verdict) {
  if (!verdict) {
    metadata.abstained = null;
    return metadata;
  }
  const insufficient = verdict.insufficient_evidence;
  if (!insufficient || typeof insufficient !== 'object' || Array.isArray(insufficient)) {
    // A verdict whose decision field is missing or malformed is not a
    // "not required" answer — it is a decision never reported.
    metadata.abstained = null;
    return metadata;
  }
  if (typeof insufficient.required !== 'boolean') {
    // Same rule one level deeper: an object with no boolean `required`
    // reported no decision — never "answered, chose not to abstain".
    metadata.abstained = null;
    return metadata;
  }
  const required = insufficient.required;
  metadata.abstained = required;
  if (required) {
    const reasons = Array.isArray(insufficient.reasons) ? insufficient.reasons : [];
    metadata.abstention_reason = reasons.length > 0 ? reasons.join(',') : null;
  }
  return metadata;
}

// The pre-run refusals that pass the upstream answer through: the status →
// the documented fallback body name (when the upstream body does not parse)
// and the log event. The 429 additionally carries the lane's Retry-After.
const RUN_REFUSALS = {
  429: { fallback: 'admission_refused', event: 'AgentJsonResult.admission_refused' },
  503: { fallback: 'budget_configuration_missing', event: 'AgentJsonResult.run_surface_unconfigured' },
  422: { fallback: 'invalid_run_request', event: 'AgentJsonResult.run_request_invalid' },
  403: { fallback: 'scope_refused', event: 'AgentJsonResult.scope_refused' }
  // NO 404/409/410 rows: the pause gate's refusals (ADR-017 D3) answer the
  // DECISION endpoint's resume, and the JSON entry never resumes — its run
  // body carries no `resume`. One of those statuses here is a misrouted
  // request, and the catch-all upstream failure reports it honestly (502)
  // instead of lending it the pause-gate's client-facing meaning.
};

/**
 * Run one agentic turn for the non-streaming entry and aggregate its result.
 *
 * Mirrors the frame writer's upstream idiom (the shared contract module's
 * helpers, the same status mapping) minus every client-frame concern: no SSE
 * headers, no keepalive, no per-chunk writes — the aggregated answer is the
 * JSON body. No disconnect detection either: the legacy JSON contract has
 * none, and the upstream timeout bounds the leg.
 *
 * @param {Object} params
 * @param {Object} params.queryService - The injected query service (posture
 *   resolution + CallerContext builder + pickUserText).
 * @param {Object} params.queryData - The request body (+ userId).
 * @param {string} params.queryId - The `queries` doc key createQuery minted.
 * @param {Object|null} params.headers - `{authorization}` for the agent leg
 *   and the posture resolution.
 * @param {string} params.targetLanguage - The normalized requested language.
 * @param {number} params.turnStartTime - The turn's start timestamp (ms) —
 *   AFTER the doc mint, so the persisted responseTime means the same thing
 *   as the legacy branch's worker-leg time.
 * @returns {Promise<{response: string, metadata: Object, responseTime: number,
 *   translationFailed?: true}>} `response` is the text the client receives —
 *   the translation when whole-answer translation succeeded, the English
 *   source otherwise; `translationFailed` rides only on a failed translation
 *   (absent otherwise — the additive sibling of `done.translationFailed`).
 * @throws {Error} The posture resolution's 401 propagates unchanged.
 * @throws {AgentJsonTurnError} Every other genuine failure, typed with the
 *   status + body the route answers.
 */
async function runAgentJsonTurn({ queryService, queryData, queryId, headers, targetLanguage, turnStartTime }) {
  // The EFFECTIVE timeout — resolved once, so the deadline derivation and the
  // wire-level timeout (and the wall-clock bound below) all read the SAME
  // value: an under-sized configuration is absorbed at this one point, never
  // partially (the shared pair derivation).
  const effectiveTimeoutMs = resolveUpstreamTimeoutMs();
  const controller = new AbortController();
  const bearer = headers?.authorization || null;
  // The attribution state: the run-start block persisted AT
  // START (the same writes the streaming consumer makes) through the shared
  // writer pair (agent-run-contract.js — one home for the fire-and-forget
  // discipline and the one-honest-outcome latch: a deadline fire's
  // `timed_out` is never overwritten by the teardown it caused).
  let runStart = null;
  // The run actually started (the 200 seam stream is being consumed): the
  // gate that keeps a slow refusal body's deadline fire from writing a
  // `timed_out` the run never earned.
  let legEstablished = false;
  const attribution = createAgentRunAttribution({
    queryService,
    queryId,
    logPrefix: 'AgentJsonResult',
    gate: () => legEstablished
  });
  // The RELAY facts (ADR-017 D5, #2409): only the BFF's own
  // classifications write `metadata.relay_outcome` — an agent outcome
  // (the seam's vocabulary) is the agent's authorship, its store record
  // carries it, and the block never hears it from the BFF.
  const persistRelayOutcome = (outcome) => {
    if (RELAY_OUTCOMES.has(outcome)) attribution.persistRelayOutcome(outcome);
  };

  // The shared posture resolution (one home with the fan-out carrier — no
  // double upstream calls, no drift). Any resolver problem except a 401 (the
  // request itself is invalid — it propagates) degrades to the NULL
  // posture, and the NULL posture names NO graph (ADR agentic-017 D15: the
  // fail-open is deleted): a request that names no corpus is refused by the
  // agent (an empty intersection is an empty scope — ADR agentic-017 D9),
  // never answered from a corpus nobody named. The legacy corpus is never
  // a fallback for a scope that could not be read.
  let callerContext;
  try {
    const posture = await queryService.resolveFanoutPosture(headers, {
      queryId,
      sessionId: queryData.sessionId ?? null,
      // The caller's identity rides the resolution like the carrier path's
      // does (#2874): the sticky lookup binds the sessionId WITH the userId,
      // and a null binding can never match a persisted query document.
      // The binding is preparatory: the agent CallerContext does not consume
      // posture.stickyGraphs yet (attaching sticky to the agent scope is a
      // decision owned agent-side) — the threading keeps the resolution
      // honest without changing the cost.
      userId: queryData.userId ?? null
    });
    callerContext = queryService.buildAgentCallerContext(queryData, posture);
  } catch (error) {
    if (error?.statusCode === 401) {
      throw error;
    }
    logger.error('AgentJsonResult.caller_context_unavailable', { queryId, error: error?.message });
    callerContext = queryService.buildAgentCallerContext(queryData, null);
  }

  const runBody = {
    question: queryService.pickUserText(queryData.messages, queryData.userQuestion),
    // The bounded prior dialogue, assembled from the persisted records (the
    // current question is excluded); the service re-bounds authoritatively,
    // this trim is payload hygiene. Same field the streaming frame writer
    // sends.
    turns: queryService.agentRunTurns(queryData.messages),
    deadline_ms: deriveDeadlineMs(effectiveTimeoutMs),
    context: callerContext,
    // The named-locale display hint the preparation module consumes (beats
    // detection); null when this request is answered in English — the agent
    // always ANSWERS English, the run body never carries a language the run
    // should answer IN. Same field the streaming frame writer sends.
    language: wantsTranslation(targetLanguage) ? targetLanguage : null,
    bearer,
    // The plan leg: a request that names a pipeline carries it verbatim
    // (the core's RunRequestBody.plan) — the frame writer's same
    // conditional spread; absent on an ordinary question, the key not
    // written at all.
    ...(queryData.plan !== undefined ? { plan: queryData.plan } : {}),
    // The turn identity (§4.9): EVERY run request names the queries doc key
    // createQuery minted — the same field the streaming entry sends, so
    // the core's idempotency derivation holds on both entries.
    turn_id: queryId
  };

  // ── the upstream call: admission (429), configuration (503) and validation
  // (422) surface as client JSON through the typed error — before any work —
  // so the doc stays unanswered (createQuery's tail never runs on a throw).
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
      // The status is inspected here (429/503/422 passthrough) instead of thrown.
      validateStatus: () => true
    });
  } catch (error) {
    // ONE log line for every upstream-request failure, whatever branch
    // answers the client: the transport text (it can name the agent
    // service's internal host and port) stays here for the operator, masked
    // from the client bodies below, and a time-to-headers outage — a storm
    // of 504s with no response body — stays correlatable in the log. The
    // code tells the timeout abort apart from a connect failure or a
    // cancelled wait.
    logger.error('AgentJsonResult.upstream_request_failed', { queryId, error: error?.message, code: error?.code });
    if (error?.code === 'ECONNABORTED' || error?.code === 'ERR_CANCELED') {
      throw unavailable(AGENT_SERVICE_TIMEOUT_MESSAGE);
    }
    throw unavailable(AGENT_SERVICE_UNAVAILABLE_MESSAGE, 502);
  }

  // The wall-clock bound arms HERE — before the status ladder: the axios
  // timeout covers time-to-headers only, and a trickling non-2xx body would
  // otherwise hold the request (and its admission slot) forever. Each
  // refusal path clears it after its body read; a deadline fire aborts the
  // leg, the stream settles, and the refusal answers with the fallback body
  // — bounded and honest.
  let deadline = null;
  // The answer's own state, declared HERE because the deadline's callback
  // reads it and can fire before the stream is even established (a
  // trickling refusal body): the guard must be safe to call at any point.
  // `runCompleted`: the run reached its terminal (the `run_finished` event
  // or the usage record). `fullResponseText`: the answer's text so far.
  let runCompleted = false;
  let fullResponseText = '';
  // The ANSWER is in hand: the run reached its terminal AND its text
  // arrived. A deadline that fires after that is the missing usage record
  // (the agent service emits it after `run_finished`), not a timeout of a
  // turn that already answered. A run that finished without text has
  // nothing to keep — it stays a timeout.
  const answerInHand = () => runCompleted && fullResponseText.trim().length > 0;
  const clearDeadline = () => {
    if (deadline !== null) {
      clearTimeout(deadline);
      deadline = null;
    }
  };
  deadline = setTimeout(() => {
    deadline = null;
    logger.warn('AgentJsonResult.upstream_deadline_exceeded', { queryId, timeoutMs: effectiveTimeoutMs });
    // A run whose ANSWER is in hand is NOT a timeout: the usage record is
    // what is missing (the agent service emits it after `run_finished`).
    // The abort still ends the stalled request, but the turn keeps its real
    // outcome — latching `timed_out` here would answer a completed turn
    // with a timeout.
    if (answerInHand()) {
      controller.abort();
      return;
    }
    // The BFF-attributed deadline is an honest terminal fact.
    // Latched: the abort's stream teardown must not overwrite it. The
    // pre-200 refusals (a slow 429/503 body under the armed deadline) wrote
    // nothing and still don't — the run never started.
    persistRelayOutcome('timed_out');
    controller.abort();
  }, effectiveTimeoutMs);

  const status = response.status;
  // ── the upstream refusals (429 / 503 / 422): the upstream's JSON answer
  // passes through verbatim; a body that did not parse (or is not an object)
  // falls back to the documented error name. A malformed run request is a
  // request problem, not an outage; the 429's lane hint rides the
  // Retry-After header (the caller retries on it).
  const refusal = RUN_REFUSALS[status];
  if (refusal) {
    const { text, parsed } = await readUpstreamBody(response.data, status);
    clearDeadline();
    // The typed 503s keep their own log events, the catch-all covers the
    // rest — the shared home's split (agent-run-contract.js), the same
    // body-conditional classification the streaming path makes; the logged
    // `body` / `body_text` carries the parsed error or the bounded text
    // (the JSDoc home owns the object-vs-text split).
    const event = status === 503 ? runRefusal503LogEvent('AgentJsonResult', refusal.event, parsed) : refusal.event;
    logger.warn(event, { queryId, ...loggableUpstreamBody(parsed, text) });
    const headersOut = {};
    if (status === 429 && response.headers?.['retry-after'] !== undefined) {
      headersOut['Retry-After'] = String(response.headers['retry-after']);
    }
    throw new AgentJsonTurnError(status, passthroughBody(parsed) || { error: refusal.fallback }, headersOut);
  }
  if (status !== 200 || !response.data) {
    const { text, parsed } = await readUpstreamBody(response.data, status);
    clearDeadline();
    // The masked catch-all: the client-sentence rule lives on
    // agentServiceCatchAllMessage (agent-run-contract.js) — the body stays
    // in this log line.
    logger.error('AgentJsonResult.upstream_status_error', {
      queryId,
      status,
      ...loggableUpstreamBody(parsed, text)
    });
    throw unavailable(agentServiceCatchAllMessage(status), 502);
  }

  // ── seam aggregation. The stream is finished from the BFF's perspective
  // once a terminal state is captured; every path below funnels through the
  // one `failure` slot, so nothing throws INSIDE a stream handler (a throw
  // there would be an uncaught exception, not a rejection).
  legEstablished = true;
  const stream = response.data;
  let buffer = '';
  let runId = null;
  let capturedVerdict = null;
  // The pause state (the frame writer's same capture): the
  // `pause_requested` payload, captured at the event; the paused render
  // happens at the stream end, never at the event.
  let capturedPause = null;
  let usageRecord = null;
  let failure = null;
  // Whether the transport itself failed: on that ending the failure owns the
  // terminal and the remainder flush is skipped (the frame writer's same
  // verdict), so a frame the socket cut before its newline does not count.
  let transportFailed = false;
  // Whether the stream delivered ANY parsed seam content (a seam event or
  // the terminal usage record). The event-less end below reads it: a stream
  // that spoke never took the error contract, whatever it carried (the
  // frame writer's same flag, #2570/#2732).
  let seamContentSeen = false;

  stream.setEncoding('utf8');

  // One seam data line → aggregation state or the failure slot. Shared by the
  // chunk handler and the end-of-stream remainder flush (the frame writer's
  // same idiom: a trailing line that never got its newline is still a frame).
  const handleSeamDataLine = (dataContent) => {
    const parsed = parseAgentSeamLine(dataContent);
    // The shared depth predicate: ANY parsed seam content counts as spoken.
    seamContentSeen = seamContentSeen || seamSpoke(parsed);
    if (parsed.type === 'event') {
      const event = parsed.event;
      runId = event.run_id;
      switch (event.kind) {
        case 'run_started': {
          // Run lifecycle is seam-internal; the payload IS the run-start
          // handshake: persisted AT START, fire-and-
          // forget — a run that later fails keeps its versions (the tail
          // that would write them never runs on a throw). captureRunStart
          // is the ONE shape home (the streaming consumer shares it).
          runStart = captureRunStart(event);
          attribution.persistRunStart(runStart);
          break;
        }
        case 'text_message_started':
        case 'text_message_finished':
          // Run lifecycle and the text-message envelope are seam-internal.
          break;
        case 'run_finished':
          // The run reached its terminal: the completion is recorded, so a
          // late abort cannot be read as a timeout of a COMPLETED run.
          //
          // The DEADLINE STAYS ARMED here: the agent service emits the
          // terminal usage record AFTER this event (the run's own teardown
          // sits between the two), and that window is unbounded — a
          // deployment that stalls there (or a proxy that drops the usage
          // frame) would hang the request with no bound left. The deadline
          // is cleared when the usage record arrives, or when the stream
          // ends.
          runCompleted = true;
          break;
        case 'text_message_content': {
          const text = event.payload?.text;
          if (typeof text !== 'string') {
            logger.warn('AgentJsonResult.seam_text_event_malformed', { queryId, seq: event.seq });
            break;
          }
          fullResponseText += text;
          break;
        }
        case 'verdict':
          capturedVerdict = event.payload;
          break;
        case 'pause_requested':
          // The pause state arrives here; the render happens at the stream
          // end (the same capture-at-event idiom as the verdict).
          capturedPause = event.payload;
          break;
        case 'run_paused':
          // The paused segment's terminal (the run_finished sibling): the
          // completion is recorded — so a late abort cannot read as a
          // timeout of a completed segment — and the render still happens
          // at the stream end, where the usage record has arrived. The
          // DEADLINE STAYS ARMED here, exactly as for run_finished.
          runCompleted = true;
          break;
        case 'run_error': {
          // The typed 502: the doc stays unanswered, the leg must not keep
          // working behind a dead consumer. Throwing here would be an
          // uncaught exception — the failure slot owns the terminal state.
          const message =
            typeof event.payload?.message === 'string' && event.payload.message
              ? event.payload.message
              : 'the agent run failed';
          failure = new AgentJsonTurnError(502, { error: 'AGENT_RUN_ERROR', message });
          // The run's outcome has ONE author — the agent (ADR-017 D5,
          // #2409): its store record and usage ledger carry the failed
          // run's outcome and spend, and the BFF writes no agent fact
          // into the read model. The BFF latches nothing here: an
          // upstream run_error is not a relay anomaly, so no relay fact
          // applies either.
          clearDeadline();
          // Idempotent: the leg must not keep working behind a dead consumer.
          controller.abort();
          break;
        }
        default:
          // A seam kind this BFF does not know: ignored — a newer agent
          // service must not break an older BFF (the envelope is additive).
          logger.debug('AgentJsonResult.seam_kind_unrecognized', { queryId, kind: event.kind, seq: event.seq });
      }
    } else if (parsed.type === 'usage_record') {
      usageRecord = parsed.record;
      // The terminal record: the run is complete. The deadline is cleared
      // here — the answer is in hand, and a deadline that fires in the end
      // tick would abort a run that already delivered it.
      runCompleted = true;
      clearDeadline();
    } else {
      logger.warn('AgentJsonResult.seam_parse_error', {
        queryId,
        // Bounded: a misbehaving upstream must not flood the log pipeline
        // with unbounded raw lines.
        raw: parsed.raw.slice(0, 200),
        rawLength: parsed.raw.length
      });
    }
  };

  stream.on('data', (chunk) => {
    if (failure) {
      // The run already failed (run_error): the rest of the stream — the
      // terminal usage record included — is ignored (the doc stays
      // unanswered).
      return;
    }
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const line of lines) {
      // The run already failed (run_error): the terminal state is latched,
      // and lines behind it in the SAME chunk are dead input — the frame
      // writer's onSeamEvent guard is this loop's break.
      if (failure) break;
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('data: ')) continue;

      handleSeamDataLine(trimmed.slice(6));
    }
  });

  stream.on('error', (error) => {
    clearDeadline();
    // A genuine transport failure owns the terminal: the remainder flush is
    // skipped on this ending (the sibling frame writer skips it too), so the
    // two entries judge the same bytes the same way. An abort the BFF itself
    // caused (the deadline teardown of an answered run) is NOT one — the
    // flush still runs there, like the sibling's destroyed-stream ending.
    // Set BEFORE the answer-in-hand branch below, which returns without
    // touching the failure slot. Attributed by the ERROR's identity, not by
    // the abort flag alone (#2970): the BFF's own teardown carries the
    // abort shape (isOwnAbort), while a genuine transport death keeps its
    // own code (ECONNRESET, EPIPE, ...) even when it lands in the same tick
    // as the abort — keying on the flag alone answered it as the
    // caller-attributed 504.
    if (!controller.signal.aborted || !isOwnAbort(error)) {
      transportFailed = true;
    }
    if (failure) {
      // E.g. the run_error abort — the typed 502 already owns the terminal.
      return;
    }
    if (answerInHand()) {
      // The abort that ended a stalled-but-answered run reports as a stream
      // error: it is the teardown of a run that already delivered its
      // answer, not a failure of the turn. The answer stands.
      logger.warn('AgentJsonResult.agent_stream_error_after_completion', { error: error.message, queryId });
      return;
    }
    logger.error('AgentJsonResult.agent_stream_error', { error: error.message, queryId });
    // The spoke stream's one cut wording (#2905): the raw transport text
    // stays in the log line above — the client gets the same sentence the
    // close-only ending answers (SEAM_SPOKE_CUT_MESSAGE). A stream that
    // never spoke is answered by the event-less gate below instead.
    // The status tells the client who failed (upstreamFailureStatus).
    // This branch sees only an 'error' event; a close-only destroy sets no
    // failure here and is classified by the gates below (the event-less
    // gate when nothing spoke).
    failure = unavailable(SEAM_SPOKE_CUT_MESSAGE, upstreamFailureStatus(transportFailed));
    // The upstream died before the final metadata: the doc
    // keeps its versions and reads `interrupted`. Latched — a deadline
    // fire's `timed_out` is never overwritten by the abort's teardown.
    persistRelayOutcome('interrupted');
  });

  // Multi-byte UTF-8 characters can split across chunk boundaries — decode on
  // the stream, never per chunk (setEncoding above). The settle point covers
  // every termination: 'end' (fully consumed), 'error' (the leg failed or the
  // wall-clock abort destroyed it) — 'close' rides along for a destroyed
  // stream that reports neither. resolve is idempotent: the first wins, the
  // rest are no-ops.
  await new Promise((resolve) => {
    stream.on('end', resolve);
    stream.on('error', resolve);
    stream.on('close', resolve);
  });
  clearDeadline();
  if (!failure && !transportFailed && buffer.trim()) {
    // The trailing line that never got its newline is still a frame — flush
    // the remainder through the parser before the terminal (the frame
    // writer's same idiom): a lost usage_record or verdict must not be
    // silent. The chunk handler's guard applies: only a `data: ` line
    // reaches the parser — a trailing SSE comment is dropped, never a
    // spurious seam_parse_error.
    const remainder = buffer.trim();
    if (remainder.startsWith('data: ')) {
      handleSeamDataLine(remainder.slice(6));
    }
    buffer = '';
  }
  if (!seamContentSeen) {
    // An event-less stream — no PARSEABLE seam content arrived (a stream of
    // nothing but unparseable lines counts: nothing usable was delivered) —
    // means the agent service crashed after the 200 headers, or a proxy
    // returned 200 with an empty body. The legacy lane's contract applies
    // (#2570's pinned wording): the turn fails honestly and the doc stays
    // unanswered, because a terminal here would persist an ANSWERED turn
    // whose answer is the empty string. A run established but silent
    // (lifecycle events seen, no text) stays the answered-empty-shaped 201
    // below, with the truncation contract's interrupted outcome: the stream
    // SPOKE, so this crash gate does not claim it — but no terminal fact
    // arrived, so the turn is truncated, not a completed run.
    //
    // The check comes FIRST, ahead of the failure and the wall-clock abort
    // branches: the client's one honest sentence for a stream that delivered
    // nothing is the same whatever ended it (a clean end, a transport error,
    // a destroyed stream, the deadline's abort) — the shared constant, the
    // same words the streaming entry uses. A stream that DID speak keeps its
    // ending-specific wording below.
    logger.error('AgentJsonResult.agent_stream_ended_without_answer', { queryId });
    persistRelayOutcome('interrupted');
    // Idempotent, like the run_error path: the agent must not keep
    // working behind a consumer that gave up on the stream.
    controller.abort();
    // Same status rule as the spoke failure above (upstreamFailureStatus).
    throw unavailable(SEAM_NO_ANSWER_MESSAGE, upstreamFailureStatus(transportFailed));
  }
  if (failure) {
    throw failure;
  }
  if (controller.signal.aborted && !runCompleted) {
    // A wall-clock abort whose stream terminated without an 'error' event
    // (destroyed, 'close' only) is still a BFF-attributed timeout — never a
    // truncated-but-complete answer. A run that already reached its terminal
    // is NOT that case: the abort fired after the answer was complete (the
    // end tick), and it must not discard it.
    //
    // This branch is reached only by a stream that SPOKE (the event-less
    // gate above took the silent ones): the client already holds part of an
    // answer, so the wording is the one cut sentence (SEAM_SPOKE_CUT_MESSAGE)
    // — the same the 'error' handler answers for the same destruction
    // (#2905), never a per-branch vocabulary. The status rides the shared
    // rule (upstreamFailureStatus): the 'error' handler is transportFailed's
    // only writer and it latches `failure` beside it (its answer-in-hand
    // return leaves this gate unreachable instead), so a reached gate has
    // transportFailed false and the rule reads the BFF-attributed 504 —
    // were that invariant ever broken, the rule would answer the honest 502.
    throw unavailable(SEAM_SPOKE_CUT_MESSAGE, upstreamFailureStatus(transportFailed));
  }
  // A stream that settled with text but no terminal fact is TRUNCATED (the
  // abort gate above only covers an aborted leg): persisted as a complete
  // answer it would present partial text as whole, and the translation
  // below would spend on it. The streaming lane's honesty applies: latch
  // the interrupted outcome, skip the answer translation. A captured pause
  // is excluded: its block is complete at pause_requested (the disconnect
  // path persists it decidable with no run_paused), so a cut after it is a
  // PAUSED turn, never a contradictory paused+interrupted one.
  const truncated = !runCompleted && !capturedPause;
  if (truncated) {
    logger.warn('AgentJsonResult.agent_stream_ended_without_terminal', { queryId });
    persistRelayOutcome('interrupted');
  }

  // ── whole-answer translation: the AGENTIC LEG owns it —
  // GPU-only keyed on the routing decision (never the CPU model, never a
  // probe fallback), bounded by the run's residual budget and the remaining
  // end-to-end deadline, fail-closed on the REQUIRED knobs. The TERMINAL
  // usage record is what the residual plan reads — post-run is the one
  // place it exists, which is why this entry translates HERE and not
  // mid-run (the streaming relay's units run before any record exists and
  // stay on the request-resolved translator — see the frame writer). The
  // agent always answers English (the run body's `language` is the
  // preparation hint, not an answer-language request); a skipped or failed
  // translation never drops the answer — the English text stands, and only
  // an ATTEMPTED-and-failed translation latches `translationFailed` (V05).
  let deliveredText = fullResponseText;
  let translationFailed = false;
  let translationStatus = null;
  // The delivery mode of the answer translation, in the vocabulary the
  // streaming path uses: 'post-stream' — the whole answer was translated
  // after the run. Null when no translation was delivered.
  let translationMode = null;
  let legUsage = null;
  if (!capturedPause && !truncated && wantsTranslation(targetLanguage) && fullResponseText) {
    // The bound translator: construction, deadline clock and fail-soft
    // delivery are the leg module's one home (the helper never raises).
    const translateFullAnswer = createWholeAnswerTranslator({
      runUsage: usageRecord,
      targetLanguage,
      deadlineStartMs: turnStartTime,
      timeoutMs: effectiveTimeoutMs,
      signal: controller.signal
    });
    const legResult = await translateFullAnswer(fullResponseText);
    logger.info('AgentJsonResult.agentic_translation_accounting', { queryId, accounting: legResult.accounting });
    translationStatus = legResult.queryTranslationStatus;
    legUsage = legResult.accounting?.leg_usage ?? null;
    if (legResult.failed) {
      logger.warn('AgentJsonResult.translation_failed', { queryId, status: legResult.queryTranslationStatus });
      translationFailed = true;
    } else if (legResult.text) {
      deliveredText = legResult.text;
      translationMode = 'post-stream';
    }
  }

  // The assembled metadata — the same home the streaming terminal uses —
  // plus this module's own derivation: the V05 abstention vocabulary, mapped
  // from the verdict (no verdict → `abstained` stays null). The assembled
  // block merges the run-start record + the terminal outcome (`paused` on a
  // captured pause, `answered` otherwise) — createQuery's tail writes it,
  // completing the start write.
  const metadata = applyAbstentionOverlay(
    assembleAgentMetadata({
      verdict: capturedVerdict,
      runId,
      usageRecord,
      runStart,
      // The assembled outcome is the agent's own when it reached its
      // terminal (the streaming terminal's same read), EXCEPT that a
      // truncated stream never did: it is `interrupted`, and `answered`
      // here would overwrite it in the assembled block.
      outcome: truncated ? 'interrupted' : capturedPause ? 'paused' : (usageRecord?.outcome ?? 'answered'),
      // The scope the run applied (the request's own narrowing) — the doc
      // states it instead of the base's "not recorded" null.
      filterLabels: callerContext?.requested_labels,
      // The captured pause payload: the persisted block (the streaming
      // finalize's twin), assembled in the ONE shape home.
      pause: capturedPause
    }),
    capturedVerdict
  );
  if (truncated) {
    // The partial-save vocabulary of the streaming lane: an interrupted
    // turn's abstention decision is not final. The reason describes an
    // abstention the null flag disowns: a reader keying on a non-null
    // reason would contradict the flag.
    metadata.answer_interrupted = true;
    metadata.abstained = null;
    delete metadata.abstention_reason;
  }
  if (capturedPause) {
    // The streaming lane's parity: a paused turn has no answer, so a
    // verdict captured before the pause certifies nothing this block can
    // claim (the disconnect path's precedent: abstained null, decision
    // never final).
    metadata.abstained = null;
    delete metadata.abstention_reason;
  }

  // A paused turn renders the pause and NO answer — the additive keys beside
  // the legacy shape (the translationFailed sibling), through createQuery's
  // tail. The whole-answer translation above has no answer to translate: the
  // partial text a run may have streamed before the pause never renders as
  // one (and is never translated — no leg spend on a discarded text). The
  // render block rides FULL — the persisted block verbatim, the metadata's
  // own copy — because the projection is the CONSUMER's egress: the
  // client-facing strip lives at query-service's tail (`clientFacingMetadata`,
  // whose projection the pause render re-reads), the same
  // producer-full/consumer-projected split the metadata field already
  // follows. A new block carries no `continuation` and no `decided` (both
  // live in the agent's store now, ADR-017 D3) — the tail's strip is the
  // LEGACY docs' guard (pinned by the no-continuation sweeps on both
  // carriers).
  if (capturedPause) {
    return {
      response: '',
      metadata,
      responseTime: Date.now() - turnStartTime,
      paused: true,
      pause: metadata.agent_run.pause
    };
  }
  // The leg's V05 status rides the persisted metadata (presence-keyed:
  // absent when no translation was asked for), under the AGENTIC lane's own
  // key — `query_translation_status` is the legacy lane's persisted key for
  // the QUERY-side fact, and the two must never share a name in the stored
  // docs (the streaming lane's twin rule).
  if (translationStatus) {
    metadata.answer_translation_status = translationStatus;
  }
  // The translation leg's own spend (ADR-017 D5, #2409): the datum was
  // persisted nowhere — the leg's tokens never reached any store. BFF-
  // owned, at the metadata root beside the block; presence-keyed like the
  // status rows (a skipped or zero-call leg persisted nothing).
  if (legUsage) {
    metadata.translation_usage = legUsage;
  }
  // The delivery mode rides it too — the streaming path annotates it on the
  // verdict frame, and this entry has no frames: the metadata IS the
  // record.
  if (translationMode) {
    metadata.translation_mode = translationMode;
  }
  // The answer-translation outcome, presence-keyed (the noagent lane's
  // vocabulary): 'ok' when a translation was delivered, 'failed' when one
  // was attempted and failed, absent when none was asked for.
  if (translationFailed) {
    metadata.translation_status = 'failed';
  } else if (translationMode) {
    metadata.translation_status = 'ok';
  }

  const result = {
    response: deliveredText,
    metadata,
    responseTime: Date.now() - turnStartTime
  };
  if (translationFailed) {
    result.translationFailed = true;
  }
  return result;
}

module.exports = { runAgentJsonTurn, applyAbstentionOverlay, AgentJsonTurnError };
