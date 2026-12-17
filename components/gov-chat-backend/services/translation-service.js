const { logger } = require('../shared-lib');
const nodeCrypto = require('crypto'); // For generating cache key
const { createRedisCacheClient } = require('./redis-cache-client');

// Import backend modules
const CpuTranslateBackend = require('./translation/cpu-translate-backend');
const GpuTranslateBackend = require('./translation/gpu-translate-backend');
const { splitEdges } = require('./translation/text-edges');
const { normalizeInlineSpacing } = require('./translation/markdown-normalize');
const { translationCacheKey } = require('./translation/translation-cache-key');
const { UnsupportedLanguageError } = require('./translation/unsupported-language');
const { languageForLog } = require('./translation/language-log');
const { normalizeRequestedLanguage } = require('./translation/language-request');
const { TRANSLATION_TIMEOUT_MS } = require('./translation/timeout-knob');

// --- Read settings from environment variables ---
const DEFAULT_THREADS = 4;
const DEFAULT_BATCHES = 5;

const intraOpNumThreads = parseInt(process.env.TRANSLATION_THREADS, 10) || DEFAULT_THREADS;
const numParallelBatches = parseInt(process.env.TRANSLATION_BATCHES, 10) || DEFAULT_BATCHES;
const cacheEnabled = process.env.TRANSLATION_CACHE === 'on';
const translationBackend = process.env.TRANSLATION_BACKEND || 'auto';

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

// A GPU API is "configured" when the deployment named one. Two independent
// signals say so, and either is enough: a remote GPU node host, or an explicit
// translation endpoint (a deployment may route through a proxy that sets only
// the endpoint). Both reach this container — `GPU_NODE_HOST` is passed to
// chatqna, retriever and dataprep, and a deployment that sets `gpu_node_host`
// also gets `VLLM_TRANSLATION_ENDPOINT` rendered by Ansible's `env.j2`.
// The endpoint half of the test is `GpuTranslateBackend.endpointExplicit`,
// which compares against the in-cluster default rather than testing presence:
// compose passes that same default through, so "is the var set?" would answer
// yes on every deployment and make the rule unsatisfiable.
const gpuNodeHost = process.env.GPU_NODE_HOST || '';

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

    logger.info('[TRANSLATION-SERVICE] Constructor called');
    logger.info(`[TRANSLATION-CONFIG] Backend: ${translationBackend}`);
    logger.info(`[TRANSLATION-CONFIG] Threads: ${intraOpNumThreads}, Batches: ${numParallelBatches}`);
    logger.info(`[TRANSLATION-CONFIG] Cache enabled: ${cacheEnabled}`);

    if (cacheEnabled) {
      // Initialize Redis Client — shared contract with the provisioning
      // invalidation clients (same Redis instance, same resilience options).
      // The factory resolves the endpoint, so the logged endpoint below is
      // read back from the client that actually dialled it.
      this.cacheClient = createRedisCacheClient();
      logger.info(
        `[TRANSLATION-CONFIG] Cache connecting to Redis at ${this.cacheClient.options.host}:${this.cacheClient.options.port}`
      );

      this.cacheClient.on('error', (err) => {
        logger.error(`[TRANSLATION-CACHE] Redis client error: ${err.message}`);
      });
      this.cacheClient.on('connect', () => {
        logger.info('[TRANSLATION-CACHE] Connected to Redis successfully.');
      });
    }
  }

  /**
   * @method selectBackend
   * @description Selects and initializes the appropriate translation backend based on configuration.
   * @returns {Promise<CpuTranslateBackend|GpuTranslateBackend>} The selected backend
   */
  async selectBackend() {
    // If backend already selected, return it
    if (this.backend) {
      return this.backend;
    }

    logger.info(`[TRANSLATION-SERVICE] Selecting backend: ${translationBackend}`);

    try {
      // Constructed up front: `endpointExplicit` is how a deployment says it
      // named a GPU API, and the instance is needed on every branch that
      // resolves to GPU anyway.
      const gpuBackend = new GpuTranslateBackend();
      const gpuApiConfigured = Boolean(gpuNodeHost) || gpuBackend.endpointExplicit;

      if (gpuApiConfigured) {
        // A configured GPU API is mandatory. No value of TRANSLATION_BACKEND
        // changes that — `cpu`, `gpu`, `auto` and unset all resolve here — so
        // the knob is not an input to this decision and none of its values
        // gets special treatment.
        //
        // A failure below propagates: the backend is not optional in
        // `index.js`, so the service refuses to start rather than translating
        // with a model the deployment did not ask for.
        await gpuBackend.init();
        this.backend = gpuBackend;
        this.backendType = 'gpu';
        logger.info(
          `[TRANSLATION-SERVICE] GPU API configured — GPU backend selected and initialized (TRANSLATION_BACKEND=${translationBackend})`
        );
        return this.backend;
      }

      // No GPU API configured: the CPU backend is a legitimate outcome here,
      // and TRANSLATION_BACKEND decides between the two.
      if (translationBackend === 'cpu') {
        const backend = new CpuTranslateBackend();
        await backend.init();
        this.backend = backend;
        this.backendType = 'cpu';
        logger.info('[TRANSLATION-SERVICE] CPU backend selected and initialized');
        return this.backend;
      }

      if (translationBackend === 'gpu') {
        await gpuBackend.init();
        this.backend = gpuBackend;
        this.backendType = 'gpu';
        logger.info('[TRANSLATION-SERVICE] GPU backend selected and initialized');
        return this.backend;
      }

      if (translationBackend === 'auto') {
        // One choice between the two available backends, settled once at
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

        const cpuBackend = new CpuTranslateBackend();
        await cpuBackend.init();
        this.backend = cpuBackend;
        this.backendType = 'cpu';
        logger.info('[TRANSLATION-SERVICE] Auto mode: CPU backend selected');
        return this.backend;
      }

      throw new Error(`Invalid TRANSLATION_BACKEND value: ${translationBackend}. Must be 'cpu', 'gpu', or 'auto'`);
    } catch (error) {
      logger.error(`[TRANSLATION-SERVICE] Backend selection failed: ${error.message}`);
      throw error;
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

      // Select and initialize backend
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
   * @returns {{translate: (markdownContent: string) => Promise<string>, backendType: string|null}} A
   *   translator bound to the resolved pair, carrying the selected backend's type.
   * @throws {UnsupportedLanguageError} When either language is unknown.
   */
  createMarkdownTranslator(sourceLang, targetLang) {
    const pair = this.resolveLanguagePair(sourceLang, targetLang);
    return {
      translate: (markdownContent) => this._translateMarkdownWithPair(markdownContent, pair),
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
   * @returns {Promise<string>} The translated markdown content as a string.
   */
  async _translateMarkdownWithPair(markdownContent, pair) {
    const { sourceLang: resolvedSourceLang, targetLang: resolvedTargetLang, sourceLangCode, targetLangCode } = pair;

    // --- REDIS CACHE LOGIC (GET) ---
    // Generate a unique <name> by hashing the markdown content.
    const docName = nodeCrypto.createHash('md5').update(markdownContent).digest('hex');
    // Cache key includes the model id so switching the translation model
    // invalidates the cache automatically (no stale translations on model change).
    const modelId = this.backend && this.backend.getBackendInfo ? this.backend.getBackendInfo().model : undefined;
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
        const edges = textNodes.map((node) => splitEdges(node.value));
        const texts = edges.map((e) => e.core);
        logger.info(`[TRANSLATION-SERVICE] Extracted ${texts.length} text nodes for translation`);

        if (texts.length === 0) {
          logger.warn('[TRANSLATION-SERVICE] No text nodes found to translate. Returning original content.');
          return markdownContent;
        }

        // --- Controlled Concurrency Logic ---
        const numBatches = numParallelBatches;
        const batchSize = Math.ceil(texts.length / numBatches);
        const batches = [];

        logger.info(
          `[TRANSLATION-SERVICE] Splitting ${texts.length} texts into ${numBatches} parallel batches of size ~${batchSize}`
        );

        for (let i = 0; i < texts.length; i += batchSize) {
          batches.push(texts.slice(i, i + batchSize));
        }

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

        // Flatten the array of arrays back into a single array
        const translatedTexts = translatedBatches.flat();

        const duration = Date.now() - startTime;
        logger.info(
          `[TRANSLATION-SERVICE] All ${batches.length} batches completed in ${duration}ms. Received ${translatedTexts.length} total translations.`
        );

        // Sanity check
        if (translatedTexts.length !== textNodes.length) {
          logger.error(
            `[TRANSLATION-SERVICE] Mismatch in text node count. Original: ${textNodes.length}, Translated: ${translatedTexts.length}. Aborting.`
          );
          throw new Error('Translation failed due to text count mismatch.');
        }

        // Replace each node's core with its translation and re-apply the
        // original structural edges (lead/trail) verbatim.
        logger.debug('[TRANSLATION-SERVICE] Replacing translated text in AST...');
        textNodes.forEach((node, index) => {
          const e = edges[index];
          node.value = e.lead + (translatedTexts[index] || '') + e.trail;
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
   * @description Get information about the current backend.
   * @returns {Object} Backend information.
   */
  getBackendInfo() {
    if (!this.backend) {
      return {
        type: 'none',
        initialized: false
      };
    }
    return this.backend.getBackendInfo();
  }
}

// Export singleton instance
module.exports = new TranslationService();
// Exposed for the tests that pin them — production code reads nothing here
// (same convention as the CPU backend's `_internals`).
module.exports._internals = { TRANSLATION_TIMEOUT_MS };
