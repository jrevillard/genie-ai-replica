'use strict';

const http = require('http');
const https = require('https');
const { logger, parsePositiveInt } = require('../shared-lib');

// The shared agent-run vocabulary. The deadline pair, the metadata assembly
// and the upstream body reader live HERE (one home each) so the two
// consumers of the agent-service seam — the streaming frame writer and the
// non-streaming JSON consumer — cannot drift apart. The frame
// writer re-exports the pieces its test pins read; production code imports
// from this module directly.

// ONE shared keepAlive agent pair for the agent leg (both consumers dial the
// same /v1/runs endpoint). Per-request `new Agent({keepAlive:true})` calls
// leaked: the sockets pooled in agents nothing ever destroyed. Shared, the
// keepAlive actually works — one pool, reused across turns, never destroyed.
const agentHttpAgent = new http.Agent({ keepAlive: true });
const agentHttpsAgent = new https.Agent({ keepAlive: true });

// ─── the deadline derivation (docs/agent-budget-deadline-pairs.md) ──────────
//
// The pair rule (`AGENT_UPSTREAM_TIMEOUT_MS >= deadline_ms + reserves`) holds
// by construction: the deadline the BFF communicates is the timeout MINUS the
// named reserves. The reserves are module constants, not knobs. The judge-overrun ceiling
// (AGENT_VERDICT_JUDGE_TIMEOUT_MS) is not part of this derivation
// yet: the run surface bounds its own wall clock and answers honestly, so a
// long run surfaces as the agent's own budget_exhausted/run_error, never as
// a BFF timeout.
const DEFAULT_UPSTREAM_TIMEOUT_MS = 3600000;
const TRANSLATION_RESERVE_MS = 30000; // the GPU translator's own hard timeout
const FINALIZATION_MARGIN_MS = 5000; // metadata persistence + frame write + SSE teardown
const DEADLINE_FLOOR_MS = 1000;

// The relay vocabulary (ADR-017 D5, #2409): the BFF's OWN classifications
// while relaying a run — never the agent's seam outcomes. One definition:
// the attribution writers filter with it and the persist surface refuses
// everything outside it.
const RELAY_OUTCOMES = new Set(['timed_out', 'cancelled', 'interrupted']);

// The below-reserves warning is emitted once per process: the
// misconfiguration is static (the knob is read fresh at every call, but it
// cannot change between calls in a running deployment), and the resolver
// runs once per streaming request AND once per JSON turn — a per-request
// warn would flood the log pipeline and bury the real per-request signals.
// A configuration change takes effect silently mid-process (the new value
// is applied either way); the restart re-warns with its own reading.
let warnedBelowReserves = false;

/**
 * The EFFECTIVE upstream timeout — the one value BOTH consumers of the pair
 * read (the deadline derivation and the axios `timeout` option). A configured
 * timeout that cannot cover the reserves plus the floor would break the pair
 * rule (`deadline_ms + reserves > timeout`) and turn a bounded run into a
 * BFF-attributed abort — the misattribution the pairs doc forbids — so it is
 * absorbed: one warning names the knob (configured vs applied) and the
 * default applies to everything downstream.
 * @returns {number}
 */
function resolveUpstreamTimeoutMs() {
  const configured = parsePositiveInt(process.env.AGENT_UPSTREAM_TIMEOUT_MS, DEFAULT_UPSTREAM_TIMEOUT_MS, { min: 1 });
  if (configured <= TRANSLATION_RESERVE_MS + FINALIZATION_MARGIN_MS + DEADLINE_FLOOR_MS) {
    if (!warnedBelowReserves) {
      warnedBelowReserves = true;
      // Entry-neutral name: the warning belongs to the SHARED module — either
      // consumer (streaming or JSON) can trip it, so neither entry's prefix
      // misattributes it. The frame-writer suite pins THIS name.
      logger.warn('AgentRunContract.upstream_timeout_below_reserves', {
        knob: 'AGENT_UPSTREAM_TIMEOUT_MS',
        configured,
        applied: DEFAULT_UPSTREAM_TIMEOUT_MS
      });
    }
    return DEFAULT_UPSTREAM_TIMEOUT_MS;
  }
  return configured;
}

/**
 * The agent-phase deadline the run request communicates: the upstream timeout
 * minus the translation and finalization reserves. The caller passes the
 * EFFECTIVE timeout (`resolveUpstreamTimeoutMs()` — the absorption happens
 * there, once, so the deadline and the wire-level timeout can never read two
 * different values).
 * @param {number} timeoutMs - The effective upstream timeout.
 * @returns {number}
 */
function deriveDeadlineMs(timeoutMs) {
  return Math.max(DEADLINE_FLOOR_MS, timeoutMs - TRANSLATION_RESERVE_MS - FINALIZATION_MARGIN_MS);
}

// ─── verdict projection ─────────────────────────────────────────────────────
//
// The verdict payload is the verification pipeline's projection contract
// (agent/verification.py Verdict.payload()): grounding_status, is_grounded,
// translation_mode, policy, judge, citations, invalid_citations, marking. The
// frame carries it verbatim; the METADATA keeps its existing shape and takes
// only the additive fields the client metadata contract names:
// `grounding_status` (tri-state) + the derived `is_grounded`, plus the
// service's `source_documents` rows forwarded verbatim.

/**
 * The legacy empty-stream metadata shape — "chatqna (or the agent) never
 * answered" encoded per field, following the parser convention in
 * query-service.js (parseChatQnASSELine). ONE factory for every agentic
 * finalize path (stream terminal, disconnect partial save, non-streaming
 * JSON completion), so the call sites cannot drift into storing different
 * key sets for the same kind of query.
 *
 * "Not recorded" is encoded per field:
 * - Presence-keyed fields (self_confidence, answer_translation_status) stay
 *   ABSENT. The Inspector renders the self-confidence block on
 *   hasOwnProperty, so an explicit null here would claim "feature was on,
 *   no sentinel" on a turn chatqna never answered; absence reads as
 *   "never reported" — the same meaning absence carries on the streamed
 *   path. `answer_translation_status` is the agentic lanes' persisted key
 *   (the translation leg's answer-side V05 status, query-routes.js /
 *   agent-json-result.js); `query_translation_status` stays the LEGACY
 *   lane's query-side fact (what the history translator fed the embedder)
 *   and never appears on an agentic doc under that name — the agentic
 *   doc's own query-side fact rides the usage record instead
 *   (`agent_run.usage_record.preparation_status`, the run's first search
 *   query's preparation status). "chatqna never answered" itself is
 *   what `abstained: null` below marks: no streamed path ever sets it to
 *   null.
 * - Value-keyed fields carry the explicit null (or the value default) the
 *   parser normalizes them to: `abstained` is null here, not false — false
 *   would mean "chatqna answered and chose not to abstain" (a clean
 *   low-confidence miss), this is "we never got an answer", and a post-hoc
 *   AQL counting abstentions has to be able to tell them.
 *
 * (Moved here from routes/query-routes.js: the non-streaming
 * JSON consumer assembles the same base shape and a second copy would drift.)
 *
 * @returns {Object}
 */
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

/**
 * The persisted pause block, assembled from a `pause_requested` payload —
 * ONE shape home for both consumers (the streaming finalize and the JSON
 * result), the same reason assembleAgentMetadata exists. Every field is
 * forwarded VERBATIM from the payload (the BFF never re-derives; the items
 * keep the core's snake_case display shape — tool, label, the bounded
 * argument_summary, a declared risk when the tool carries one). ADR-017
 * D3: the payload carries NO continuation — the blob is the agent store's
 * record, keyed by the pause_id — and the single-use fact lives there
 * too, so the block is DISPLAY-ONLY: there is no `decided` to mint, no
 * gate for the decision endpoint to write. `options` rides only when the
 * payload declared a set — the core omits the key for an approval pause,
 * and an omitted key says "no options" where an empty array would claim a
 * declared empty set.
 *
 * @param {Object|null} payload - The captured `pause_requested` payload.
 * @returns {Object|null} The block, or null for an absent payload.
 */
function agentPauseBlock(payload) {
  if (!payload || typeof payload !== 'object') {
    return null;
  }
  const block = {
    pause_id: payload.pause_id,
    kind: payload.kind,
    items: payload.items,
    minted_at: payload.minted_at,
    lifetime_s: payload.lifetime_s
  };
  if (payload.options !== undefined) {
    block.options = payload.options;
  }
  return block;
}

/**
 * Assemble the metadata object one agentic turn persists and streams.
 *
 * Base: the legacy empty-stream shape (`emptyStreamMetadata()` — abstained
 * null, filter_labels null), so an agentic doc is indistinguishable in shape
 * from a legacy one — with ONE deliberate override: `abstained`
 * normalizes to `false`, the legacy answered vocabulary. An agentic turn is
 * an ANSWER (its insufficiency, when any, lives in grounding_status / the
 * marking), and the legacy `null` means "chatqna never answered" — an
 * agentic turn must never read as that in abstention analytics. The
 * non-streaming JSON consumer re-derives `abstained` from the verdict on top
 * of this base (the V05 vocabulary: a verdict-bearing answered run
 * is false unless the insufficiency was required; NO verdict restores null —
 * "decision never reported"). The verdict overlays the additive grounding
 * fields and the citation set; a run WITHOUT a verdict event defaults to
 * `unverified` — never a confident default. The `agent_run` block (run_id +
 * the terminal usage record when one arrived) rides additively on the wire
 * and into the persisted doc — the version-record persistence.
 *
 * The base factory defaults to THIS module's own `emptyStreamMetadata` — the
 * one home: a caller cannot inject a divergent base shape (the streaming
 * frame writer still passes one explicitly; it is the same function).
 *
 * @param {Object} params
 * @param {Function} [params.emptyStreamMetadata] - The metadata factory
 *   (defaults to the module's own).
 * @param {Object|null} params.verdict - The captured verdict payload.
 * @param {string|null} params.runId - The seam run id.
 * @param {Object|null} params.usageRecord - The terminal usage record.
 * @param {Object|null} [params.runStart] - The captured run-start block
 *   (`{run_id, execution_versions, started_at}` — what the
 *   `run_started` seam event carried). Merged into `agent_run` so the
 *   success finalize COMPLETES the start write instead of clobbering it:
 *   a finalize that never arrives leaves the start write intact, which IS
 *   the cancelled-run guarantee.
 * @param {string|null} [params.outcome] - The AGENT's honest terminal
 *   outcome, verbatim from the seam (the terminal usage record's word).
 *   The BFF-terminal relay facts are NOT block facts: `relay_outcome` /
 *   `relay_finished_at` live at the metadata root (query-service
 *   persistRelayOutcome, ADR-017 D5).
 * @param {string[]|null} [params.filterLabels] - The scope the run applied
 *   (`requested_labels` — the request's own narrowing). Recorded so the doc
 *   states the scope instead of the base's "not recorded" null; an empty
 *   array is the honest "ran unfiltered", the same value the noagent lane
 *   records. Omitted (or null) keeps the base's null.
 * @param {Object|null} [params.pause] - The captured `pause_requested`
 *   payload, on a turn the agent paused. Assembled into
 *   `agent_run.pause` (agentPauseBlock — the payload's display fields
 *   verbatim, keyed by `pause_id`; the continuation and the single-use
 *   fact live in the agent's own store now, ADR-017 D3); the outcome the
 *   caller carries names `paused`.
 * @returns {Object}
 */
function assembleAgentMetadata({
  emptyStreamMetadata: baseFactory = emptyStreamMetadata,
  verdict,
  runId,
  usageRecord,
  runStart,
  outcome,
  filterLabels,
  pause
}) {
  // ONE deliberate override on the legacy empty-stream base:
  // analytics vocabulary parity with the legacy answered path.
  const metadata = { ...baseFactory(), abstained: false };
  if (Array.isArray(filterLabels)) {
    metadata.filter_labels = [...filterLabels];
  }
  // The synthetic confidence score retires on EVERY agentic turn (#2360's
  // decision — the tri-state verdict replaced the legacy score): the base
  // 0 would render a fabricated "0 %" row on a grounded answer AND on a
  // run whose verdict never arrived (this assembly is agent-only, so the
  // override at the assembly root covers both branches — never a
  // per-branch special case). Null is the file's own "never reported"
  // encoding (self_confidence stays absent for the same reason). The
  // LEGACY empty-stream shape is untouched: its consumer (the chatqna
  // relay) overwrites the field with the measured number whenever chatqna
  // actually reports one.
  metadata.confidence_score = null;
  if (verdict) {
    metadata.grounding_status = verdict.grounding_status;
    metadata.is_grounded = verdict.is_grounded === true;
    // The envelope rows are the AGENT SERVICE's projection (capabilities/
    // citations.py source_documents_from_citations — the one owner of the
    // mapping, shared with the no-agent lane). The BFF forwards it verbatim;
    // a payload without it (an older service) carries empty sources — no
    // mapping lives here.
    metadata.source_documents = Array.isArray(verdict.source_documents) ? verdict.source_documents : [];
    // The mechanical insufficiency decision rides additively: the
    // dedicated no-evidence caption (#2363) keys on it beside
    // grounding_status, on the streamed frame AND in the persisted doc —
    // a restored answer decides its caption exactly like a live one.
    if (verdict.insufficient_evidence && typeof verdict.insufficient_evidence === 'object') {
      metadata.insufficient_evidence = { ...verdict.insufficient_evidence };
    }
    // The judge's advisory annotation (#2387): verbatim quotes of the
    // assertions the judge could not ground. Additive and ABSENT when the
    // annotation is empty or the verdict predates the field — absence
    // reads as "nothing to attribute" on a grounded turn and on an older
    // service alike; the quotes are the measurement substrate (which
    // assertions the strict judge refuses) until a consumer reads them.
    if (Array.isArray(verdict.grounding_unsupported) && verdict.grounding_unsupported.length > 0) {
      metadata.grounding_unsupported = [...verdict.grounding_unsupported];
    }
  } else {
    metadata.grounding_status = 'unverified';
    metadata.is_grounded = false;
  }
  metadata.agent_run = { run_id: runId ?? null };
  if (runStart && typeof runStart === 'object') {
    if (runStart.execution_versions !== undefined && runStart.execution_versions !== null) {
      metadata.agent_run.execution_versions = runStart.execution_versions;
    }
    if (runStart.started_at) {
      metadata.agent_run.started_at = runStart.started_at;
    }
  }
  if (usageRecord) {
    metadata.agent_run.usage_record = usageRecord;
  }
  if (pause) {
    metadata.agent_run.pause = agentPauseBlock(pause);
  }
  if (outcome) {
    // The outcome is the AGENT's (the seam's terminal fact, verbatim).
    // The BFF-minted `finished_at` no longer rides the block: the
    // terminal-arrival timestamp is a RELAY fact (ADR-017 D5, #2409) and
    // lives beside `relay_outcome`, at the metadata root — the block is
    // the read model of the seam events, never of the relay's clock.
    metadata.agent_run.outcome = outcome;
  }
  return metadata;
}

/**
 * The client-facing projection of the persisted pause block: the blob and
 * the single-use fact never leave the server (AD-12; ADR-017 D3 moved both
 * into the agent's store, so a NEW block carries neither — the strip is the
 * LEGACY docs' guard: a persisted block from before the pause move still
 * carries the signed continuation, and every client-facing carrier must
 * keep dropping it). Applied to every client-facing carrier (the JSON
 * body's `pause` render, the JSON body's `metadata`, the SSE metadata
 * frame).
 *
 * Fails closed on a shape it cannot strip: any non-object block (string,
 * number, boolean, array) carries no fields to delete the server-side pair
 * from, so it projects to `undefined` rather than passing through verbatim.
 * Callers decide what an `undefined` projection means for their carrier:
 * the metadata path drops the key, the JSON pause render omits it.
 *
 * @param {Object|null|undefined} block - The persisted pause block
 *   (`agentPauseBlock`'s shape).
 * @returns {Object|null|undefined} The display-safe block: null/undefined
 *   pass through, any other non-object (or an array) yields undefined, a
 *   plain object is copied without the pair.
 */
function clientFacingPause(block) {
  if (block === null || block === undefined) {
    return block;
  }
  // Arrays are objects to typeof but carry no strippable fields either.
  if (typeof block !== 'object' || Array.isArray(block)) {
    return undefined;
  }
  const display = { ...block };
  delete display.continuation;
  delete display.decided;
  return display;
}

/**
 * The client-facing projection of the metadata one agentic turn carries:
 * `agent_run.pause` is replaced by its display-safe projection
 * (`clientFacingPause`), inheriting its fail-closed rule — a projection that
 * yields nothing (any non-object pause) drops the key instead of passing it
 * through. A metadata with NO pause (null/undefined, or absent) rides back
 * UNCHANGED — the same reference, so the legacy lanes' frames stay
 * byte-identical.
 *
 * @param {Object|undefined} metadata - The assembled turn metadata.
 * @returns {Object|undefined} The client-safe metadata (same reference when
 *   there is nothing to strip).
 */
function clientFacingMetadata(metadata) {
  const pause = metadata?.agent_run?.pause;
  if (pause === null || pause === undefined) {
    return metadata;
  }
  const projectedPause = clientFacingPause(pause);
  const agentRun = { ...metadata.agent_run };
  if (projectedPause === undefined) {
    delete agentRun.pause;
  } else {
    agentRun.pause = projectedPause;
  }
  return { ...metadata, agent_run: agentRun };
}

// ─── the run attribution ────────────────────────────────────────────────────

/**
 * The run-start block a `run_started` seam event carries — ONE home for the
 * shape both consumers persist AT START and the success finalize later
 * completes. `started_at` is minted HERE (one fact, minted once): the start
 * write and the finalize write carry the same bytes by construction.
 * @param {Object} event - The parsed seam envelope.
 * @returns {{run_id: string|null, execution_versions: Object|null, started_at: string}}
 */
function captureRunStart(event) {
  const payloadVersions = event?.payload?.execution_versions;
  return {
    run_id: event?.run_id ?? null,
    execution_versions:
      payloadVersions && typeof payloadVersions === 'object' && !Array.isArray(payloadVersions)
        ? payloadVersions
        : null,
    started_at: new Date().toISOString()
  };
}

/**
 * The honest outcome a seam `run_error` maps to: the terminal usage
 * record's outcome when it already arrived, else the event's code verbatim
 * (the loop keeps code == record outcome), else the generic `error`.
 * @param {Object} event - The parsed seam envelope.
 * @param {Object|null} usageRecord - The terminal usage record, when captured.
 * @returns {string}
 */
function seamRunOutcome(event, usageRecord) {
  if (usageRecord?.outcome) return usageRecord.outcome;
  const code = event?.payload?.code;
  return typeof code === 'string' && code ? code : 'error';
}

// The event-less stream's pinned message (#2570): ONE home for every lane
// that ends a stream with no answer. Its consumers are the streaming frame
// writer and the non-streaming JSON consumer (the agent seam) AND the
// legacy chatqna stream-end error in query-routes.js (the CHATQNA_STREAM_ERROR
// frame) - the wording is deliberately shared across protocols, so a reword
// here changes the legacy lane's text too.
const SEAM_NO_ANSWER_MESSAGE = 'the upstream stream ended without an answer';

// The spoke-but-cut stream's pinned message (#2905): ONE home for the client
// wording of a stream that DELIVERED seam content but was cut before its
// terminal fact. Its consumers are the agent seam's two entries (the frame
// writer's 'error' and 'close' handlers, the JSON consumer's failure slot
// and wall-clock abort branch): before it, the same physical cut answered
// the raw transport text, the timeout sentence or the close wording
// depending on which entry served it and which socket event carried the
// news. The raw transport text stays in each handler's own log event.
// Unlike SEAM_NO_ANSWER_MESSAGE this wording is the agent lanes' own — the
// legacy chatqna lane does not consume it.
const SEAM_SPOKE_CUT_MESSAGE = 'the agent stream terminated';

// The legacy spoke-cut stream's pinned message (#2941): ONE home for the
// client wording of a legacy chatqna stream that DELIVERED part of an answer
// and was cut before its terminal. Its consumer is the legacy lane's
// streamFailureMessage in query-routes.js — the same one-home discipline the
// no-answer sentence above applies to it (that sentence already travels
// through this module). The wording is deliberately NOT
// SEAM_SPOKE_CUT_MESSAGE: the agent lanes' cut sentence names the agent
// stream, the legacy lane's names the upstream.
const LEGACY_SPOKE_CUT_MESSAGE = 'the upstream stream terminated';

// The client-facing wordings for the PRE-STREAM transport failures (#2907):
// the raw transport text is the BFF's own upstream diagnostic (it can name
// the agent service's internal host and port), so it never reaches a client
// — the log carries it. A connect failure that never established a stream
// answers the unavailable sentence; the established timeout sentence (the
// ECONNABORTED/ERR_CANCELED pre-stream body on both entries) hoists here
// beside it, ONE home on both entries.
const AGENT_SERVICE_UNAVAILABLE_MESSAGE = 'Agent service unavailable';
const AGENT_SERVICE_TIMEOUT_MESSAGE = 'Agent service unavailable or timed out';

/**
 * The masked catch-all's client sentence (#2917, #2962), ONE home beside the
 * other pinned wordings: at an unrecognized status the upstream body's
 * message is NOT relayed (its authorship is unverified — it can be a
 * downstream proxy's transport diagnostic naming an internal host and
 * port), so the STATUS is the client-visible fact and the body stays in the
 * log (loggableUpstreamBody bounds it). At a 200 the catch-all fires only
 * because the stream body is missing (the callers' predicate is
 * `status !== 200 || !response.data`), and the status sentence contradicts
 * itself — "agent service answered 200" names the one status the run did
 * NOT fail on — so the event-less shape answers the same pinned sentence
 * the event-less gates do. Both entries (agent-json-result.js,
 * agent-frame-writer.js) read the rule here, so a reword cannot drift the
 * pair.
 * @param {number|string} status - The unrecognized upstream status.
 * @returns {string}
 */
const agentServiceCatchAllMessage = (status) =>
  status === 200 ? SEAM_NO_ANSWER_MESSAGE : `agent service answered ${status}`;

/**
 * WHO failed, for the client status (#2918): a genuine transport error is the
 * upstream's failure (502) — so a retry policy or a monitor keyed on 504
 * never reads a rapid upstream death as a timeout of its own making; 504 is
 * the BFF-attributed deadline (and the unclassified silent ending). ONE home
 * beside the other client-visible failure vocabularies: the JSON-entry sites
 * where either side could have failed (the spoke cut, the event-less gate,
 * the abort gate that answers the same cut wording) all read the rule here,
 * so the 502/504 split cannot drift the way the pre-#2918 code did.
 * @param {boolean} transportFailed - Whether the stream died on a transport error.
 * @returns {number} 502 when the upstream failed, 504 when the BFF did.
 */
const upstreamFailureStatus = (transportFailed) => (transportFailed ? 502 : 504);

/**
 * The per-run attribution writer pair both consumers share — ONE home for
 * the fire-and-forget discipline (an attribution write failure must never
 * break the answer path) and the one-honest-outcome latch (first fact
 * wins). `gate` decides whether the run has reached the phase where doc
 * writes are honest (the SSE headers sent on the streaming entry, the
 * established 200 leg on the JSON entry): before it, the pre-stream
 * refusals and an upstream-wait disconnect wrote nothing and still don't.
 * @param {Object} params
 * @param {Object} params.queryService - The query service (persistAgentRunStart / persistRelayOutcome).
 * @param {string} params.queryId - The `queries` doc key.
 * @param {string} params.logPrefix - The log-event prefix (the consumer's name).
 * @param {Function} params.gate - () => boolean, the write-honesty gate.
 * @returns {{persistRunStart: Function, persistRelayOutcome: Function}}
 */
function createAgentRunAttribution({ queryService, queryId, logPrefix, gate }) {
  let outcomePersisted = false;
  // ONE relay write per run (the first fact wins) — a deadline fire's
  // `timed_out` is never re-written by the teardown it caused. No reader
  // exposes the latched value: a relay classification is not a block
  // fact (ADR-017 D5, #2409), and the metadata assembly never consults
  // it.
  const fireAndForget = (write, event) => {
    Promise.resolve(write()).catch((err) =>
      logger.error(`${logPrefix}.attribution_persist_failed`, { queryId, event, error: err.message })
    );
  };
  return {
    persistRunStart(runStart) {
      fireAndForget(() => queryService.persistAgentRunStart(queryId, runStart), 'run_start');
    },
    persistRelayOutcome(relayOutcome) {
      if (outcomePersisted || !relayOutcome || !gate()) return;
      outcomePersisted = true;
      fireAndForget(() => queryService.persistRelayOutcome(queryId, relayOutcome), 'relay_outcome');
    }
  };
}

/**
 * The upstream JSON body to forward to the client — only a real object passes
 * through; anything else (a string body, an array, garbage) falls back to the
 * documented error name at the caller.
 * @param {Object|Array|string|number|boolean|null} parsed - The parsed upstream body
 *   (any shape JSON.parse can return).
 * @returns {Object|null}
 */
const passthroughBody = (parsed) => (parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null);

// The bound of a logged upstream body. The raw text is the one that can run
// to readUpstreamBody's 64 KiB cap (an HTML error page), and the head is
// what names the fault; a parsed body rides the same bound once stringified,
// so an unverified upstream cannot push its whole 64 KiB into the log.
const UPSTREAM_LOG_TEXT_CHARS = 2000;

// The surrogate-safe cut: a cut between a surrogate pair leaves a lone high
// surrogate, which serializes as mojibake in the log sink — drop it, one
// code unit short.
const cutLogText = (text) => {
  const cut = text.slice(0, UPSTREAM_LOG_TEXT_CHARS);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
};

/**
 * The payload fragment for an upstream-body log line — EXACTLY ONE key on
 * every line, so a field's type never depends on the upstream body's size
 * or parsability (#2967, #2969):
 *
 * - `body` — the parsed body when it is a structured value (the
 *   client-facing passthrough's own shape test — an array or a scalar is
 *   garbage, not an answer) AND its stringified form fits the bound. This
 *   key is ALWAYS an object.
 * - `body_text` — a bounded prefix string in every other case: the raw
 *   text when the body did not parse to an object (a body that parsed to a
 *   falsy scalar says less than the text it came from), or the stringified
 *   prefix when a structured body overshoots the bound. This key is ALWAYS
 *   a cut, surrogate-safe string — its presence is the line's own mark that
 *   the diagnostic is a text prefix, not a whole answer.
 *
 * The cut never splits a surrogate pair. ONE home — every upstream-refusal
 * branch that logs a body on either entry logs it here (log sites spread
 * the fragment), so the shape test and the bound cannot drift between them.
 * @param {Object|Array|string|number|boolean|null} parsed - The parsed upstream
 *   body (any non-plain-object parse rides `body_text` like an unparsable body;
 *   null when not JSON).
 * @param {string} text - The raw upstream body text.
 * @returns {{body: Object}|{body_text: string}}
 */
const loggableUpstreamBody = (parsed, text) => {
  const structured = passthroughBody(parsed);
  if (structured) {
    const full = JSON.stringify(structured);
    return full.length <= UPSTREAM_LOG_TEXT_CHARS ? { body: structured } : { body_text: cutLogText(full) };
  }
  return { body_text: cutLogText(text) };
};

// The typed 503 refusal bodies the agent service answers, each keeping a log
// event of its own — the ONE home for the split, so the two consumers cannot
// classify the same upstream refusal under different event names (the
// misattribution this closes: an identity-provider outage read as a missing
// budget knob). Any other body — the budget knob's own refusal, and one that
// did not parse — keeps the consumers' catch-all run-surface name; the true
// error (the parsed body, or the non-object body's text bounded) rides in the
// logged `body` / `body_text` (the loggableUpstreamBody JSDoc owns the split).
const TYPED_503_EVENT_SUFFIXES = ['scope_unavailable', 'identity_provider_unavailable', 'lane_configuration_error'];

/**
 * The log event for one 503 refusal body: a typed body error keeps
 * `<logPrefix>.<error>`, everything else the caller's catch-all name.
 * @param {string} logPrefix - The consumer's log prefix (`AgentFrameWriter` / `AgentJsonResult`).
 * @param {string} fallbackEvent - The catch-all run-surface event name.
 * @param {Object|Array|string|number|boolean|null} parsed - The parsed upstream 503 body
 *   (any shape JSON.parse can return; only a plain object's `error` classifies).
 * @returns {string}
 */
const runRefusal503LogEvent = (logPrefix, fallbackEvent, parsed) => {
  const error = parsed?.error;
  return TYPED_503_EVENT_SUFFIXES.includes(error) ? `${logPrefix}.${error}` : fallbackEvent;
};

/**
 * Read an upstream non-2xx body (a stream under `responseType: 'stream'`) and
 * parse it as JSON, best-effort — the 429/503 answers are passed through to
 * the client verbatim when they parse, with a generic fallback when they do
 * not. A body beyond the 64 KiB cap stops buffering (the prefix still parses
 * when it can) and warns: an operator must know a real body was cut, not see
 * a silent degrade to the fallback.
 *
 * The event name carries THIS module's prefix.
 *
 * @param {Object} data - The axios response data (a Node stream).
 * @param {number} [status] - The upstream status, for the truncation warning.
 * @returns {Promise<{text: string, parsed: Object|Array|string|number|boolean|null}>}
 *   `parsed` is whatever JSON.parse answered on the buffered prefix (null when
 *   it answered nothing parseable).
 */
function readUpstreamBody(data, status) {
  return new Promise((resolve) => {
    if (!data || typeof data.on !== 'function') {
      resolve({ text: '', parsed: null });
      return;
    }
    const chunks = [];
    let size = 0;
    let truncated = false;
    data.on('data', (chunk) => {
      size += chunk.length;
      if (size <= 65536) {
        chunks.push(chunk);
      } else if (!truncated) {
        truncated = true;
        logger.warn('AgentRunContract.upstream_body_truncated', {
          status,
          bytes: size
        });
      }
    });
    // The body's termination: 'end' for a fully consumed stream, 'close' for
    // a destroyed one (a destroyed body can report 'close' ALONE — settling
    // only on 'end'/'error' would leave this promise pending forever). The
    // flag makes the concat+parse run ONCE — resolve alone is idempotent,
    // but the work before it is not.
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString('utf8');
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
      resolve({ text, parsed });
    };
    data.on('end', finish);
    data.on('close', finish);
    data.on('error', (error) => {
      // The loss is loud: a body that died mid-read resolves the same empty
      // shape as an empty one, and without this line the caller's generic
      // fallback hides WHY the body vanished. Bounded: the message only.
      logger.error('AgentRunContract.upstream_body_stream_error', {
        status,
        error: error?.message
      });
      // The buffered prefix is still the upstream's answer: a body that died
      // mid-read has already received its head (the upstream's own error
      // payload, typically), and discarding it would replace a NAMED refusal
      // with the generic fallback. The same concat+parse as 'end'/'close'
      // runs here — the settled flag keeps it to one run.
      finish();
    });
  });
}

module.exports = {
  DEFAULT_UPSTREAM_TIMEOUT_MS,
  TRANSLATION_RESERVE_MS,
  FINALIZATION_MARGIN_MS,
  DEADLINE_FLOOR_MS,
  resolveUpstreamTimeoutMs,
  deriveDeadlineMs,
  RELAY_OUTCOMES,
  emptyStreamMetadata,
  assembleAgentMetadata,
  agentPauseBlock,
  clientFacingMetadata,
  captureRunStart,
  seamRunOutcome,
  SEAM_NO_ANSWER_MESSAGE,
  SEAM_SPOKE_CUT_MESSAGE,
  LEGACY_SPOKE_CUT_MESSAGE,
  AGENT_SERVICE_UNAVAILABLE_MESSAGE,
  AGENT_SERVICE_TIMEOUT_MESSAGE,
  agentServiceCatchAllMessage,
  upstreamFailureStatus,
  createAgentRunAttribution,
  passthroughBody,
  loggableUpstreamBody,
  readUpstreamBody,
  runRefusal503LogEvent,
  // The shared keepAlive pair — BOTH run-body call sites dial with these.
  agentHttpAgent,
  agentHttpsAgent,
  // Exposed for the tests that pin them — production code reads nothing here.
  _internals: {
    DEFAULT_UPSTREAM_TIMEOUT_MS,
    TRANSLATION_RESERVE_MS,
    FINALIZATION_MARGIN_MS,
    deriveDeadlineMs,
    resolveUpstreamTimeoutMs
  }
};
