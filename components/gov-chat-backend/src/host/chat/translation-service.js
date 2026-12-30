const { assertPort } = require('../../domain/port-check');
const { logger, parsePositiveInt, joinAbortSignal } = require('../../../shared-lib');
// The knob's parse is a leaf of shared-lib, imported deep: it stays real
// under the suites that mock the barrel.
const { parseTranslationTimeoutMs } = require('../../../shared-lib/translation-timeout-knob');
const nodeCrypto = require('crypto'); // For generating cache key

const { normalizeInlineSpacing } = require('../../domain/translation/markdown-normalize');
const { planTranslationUnits, flattenBatches, applyTranslations } = require('../../domain/translation/markdown-units');
const { translationCacheKey } = require('../../domain/translation/translation-cache-key');
const { UnsupportedLanguageError } = require('../../domain/translation/unsupported-language');
const { languageForLog } = require('../../domain/translation/language-log');
const { normalizeRequestedLanguage } = require('../../domain/translation/language-request');
const { BACKEND_DECISION, decideBackend } = require('../../domain/translation/backend-selection');
const { TranslationUnavailableError } = require('../../domain/translation/gpu-unavailable');
const { PORT_MEMBERS: CACHE_CLIENT_MEMBERS } = require('../../ports/cache-client');
const { PORT_MEMBERS: TRANSLATION_MEMBERS } = require('../../ports/translation');

// The connector/backend classes are injected by the composition root
// (main.js) via setAdapterDeps. A class is injected rather than an instance
// because selectBackend chooses and constructs the backend at startup.
let _adapterDeps = null;

function adapterDeps() {
  if (!_adapterDeps) throw new Error('TranslationService: adapter dependencies were not injected');
  return _adapterDeps;
}

// --- Read settings from environment variables ---
const DEFAULT_THREADS = 4;
const DEFAULT_BATCHES = 5;

const intraOpNumThreads = parseInt(process.env.TRANSLATION_THREADS, 10) || DEFAULT_THREADS;
// The shared env-int policy: a typo or a non-positive value falls back to
// the default, so it never reaches the batching.
const numParallelBatches = parsePositiveInt(process.env.TRANSLATION_BATCHES, DEFAULT_BATCHES, { min: 1 });
const cacheEnabled = process.env.TRANSLATION_CACHE === 'on';
const translationBackend = process.env.TRANSLATION_BACKEND || 'auto';

// The outer race below bounds ONE translation (the whole markdown pipeline,
// backend calls included). The TRANSLATION_TIMEOUT_MS parse is the shared
// translation-timeout-knob rule (#2799) — the same value the CPU backend's
// per-call wait arms, so all the bounds move together. Default 1 hour for
// large documents; the knob shortens it for a deployment whose callers
// carry a tighter HTTP deadline (#2666).
const { value: TRANSLATION_TIMEOUT_MS, raw: rawTimeoutMs } = parseTranslationTimeoutMs();
// Say what the knob resolved to: a misconfigured value (garbage → default,
// above the ceiling → saturation) must not silently become a different
// bound than the operator set.
if (rawTimeoutMs !== undefined && rawTimeoutMs !== '') {
  if (String(TRANSLATION_TIMEOUT_MS) === rawTimeoutMs) {
    logger.info(`[TRANSLATION-CONFIG] TRANSLATION_TIMEOUT_MS=${TRANSLATION_TIMEOUT_MS}ms (knob applied)`);
  } else {
    logger.warn(
      `[TRANSLATION-CONFIG] TRANSLATION_TIMEOUT_MS=${rawTimeoutMs} is not honored as written — the bound is ${TRANSLATION_TIMEOUT_MS}ms (a plain integer in [1, 2147483647] is required)`
    );
  }
}

// The `auto` readiness window. A vLLM that is still loading answers its boot
// health check non-2xx: a single probe would then pin the CPU model for the
// life of the process even though the GPU becomes usable seconds later. The
// `auto` branch therefore retries its probe with backoff until this deadline,
// then settles — the CPU fallback after the window is final, so a GPU that is
// genuinely absent still ends the boot on CPU at a bounded time cost. Code
// constants, not env knobs: the trade-off is boot latency against GPU pickup,
// and it has no per-deployment answer an operator could size better than this.
//
// The window is bounded by the container healthcheck budget, not only by this
// constant: backend init runs before the HTTP server listens, so every second
// spent probing is a second of boot. 30s picks up an in-cluster worker that
// becomes ready within low tens of seconds while keeping the worst boot
// (window + one in-flight probe budget + CPU model load) inside the envelope
// the compose healthcheck `start_period` (90s) and the chart startupProbe
// (~120s) were sized for. A probe that hangs for its full
// TRANSLATION_PROBE_TIMEOUT_SECONDS budget consumes the window in one
// attempt and lands on CPU after a single probe — the one-shot behavior this
// window replaces, never worse.
const AUTO_GPU_READINESS_WINDOW_MS = 30000;
const AUTO_GPU_RETRY_BACKOFF_START_MS = 2000;
const AUTO_GPU_RETRY_BACKOFF_MAX_MS = 10000;

// The DEGRADED re-probe (#3296): a configured GPU API that did not answer at
// boot no longer takes the process down — the service starts degraded,
// translation refuses with a typed 503, and this loop re-probes in the
// background until the GPU answers. Code constants, not knobs (the same
// trade-off reasoning as the readiness window: recovery speed against
// probe noise, no per-deployment answer an operator could size better).
// The horizon is unbounded on purpose: an outage that lasts hours must end
// with the GPU picked up, not with a restart. Every timer is unref'd so the
// probe never holds the process open at shutdown.
const DEGRADED_GPU_RETRY_START_MS = 5000;
const DEGRADED_GPU_RETRY_MAX_MS = 60000;

// A GPU API is "configured" when the deployment named one. Two independent
// signals say so, and either is enough: a remote GPU node host, or an explicit
// translation endpoint (a deployment may route through a proxy that sets only
// the endpoint). Both reach this container, and a deployment that sets
// `gpu_node_host` also gets `VLLM_TRANSLATION_ENDPOINT` rendered by
// Ansible's `env.j2`.
// The endpoint half of the test is `GpuTranslateBackend.endpointExplicit`,
// which compares against the in-cluster default rather than testing presence:
// compose passes that same default through, so "is the var set?" would answer
// yes on every deployment and make the rule unsatisfiable.
const gpuNodeHost = process.env.GPU_NODE_HOST || '';

// The check runs BEFORE the backend's own init (a CPU model load takes
// minutes): a connector missing a member is a code defect, and it must not
// pay the load first.
async function startBackend(backend) {
  assertPort(backend, 'translation', TRANSLATION_MEMBERS);
  await backend.init();
  return backend;
}

// A GPU backend that has passed the port check, before any init — the one
// construction site for both branches that resolve to GPU (the strict branch
// inits it through startBackend; the degraded branch hands it to the
// background re-probe, which inits it there).
function buildGpuBackend() {
  const gpuBackend = new (adapterDeps().GpuTranslateBackend)();
  assertPort(gpuBackend, 'translation', TRANSLATION_MEMBERS);
  return gpuBackend;
}

/**
 * @class TranslationService
 * @description A proxy service for on-the-fly text translation using pluggable backends (CPU or GPU).
 * Backends are configurable via .env file. Defaults to CPU backend with NLLB-200.
 */
class TranslationService {
  constructor() {
    this.backend = null;
    this.backendType = null;
    this.unified = null;
    this.remarkParse = null;
    this.remarkStringify = null;
    this.visit = null;
    this.initialized = false;
    this.cacheClient = null; // For Redis client
    this.inFlightTranslations = new Map(); // Track in-progress translations: key = docHash:lang, value = Promise
    // The degraded state (#3296): a configured GPU API that did not answer at
    // boot. While true, there is deliberately NO backend (the deployment named
    // a GPU; nothing else may serve) and ensureReady refuses with the typed
    // 503 until the background re-probe lands the GPU.
    this.degraded = false;
    this._pendingGpuBackend = null;
    this._gpuProbeTimer = null;
    this._gpuProbeInFlight = false;
    this._gpuProbeBackoffMs = DEGRADED_GPU_RETRY_START_MS;

    logger.info('[TRANSLATION-SERVICE] Constructor called');
    logger.info(`[TRANSLATION-CONFIG] Backend: ${translationBackend}`);
    logger.info(`[TRANSLATION-CONFIG] Threads: ${intraOpNumThreads}, Batches: ${numParallelBatches}`);
    logger.info(`[TRANSLATION-CONFIG] Cache enabled: ${cacheEnabled}`);
  }

  /**
   * Inject the adapter dependencies (the composition root does this).
   * Returns `this` so a caller can chain it onto the require.
   * @param {Object} deps
   * @param {Function} deps.createRedisCacheClient - the redis cache-client factory
   * @param {Function} deps.CpuTranslateBackend - the CPU translation backend class
   * @param {Function} deps.GpuTranslateBackend - the GPU translation backend class
   * @returns {TranslationService}
   */
  setAdapterDeps({ createRedisCacheClient, CpuTranslateBackend, GpuTranslateBackend }) {
    for (const [name, fn] of Object.entries({ createRedisCacheClient, CpuTranslateBackend, GpuTranslateBackend })) {
      if (typeof fn !== 'function') throw new TypeError(`TranslationService: ${name} must be a function`);
    }
    _adapterDeps = { createRedisCacheClient, CpuTranslateBackend, GpuTranslateBackend };
    return this;
  }

  /**
   * Build the Redis cache client on first use (init), when caching is on.
   */
  _initCache() {
    if (!cacheEnabled || this.cacheClient) return;
    // Shared contract with the provisioning invalidation clients (same Redis
    // instance, same resilience options). The factory resolves the endpoint,
    // so the logged endpoint is read back from the client that dialled it.
    this.cacheClient = adapterDeps().createRedisCacheClient();
    // The port's surface: `on` is part of the contract (the port file owns
    // the member list — a driver 'error' event with no listener kills the
    // process); reading `.options` below is the concrete adapter's extra
    // this transitional wiring still reads.
    assertPort(this.cacheClient, 'cache-client', CACHE_CLIENT_MEMBERS);
    logger.info(
      `[TRANSLATION-CONFIG] Cache connecting to Redis at ${this.cacheClient.options?.host}:${this.cacheClient.options?.port}`
    );
    this.cacheClient.on('error', (err) => {
      logger.error(`[TRANSLATION-CACHE] Redis client error: ${err.message}`);
    });
    this.cacheClient.on('connect', () => {
      logger.info('[TRANSLATION-CACHE] Connected to Redis successfully.');
    });
  }

  /**
   * @method selectBackend
   * @description Selects and initializes the appropriate translation backend based on configuration.
   * @returns {Promise<CpuTranslateBackend|GpuTranslateBackend|null>} The selected
   *   backend — or null on the degraded decision (#3296): no backend exists
   *   yet, and the background re-probe owns it until the GPU answers.
   */
  async selectBackend() {
    // If backend already selected, return it
    if (this.backend) {
      return this.backend;
    }

    logger.info(`[TRANSLATION-SERVICE] Selecting backend: ${translationBackend}`);

    try {
      // `endpointExplicit` is read without constructing the backend: the
      // constructor loads the GPU model's language map, which a CPU-only
      // deployment must never pay (nor be refused by). The instance is built
      // only on the branches that resolve to GPU.
      const gpuApiConfigured = Boolean(gpuNodeHost) || adapterDeps().GpuTranslateBackend.isEndpointExplicit();

      // The policy itself is pure and lives in the domain
      // (src/domain/translation/backend-selection.js); this method only
      // interprets its outcome with the I/O each one needs.
      const decision = decideBackend({ gpuApiConfigured, requestedBackend: translationBackend });

      if (decision === BACKEND_DECISION.GPU) {
        // Either a configured GPU API (mandatory) or an explicit gpu
        // request. A failure propagates: the backend is not optional in
        // `index.js`, so the service refuses to start rather than
        // translating with a model the deployment did not ask for.
        this.backend = await startBackend(new (adapterDeps().GpuTranslateBackend)());
        this.backendType = 'gpu';
        logger.info(
          `[TRANSLATION-SERVICE] GPU backend selected and initialized (TRANSLATION_BACKEND=${translationBackend}, gpuApiConfigured=${gpuApiConfigured})`
        );
        return this.backend;
      }

      if (decision === BACKEND_DECISION.CPU) {
        this.backend = await startBackend(new (adapterDeps().CpuTranslateBackend)());
        this.backendType = 'cpu';
        logger.info('[TRANSLATION-SERVICE] CPU backend selected and initialized');
        return this.backend;
      }

      if (decision === BACKEND_DECISION.PROBE_GPU_DEGRADED) {
        // #3296: a configured GPU API with auto (or unset) starts DEGRADED
        // instead of taking the process down. The backend instance is built
        // now (the port check runs up front — a wiring defect is a code
        // defect, not "the GPU did not answer") but init() runs only in the
        // background probe, so a multi-hour remote outage costs the
        // translation capability alone and never the boot.
        //
        // Deliberately NOT the CPU: the deployment named a GPU API, and
        // sliding ~6 Gi of local model under its content with nothing in the
        // output to say so is the failure the strict branch exists to
        // prevent. Degraded means translation refuses (ensureReady → the
        // typed 503) until the GPU answers.
        if (this.degraded || this._pendingGpuBackend) {
          // Already selected (a direct second call): keep the one loop.
          return null;
        }
        this._pendingGpuBackend = buildGpuBackend();
        this.degraded = true;
        this._scheduleGpuReprobe(DEGRADED_GPU_RETRY_START_MS);
        logger.warn(
          '[TRANSLATION-SERVICE] Configured GPU API did not answer at boot — starting DEGRADED: translation answers 503 GPU_UNAVAILABLE until it answers; re-probing in the background'
        );
        return null;
      }

      if (decision === BACKEND_DECISION.PROBE_GPU_THEN_CPU) {
        // One-shot choice between the two available backends, made once at
        // startup — the same pattern as the dataprep device resolution
        // (`_resolve_docling_device`). A backend that dies later is a failure
        // to report, not a reason to switch models for the rest of the
        // process's life.
        //
        // The probe is retried inside the bounded readiness window (constants
        // above); the CPU fallback once it elapses is final.
        //
        // Each backend is assigned only after its init resolves. An instance
        // whose worker never started is not a backend, and `selectBackend`
        // short-circuits on `this.backend` — caching one that failed to
        // initialise would hand it to every later request for the life of the
        // process, with the service reporting itself ready.
        const readinessDeadline = Date.now() + AUTO_GPU_READINESS_WINDOW_MS;

        // One instance for the whole window, checked once before the first
        // attempt: the probe retries init() on the same backend (a failed
        // init is retried, not a fresh model load), and a wiring defect (a
        // connector missing a port member) is refused up front instead of
        // being mistaken for "the GPU did not answer".
        const gpuBackend = buildGpuBackend();
        let backoffMs = AUTO_GPU_RETRY_BACKOFF_START_MS;
        let probes = 0;
        for (;;) {
          probes += 1;
          try {
            logger.info(`[TRANSLATION-SERVICE] Auto mode: Probing GPU backend (probe ${probes})`);
            await gpuBackend.init();
            this.backend = gpuBackend;
            this.backendType = 'gpu';
            logger.info(`[TRANSLATION-SERVICE] Auto mode: GPU backend selected (probe ${probes} succeeded)`);
            return this.backend;
          } catch (gpuError) {
            // Only "the GPU did not answer" selects the CPU. A TypeError is a
            // wiring/programming defect (a backend that does not implement the
            // port, a bad call shape): falling back would hide a real bug behind
            // a working-looking CPU translation.
            if (gpuError instanceof TypeError) throw gpuError;
            const remainingMs = readinessDeadline - Date.now();
            if (remainingMs <= 0) {
              logger.warn(
                `[TRANSLATION-SERVICE] Auto mode: GPU unavailable (${gpuError.message}) after ${probes} probe(s) within the ${AUTO_GPU_READINESS_WINDOW_MS / 1000}s readiness window, selecting CPU`
              );
              break;
            }
            logger.warn(
              `[TRANSLATION-SERVICE] Auto mode: GPU probe ${probes} failed (${gpuError.message}), retrying within the readiness window`
            );
            await new Promise((resolve) => setTimeout(resolve, Math.min(backoffMs, remainingMs)));
            backoffMs = Math.min(backoffMs * 2, AUTO_GPU_RETRY_BACKOFF_MAX_MS);
          }
        }

        this.backend = await startBackend(new (adapterDeps().CpuTranslateBackend)());
        this.backendType = 'cpu';
        logger.info('[TRANSLATION-SERVICE] Auto mode: CPU backend selected');
        return this.backend;
      }

      if (decision === BACKEND_DECISION.INVALID) {
        throw new Error(`Invalid TRANSLATION_BACKEND value: ${translationBackend}. Must be 'cpu', 'gpu', or 'auto'`);
      }
      throw new Error(`Unhandled backend decision: ${decision}`);
    } catch (error) {
      logger.error(`[TRANSLATION-SERVICE] Backend selection failed: ${error.message}`);
      throw error;
    }
  }

  /**
   * @method _scheduleGpuReprobe
   * @description Arms one background re-probe attempt of the configured GPU
   * backend (#3296). The timer is unref'd: the probe must never be the thing
   * keeping the process alive at shutdown.
   * @param {number} delayMs - How long to wait before the attempt.
   * @returns {void}
   */
  _scheduleGpuReprobe(delayMs) {
    if (this._gpuProbeTimer) return; // one armed attempt at a time
    const timer = setTimeout(() => {
      this._gpuProbeTimer = null;
      this._attemptGpuReprobe();
    }, delayMs);
    if (typeof timer.unref === 'function') timer.unref();
    this._gpuProbeTimer = timer;
  }

  /**
   * @method _attemptGpuReprobe
   * @description One background attempt to bring the configured GPU backend
   * up (#3296). Success installs the backend and ends the degraded period —
   * traffic flips to the GPU with no restart and no redeploy. Failure
   * re-arms the loop with doubled backoff (capped). A TypeError stops the
   * loop loudly: the port check already ran up front in selectBackend, so
   * what reaches this catch is a programming defect inside init() or a
   * malformed endpoint URL (a config typo `new URL` refuses) — neither can
   * heal by retrying, and the remedy is the same either way (fix the config
   * or the code, restart). The service stays degraded until then.
   * @returns {Promise<void>}
   */
  async _attemptGpuReprobe() {
    if (!this.degraded || this.backend || this._gpuProbeInFlight) return;
    this._gpuProbeInFlight = true;
    try {
      const gpuBackend = this._pendingGpuBackend;
      await gpuBackend.init();
      this.backend = gpuBackend;
      this.backendType = 'gpu';
      this._pendingGpuBackend = null;
      this.degraded = false;
      logger.info(
        '[TRANSLATION-SERVICE] Configured GPU API answered — translation backend is now GPU, degraded period over'
      );
    } catch (error) {
      if (error instanceof TypeError) {
        logger.error(
          `[TRANSLATION-SERVICE] GPU re-probe hit a programming/config defect (${error.message}) — stopping the re-probe loop; translation stays degraded until the process is restarted`,
          { stack: error.stack }
        );
        return;
      }
      logger.warn(`[TRANSLATION-SERVICE] GPU re-probe failed (${error.message}); retrying`);
      this._scheduleGpuReprobe(this._gpuProbeBackoffMs);
      this._gpuProbeBackoffMs = Math.min(this._gpuProbeBackoffMs * 2, DEGRADED_GPU_RETRY_MAX_MS);
    } finally {
      this._gpuProbeInFlight = false;
    }
  }

  /**
   * @method init
   * @description Initializes the service by selecting and initializing the translation backend.
   * This is a long-running, one-time operation on first startup.
   */
  async init() {
    if (this.initialized) {
      logger.debug('[TRANSLATION-SERVICE] Already initialized, skipping');
      return;
    }

    try {
      logger.info('[TRANSLATION-SERVICE] Starting initialization: Selecting backend...');

      // Build the Redis cache client now (a connector from the composition root).
      this._initCache();

      // Select and initialize backend (each instance is port-checked before
      // its own init runs).
      await this.selectBackend();

      // Load markdown processing libraries
      const { unified } = await import('unified');
      this.unified = unified;
      logger.debug('[TRANSLATION-SERVICE] Loaded unified');

      const remarkParseModule = await import('remark-parse');
      this.remarkParse = remarkParseModule.default;
      logger.debug('[TRANSLATION-SERVICE] Loaded remark-parse');

      const remarkStringifyModule = await import('remark-stringify');
      this.remarkStringify = remarkStringifyModule.default;
      logger.debug('[TRANSLATION-SERVICE] Loaded remark-stringify');

      const { visit } = await import('unist-util-visit');
      this.visit = visit;
      logger.debug('[TRANSLATION-SERVICE] Loaded unist-util-visit');

      this.initialized = true;
      logger.info('[TRANSLATION-SERVICE] Initialized successfully. Backend is ready.');
    } catch (error) {
      logger.error(`[TRANSLATION-SERVICE] Initialization failed: ${error.message}`, { stack: error.stack });
      throw error;
    }
  }

  /**
   * @method ensureReady
   * @description The service needs an initialized backend before it can
   * resolve or translate anything: without one there is no language map to
   * check a language against.
   * @throws {Error} When the service has no backend yet.
   */
  ensureReady() {
    if (!this.initialized || !this.backend) {
      if (this.degraded) {
        // #3296: the process booted on purpose without its configured GPU
        // backend. The refusal is the typed 503 the routes answer, not a
        // generic not-ready fault — the state is expected, not a crash.
        throw new TranslationUnavailableError();
      }
      logger.error('[TRANSLATION-SERVICE] Not initialized. Cannot perform translation.');
      throw new Error('[TRANSLATION-SERVICE] Service is not ready.');
    }
  }

  /**
   * @method _resolveLanguage
   * @description Resolves one language of a request and the code the model
   * expects for it, in one pass. The canonical code and the model-specific
   * code are produced together: resolving them separately meant the map was
   * consulted twice for the same language, and the second lookup could only
   * fail in a way the caller could not act on.
   *
   * A language the map does not map is refused. There is no chain of
   * fallbacks: a request for one language answered in another is a wrong
   * answer, and the caller has no way to see it. The source is checked
   * against the same map as the target — degrading the language a text is
   * written in would translate the wrong text.
   * @param {string} language - The language as it arrived from the caller.
   * @param {'source'|'target'} side - Which side of the pair is being
   *   resolved. It names the language in the log line and in the refusal.
   * @returns {{language: string, languageCode: string}} The canonical language
   *   and the code the model expects.
   * @throws {UnsupportedLanguageError} When the language is unknown.
   */
  _resolveLanguage(language, side) {
    this.ensureReady();
    const requested = normalizeRequestedLanguage(language);
    if (!requested) {
      logger.warn(`[TRANSLATION-SERVICE] Unsupported ${side} language: empty value`);
      throw new UnsupportedLanguageError(side);
    }

    // One lookup answers both questions: the code the model is asked for,
    // and whether the map knows the language at all.
    const languageCode = this.modelLanguageCode(requested);
    if (!languageCode) {
      logger.warn(`[TRANSLATION-SERVICE] Unsupported ${side} language: ${languageForLog(requested)}`);
      throw new UnsupportedLanguageError(side);
    }
    return { language: requested, languageCode };
  }

  /**
   * @method _resolveTarget
   * @description Resolves the target language of a request.
   * @param {string} targetLang - The target language as it arrived from the caller.
   * @returns {{targetLang: string, targetLangCode: string}} The canonical
   *   language and the code the model expects.
   * @throws {UnsupportedLanguageError} When the language is unknown.
   */
  _resolveTarget(targetLang) {
    const { language, languageCode } = this._resolveLanguage(targetLang, 'target');
    return { targetLang: language, targetLangCode: languageCode };
  }

  /**
   * @method _resolveSource
   * @description Resolves the source language of a request.
   * @param {string} sourceLang - The source language as it arrived from the caller.
   * @returns {{sourceLang: string, sourceLangCode: string}} The canonical
   *   language and the code the model expects.
   * @throws {UnsupportedLanguageError} When the language is unknown.
   */
  _resolveSource(sourceLang) {
    const { language, languageCode } = this._resolveLanguage(sourceLang, 'source');
    return { sourceLang: language, sourceLangCode: languageCode };
  }

  /**
   * @method modelLanguageCode
   * @description Maps a canonical language code onto the code the loaded
   * backend's model expects ("fr" -> "fr_FR" for NLLB).
   * @param {string} code - A canonical language code.
   * @returns {string|null} The model-specific code, or null when the backend
   *   does not map the language.
   */
  modelLanguageCode(code) {
    return this.backend.getLanguageCode(code) || null;
  }

  /**
   * @method resolveLanguagePair
   * @description Resolves both languages of a request and returns the codes the
   * model expects. Both languages travel in the request body, so both are
   * resolved — and refused — before anything is built from them.
   * @param {string} sourceLang - The source language as it arrived from the caller.
   * @param {string} targetLang - The target language as it arrived from the caller.
   * @returns {{sourceLang: string, targetLang: string, sourceLangCode: string, targetLangCode: string}}
   *   The canonical languages and the model-specific codes.
   * @throws {UnsupportedLanguageError} When either language is unknown.
   */
  resolveLanguagePair(sourceLang, targetLang) {
    const { sourceLang: resolvedSourceLang, sourceLangCode } = this._resolveSource(sourceLang);
    const { targetLang: resolvedTargetLang, targetLangCode } = this._resolveTarget(targetLang);
    return {
      sourceLang: resolvedSourceLang,
      targetLang: resolvedTargetLang,
      sourceLangCode,
      targetLangCode
    };
  }

  /**
   * @method createMarkdownTranslator
   * @description Resolves a language pair once and returns a translator bound
   * to it.
   *
   * A request can translate more than once — a streamed answer is translated
   * unit by unit — and the languages cannot change between two units of the
   * same request. Resolving them per unit made the hot path consult the
   * language map again for every unit, and made the refusal of a request and
   * its translation two separate decisions about the same pair.
   *
   * The resolved pair never leaves the service: the caller holds a translator,
   * not the codes the model expects. Those codes exist only here, and only
   * the resolution may produce them.
   *
   * The translator also carries WHICH backend will do the work
   * (`backendType`: 'gpu' or 'cpu') — the selected backend is decided once,
   * at startup, and a caller whose own contract forbids the CPU model (the
   * agentic path: AD-14's GPU-only rule) must be able to ASK before it
   * schedules a translation. The legacy callers ignore the field.
   *
   * @param {string} sourceLang - The source language as it arrived from the caller.
   * @param {string} targetLang - The target language as it arrived from the caller.
   * @returns {{translate: (markdownContent: string, options?: {signal?: AbortSignal}) => Promise<string>, backendType: string|null}} A
   *   translator bound to the resolved pair, carrying the selected backend's type.
   * @throws {UnsupportedLanguageError} When either language is unknown.
   */
  createMarkdownTranslator(sourceLang, targetLang) {
    const pair = this.resolveLanguagePair(sourceLang, targetLang);
    return {
      translate: (markdownContent, options) => this._translateMarkdownWithPair(markdownContent, pair, options),
      backendType: this.backendType
    };
  }

  /**
   * @method translate
   * @description Translates a batch of texts from a source language to a target language.
   * @param {string[]} texts - An array of text strings to translate.
   * @param {string} sourceLang - The source language code (e.g., 'en', 'fr').
   * @param {string} targetLang - The target language code (e.g., 'fr', 'de').
   * @returns {Promise<string[]>} A promise that resolves to an array of translated text strings.
   */
  async translate(texts, sourceLang, targetLang) {
    this.ensureReady();

    // Both languages are resolved against the map the backend ships: a
    // language the map does not know never reaches the model. The check comes
    // before the empty-texts shortcut, so a request for an unknown language
    // is refused whether or not it had anything to translate.
    const {
      sourceLang: resolvedSourceLang,
      targetLang: resolvedTargetLang,
      sourceLangCode,
      targetLangCode
    } = this.resolveLanguagePair(sourceLang, targetLang);

    if (!texts || texts.length === 0) {
      logger.warn('[TRANSLATION-SERVICE] translate method called with empty array.');
      return [];
    }

    // The log names the resolved languages, not the ones the request carried:
    // "FR" and "fr" are the same language, and a log query written against
    // the resolved form finds this line.
    logger.info(
      `[TRANSLATION-SERVICE] Translating ${texts.length} texts from ${languageForLog(resolvedSourceLang)} to ${languageForLog(resolvedTargetLang)}`
    );

    // The same deadline the markdown pipeline races (#2666): a plain-text
    // request must not outlive the bound the operator set, whichever backend
    // carries it (#2797) — the GPU backend loops its texts one call at a
    // time, so without this race hundreds of texts run N×30s and blow the
    // very HTTP deadline the knob was configured to meet.
    //
    // The work is handed over with the deadline's own AbortSignal, so the
    // bound that refuses the caller also stops the work the bound was set
    // for (#2878). A promise handed over without a signal would be ABANDONED
    // rather than cancelled: an abandoned GPU loop keeps issuing vLLM calls
    // for minutes after the refusal — taking capacity away from chat
    // answering on a shared GPU.
    const controller = new AbortController();
    return this._boundByDeadline(
      this._translateWithBackend(texts, sourceLangCode, targetLangCode, resolvedSourceLang, resolvedTargetLang, {
        signal: controller.signal
      }),
      `${languageForLog(resolvedSourceLang)}->${languageForLog(resolvedTargetLang)} (${texts.length} texts)`,
      { controller }
    );
  }

  /**
   * @method _translateWithBackend
   * @description Hands already-resolved language codes to the backend. The
   * resolution happens once per request: the markdown path splits a document
   * into batches, and resolving the same language again for every batch
   * repeats the same work (and would repeat any future side effect of it).
   *
   * Private on purpose: the codes it takes are model codes, and only the
   * resolution (resolveLanguagePair) may produce them. A caller that hands
   * this method a language of its own would put a code nobody vetted into
   * the model request.
   *
   * @param {string[]} texts - The texts to translate.
   * @param {string} sourceLangCode - The model-specific source language code.
   * @param {string} targetLangCode - The model-specific target language code.
   * @param {string} [sourceLang] - The canonical source language, as the log
   *   lines name it. Defaults to the model-specific code.
   * @param {string} [targetLang] - The canonical target language, as the log
   *   lines name it. Defaults to the model-specific code.
   * @param {Object} [options] - Additive per-call options; null and
   *   undefined are both "no options".
   * @param {AbortSignal} [options.signal] - The caller's abort. Honored by
   *   the GPU backend: the abort destroys the in-flight request and ends
   *   its loop (#2878) — the bound that refuses the caller is the one that
   *   stops the work. The CPU backend accepts the carrier and keeps its
   *   own per-call-knob behaviour (an abort does not stop its worker).
   * @returns {Promise<string[]>} The translated texts.
   */
  async _translateWithBackend(
    texts,
    sourceLangCode,
    targetLangCode,
    sourceLang = sourceLangCode,
    targetLang = targetLangCode,
    options
  ) {
    // The codes are the ones the loaded backend's own map produces: they
    // come from `resolveLanguagePair`, which reads them out of that map and
    // refuses a language the map does not carry. There is nothing to check
    // here — a code the backend does not know cannot reach this call.

    try {
      // Delegate to backend
      const translatedTexts = await this.backend.translate(texts, sourceLangCode, targetLangCode, options);
      return translatedTexts;
    } catch (error) {
      // The backend chosen at startup is the backend we use. `auto` decides
      // between GPU and CPU once, in selectBackend; a request that fails later
      // is a failure, not a reason to switch models mid-answer — that would
      // serve a different, lower-quality translation of the same content with
      // nothing in the output to say so.
      //
      // The languages are named the way the other log lines name them — the
      // canonical codes — so a query over the canonical form finds the
      // failure too.
      logger.error(`[TRANSLATION-SERVICE] Translation failed: ${error.message}`, {
        stack: error.stack,
        sourceLang: languageForLog(sourceLang),
        targetLang: languageForLog(targetLang),
        backend: this.backendType
      });
      throw error;
    }
  }

  /**
   * @method _boundByDeadline
   * @description Races one translation against the TRANSLATION_TIMEOUT_MS
   * deadline — the operator knob the whole translation family shares
   * (#2666). The race covers BOTH routes: the markdown pipeline and the
   * plain-text path (#2797). The timer is cleared once the race settles:
   * left pending, every translation would keep an hour-long timer alive,
   * and the process could not exit while one was outstanding.
   *
   * The bound that refuses the caller also STOPS the work (#2878): the
   * owner of the work hands its AbortSignal over with the promise, and
   * this race aborts it when the bound elapses. A promise handed over
   * without a signal would be abandoned rather than cancelled — the GPU
   * backend's sequential per-text loop would keep issuing vLLM calls for
   * minutes after the refusal, taking capacity away from chat answering
   * on a shared GPU. The abort belongs to the timer: the callback that
   * fires the refusal is the one that aborts, so a bound that elapses
   * always stops the work it bounded.
   * @param {Promise} translationPromise - The translation to bound.
   * @param {string} label - What the refusal names: the markdown path
   *   passes its in-flight key, the plain-text path its language pair and
   *   text count.
   * @param {Object} [options] - Trailing options; both fields optional.
   * @param {Function} [options.onTimeout] - Cleanup fired before the
   *   rejection resolves (the markdown path drops its in-flight entry).
   * @param {AbortController} [options.controller] - The owner of the work's
   *   controller: aborting it stops the work. Absent when the caller does
   *   not own the work (the markdown in-flight waiter) — its deadline
   *   refuses the waiter alone.
   * @returns {Promise} The translation's settlement, or the deadline
   *   refusal.
   */
  async _boundByDeadline(translationPromise, label, { onTimeout, controller } = {}) {
    let timeoutHandle;
    const timeoutPromise = new Promise((_, reject) => {
      timeoutHandle = setTimeout(() => {
        // The work is stopped, not merely abandoned: the backend destroys
        // the in-flight request and its loop ends here. The abort comes
        // first — the cleanup below only drops bookkeeping.
        if (controller) {
          controller.abort();
        }
        if (onTimeout) {
          onTimeout();
        }
        reject(new Error(`[TRANSLATION-SERVICE] Translation timeout after ${TRANSLATION_TIMEOUT_MS}ms for ${label}`));
      }, TRANSLATION_TIMEOUT_MS);
    });

    try {
      return await Promise.race([translationPromise, timeoutPromise]);
    } finally {
      clearTimeout(timeoutHandle);
    }
  }

  /**
   * @method translateMarkdown
   * @description Translates the content of a markdown file while preserving the markdown structure.
   * Caches the result to Redis permanently if caching is enabled.
   * @param {string} markdownContent - The markdown content as a string.
   * @param {string} sourceLang - The source language code (e.g., 'en').
   * @param {string} targetLang - The target language code (e.g., 'fr').
   * @returns {Promise<string>} The translated markdown content as a string.
   */
  async translateMarkdown(markdownContent, sourceLang, targetLang) {
    this.ensureReady();

    // Both languages are refused before anything is built from them: the
    // cache key and the in-flight key carry them, so an unchecked value would
    // end up in a Redis key as well as in the translation request.
    const pair = this.resolveLanguagePair(sourceLang, targetLang);
    return this._translateMarkdownWithPair(markdownContent, pair);
  }

  /**
   * @method _translateMarkdownWithPair
   * @description Translates markdown content in a pair of languages that has
   * already been resolved. The pair travels in, resolved: the languages are
   * not looked up again, and the codes the model is asked for are the ones
   * the resolution produced.
   * @param {string} markdownContent - The markdown content as a string.
   * @param {{sourceLang: string, targetLang: string, sourceLangCode: string, targetLangCode: string}} pair
   *   The resolved language pair.
   * @param {Object} [options] - Additive per-call options; null and
   *   undefined are both "no options".
   * @param {AbortSignal} [options.signal] - The caller's abort (#2940: the
   *   streaming relay hands the leg's signal over). It is joined into the
   *   deadline's on the CREATOR path only: the caller's abort stops the
   *   work the way the deadline does. A waiter does not own the shared work —
   *   the same rule its deadline already follows — so its signal is not
   *   threaded into it, and a waiter's abort cannot stop a translation
   *   another live caller still waits for.
   *
   *   Two known bounds, accepted as documentation rather than widened here:
   *   the CPU backend's translate takes no options (only the GPU backend
   *   honors the signal — on a CPU-selected deployment the in-flight unit's
   *   ONNX work runs to completion; the relay's post-abort scheduling guard
   *   still holds everywhere), and the join widens the deadline's own
   *   in-flight exposure (#2878): two concurrent streams whose units share
   *   one in-flight key see the creator's leg abort stop the shared work,
   *   and the live waiter's unit goes out in English with the failure
   *   latch — a bounded window over identical unit text, and a completed
   *   translation becomes a cache hit.
   * @returns {Promise<string>} The translated markdown content as a string.
   */
  async _translateMarkdownWithPair(markdownContent, pair, options) {
    const { sourceLang: resolvedSourceLang, targetLang: resolvedTargetLang, sourceLangCode, targetLangCode } = pair;

    // --- REDIS CACHE LOGIC (GET) ---
    // Generate a unique <name> by hashing the markdown content.
    const docName = nodeCrypto.createHash('md5').update(markdownContent).digest('hex');
    // Cache key includes the model id so switching the translation model
    // invalidates the cache automatically (no stale translations on model change).
    const modelId = this.backend.getBackendInfo().model;
    // The key carries the codes the MODEL was asked for, not the canonical
    // ones: two languages the model answers with the same code are the same
    // request, and they belong in the same entry.
    const cacheKey = translationCacheKey(docName, sourceLangCode, targetLangCode, modelId);
    // The in-flight key is the same key: two requests that would share a
    // cache entry are the same request, and they share one translation. A
    // key of its own would let a request be answered with a translation
    // another request produced under a different model or logic version.
    const inFlightKey = cacheKey;

    if (cacheEnabled && this.cacheClient) {
      try {
        const cachedResult = await this.cacheClient.get(cacheKey);
        if (cachedResult) {
          logger.info(`[TRANSLATION-CACHE] HIT: Returning from Redis key ${cacheKey}`);
          return cachedResult;
        }
        logger.info(`[TRANSLATION-CACHE] MISS: No cache in Redis for key ${cacheKey}. Translating...`);
      } catch (error) {
        logger.warn(`[TRANSLATION-CACHE] Redis GET error. Translating anyway. ${error.message}`);
      }
    }
    // --- REDIS CACHE LOGIC (END) ---

    // --- IN-FLIGHT TRACKING: Check if translation is already in progress ---
    if (this.inFlightTranslations.has(inFlightKey)) {
      logger.info(
        `[TRANSLATION-SERVICE] In-flight translation HIT for ${inFlightKey}. Waiting for existing promise...`
      );
      const existingPromise = this.inFlightTranslations.get(inFlightKey);
      // The waiter carries the deadline too: taking the raw promise let every
      // later request for the same document outlive the knob (the bound held
      // only for the request that created the entry — #2797). No onTimeout:
      // the entry belongs to the creator, whose own timer deletes it.
      //
      // The waiter does not own the work, so it does not stop it either: the
      // shared translation carries the CREATOR's signal, and the creator's
      // deadline is the earlier of the two (it started first). When that
      // deadline elapses the shared work is aborted and this waiter sees the
      // abort — which is the honest answer: the work outlived the bound.
      return await this._boundByDeadline(existingPromise, inFlightKey);
    }

    // --- IN-FLIGHT TRACKING: Create new translation promise ---
    logger.info(
      `[TRANSLATION-SERVICE] Starting markdown translation from ${languageForLog(resolvedSourceLang)} to ${languageForLog(resolvedTargetLang)}`
    );

    // The deadline's own AbortSignal rides down to the batches: the bound
    // that refuses the caller also stops the work it bounded (#2878). The
    // creator owns the shared work, so the creator owns its bound — one
    // abort stops every batch.
    const controller = new AbortController();

    // The caller's own abort (#2940) joins the deadline's: either stops
    // every batch. An already-aborted signal aborts the work before it
    // starts; a live one aborts it the moment the caller's leg dies. The
    // listener is removed when the work settles — a settled translation
    // must not keep the caller's signal wired to a dead controller.
    const { signal } = options || {};
    const removeCallerAbortListener = joinAbortSignal(signal, () => controller.abort());

    // Create the translation promise
    const translationPromise = (async () => {
      const startTime = Date.now();

      try {
        // Parse the markdown into an AST
        logger.debug('[TRANSLATION-SERVICE] Parsing markdown into AST...');
        const processor = this.unified().use(this.remarkParse);
        const tree = processor.parse(markdownContent);
        logger.debug('[TRANSLATION-SERVICE] Markdown parsed successfully');

        // Normalize: ensure a space between inline strong/emphasis and an
        // immediately following word (chatqna sometimes emits run-in
        // "**Heading**Text"). Gated to word-spaced scripts — see
        // markdown-normalize.js + text-edges.js.
        normalizeInlineSpacing(tree);

        // Collect all text nodes
        const textNodes = [];
        this.visit(tree, 'text', (node) => {
          textNodes.push(node);
        });

        // Split each text node into structural edges (lead/trail: whitespace +
        // punctuation) and a word-bounded core. Translate ONLY the cores so the
        // model never sees/drops edge chars like the ": " after **bold** — then
        // re-apply the original edges verbatim. Keeps "Heading: text" intact.
        const { edges, batches } = planTranslationUnits(
          textNodes.map((node) => node.value),
          numParallelBatches
        );
        const texts = edges.map((edge) => edge.core);
        logger.info(`[TRANSLATION-SERVICE] Extracted ${texts.length} text nodes for translation`);

        if (texts.length === 0) {
          logger.warn('[TRANSLATION-SERVICE] No text nodes found to translate. Returning original content.');
          return markdownContent;
        }

        // --- Controlled Concurrency Logic ---
        logger.info(`[TRANSLATION-SERVICE] Splitting ${texts.length} texts into ${batches.length} parallel batches`);

        // Create an array of promises, one for each batch
        const translationPromises = batches.map((batch, index) => {
          logger.debug(`[TRANSLATION-SERVICE] Starting parallel batch ${index + 1}/${batches.length}`);
          // The languages were resolved once, before the cache lookup: the
          // batches go straight to the backend with the codes already checked.
          // The canonical codes travel along so a failure names the same
          // languages as the rest of the log lines. The deadline's signal
          // travels with them: one abort stops every batch.
          return this._translateWithBackend(
            batch,
            sourceLangCode,
            targetLangCode,
            resolvedSourceLang,
            resolvedTargetLang,
            { signal: controller.signal }
          );
        });

        // Run all batches concurrently
        logger.debug('[TRANSLATION-SERVICE] Waiting for all batches to complete...');
        const translatedBatches = await Promise.all(translationPromises);

        // Per-batch alignment first: a batch that answers a different count
        // shifts every later translation onto the wrong node, and the TOTAL
        // can still match (one short batch + one long one), so the total
        // check alone cannot see it.
        translatedBatches.forEach((batch, index) => {
          if (batch.length !== batches[index].length) {
            logger.error(
              `[TRANSLATION-SERVICE] Batch ${index} returned ${batch.length} translations for ${batches[index].length} texts. Aborting.`
            );
            throw new Error('Translation failed due to text count mismatch.');
          }
        });

        // Flatten the array of arrays back into the nodes' order.
        const translatedTexts = flattenBatches(translatedBatches);

        const duration = Date.now() - startTime;
        logger.info(
          `[TRANSLATION-SERVICE] All ${batches.length} batches completed in ${duration}ms. Received ${translatedTexts.length} total translations.`
        );

        // Replace each node's core with its translation and re-apply the
        // original structural edges (lead/trail) verbatim.
        logger.debug('[TRANSLATION-SERVICE] Replacing translated text in AST...');
        const translatedValues = applyTranslations(edges, translatedTexts);
        textNodes.forEach((node, index) => {
          node.value = translatedValues[index];
        });
        logger.debug('[TRANSLATION-SERVICE] Text replacement completed');

        // Stringify back to markdown
        logger.debug('[TRANSLATION-SERVICE] Converting AST back to markdown...');
        const translatedMarkdown = this.unified().use(this.remarkStringify).stringify(tree);
        logger.debug('[TRANSLATION-SERVICE] Markdown stringification completed');

        logger.info('[TRANSLATION-SERVICE] Markdown translation completed successfully');

        // --- REDIS CACHE LOGIC (SET) ---
        if (cacheEnabled && this.cacheClient) {
          try {
            // This command now sets the key permanently, with no expiration.
            await this.cacheClient.set(cacheKey, translatedMarkdown);
            logger.info(`[TRANSLATION-CACHE] SET: Stored translation PERMANENTLY in Redis key ${cacheKey}`);
          } catch (error) {
            logger.error(`[TRANSLATION-CACHE] FAILED to write cache to Redis: ${error.message}`);
          }
        }
        // --- REDIS CACHE LOGIC (END) ---

        return translatedMarkdown;
      } catch (error) {
        // Log the error with full details
        logger.error(`[TRANSLATION-SERVICE] Translation failed: ${error.message}`, {
          stack: error.stack,
          inFlightKey: inFlightKey,
          sourceLang: languageForLog(resolvedSourceLang),
          targetLang: languageForLog(resolvedTargetLang),
          duration: Date.now() - startTime
        });
        throw error; // Re-throw to reject the promise
      } finally {
        removeCallerAbortListener();
      }
    })();

    // Store promise in in-flight cache
    this.inFlightTranslations.set(inFlightKey, translationPromise);
    logger.info(`[TRANSLATION-SERVICE] Added in-flight translation for ${inFlightKey}`);

    // --- IN-FLIGHT TRACKING: Clean up after completion/failure ---
    // Only the promise that registered this key may remove it: the timeout
    // path deletes the entry too, and a later request for the same document
    // may already have registered a new promise under the same key. An
    // unconditional delete would evict that new promise and let a third
    // request start a duplicate translation.
    //
    // The cleanup hangs off the promise itself rather than off the body of
    // the translation: the body runs before the promise is registered, so a
    // finally block there could fire before the entry exists.
    translationPromise
      .catch(() => {}) // the rejection is reported by the caller; this chain only cleans up
      .then(() => {
        if (this.inFlightTranslations.get(inFlightKey) === translationPromise) {
          this.inFlightTranslations.delete(inFlightKey);
          logger.info(`[TRANSLATION-SERVICE] Removed in-flight translation for ${inFlightKey}`);
        }
      });

    // Return the promise with the deadline applied. The timeout drops the
    // in-flight entry — only when the entry still holds THIS promise, since
    // a later request for the same document may already have registered a
    // new one under the same key. The timeout also aborts the controller:
    // the shared work is stopped, not abandoned.
    return await this._boundByDeadline(translationPromise, inFlightKey, {
      onTimeout: () => {
        if (this.inFlightTranslations.get(inFlightKey) === translationPromise) {
          this.inFlightTranslations.delete(inFlightKey);
        }
      },
      controller
    });
  }

  /**
   * @method getSupportedLanguages
   * @description Get the list of supported languages for the current backend.
   * @returns {Object} Map of language codes to model-specific codes.
   */
  getSupportedLanguages() {
    if (!this.backend) {
      logger.warn('[TRANSLATION-SERVICE] Backend not initialized, returning empty language map');
      return {};
    }
    return this.backend.getSupportedLanguages();
  }

  /**
   * @method getBackendInfo
   * @description Get information about the current backend. The degraded
   * state is a first-class answer (#3296): a process that booted without
   * its configured GPU backend reports `type: 'degraded'`, never an absent
   * read — the health endpoint's projection reads `type`, so the state is
   * observable there and not only in the logs.
   * @returns {Object} Backend information.
   */
  getBackendInfo() {
    if (this.degraded) {
      return {
        type: 'degraded',
        initialized: this.initialized,
        // "A probe is pending" only while one is actually armed or in
        // flight: a loop stopped on a programming/config defect arms
        // nothing, and reporting a pending probe there would read as
        // recovery-in-progress when nothing will ever probe again. The
        // worker-supervisor fields are omitted, not null-filled — the
        // health projection's own `?? null` normalization owns that (the
        // type:'none' branch below trusts the same rule).
        pendingBackend: this._gpuProbeTimer || this._gpuProbeInFlight ? 'gpu' : null
      };
    }
    if (!this.backend) {
      return {
        type: 'none',
        initialized: false
      };
    }
    return { type: this.backendType, initialized: this.initialized, ...this.backend.getBackendInfo() };
  }
}

// Export singleton instance
module.exports = new TranslationService();
// Exposed for the tests that pin them — production code reads nothing here
// (same convention as the CPU backend's `_internals`). The member lists are
// single-homed in src/ports (#3013) and no longer re-exported here.
module.exports._internals = { TRANSLATION_TIMEOUT_MS };
