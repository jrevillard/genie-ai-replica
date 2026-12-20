// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Adaptive OpenAI-wire chat call for internal strict-JSON tasks — the
// DOMAIN factory (#2711 leaf wave L5). Behavior-port of the legacy
// services/adaptive-llm-call.js (doc history there / in the shim header).
//
// (David, 2026-10-20: "this needs to work within reason for any selected
// model"; "do not implement a tactical fix just for minimax-m3.1-flash".)
// Vendor-neutral layers — capability negotiation, no vendor branches:
//
//   1. NO-THINK NEGOTIATION: with disableThinking, the call carries the
//      standard request params for turning reasoning off — both the
//      thinking-object convention (GLM/MiniMax-M2 family) and
//      enable_thinking=false (Qwen-style; live-verified accepted by
//      MiniMax M3.1-Flash, which rejects the thinking object with
//      "requires adaptive thinking"). An endpoint's 400 that NAMES a param
//      ("unknown parameter thinking" / "invalid params … thinking.type")
//      drops exactly that param and retries — every vendor converges on
//      the subset it understands, at most a few fast 400s.
//   2. BUDGET ADAPTATION: models whose reasoning cannot be disabled at all
//      starve the answer (finish_reason "length" with reasoning burn or
//      empty content, or reasoning delivered separately with empty
//      content). Retry ONCE with max_tokens ×4 (capped) AND a doubled
//      wall clock (capped) — more thinking room without the previous
//      failure mode where 4× tokens met the same 60s timeout
//      (live 2026-10-20: "upstream server is timing out").
//   3. Non-starved truncation (partial JSON, no reasoning) belongs to the
//      caller's JSON-repair path; everything else propagates with the
//      response evidence intact.
//
// Injected: `post` is the axios-shaped transport — resolves with an
// axios response ({data}) and rejects with axios-shaped errors
// ({response: {status, data}}); the layers READ those shapes (statusOf /
// bodyText). The shim composes it with the real axios + logger, so the
// wire semantics never enter this module (R1: zero requires).

/** 32768 (live 2026-10-20): M3.1-Flash burned 300→1200→4800→8192 ENTIRELY
 * on reasoning against the routing-advisor prompt (244 queries) and wrote
 * zero content at every rung — 8192 was not "safe", it was a starve for
 * big-task thinking models. The ceiling is a runaway guard, not a
 * capability cap: non-reasoning models never climb (the ladder only
 * triggers on reasoning burn), so only models that genuinely need the
 * room ever see it. Same day, the 8192 rung took ~97s — a 32768 rung
 * needs ~6-7 min, hence the 10-min clock ceiling (async callers only). */
const MAX_TOKENS_CEILING = 32768;
const BUDGET_SCALE = 4;
const TIMEOUT_CEILING_MS = 600000; // 10 min — async callers hand thinking models minutes
const TIMEOUT_SCALE = 2;
/** The floor a RETRY must clear (#3033, #3034): below it the attempt cannot do
 * useful work (the prefill alone would eat the clock), so a starved answer is
 * reported honestly instead of spending the caller's last dregs. The first
 * attempt is never floored this way — the caller's grant is its own bound. */
const MIN_USEFUL_BUDGET_MS = 1000;
/** The standard no-think request params, both wire conventions. */
const NO_THINK_PARAMS = { thinking: { type: 'disabled' }, enable_thinking: false };
/** Optional params the 400-negotiation may strip: the no-think pair plus the
 * strict-JSON response_format (live 2026-10-21: z.ai rejects it with an
 * UNNAMED 400 — named-only negotiation would propagate it and kill every
 * benchmark answer row). Callers already tolerate its absence: every strict
 * JSON consumer has a raw-content/repair fallback. */
const OPTIONAL_PARAMS = [...Object.keys(NO_THINK_PARAMS), 'response_format'];

function statusOf(err) {
  return err && err.response && err.response.status;
}

function bodyText(err) {
  const d = err && err.response && err.response.data;
  if (!d) return '';
  return typeof d === 'string' ? d : JSON.stringify(d);
}

/** The param names the endpoint's 400 explicitly rejects, if any. */
function rejectedParams(err, candidates) {
  if (statusOf(err) !== 400) return [];
  const text = bodyText(err);
  return candidates.filter((p) => new RegExp(`\\b${p}\\b`).test(text));
}

function contentOf(resp) {
  const c = resp && resp.data && resp.data.choices && resp.data.choices[0];
  return (c && c.message && c.message.content) || '';
}

function reasoningTokensOf(resp) {
  const u = resp && resp.data && resp.data.usage;
  const d = u && u.completion_tokens_details;
  return (d && Number(d.reasoning_tokens)) || 0;
}

function starvedAnswer(resp) {
  const ch = resp && resp.data && resp.data.choices && resp.data.choices[0];
  const fr = ch && ch.finish_reason;
  const empty = contentOf(resp).length === 0;
  const reasoned = reasoningTokensOf(resp) > 0;
  // Two starvation shapes, either model family:
  //   - cut off mid-thinking/answer (finish_reason "length"), or
  //   - thinking only, nothing written (some gateways deliver reasoning in
  //     a separate field and still report "stop" with empty content).
  return (fr === 'length' && (reasoned || empty)) || (reasoned && empty);
}

/**
 * @param {(url: string, body: object, config: {headers: object, timeout: number}) => Promise<{data: object}>} deps.post
 *   the axios-shaped transport
 * @param {{info: Function, warn: Function}} deps.logger
 */
function createAdaptiveLlmCall({ post: transport, logger }) {
  /**
   * POST {url}/v1/chat/completions with the adaptive layers above.
   * `body` is MUTATED by the retries (params dropped / budget raised) so the
   * caller's error logging reflects what was actually sent last.
   * @param {number|null} args.budgetMs - the caller's TOTAL remaining
   *   wall-clock budget for the whole call (first attempt plus every rung) —
   *   the remainingMs the budget-aware callers already track
   *   (modelCache.resolveCallModel / resolveDeploymentModel). Non-finite
   *   values are treated as null (no budget): axios silently DROPS a NaN
   *   timeout and the request would hang instead of failing on its budget
   *   (the same guard callBudget makes in vllm-model-cache). null = no
   *   declared budget: the ladder climbs to TIMEOUT_CEILING_MS as before
   *   (async callers hand thinking models minutes). With a budget, the
   *   anchor is taken at ENTRY so the first attempt spends the budget too,
   *   a rung's clock never spends past the deadline, and no rung fires that
   *   the remaining clock cannot hold — the starvation propagates honestly
   *   instead (#1725: a 5s sync summary held ~155s of rungs the caller
   *   never granted).
   * @returns the final transport response; re-throws the last error otherwise.
   */
  async function adaptiveChatCompletion({
    url,
    headers,
    body,
    timeoutMs = 60000,
    disableThinking = false,
    disableBudgetLadder = false,
    budgetMs = null
  }) {
    if (disableThinking) Object.assign(body, NO_THINK_PARAMS);
    let timeout = timeoutMs;
    // The anchor is the function's ENTRY, before the first attempt (which
    // runs in layer 1's negotiation loop): the caller's budget covers the
    // whole call, so attempt 1 spends it too — an anchor taken after
    // attempt 1 would let the hold reach ~2x the declared budget.
    const startMs = Date.now();
    const deadline = Number.isFinite(budgetMs) ? startMs + Math.max(0, budgetMs) : null;

    // The ONE wire call of both layers. With a caller budget it spends only
    // what the deadline has left (#3034): the negotiation loop can post
    // several times (one per rejected param), and a clock captured at entry
    // bounds one POST, not the loop. A RETRY also needs a usable clock, not
    // merely a positive one: a 5 ms POST is a guaranteed transport timeout
    // that would mask the budget exhaustion, so retrying callers pass
    // MIN_USEFUL_BUDGET_MS as their floor. The first attempt passes 1 (its
    // grant is the caller's own bound) and so does a rung (the gate above it
    // already clamped the rung clock to the deadline). Budget exhaustion
    // carries its OWN error code, never a transport one: the rung's
    // absorb rule (timeouts only) must not swallow it.
    const postAttempt = (minRemainingMs = 1) => {
      if (deadline == null) return transport(url, body, { headers, timeout });
      const remaining = deadline - Date.now();
      if (remaining < minRemainingMs) {
        const err = new Error(`adaptive LLM call exhausted its ${budgetMs}ms budget before the next attempt`);
        // Deliberately NOT a transport code (no retry classifier treats it as
        // transient) and not retriable: the deadline is spent, a retry would
        // hold the wire for nothing.
        err.code = 'ADAPTIVE_BUDGET_EXHAUSTED';
        throw err;
      }
      return transport(url, body, { headers, timeout: Math.min(timeout, remaining) });
    };

    let resp;
    // Layer 1 — param negotiation, ordered least-to-most costly to lose:
    //   1. a 400 that NAMES a param drops exactly that param;
    //   2. a GENERIC 400 drops response_format ALONE first (every strict-JSON
    //      consumer has a raw-content fallback — it is never load-bearing);
    //   3. a still-generic 400 strips the remaining optional params as a LAST
    //      RESORT — this can re-enable thinking on an endpoint that merely
    //      rejected response_format, so it must not happen before (2) tried.
    // (live 2026-10-21: z.ai's enable_thinking rejection names nothing — the
    // sequence converges: thinking dropped by its prose 400, response_format
    // dropped by round 2, enable_thinking by round 3 → bare 200.)
    // A bare 400 is a real error (bad model, bad shape…) and propagates.
    let formatDropped = false;
    let bareRoundUsed = false;
    for (let round = 0; round <= OPTIONAL_PARAMS.length + 2; round += 1) {
      try {
        resp = await postAttempt(round === 0 ? 1 : MIN_USEFUL_BUDGET_MS);
        break;
      } catch (e) {
        if (statusOf(e) !== 400) throw e;
        const present = OPTIONAL_PARAMS.filter((p) => body[p] !== undefined);
        const rejected = rejectedParams(e, present);
        if (rejected.length) {
          logger.info('adaptive_llm.param_rejected', { url, dropped: rejected.join(',') });
          for (const p of rejected) delete body[p];
        } else if (!formatDropped && body.response_format !== undefined) {
          formatDropped = true;
          logger.info('adaptive_llm.unnamed_400_strip_response_format', { url });
          delete body.response_format;
        } else if (present.length && !bareRoundUsed) {
          bareRoundUsed = true;
          logger.info('adaptive_llm.unnamed_400_strip_optional', { url, dropped: present.join(',') });
          for (const p of present) delete body[p];
        } else {
          throw e; // a REAL 400 (bad model, bad shape…) — not ours to fix
        }
        if (round === OPTIONAL_PARAMS.length + 2) throw e; // safety: never loop unbounded
      }
    }

    // Layer 2 — budget + wall-clock adaptation for answers starved by
    // reasoning that could not be turned off. The ladder scales until the
    // ceiling (live 2026-10-20: M3.1-Flash starved at 1500 AND at 6000 — a
    // single retry was not enough); each rung doubles the wall clock.
    // disableBudgetLadder (the model-config ping): a ping must stay a ping —
    // a model that starves a 16-token call would climb ~7 rungs for up to
    // tens of minutes with the caller's UI hung; report the starvation
    // honestly instead so the operator picks a model that answers.
    if (disableBudgetLadder) return resp;
    while (starvedAnswer(resp) && body.max_tokens && body.max_tokens < MAX_TOKENS_CEILING) {
      let rungClock = Math.min(TIMEOUT_CEILING_MS, timeout * TIMEOUT_SCALE);
      if (deadline != null) {
        const remaining = deadline - Date.now();
        // #3033: gate on the MINIMUM a rung needs, not on the current clock.
        // Budget-aware callers pass the remaining budget as both timeoutMs
        // and budgetMs (vllmChatCompletions: clampAttemptMs(...) /
        // attemptMs), so right after the first POST `remaining` is always
        // below `timeout` and the old gate blocked EVERY rung. The rung is
        // clamped to `remaining` below, so it never holds past the grant; the
        // floor only stops an attempt too short to be worth its wire call.
        // Logged: an operator debugging starved 'length' rows must be able
        // to tell "the budget gate declined the rung" from "the ladder never
        // ran".
        if (remaining < MIN_USEFUL_BUDGET_MS) {
          logger.warn('adaptive_llm.budget_blocked', {
            url,
            finish_reason: 'length',
            reasoning_tokens: reasoningTokensOf(resp),
            content_chars: contentOf(resp).length,
            remaining_ms: remaining,
            needed_ms: MIN_USEFUL_BUDGET_MS
          });
          break;
        }
        rungClock = Math.min(rungClock, remaining);
      }
      const raised = Math.min(MAX_TOKENS_CEILING, body.max_tokens * BUDGET_SCALE);
      timeout = rungClock;
      logger.warn('adaptive_llm.budget_starved_retry', {
        url,
        finish_reason: 'length',
        reasoning_tokens: reasoningTokensOf(resp),
        content_chars: contentOf(resp).length,
        max_tokens: body.max_tokens,
        raised_to: raised,
        timeout_ms: timeout,
        budget_ms: budgetMs
      });
      body.max_tokens = raised;
      try {
        resp = await postAttempt();
      } catch (e) {
        // A rung that times out (or finds the budget gone between the gate and
        // the POST) must not throw away the starved answer already in hand:
        // its partial content feeds the caller's JSON-repair or best-effort
        // path, exactly as a declined rung left it before #3033. Any other
        // transport failure still propagates. `body.max_tokens` keeps the
        // raised value: that IS what was last sent (the caller's error
        // logging contract).
        const abandoned =
          e && (e.code === 'ECONNABORTED' || e.code === 'ETIMEDOUT' || e.code === 'ADAPTIVE_BUDGET_EXHAUSTED');
        if (!abandoned) throw e;
        logger.warn('adaptive_llm.rung_abandoned', {
          url,
          reason: e.code,
          timeout_ms: timeout,
          budget_ms: budgetMs
        });
        break;
      }
    }
    return resp;
  }

  return { adaptiveChatCompletion };
}

module.exports = { createAdaptiveLlmCall, NO_THINK_PARAMS, MAX_TOKENS_CEILING };
