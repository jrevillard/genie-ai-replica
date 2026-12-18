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

const domain = require('../src/domain/model-config/vllm-model-cache');
const STATIC_VALUES = {
  MAX_SANE_MODEL_WINDOW_TOKENS: domain.MAX_SANE_MODEL_WINDOW_TOKENS,
  coerceWindow: domain.coerceWindow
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
