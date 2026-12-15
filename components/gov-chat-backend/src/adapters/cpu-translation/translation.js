// #2593 — the preserve requirement does NOT ride this backend: NLLB is a
// seq2seq translation model with no instruction surface — it translates
// whatever it is handed and cannot be told to copy non-source passages
// through verbatim. On the CPU fallback, a foreign-language passage in a
// document may come back translated. Best-effort only (David, 2026-12-12);
// the GPU path is the production backend and carries the instruction.
const { logger, parsePositiveInt } = require('../../../shared-lib');
const { Worker } = require('worker_threads');
const path = require('path');
const { languageForLog } = require('../../domain/translation/language-log');
const { ownLanguageCode, hasOwnLanguage, supportedLanguages } = require('../../domain/translation/language-map-lookup');

// How long one translation may stay pending before it is refused (default
// 1 hour for large documents; TRANSLATION_TIMEOUT_MS shortens it for a
// deployment whose callers carry a tighter HTTP deadline — #2666). Only
// the PLAIN DECIMAL INTEGER spelling is honored: parseInt would read
// '5e9' as 5 — a 5 ms bound nobody asked for. Values below 1 fall back to
// the default; values above 2^31-1 saturate at Node's setTimeout ceiling
// (the largest delay it can arm). The timer rejects the PENDING
// translation — it never touches another one (#2610).
const rawTimeoutMs = process.env.TRANSLATION_TIMEOUT_MS;
const TRANSLATION_TIMEOUT_MS = parsePositiveInt(
  rawTimeoutMs !== undefined && /^\d+$/.test(rawTimeoutMs) ? rawTimeoutMs : undefined,
  3600000,
  { min: 1, max: 2147483647 }
);
// Say what the knob resolved to: a misconfigured value (garbage → default,
// above the ceiling → saturation) must not silently become a different
// bound than the operator set.
if (rawTimeoutMs !== undefined && rawTimeoutMs !== '') {
  if (String(TRANSLATION_TIMEOUT_MS) === rawTimeoutMs) {
    logger.info(`[CPU-BACKEND] TRANSLATION_TIMEOUT_MS=${TRANSLATION_TIMEOUT_MS}ms (knob applied)`);
  } else {
    logger.warn(
      `[CPU-BACKEND] TRANSLATION_TIMEOUT_MS=${rawTimeoutMs} is not honored as written — the bound is ${TRANSLATION_TIMEOUT_MS}ms (a plain integer in [1, 2147483647] is required)`
    );
  }
}

/**
 * CPU Translation Backend
 *
 * Uses worker threads to offload CPU-intensive translation to background threads.
 * This prevents blocking the Node.js event loop during translation.
 * Supports configurable models via .env (NLLB-200, etc.)
 * Default: facebook/nllb-200-distilled-600M
 */

class CpuTranslateBackend {
  constructor() {
    // Configuration from environment variables
    this.modelId = process.env.TRANSLATION_CPU_MODEL_ID || 'Xenova/nllb-200-distilled-600M';
    // A negative count is truthy: clamp so it cannot reach the worker.
    this.threads = Math.max(1, parseInt(process.env.TRANSLATION_THREADS, 10) || 4);
    this.batches = Math.max(1, parseInt(process.env.TRANSLATION_BATCHES, 10) || 5);

    // Runtime state
    this.worker = null;
    this.workerReady = false;
    this.messageQueue = new Map(); // For tracking in-flight translation requests
    this.messageId = 0;
    this.initialized = false;
    this.workerError = null;
    this.languageMap = null;

    logger.info(`[CPU-BACKEND] Initializing with model: ${this.modelId}`);
    logger.info(`[CPU-BACKEND] Threads: ${this.threads}, Batches: ${this.batches}`);
    logger.info(`[CPU-BACKEND] Using worker thread for non-blocking translation`);

    // Load language map
    this.loadLanguageMap(this.modelId);

    // Spawn worker thread
    this.spawnWorker();
  }

  /**
   * Spawn worker thread for translation
   */
  spawnWorker() {
    try {
      const workerPath = path.join(__dirname, 'cpu-translation-worker.js');

      this.worker = new Worker(workerPath, {
        workerData: {
          modelId: this.modelId,
          threads: this.threads
        }
      });

      // Handle worker messages
      this.worker.on('message', (message) => {
        this.handleWorkerMessage(message);
      });

      // Handle worker errors
      this.worker.on('error', (error) => {
        logger.error(`[CPU-BACKEND] Worker error: ${error.message}`);
        this.workerReady = false;
        if (!this.workerError) {
          this.workerError = error;
        }
      });

      // Handle worker exit
      this.worker.on('exit', (code) => {
        if (code !== 0) {
          logger.error(`[CPU-BACKEND] Worker stopped with exit code ${code}`);
        }
        this.workerReady = false;
        this.worker = null;
      });

      logger.info('[CPU-BACKEND] Worker thread spawned');

      // Send init message to worker to start model loading
      this.worker.postMessage({ type: 'init' });
      logger.info('[CPU-BACKEND] Sent init message to worker');
    } catch (error) {
      logger.error(`[CPU-BACKEND] Failed to spawn worker: ${error.message}`);
      throw error;
    }
  }

  /**
   * Handle messages from worker thread
   */
  handleWorkerMessage(message) {
    const { type, success, data, error } = message;

    if (type === 'init') {
      if (success) {
        this.workerReady = true;
        logger.info('[CPU-BACKEND] Worker initialized and ready');
      } else {
        logger.error(`[CPU-BACKEND] Worker initialization failed: ${error}`);
        this.workerReady = false;
      }
      return;
    }

    if (type === 'translate') {
      // Resolve the pending promise for this translation
      // Use the messageId from the response (echoed back by worker)
      const responseMessageId = data?.messageId;
      if (responseMessageId && this.messageQueue.has(responseMessageId)) {
        const { resolve, reject } = this.messageQueue.get(responseMessageId);
        this.messageQueue.delete(responseMessageId);

        if (success) {
          resolve(data.translations);
        } else {
          reject(new Error(error || 'Translation failed'));
        }
      } else {
        logger.error(
          `[CPU-BACKEND] Received translation response for unknown or stale messageId: ${responseMessageId}. Queue has: ${Array.from(this.messageQueue.keys()).join(', ')}`
        );
      }
      return;
    }

    if (type === 'error') {
      // The worker thread's uncaughtException/unhandledRejection handlers
      // forward fatal worker errors here. Record the error so init() fails
      // fast instead of polling until the init timeout, and reject any
      // in-flight translations — the worker is in a broken state.
      logger.error(`[CPU-BACKEND] Worker reported a fatal error: ${error}`);
      this.workerError = new Error(error || 'Worker thread reported a fatal error');
      this.workerReady = false;

      for (const [pendingId, pending] of this.messageQueue) {
        pending.reject(this.workerError);
        this.messageQueue.delete(pendingId);
      }
      return;
    }

    logger.warn(`[CPU-BACKEND] Unknown message type from worker: ${type}`);
  }

  /**
   * Load language map based on model ID
   * @param {string} modelId - Model identifier
   */
  loadLanguageMap(modelId) {
    try {
      // Static literal specs (the import-boundary gate sees them), loaded
      // lazily: only the selected model's map is required. Both model ids map
      // to the NLLB-200 map today.
      const modelToMap = {
        'Xenova/nllb-200-distilled-600M': () => require('../../domain/translation/language-maps/nllb-200-map.js'),
        'facebook/nllb-200-distilled-600M': () => require('../../domain/translation/language-maps/nllb-200-map.js')
      };

      this.languageMap = modelToMap[modelId] ? modelToMap[modelId]() : undefined;
      if (!this.languageMap) {
        logger.warn(`[CPU-BACKEND] No language map found for model: ${modelId}, using default NLLB-200 map`);
        this.languageMap = require('../../domain/translation/language-maps/nllb-200-map.js');
      } else {
        logger.info(`[CPU-BACKEND] Loaded language map: ${this.languageMap.modelName}`);
      }
    } catch (error) {
      logger.error(`[CPU-BACKEND] Failed to load language map: ${error.message}`);
      throw new Error(`Failed to load language map for model ${modelId}`, { cause: error });
    }
  }

  /**
   * Initialize backend (initialize worker thread)
   */
  async init(timeout = 1200000) {
    if (this.initialized) {
      logger.debug('[CPU-BACKEND] Already initialized, skipping');
      return;
    }

    try {
      logger.info('[CPU-BACKEND] Starting initialization: Loading model in worker thread...');

      // Wait for worker to be ready (with timeout)
      // timeout: default 20 minutes for model loading (can be slow on first run)
      const startTime = Date.now();
      let lastLogTime = startTime;

      while (!this.workerReady) {
        if (this.workerError) {
          throw this.workerError;
        }
        if (Date.now() - startTime > timeout) {
          throw new Error('[CPU-BACKEND] Worker initialization timeout');
        }

        // Log progress every 30 seconds
        if (Date.now() - lastLogTime > 30000) {
          const elapsed = Math.floor((Date.now() - startTime) / 1000);
          logger.info(`[CPU-BACKEND] Still waiting for worker to initialize... (${elapsed}s elapsed)`);
          lastLogTime = Date.now();
        }

        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      this.initialized = true;
      logger.info('[CPU-BACKEND] Initialized successfully. Worker is ready.');
    } catch (error) {
      logger.error(`[CPU-BACKEND] Initialization failed: ${error.message}`, { stack: error.stack });
      throw error;
    }
  }

  /**
   * Get model-specific language code
   * @param {string} isoCode - ISO 639-1 language code
   * @returns {string} Model-specific language code
   */
  getLanguageCode(isoCode) {
    if (!this.languageMap) {
      throw new Error('[CPU-BACKEND] Language map not loaded');
    }

    const code = ownLanguageCode(this.languageMap, isoCode);
    if (!code) {
      if (hasOwnLanguage(this.languageMap, isoCode)) {
        // The map carries the language and maps it to an empty code: the
        // shipped map is broken. That is our defect, not the caller's
        // request, and the caller must not be answered as if their language
        // were unknown.
        throw new Error(
          `[CPU-BACKEND] The shipped language map maps "${isoCode}" to an empty code (server-side defect, not a bad request)`
        );
      }
      logger.warn(`[CPU-BACKEND] No language code mapping for: ${languageForLog(isoCode)}`);
      return null;
    }
    return code;
  }

  /**
   * Get all supported languages
   * @returns {Object} A copy of the language map
   */
  getSupportedLanguages() {
    return supportedLanguages(this.languageMap);
  }

  /**
   * Translate using CPU model (via worker thread)
   * @param {string[]} texts - Texts to translate
   * @param {string} sourceCode - Source language code (model-specific)
   * @param {string} targetCode - Target language code (model-specific)
   * @returns {Promise<string[]>} Translated texts
   */
  async translate(texts, sourceCode, targetCode) {
    if (!this.initialized || !this.workerReady) {
      logger.error('[CPU-BACKEND] Not initialized. Cannot perform translation.');
      throw new Error('[CPU-BACKEND] Backend is not ready.');
    }

    if (!texts || texts.length === 0) {
      logger.warn('[CPU-BACKEND] translate called with empty array.');
      return [];
    }

    logger.info(`[CPU-BACKEND] Translating ${texts.length} texts from ${sourceCode} to ${targetCode}`);

    try {
      const startTime = Date.now();

      // Generate unique message ID — CAPTURED: the timeout below fires an
      // hour later, by which time `this.messageId` names a LATER request
      // (#2610).
      const messageId = ++this.messageId;

      // Set timeout for this translation (TRANSLATION_TIMEOUT_MS, default
      // 1 hour for large documents).
      // The timeout REJECTS the pending translation: dropping the queue
      // entry alone left the promise pending forever, so a caller waited on
      // a translation that could never arrive — and a LATER translation's
      // entry was the one the stale timer removed (#2610).
      const timeout = setTimeout(() => {
        // The entry may be gone — the worker answered before the timer fired
        // (the promise settled, and its `finally` cleared the timer): there
        // is nothing to refuse then.
        const pending = this.messageQueue.get(messageId);
        this.messageQueue.delete(messageId);
        pending?.reject(new Error(`[CPU-BACKEND] Translation timed out after ${TRANSLATION_TIMEOUT_MS}ms`));
      }, TRANSLATION_TIMEOUT_MS);

      // Create a promise for this translation request
      const translationPromise = new Promise((resolve, reject) => {
        // Store the promise callbacks
        this.messageQueue.set(messageId, { resolve, reject });

        // Send translation request to worker (include messageId for response matching)
        try {
          this.worker.postMessage({
            type: 'translate',
            data: {
              messageId,
              texts,
              sourceCode,
              targetCode
            }
          });
        } catch (err) {
          // The hand-off CAN throw: a payload the structured clone refuses
          // is the one synchronous throw this call makes — a worker that
          // died discards the message silently instead (the undrained
          // callers that leaves are #2739). When it throws, the promise
          // rejects and the `finally` clears the timer — the one path that
          // would otherwise have purged this entry — so the failed hand-off
          // deletes the entry it captured (#2696), the same discipline the
          // timeout has (it deletes the entry it refuses).
          this.messageQueue.delete(messageId);
          throw err;
        }
      });

      // Wait for worker to complete translation (main thread is free!)
      const translatedTexts = await translationPromise.finally(() => clearTimeout(timeout));

      const duration = Date.now() - startTime;
      logger.info(`[CPU-BACKEND] Translation completed in ${duration}ms`);

      logger.debug(`[CPU-BACKEND] Extracted ${translatedTexts.length} translated texts`);

      return translatedTexts;
    } catch (error) {
      logger.error(`[CPU-BACKEND] Translation failed: ${error.message}`, {
        stack: error.stack,
        sourceCode: sourceCode,
        targetCode: targetCode
      });
      throw new Error('[CPU-BACKEND] Failed to perform translation.', { cause: error });
    }
  }

  /**
   * Get backend information
   * @returns {Object} Backend info
   */
  getBackendInfo() {
    return {
      type: 'cpu',
      model: this.modelId,
      modelId: this.languageMap?.modelName || this.modelId,
      codeFormat: this.languageMap?.codeFormat || 'unknown',
      threads: this.threads,
      batches: this.batches,
      initialized: this.initialized,
      workerReady: this.workerReady,
      usingWorkerThreads: true
    };
  }

  /**
   * Terminate worker thread (cleanup)
   */
  async terminate(forceTimeout = 5000) {
    if (this.worker) {
      logger.info('[CPU-BACKEND] Terminating worker thread...');
      this.worker.postMessage({ type: 'terminate' });

      // Wait for worker to exit gracefully
      await new Promise((resolve) => {
        const timeout = setTimeout(() => {
          if (this.worker) this.worker.terminate();
          resolve();
        }, forceTimeout);

        this.worker.once('exit', () => {
          clearTimeout(timeout);
          resolve();
        });
      });

      this.worker = null;
      this.workerReady = false;
      logger.info('[CPU-BACKEND] Worker terminated');
    }
  }
}

module.exports = CpuTranslateBackend;
// Exposed for the tests that pin them — production code reads nothing here.
module.exports._internals = { TRANSLATION_TIMEOUT_MS };
