'use strict';

// Lazy Proxy shim at the LEGACY path (leaf wave L14, #2711) — the
// discovery cache's DOMAIN factory lives in
// src/domain/model-config/vllm-model-cache.js; the full design
// commentary follows, verbatim from the pre-move module.
//
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0

/** TTL-cached vLLM model-id discovery for the OKF Node services — the
 * semantic mirror of genie-ai-overlay/core/model_cache.py (!631 policy).
 *
 * Precedence — the SAME ORDER as the Python twin, with the divergences
 * listed explicitly below (the Node surface resolves per request and
 * points at operator-configured endpoints, which the Python one does not):
 *   1. env pin (deployer override) — `VLLM_LLM_MODEL_ID`, else
 *      `VLLM_MODEL_ID` (the compose `okf-server` service receives both
 *      spellings; the Python side reads `VLLM_MODEL_ID` only);
 *   2. discovery — `GET {base}/v1/models`, cached for MODEL_DETECT_TTL
 *      seconds (default 60, same env knob as Python);
 *   3. loud ModelDiscoveryError (resolveVllmModelId) — a payload that must
 *      name the served model has no silent fallback: vLLM validates the
 *      name and answers 404 for unknown ones, so a hardcoded name is right
 *      only by coincidence with whatever the deployment serves.
 *
 * Cache behaviour:
 *   - a successful probe is cached (TTL) and served stale when a later
 *     probe fails (stale is better than broken);
 *   - a FAILED probe is remembered for NEGATIVE_CACHE_TTL seconds, so an
 *     unreachable endpoint costs one probe per window instead of one per
 *     CALL — the Node callers resolve per request (curation resolves per
 *     concept), where the Python side resolves per file/job. Python applies
 *     the same mechanism to its own request-path field (max_model_len); the
 *     exact model-id negative-cache semantics stay open in #1127;
 *   - concurrent callers share ONE in-flight probe — per probe BUDGET and
 *     probe CLASS (the window and the in-flight map are keyed by the
 *     budget bucket and by quiet/loud, so a tight-budget caller never
 *     narrows an ample-budget one, a quiet caller never silences a loud
 *     one, and an endpoint that is down costs one probe per class and
 *     budget bucket per window);
 *   - cache keys carry the CREDENTIAL as well as the base: gateways can
 *     filter /v1/models per key, so two configs on one base must never
 *     resolve each other's model.
 *
 * Divergences from the Python twin (core/model_cache.py), all deliberate:
 *   - the pin accepts TWO spellings here (the Node services' deployment
 *     has both) and is trimmed; Python reads one spelling, untrimmed;
 *   - the failed-probe window applies to the model id here (it is the
 *     Node request-path field) and lasts 10 s; Python windows
 *     `max_model_len` instead, for 60 s;
 *   - the credential is scoped: a probe never carries the deployment
 *     bearer to an endpoint it was not aimed at; Python has one global
 *     credential;
 *   - the cache key carries the credential and the NORMALIZED probe URL;
 *   - the probe URL follows the shared base-completion rule (llm-url.js): a
 *     base that already carries a version segment is listed at {base}/models,
 *     a bare host at {base}/v1/models. The twin appends /v1 models
 *     unconditionally, so for a base that already ends in /v1 the two worlds
 *     probe different URLs (the twin 404s, this one answers);
 *   - the probe_failed warn is CLASS-SCOPED here and unconditional in the
 *     twin: the best-effort soft path (servedModelId — the provenance
 *     labels) probes quiet (no warn, the label stays null), the loud
 *     resolution paths keep the twin's warn, and each class owns its own
 *     probe window.
 *
 * Knobs (same names and defaults as the Python side, so one .env line tunes
 * both worlds): MODEL_DETECT_TTL (seconds, default 60),
 * MODEL_PROBE_TIMEOUT_SECONDS (default 10). */
//
// Doctrine (24 prior slices): lazy then-guard, write-through MUTABLE
// STATIC_VALUES (the two module-level exports, read from the domain
// module), ownKeys dedupe, gOPD VALUE descriptors, NO bind in the get
// trap — and ONE composed instance per process: the five bounded maps
// live in that instance's closure. The world injects at first touch:
// axios (jest.mock('axios') binds — the thunk re-resolves per call),
// node:crypto (the sha256 hasher; the truncation stays in the domain),
// the logger (shared-lib), process.env PASSED LIVE, and live clock and
// jitter thunks (a Date.now spy applies per call, as it always did).

<<<<<<< HEAD
const nodeCrypto = require('node:crypto');
const axios = require('axios');
// Deep import: the shared barrel pulls the security middleware (express
// rate limiting, geoip) — heavyweight for a leaf helper (see
// components/CLAUDE.md "When deep imports are unavoidable").
const { logger } = require('../shared-lib/logger');
const { normalizedBase, openAiModelsUrl } = require('./llm-url');

const MODEL_TTL_DEFAULT_SECONDS = 60;
const PROBE_TIMEOUT_DEFAULT_MS = 10000;
// How long a FAILED probe is remembered (seconds). Deliberately SHORT: it
// is a cool-down, not a cache — it bounds the probe storm (one probe per
// window instead of one per call) while keeping a transient blip from
// turning into a minute of loud failures.
const NEGATIVE_CACHE_TTL = 10;
// The maps are bounded by COUNT, not by age (see pruneCache): an expired
// entry still holds the last known model id, and that id is what a failing
// probe serves.
const MAX_CACHE_ENTRIES = 64;

/** Raised when a model id is required but nothing answers. Mirrors
 * core.model_cache.ModelDiscoveryError. */
class ModelDiscoveryError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ModelDiscoveryError';
    // Structured like the other service errors: the API layer answers 503
    // with a machine-readable code, and the actionable message reaches the
    // caller instead of a bare INTERNAL_ERROR.
    this.status = 503;
    this.code = 'MODEL_DISCOVERY_FAILED';
  }
}

// cacheKey (base + credential) -> { id, ts } — ts is the Date.now() of the
// successful probe that filled the entry; absence of an entry means
// "never answered".
const _cache = new Map();
// cacheKey -> { promise } — the in-flight probe shared by concurrent callers.
const _inflight = new Map();
// cacheKey -> { ts } — the negative stub: a recent failure, no id.
const _negative = new Map();
// Pairs already warned about (malformed bases): sameOrigin runs per call —
// twice per LLM call in the curation loops — and a malformed base is a
// CONFIG error, not a per-call event. One line per pair, ever.
const _malformedWarned = new Set();
// Soft-path unexpected-error signatures already warned about (base|message):
// the probe-chain failures are windowed by the negative stub, but a PRE-probe
// seam (URL / credential construction) has no window — one line per
// failure signature, ever, is the same flood rule as malformed above.
const _softWarned = new Set();

/** The deployer pin, both spellings. Each spelling is trimmed BEFORE the
 * fallback so a whitespace-only VLLM_LLM_MODEL_ID cannot shadow a valid
 * VLLM_MODEL_ID. */
function envPin() {
  return (process.env.VLLM_LLM_MODEL_ID || '').trim() || (process.env.VLLM_MODEL_ID || '').trim() || null;
}

/** The LLM-spelling pin only — the spelling the model server is started
 * with (`--served-model-name`) and the spelling CHATQNA receives (its
 * compose block fills VLLM_MODEL_ID from the LLM spelling alone; the
 * okf-server block passes both spellings through raw, and envPin() above
 * decides which one wins). */
function envPinLLMSpelling() {
  return (process.env.VLLM_LLM_MODEL_ID || '').trim() || null;
}

/** The deployment credential: VLLM_API_KEY, the one spelling any
 * deployment mechanism (compose, the env template, Ansible) injects into
 * the okf-server container. A second spelling read here would be a parity
 * the runtime can never honor — an operator setting it would stay
 * unauthenticated while the code (and its tests) claimed otherwise. */
function deploymentKey() {
  return (process.env.VLLM_API_KEY || '').trim();
}

/** A short, stable fingerprint of a credential — never the secret itself. */
function credentialHash(apiKey) {
  const key = (apiKey || '').trim();
  if (!key) return '-';
  return nodeCrypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
}

function ttlSeconds() {
  // This file's OWN env-int rule, stated here because it diverges from both
  // neighbours it could be confused with:
  //   - the shared helper (components/shared/lib/validation-utils) TRUNCATES
  //     ('0.5' → 0, silently disabling the cache — a probe per call); here a
  //     fractional value is malformed and falls back to the default;
  //   - the Python twin raises on fractional/garbage and would cache-
  //     always-expire on a negative; here any malformed or negative value
  //     keeps the 60 s window.
  const raw = (process.env.MODEL_DETECT_TTL || '').trim();
  if (!raw) return MODEL_TTL_DEFAULT_SECONDS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) return MODEL_TTL_DEFAULT_SECONDS;
  return value;
}

/** Fresh vs stale for a cached id — ONE home for the boundary: the serve
 * path and the serving_stale warn must never disagree on it. */
function cacheEntryIsFresh(ts) {
  return Date.now() - ts < ttlSeconds() * 1000;
}

/** Live vs expired for a negative stub — one home for the cool-down
 * boundary (the stub check and the age sweep must agree on it). */
function negativeEntryIsLive(ts) {
  return Date.now() - ts < NEGATIVE_CACHE_TTL * 1000;
}

function probeTimeoutMs() {
  // Strict float (the Python twin's positive_float_env): '10abc' is NOT 10 —
  // it is a malformed value and falls back to the default. A different rule
  // from ttlSeconds() above on purpose: the timeout accepts fractions of a
  // second, the TTL counts whole seconds.
  const raw = process.env.MODEL_PROBE_TIMEOUT_SECONDS;
  const v = raw === undefined || raw === '' ? NaN : Number(raw);
  return Number.isFinite(v) && v > 0 ? v * 1000 : PROBE_TIMEOUT_DEFAULT_MS;
}

// The transient classes the chat path retries (frontmatter-service's
// withUpstreamRetry — one shared classifier in
// services/llm-transient-errors.js): a probe that gives up on the first
// blip would fail the whole LLM leg, while the chat call would have
// recovered.
const { isRetriableUpstreamError } = require('./llm-transient-errors');
const PROBE_RETRY_DELAY_MS = 250;
const PROBE_ATTEMPTS = 3;

/** Probe once (retrying a transient blip); on success the first served id.
 * On failure it THROWS the actionable error (the cause included) — the
 * caller decides whether to serve a stale id or let the failure through.
 *
 * Auth is EXACTLY the apiKey given by the caller — no env fallback here:
 * the deployment key may only be aimed at the deployment endpoint
 * (deploymentServedModelId / resolveVllmModelId add it for that path); a
 * foreign base (named model-config, judge base) must never receive it
 * uninvited.
 *
 * quiet marks the BEST-EFFORT callers (the provenance labels, whose
 * contract is "null is a fine answer"): their probe failure is not an
 * incident, so it must not emit the warn that is the PRIMARY failure
 * signal of the paths that DO fail (tagging, curation). Quiet gates the
 * probe_failed warn ONLY — the multi-model ambiguity warn is a config
 * signal and stays. The thrown error is unchanged either way: quiet
 * shapes that one log line, never the result. */
async function probe(url, timeoutMs, apiKey, { quiet = false } = {}) {
  const headers = {};
  const key = (apiKey || '').trim();
  if (key) headers.Authorization = `Bearer ${key}`;
  try {
    // The probe timeout is the ENV ceiling (MODEL_PROBE_TIMEOUT_SECONDS)
    // and it bounds the WHOLE probe (a deadline), not one attempt: a
    // caller's own budget may only tighten it.
    const budgetMs = effectiveProbeBudget(timeoutMs);
    const deadline = Date.now() + budgetMs;
    let r;
    for (let attempt = 0; attempt < PROBE_ATTEMPTS; attempt += 1) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error('model probe deadline exceeded');
      try {
        r = await axios.get(url, { headers, timeout: left });
        break;
      } catch (err) {
        const canRetry = attempt < PROBE_ATTEMPTS - 1 && isRetriableUpstreamError(err) && deadline - Date.now() > 0;
        if (!canRetry) throw err;
        // Jittered backoff (the chat path jitters too): replicas that hit a
        // cold cache together must not retry in lockstep.
        const backoff = PROBE_RETRY_DELAY_MS * 2 ** attempt + Math.floor(Math.random() * PROBE_RETRY_DELAY_MS);
        await new Promise((resolve) => setTimeout(resolve, Math.min(backoff, deadline - Date.now())));
      }
    }
    const list = r.data && Array.isArray(r.data.data) ? r.data.data : [];
    const entry = list[0] || null;
    const id = typeof entry === 'string' ? entry : entry && typeof entry.id === 'string' ? entry.id : null;
    if (id) {
      // First entry is the rule for the model ID (single-model vLLM — the
      // Python twin's get_model_id), but a multi-model gateway makes it an
      // arbitrary pick: make the ambiguity visible instead of silently
      // chatting with, say, an embedder. The WINDOW is not an arbitrary
      // pick any more: it resolves per the model the consumer names (see
      // getServedWindow's `model`).
      if (list.length > 1) {
        logger.warn('vllm_model_cache.multi_model_endpoint', {
          url,
          n: list.length,
          chosen: id,
          note: 'first listed model used — pin the model if that is not the chat model'
        });
      }
      // The served CONTEXT WINDOWS ride the SAME probe (the Python twin's
      // "one HTTP call serves both values"): `max_model_len` is a vLLM
      // extension to the OpenAI /v1/models payload, and the map carries
      // every listed entry's coerced value keyed by id — the per-model
      // lookup the ceiling derivation resolves (#2888, the mirror of
      // core.model_cache.py's computed `_windows`). A strict
      // OpenAI-compatible provider omits the field — the window is then
      // unknown, not zero.
      const windows = {};
      for (const item of list) {
        if (item && typeof item.id === 'string') windows[item.id] = coerceWindow(item.max_model_len);
      }
      return { id, window: coerceWindow(entry && entry.max_model_len), windows };
    }
    // No inner warn line: the outer probe_failed catch below carries this
    // exact message — one incident must be one line in VL, not two.
    throw new Error('the endpoint listed no model');
  } catch (e) {
    if (!quiet) logger.warn('vllm_model_cache.probe_failed', { url, error: e.message });
    throw probeFailure(url, e);
  }
}

/** The sanity ceiling for a probed window (tokens). The largest real models
 * sit two orders of magnitude below this; anything bigger is a broken proxy
 * value that would silently disable every truncation guard. Mirrors the
 * Python twin's MAX_SANE_MODEL_WINDOW_TOKENS. */
const MAX_SANE_MODEL_WINDOW_TOKENS = 10000000;

/** Coerce a probed `max_model_len` to a usable window, or null.
 *
 * Some proxies serialize the field as a string or a float; others report
 * -1 or 0 as an "unknown" sentinel. Anything that cannot serve as a context
 * window (non-positive, non-finite, non-integral, absurdly large, garbage)
 * is dropped — a bad payload must never poison the cache entry, and an
 * absurdly large window would silently disable every truncation guard. */
function coerceWindow(value) {
  // The Python twin coerces with int(): a string of digits only — '1e15'
  // and '3.5' are ValueError there, not a truncated prefix (parseInt would
  // read them as 1 and 3, silently trusting a broken payload). Numbers go
  // through the same integer gate.
  let coerced = value;
  if (typeof coerced === 'string') {
    const trimmed = coerced.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    coerced = Number(trimmed);
  }
  if (!Number.isFinite(coerced) || !Number.isInteger(coerced)) return null;
  if (coerced <= 0 || coerced > MAX_SANE_MODEL_WINDOW_TOKENS) return null;
  return coerced;
}

/** The probe budget: the ENV ceiling, tightened by the caller's own budget.
 * One rule, so the probe and the in-flight key cannot disagree. */
function effectiveProbeBudget(timeoutMs) {
  const ceiling = probeTimeoutMs();
  return timeoutMs ? Math.min(timeoutMs, ceiling) : ceiling;
}

/** The in-flight key carries the probe budget (in seconds): a caller with a
 * tight budget must not narrow the probe a concurrent caller is waiting on. */
function probeBudgetBucket(timeoutMs) {
  return Math.ceil(effectiveProbeBudget(timeoutMs) / 1000);
}

/** The ONE count bound for the bounded maps: the OLDEST insertion goes,
 * so its fallback (a stale id, a warn window) goes with it and the next
 * call re-probes / re-warns. Every bounded map in this file evicts here. */
function pruneOldest(set) {
  while (set.size > MAX_CACHE_ENTRIES) {
    set.delete(set.keys().next().value);
  }
}

/** get_model_id twin: served id for baseUrl, TTL-cached, stale-served on
 * probe failure. When nothing ever answered, it THROWS the probe's cause
 * (a null id would hide the reason from the caller). `quiet` marks the
 * best-effort caller and is part of the probe identity (see probe).
 *
 * The one null-without-throw case is an EMPTY base: sharedProbe answers
 * "nothing known" (id null, err null) there, and a null return — not a
 * throw — is the pre-#1205 contract a base that never resolved owes its
 * callers (throwing null bypassed every `if (!id) → discoveryError`
 * branch with an opaque TypeError).
 *
 * The served CONTEXT WINDOW travels with the id (the Python twin's design:
 * one HTTP call, two fields) — see getServedWindow. */
async function getServedModelId(baseUrl, { timeoutMs, apiKey, quiet = false } = {}) {
  return (await sharedProbe(baseUrl, { timeoutMs, apiKey, quiet })).id;
}

/** The served CONTEXT WINDOW (tokens) for baseUrl, TTL-cached on the SAME
 * probe as the model id, stale-served on probe failure.
 *
 * Unlike the id twin this NEVER throws: "no window" is an answer the
 * caller must handle (a strict OpenAI-compatible provider serves
 * /v1/models without `max_model_len`, and an unreachable endpoint has no
 * window either) — not an error. The caller decides what an unknown window
 * means; the ceiling's fallback ladder (#1205) turns it into the static
 * default with a loud warning.
 *
 * `model` (#2888): the model the consumer's requests name. When one is
 * given, its OWN entry answers — the exact id first, then the
 * un-namespaced alias — and the first-listed entry's window serves only as
 * the fallback, loudly (the mirror of core.model_cache.py's
 * resolve_serving_window posture: the ceiling and dataprep's document-
 * context budget must never answer different windows for the same
 * endpoint). `reason` names what answered — 'named', 'first-listed',
 * 'ambiguous' (the Python twin's consumer vocabulary; both gap flavors
 * that fall back read 'first-listed'), or null when nothing was known.
 *
 * @returns {Promise<{window: number|null, stale: boolean, error: Error|null, reason: string|null}>}
 *   `window` null = unknown; `stale` true = served from the last-known
 *   value after a failed probe (stale beats broken).
 */
async function getServedWindow(baseUrl, { timeoutMs, apiKey, quiet = true, model } = {}) {
  try {
    const outcome = await sharedProbe(baseUrl, { timeoutMs, apiKey, quiet });
    const answer = { window: outcome.window ?? null, stale: Boolean(outcome.stale), error: outcome.err };
    // Nothing usable known — the Python twin's "fallback" tier (a null
    // first-listed window IS the no-answer posture): no reason, no gap
    // warn. An EMPTY windows map is nothing known too (a proxy listing
    // bare-string ids is a payload-shape problem, not proof the named
    // model is absent — the twin answers 'unknown' for a falsy map). The
    // consumer's ladder owns what null means.
    if (!model || !outcome.windows || Object.keys(outcome.windows).length === 0) {
      return { ...answer, reason: answer.window === null ? null : 'first-listed' };
    }
    // openAiModelsUrl carries the base-completion rule (the trailing-slash
    // strip included): the models URL the gap keys name is the SAME string
    // the probe cache-keys on, derived once, here.
    const modelsUrl = openAiModelsUrl(baseUrl);
    const { key, gap, candidates } = resolveWindowKey(outcome.windows, model);
    if (key !== null && outcome.windows[key] != null) {
      // The gap CLOSED for this model: drop its latch signatures (the
      // Python twin's _refresh_endpoint_warnings) so a gap that closes and
      // later returns warns again instead of staying quiet for the
      // process lifetime.
      if (_namedWindowWarned.size > 0) {
        for (const signature of _namedWindowWarned) {
          if (signature.startsWith(`${modelsUrl}|${model}|`)) _namedWindowWarned.delete(signature);
        }
      }
      return { ...answer, window: outcome.windows[key], reason: 'named' };
    }
    // The named model has no usable window of its own (unlisted, its base
    // name fits several ids, or its value cannot serve): the FIRST-listed
    // entry's window serves — the Python twin's posture — and the gap is
    // visible, once per (endpoint, model, gap).
    const why = gap || 'unusable';
    warnNamedWindowGap(modelsUrl, model, why, why === 'ambiguous' ? candidates : []);
    return {
      ...answer,
      reason: answer.window === null ? null : why === 'ambiguous' ? 'ambiguous' : 'first-listed'
    };
  } catch (e) {
    // sharedProbe only throws when NOTHING was ever known and the caller
    // asked for the loud path; the window path treats that as "unknown".
    return { window: null, stale: false, error: e, reason: null };
  }
}

/** The id naming `model` in a windows map, and the gap when none does: the
 * exact id first, then the alias a deployment's naming produces — the
 * payload lists a namespaced id ("ibm-granite/granite-4.1-8b") while the
 * env names the bare base ("granite-4.1-8b"). A namespaced request matches
 * only its exact id (two namespaces are two models), and an un-namespaced
 * request fitting several ids is ambiguous: no key, no guess. The mirror
 * of core.model_cache.py's _resolve_window_key.
 *
 * @param {Object<string, number|null>} windows the probed windows, keyed by id
 * @param {string} model the model the consumer's requests name
 * @returns {{key: string|null, gap: string|null, candidates: string[]}}
 *   `key` the id whose window answers; null with `gap` 'unlisted' or
 *   'ambiguous' when the lookup has no single answer.
 */
function resolveWindowKey(windows, model) {
  if (Object.prototype.hasOwnProperty.call(windows, model)) return { key: model, gap: null, candidates: [] };
  if (String(model).includes('/')) return { key: null, gap: 'unlisted', candidates: [] };
  const candidates = Object.keys(windows)
    .filter((id) => id.slice(id.lastIndexOf('/') + 1) === model)
    .sort();
  if (candidates.length === 1) return { key: candidates[0], gap: null, candidates: [] };
  if (candidates.length > 1) return { key: null, gap: 'ambiguous', candidates };
  return { key: null, gap: 'unlisted', candidates: [] };
}

// Named-model window gaps already warned about (endpoint|model|gap): the
// resolution runs per probe (TTL-cached, one per refresh interval) — a
// persistent gap must not become a warn per refresh. Same shape as the
// malformed-pair set: bounded by COUNT, at the warn site.
const _namedWindowWarned = new Set();

/** The one line a named-model gap gets: what was named, why its own entry
 * could not answer, and what served instead. The Python twin's
 * _warn_missing_model, keyed the same way (endpoint, model, reason). */
function warnNamedWindowGap(modelsUrl, model, gap, candidates) {
  const signature = `${modelsUrl}|${model}|${gap}`;
  if (_namedWindowWarned.has(signature)) return;
  _namedWindowWarned.add(signature);
  pruneOldest(_namedWindowWarned);
  logger.warn('vllm_model_cache.named_model_window_gap', {
    url: modelsUrl,
    model,
    gap,
    ...(candidates.length ? { candidates } : {}),
    note:
      gap === 'ambiguous'
        ? "the named model's base name fits several ids — the first-listed entry's window served"
        : gap === 'unusable'
          ? "the named model's max_model_len cannot serve as a window — the first-listed entry's window served"
          : "the named model is not listed — the first-listed entry's window served"
  });
}

/** The shared probe chain: one probe serves the id AND the window (the
 * Python twin's "one HTTP call serves both values"). Returns the outcome
 * object every awaiter unwraps identically. */
async function sharedProbe(baseUrl, { timeoutMs, apiKey, quiet = false } = {}) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  if (!base) return { id: null, window: null, stale: false, err: null };
  // Cache key = the NORMALIZED probe URL + a HASH of the credential:
  // gateways can filter /v1/models per key, so two configs on one base
  // must never resolve each other's model — and two spellings of one base
  // (…/vllm vs …/vllm/v1) must not open two independent windows. The
  // credential is hashed, never kept in the key: the map lives for the
  // container's lifetime.
  const modelsUrl = openAiModelsUrl(base);
  const cacheKey = `${modelsUrl}|${credentialHash(apiKey)}`;
  const entry = _cache.get(cacheKey);
  if (entry && cacheEntryIsFresh(entry.ts)) {
    return { id: entry.id, window: entry.window ?? null, windows: entry.windows ?? null, stale: false, err: null };
  }

  // Concurrent callers share ONE probe — per probe BUDGET and probe CLASS
  // (see probe): the class in the key gives quiet and loud callers each
  // their own probe and their own cool-down stub, so a quiet failure can
  // neither silence a loud one nor share its level by race. The failure
  // marker is keyed the same way: a 1 s probe that gave up must not lock
  // out a caller that had 10 s and would have answered. The bucket
  // quantizes to one SECOND: two callers inside the same bucket share the
  // first one's raw budget, so the narrowing is bounded by the bucket's
  // remainder (never more than 1 s) — exact per-caller budgets would mean
  // one probe per distinct timeout, which is the storm the shared probe
  // exists to prevent.
  const probeKey = `${cacheKey}|${probeBudgetBucket(timeoutMs)}|${quiet ? 'quiet' : 'loud'}`;

  // A recent failure is remembered: answer without touching the network.
  const failed = _negative.get(probeKey);
  if (failed && negativeEntryIsLive(failed.ts)) {
    if (entry) {
      // stale beats broken — the last-known id AND window, served without a
      // new probe (the window path reads the same stale entry the id path
      // serves, so the two can never disagree about what is known).
      return {
        id: entry.id,
        window: entry.window ?? null,
        windows: entry.windows ?? null,
        stale: true,
        err: null
      };
    }
    // A COPY per caller: the stored stub would otherwise be thrown — and
    // travel to unrelated requests — as one shared, mutable Error whose
    // stack names the first failure's frames.
    throw failed.cause ? new ModelDiscoveryError(failed.cause.message) : discoveryError(modelsUrl);
  } else if (failed) {
    // Expired stub, swept here and now: the age sweep in pruneCache only
    // runs when a probe settles, and this key is about to probe again —
    // nobody else needs to see the dead entry.
    _negative.delete(probeKey);
  }

  let pending = _inflight.get(probeKey);
  if (!pending) {
    // The shared chain settles to ONE outcome object that every awaiter —
    // the creator and every same-class joiner — unwraps identically:
    // success carries the probed id; a failure carries the id the failure
    // serves, decided ONCE at settle time (the freshest known one — a
    // concurrent probe of the other class may have refreshed the cache
    // mid-failure — else the captured entry when eviction removed it;
    // expired by construction, a fresh one returned early) or null when
    // nothing was ever known. The serving_stale warn and every caller's
    // served id derive from this one value, so they can never disagree.
    pending = probe(modelsUrl, timeoutMs, apiKey, { quiet })
      .then((probed) => {
        // delete+set: the refreshed entry becomes the newest, so the
        // count-bounded prune drops the OLDEST one first.
        _cache.delete(cacheKey);
        _cache.set(cacheKey, { id: probed.id, window: probed.window, windows: probed.windows, ts: Date.now() });
        _negative.delete(probeKey);
        _inflight.delete(probeKey);
        return { id: probed.id, window: probed.window, windows: probed.windows, stale: false, err: null };
      })
      .catch((err) => {
        // Stored SANITIZED: the axios error retains the request config —
        // Authorization header included — and a stub can outlive its
        // config by the container's lifetime (a deleted model config's
        // stub is never swept). The message keeps the actionable detail
        // (HTTP status, error code); only the raw cause object is dropped.
        const stored = err instanceof ModelDiscoveryError && err.cause ? new ModelDiscoveryError(err.message) : err;
        _negative.set(probeKey, { ts: Date.now(), cause: stored });
        const serving = _cache.get(cacheKey) || entry;
        // The degradation must be VISIBLE: when the failing probe leaves
        // only an EXPIRED id in the cache, callers resolve that stale id —
        // one line per probe class (not per served call) says so without
        // flooding. A fresh id in the cache (a mid-failure refresh) means
        // nothing is degraded AT SETTLE TIME and the line would lie. The
        // decision is settle-time only: with a TTL shorter than the
        // remaining cool-down, that id crosses into staleness unnamed for
        // the rest of the stub window (bounded by NEGATIVE_CACHE_TTL; the
        // 60 s default TTL dwarfs the 10 s window, so only a deliberately
        // shortened MODEL_DETECT_TTL can reach the edge).
        if (serving && !cacheEntryIsFresh(serving.ts)) {
          logger.warn('vllm_model_cache.serving_stale', {
            url: modelsUrl,
            stale_id: serving.id,
            note: 'probe failed — the call was served the stale last-known id (stale beats broken)'
          });
        }
        _inflight.delete(probeKey);
        // The stale window rides the stale id: one probe, one answer, two
        // fields — a caller reading the window after a failed probe gets the
        // same last-known value the id path serves.
        return {
          id: serving ? serving.id : null,
          window: serving ? (serving.window ?? null) : null,
          windows: serving ? (serving.windows ?? null) : null,
          stale: Boolean(serving),
          err
        };
      })
      // Prune on BOTH settle paths, after the insert: the maps never sit
      // above their bounds — an endpoint that stays down would otherwise
      // leave one negative entry per (base, credential, budget) for the
      // container's lifetime.
      .finally(pruneCache);
    _inflight.set(probeKey, pending);
  }
  const outcome = await pending;
  if (outcome.id !== null) return outcome;
  // The err instance is shared by every awaiter of this one settlement —
  // transient and request-scoped, unlike the STORED stub whose per-caller
  // copy rationale sits above (the stub outlives the incident; this error
  // dies with it).
  throw outcome.err;
}

/** Drop the entries that no caller can use any more (the maps live for the
 * container's lifetime; a long-lived okf-server must not accumulate one
 * entry per model config it ever saw).
 *
 * Bound by COUNT, never by age: an expired entry still holds the last known
 * model id, and that id is what a failing probe serves (stale > broken —
 * the Python twin keeps it too). Dropping it on age would turn a probe blip
 * into a 503 for every call in the cool-down window. The eviction is the
 * price of the bound: the OLDEST entry goes, so its stale fallback goes
 * with it (that base re-probes on its next call). */
function pruneCache() {
  pruneOldest(_cache); // the oldest insertion goes first
  for (const [key, value] of _negative) {
    if (!negativeEntryIsLive(value.ts)) _negative.delete(key);
  }
  // The age sweep above only runs when a probe settles — a credential that
  // probes once and is never used again would otherwise leave its stub for
  // the container's lifetime (each stub carries the full failure, axios
  // cause included). Same count bound as the id cache, same eviction: the
  // oldest stub goes, that key re-probes.
  // The malformed-pair set too — a long-lived server under config churn
  // would otherwise grow it for the container's lifetime (a redeploy that
  // changes the deployment base doubles the pair space). The oldest pair
  // re-warns, at most once more. (The soft-path signature set is NOT
  // bounded here: its pre-probe seam never reaches this settle sweep, so
  // it bounds itself at the warn site.)
  pruneOldest(_negative);
  pruneOldest(_malformedWarned);
}

/** The loud no-answer error shared by both resolving variants. */
function discoveryError(modelsUrl) {
  return new ModelDiscoveryError(
    `no model id discovered at ${modelsUrl} — the endpoint must answer the model-id probe (or the model must be set where the call is configured)`
  );
}

/** The probe's failure, actionable: the CAUSE (401, 404, DNS) reaches the
 * caller instead of a bare "no model id" — the operator must be able to tell
 * "the credential is stale" from "the endpoint has no /v1/models route". */
function probeFailure(modelsUrl, cause) {
  const status = cause && cause.response && cause.response.status;
  const detail = status ? `HTTP ${status}` : (cause && cause.code) || (cause && cause.message) || 'no answer';
  const err = new ModelDiscoveryError(
    `no model id discovered at ${modelsUrl} — the endpoint must answer the model-id probe (${detail})`
  );
  err.cause = cause;
  return err;
}

/** require_model_id twin: the served id, loudly — the pin is deliberately
 * NOT consulted, and the probe uses ONLY the given apiKey (foreign base:
 * the deployment key is never aimed at an endpoint the caller did not
 * name it for). */
async function requireServedModelId(baseUrl, opts = {}) {
  const id = await getServedModelId(baseUrl, { timeoutMs: opts.timeoutMs, apiKey: opts.apiKey });
  if (!id) throw discoveryError(openAiModelsUrl(baseUrl));
  return id;
}

/** resolve_model_id twin: the single home of the precedence — pin wins,
 * else discovery, loud on no answer. This is the DEPLOYMENT path: when
 * the caller gives no key, the deployment credential is the default for
 * the deployment endpoint. */
async function resolveVllmModelId(baseUrl, opts = {}) {
  const pin = envPin();
  if (pin) return pin;
  if (!baseUrl) {
    throw new ModelDiscoveryError(
      'no vLLM endpoint configured and no model pinned — set VLLM_ENDPOINT or VLLM_MODEL_ID'
    );
  }
  // The deployment bearer is the DEPLOYMENT's credential: it may only be
  // aimed at the deployment endpoint (credentialForBase owns that rule —
  // one home, like the precedence above).
  const apiKey = credentialForBase(baseUrl, opts.apiKey);
  const id = await getServedModelId(baseUrl, { timeoutMs: opts.timeoutMs, apiKey });
  if (!id) throw discoveryError(openAiModelsUrl(baseUrl));
  return id;
}

/** One home of the PER-CALL resolution, the piece every LLM call site
 * reassembled by hand: the credential rule (credentialForBase), the
 * deployment-vs-foreign classification (sameOrigin), and the precedence
 * (an explicit `model` pick wins; otherwise the deployment path resolves
 * pin → discovery and a foreign base resolves its OWN served model).
 * Returns { model, apiKey, remainingMs } — the credential is included
 * because the caller needs it for the chat call's own Authorization
 * header, and it must be the SAME one the resolution used. */
async function resolveCallModel({ baseUrl, ownKey, model, budgetMs, probeBudgetMs }) {
  const apiKey = credentialForBase(baseUrl, ownKey);
  const foreign = !sameOrigin(baseUrl, deploymentVllmBase());
  if (model) return { model, apiKey, remainingMs: callBudget(budgetMs) };
  const resolved = foreign
    ? await resolveForeignModel({ baseUrl, apiKey, budgetMs, probeBudgetMs })
    : await resolveDeploymentModel({ baseUrl, apiKey, budgetMs, probeBudgetMs });
  return { ...resolved, apiKey };
}

/** The credential a call to `baseUrl` may use: the endpoint's own key
 * when it has one, else the deployment credential ONLY when the base IS
 * the deployment endpoint (a third-party base gets none — the GPU bearer
 * must never leave the deployment endpoint). */
function credentialForBase(baseUrl, ownKey) {
  const own = (ownKey || '').trim();
  if (own) return own;
  return sameOrigin(baseUrl, deploymentVllmBase()) ? deploymentKey() : '';
}

/** The budget rule both resolving twins share: the discovery round trip is
 * part of the call budget, and the chat call must never be handed a useless
 * remainder (a 1 ms timeout fails non-retriably on a healthy endpoint). The
 * 1 s floor can exceed a budget smaller than itself — a small-budget caller
 * then gets the budget, not a remainder — so the total wall time can pass
 * the declared budget (the floor is the point: a doomed call is worse than
 * a slightly late one). */
async function resolveModelVia(resolver, { baseUrl, apiKey, budgetMs, probeBudgetMs }) {
  const startedAt = Date.now();
  const budget = callBudget(budgetMs);
  const model = await resolver(baseUrl, {
    apiKey,
    timeoutMs: probeBudgetFor(budget, probeBudgetMs)
  });
  return { model, remainingMs: Math.max(1000, budget - (Date.now() - startedAt)) };
}

/** Resolve the model id for a DEPLOYMENT call: pin wins, else discovery,
 * loud on no answer. */
async function resolveDeploymentModel(opts) {
  return resolveModelVia(resolveVllmModelId, opts);
}

/** Same, for a FOREIGN endpoint (named model-config, judge base): the pin
 * never applies there — the served model is the only authority. */
async function resolveForeignModel(opts) {
  return resolveModelVia(requireServedModelId, opts);
}

/** The call budget of a resolving call. A missing or non-numeric budget
 * would become NaN downstream — and axios DROPS a NaN timeout (no timer is
 * armed), so the request would hang instead of failing on its budget. */
const DEFAULT_CALL_BUDGET_MS = 60000;
/** The EFFECTIVE default call budget, env-tunable (#2476): a deployment
 * on a shared/loaded endpoint raises the default for every budget-less
 * leg at once (OKF_LLM_CALL_BUDGET_MS); the suite-generation call grants
 * 5x THIS value, so the grant scales with the deployment's tuning instead
 * of pinning a hardcoded 300000. Read at CALL time, not module load — a
 * test (or a config reload) can retune it without a restart. */
function defaultCallBudget() {
  const v = Number(process.env.OKF_LLM_CALL_BUDGET_MS);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_CALL_BUDGET_MS;
}
function callBudget(budgetMs) {
  return Number.isFinite(budgetMs) && budgetMs > 0 ? budgetMs : defaultCallBudget();
}

/** The probe's share of the call budget: the caller's own cap when it gave
 * one, else half of it (the discovery round trip is part of the budget). */
function probeBudgetFor(budgetMs, probeBudgetMs) {
  if (Number.isFinite(probeBudgetMs) && probeBudgetMs > 0) return probeBudgetMs;
  return Math.max(1, Math.floor(budgetMs / 2));
}

/** The deployment vLLM base, same rule the chat path uses: the env
 * endpoint, else the compose service name. Single home so the call path
 * (frontmatter's VLLM_LLM_HOST) and the provenance labels can never
 * disagree on which base is "the deployment endpoint".
 *
 * TWO bases, two rules — stated here because they decide different
 * behaviour (sameOrigin / credentialForBase compare against THIS one):
 *   - deploymentVllmBase(): the endpoint the deployment's CHAT legs call.
 *     It falls back to the local vLLM service, because the TAGGING leg
 *     (the product's core) has always addressed it. In a deployment with
 *     no local vLLM, the tagging leg fails — loudly, since the discovery
 *     policy has no silent fallback any more.
 *   - optedInVllmBase(): the endpoint a deployment OPTED IN for the
 *     auxiliary legs (curation / topic-link / manifest summary). Null when
 *     VLLM_ENDPOINT is unset, and those legs stay off.
 */
function deploymentVllmBase() {
  return process.env.VLLM_ENDPOINT || 'http://vllm:8000';
}

/** The endpoint the deployment OPTED IN for the OKF LLM legs: the env
 * endpoint, or null when it is unset. Compose ships VLLM_ENDPOINT empty
 * on purpose ("a deployment opts IN by setting VLLM_ENDPOINT +
 * VLLM_API_KEY"), so the curation / topic-link / summary legs stay off
 * until it is set — unlike the tagging leg, which has always addressed
 * the local vLLM service. Named here so the gate is not re-implemented
 * as a raw env read in three services. */
function optedInVllmBase() {
  return process.env.VLLM_ENDPOINT || null;
}

/** The identity every leg raises when the deployment opt-in is CLOSED (no
 * endpoint). ONE owner, so the legs cannot drift apart: curation,
 * topic-link and the CSV topics leg all throw this error for the same
 * misconfiguration. The code travels on `err.code`, so a caller that needs
 * to tell a closed gate from any other failure matches on it — the CSV
 * leg's converter does exactly that to pick up the degraded shape. */
const LLM_NOT_CONFIGURED = 'llm-not-configured';

/** The closed-gate error itself. */
function llmNotConfiguredError() {
  const err = new Error(LLM_NOT_CONFIGURED);
  err.code = LLM_NOT_CONFIGURED;
  return err;
}

/** The base for a leg that follows the deployment opt-in — or the
 * closed-gate error. One owner for the decision, so a leg cannot resolve
 * the endpoint its own way and degrade quietly. */
function requireOptedInBase() {
  const base = optedInVllmBase();
  if (!base) throw llmNotConfiguredError();
  return base;
}

/** The deployment endpoint's served model, soft: base AND deployment
 * credential resolved in one place (they must never drift apart — an
 * unauthenticated probe 401s on secured endpoints and silently defeats
 * the label). Null when nothing answers. */
async function deploymentServedModelId({ timeoutMs } = {}) {
  return servedModelId(deploymentVllmBase(), { apiKey: deploymentKey(), timeoutMs });
}

/** The served model of ANY base, soft: null when nothing answers. The
 * provenance callers record what answered — they must not fail on it,
 * and their probes are quiet (see probe). */
async function servedModelId(baseUrl, { apiKey, timeoutMs } = {}) {
  try {
    return await getServedModelId(baseUrl, { timeoutMs, apiKey, quiet: true });
  } catch (err) {
    // null means "the endpoint did not answer" (ModelDiscoveryError — the
    // only class getServedModelId throws for a probe failure) — never
    // "anything". Any OTHER class is a bug on this soft path: it stays
    // null (the provenance label must not fail) but cannot stay silent,
    // or every label would read as a healthy miss. One line per failure
    // signature: the probe-chain failures are windowed by the negative
    // stub, but a PRE-probe throw never reaches that machinery (nor the
    // pruneCache settle sweep) — so the signature set is bounded HERE.
    if (!(err instanceof ModelDiscoveryError)) {
      // An Error's message; a non-Error with a message keeps that; anything
      // else is stringified so the warn stays contentful.
      const message = err && err.message ? String(err.message) : String(err);
      // The base is normalized by the ONE base rule (the same normalization
      // getServedModelId cache-keys on), so one pre-probe bug warns once
      // per BASE, not once per spelling. The bound here (not in
      // pruneCache's settle sweep — a pre-probe throw never reaches it) is
      // a deliberate tradeoff: past MAX_CACHE_ENTRIES distinct bases a
      // persistent pre-probe bug degrades to warn-per-visit, which beats
      // the unbounded growth the set exists to prevent.
      const url = normalizedBase(baseUrl).base;
      const signature = `${url}|${message}`;
      if (!_softWarned.has(signature)) {
        try {
          logger.warn('vllm_model_cache.soft_path_unexpected_error', { url, error: message });
          _softWarned.add(signature);
          pruneOldest(_softWarned);
        } catch {
          // A throwing logger leaves the signature unrecorded — the next
          // call retries the line. The label answer is null either way.
        }
      }
    }
    return null;
  }
}

/** Same ENDPOINT (protocol + host + port + compatible path) — the
 * deployment credential may only travel to an endpoint that IS the
 * deployment endpoint. The path matters: a sovereign deployment serves
 * the model server behind a path prefix (…/llm), and two tenants on one
 * host (…/tenant-a vs …/tenant-b) are NOT the same endpoint. Two paths
 * are the same endpoint only when they are equal, or the longer one is
 * the shorter plus a bare version segment (/vN — the OpenAI-compatible
 * prefix of the same server). A base without a path does NOT cover the
 * host's other paths (the inline rule below says why). */
function sameOrigin(a, b) {
  let ua;
  let ub;
  try {
    ua = new URL(String(a || ''));
    ub = new URL(String(b || ''));
  } catch {
    // A malformed base is a CONFIG error, not a silent "different origin":
    // say so, because the consequence (no deployment credential) is a 401.
    // Once per pair — the call sites sit in per-concept loops.
    const pair = `${a}|${b}`;
    if (!_malformedWarned.has(pair)) {
      _malformedWarned.add(pair);
      logger.warn('vllm_model_cache.malformed_base', { a: String(a || ''), b: String(b || '') });
    }
    return false;
  }
  if (ua.protocol !== ub.protocol || ua.host !== ub.host) return false;
  const pa = ua.pathname.replace(/\/+$/, '');
  const pb = ub.pathname.replace(/\/+$/, '');
  if (pa === pb) return true;
  const [short, long] = pa.length <= pb.length ? [pa, pb] : [pb, pa];
  // A base WITHOUT a path names the whole host — but only the
  // version-style prefix of that host is the same endpoint (…/v1 is the
  // OpenAI-compatible prefix of the same server); an arbitrary path
  // (…/tenant-b) is a DIFFERENT endpoint and must not receive the
  // deployment credential.
  if (short === '') return /^\/v\d+$/.test(long);
  if (!long.startsWith(`${short}/`)) return false;
  // The child must be the OpenAI-compatible VERSION segment (/v1) — the
  // same server under its versioned prefix. Any other child path
  // (…/llm/tenant-b) is a DIFFERENT endpoint: it must never receive the
  // deployment credential or the deployment's model name.
  return /^\/v\d+$/.test(long.slice(short.length));
}

/** Test hook: drop every cached entry. */
function clearModelCache() {
  _cache.clear();
  _negative.clear();
  _malformedWarned.clear();
  _softWarned.clear();
  _namedWindowWarned.clear();
  _inflight.clear();
}

module.exports = {
  MAX_SANE_MODEL_WINDOW_TOKENS,
  coerceWindow,
  ttlSeconds,
  credentialForBase,
  deploymentKey,
  envPin,
  envPinLLMSpelling,
  deploymentServedModelId,
  servedModelId,
  deploymentVllmBase,
  getServedModelId,
  getServedWindow,
  optedInVllmBase,
  llmNotConfiguredError,
  requireOptedInBase,
  requireServedModelId,
  resolveCallModel,
  callBudget,
  defaultCallBudget,
  resolveDeploymentModel,
  resolveVllmModelId,
  sameOrigin,
  clearModelCache
=======
const domain = require('../src/domain/model-config/vllm-model-cache');
const STATIC_VALUES = {
  MAX_SANE_MODEL_WINDOW_TOKENS: domain.MAX_SANE_MODEL_WINDOW_TOKENS,
  coerceWindow: domain.coerceWindow
>>>>>>> origin/main
};
let cached = null;
const promote = (name) =>
  function () {
    const { svc } = build();
    return svc[name].apply(svc, arguments);
  };

function build() {
  if (cached) return cached;
  const nodeCrypto = require('node:crypto');
  const { logger } = require('../shared-lib/logger');
  const { createVllmModelCache } = require('../src/domain/model-config/vllm-model-cache');
  // A LIVE VIEW over process.env, never the object itself: suites (and a
  // config reload) can REPLACE process.env wholesale — a captured reference
  // would read the stale snapshot forever, while the legacy module's
  // process.env.X reads re-evaluated the global on every read. The view
  // re-resolves per access, which is exactly that legacy semantics.
  const LIVE_ENV = new Proxy(
    {},
    {
      get(_, key) {
        return process.env[key];
      },
      has(_, key) {
        return key in process.env;
      }
    }
  );
  const svc = createVllmModelCache({
    get: (...args) => require('axios').get(...args),
    sha256Hex: (key) => nodeCrypto.createHash('sha256').update(key).digest('hex'),
    logger,
    env: LIVE_ENV,
    now: () => Date.now(),
    random: () => Math.random()
  });
  Object.assign(STATIC_VALUES, {
    getServedModelId: promote('getServedModelId'),
    getServedWindow: promote('getServedWindow'),
    servedModelId: promote('servedModelId'),
    deploymentServedModelId: promote('deploymentServedModelId'),
    deploymentVllmBase: promote('deploymentVllmBase'),
    optedInVllmBase: promote('optedInVllmBase'),
    llmNotConfiguredError: promote('llmNotConfiguredError'),
    requireOptedInBase: promote('requireOptedInBase'),
    requireServedModelId: promote('requireServedModelId'),
    resolveCallModel: promote('resolveCallModel'),
    resolveDeploymentModel: promote('resolveDeploymentModel'),
    resolveVllmModelId: promote('resolveVllmModelId'),
    sameOrigin: promote('sameOrigin'),
    clearModelCache: promote('clearModelCache'),
    credentialForBase: promote('credentialForBase'),
    deploymentKey: promote('deploymentKey'),
    envPin: promote('envPin'),
    envPinLLMSpelling: promote('envPinLLMSpelling'),
    ttlSeconds: promote('ttlSeconds'),
    callBudget: promote('callBudget'),
    defaultCallBudget: promote('defaultCallBudget')
  });
  cached = { svc };
  return cached;
}

const proxy = new Proxy(
  {},
  {
    get(target, prop) {
      if (prop === 'util.inspect.custom' || prop === '__esModule') return undefined;
      build();
      if (prop in STATIC_VALUES) return STATIC_VALUES[prop];
      const { svc } = cached;
      if (prop in svc) return svc[prop];
      return undefined;
    },
    set(target, prop, value) {
      // write-through: jest.spyOn / manual rewrites land in STATIC_VALUES so
      // later reads see them.
      build();
      STATIC_VALUES[prop] = value;
      return true;
    },
    has(target, prop) {
      build();
      if (prop in STATIC_VALUES) return true;
      return prop in cached.svc;
    },
    ownKeys() {
      build();
      return [...new Set([...Reflect.ownKeys(STATIC_VALUES), ...Reflect.ownKeys(cached.svc)])];
    },
    getOwnPropertyDescriptor(target, prop) {
      build();
      if (prop in STATIC_VALUES) {
        return { value: STATIC_VALUES[prop], writable: true, enumerable: true, configurable: true };
      }
      if (cached && prop in cached.svc) {
        return { value: cached.svc[prop], writable: true, enumerable: true, configurable: true };
      }
      return undefined;
    }
  }
);
module.exports = proxy;
