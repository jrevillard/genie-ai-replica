'use strict';

const fs = require('fs');
const path = require('path');

require('../setup-env');

jest.mock('dotenv', () => ({ config: jest.fn() }));

jest.mock(
  '../../shared-lib',
  () => ({
    // parsePositiveInt comes from the shared mock (the real pure function):
    // the backend destructures it from the barrel for its env knobs. The
    // #2666 knob's parse is a deep real import — no mock entry needed.
    ...require('../mocks/shared-lib'),
    logger: {
      info: jest.fn(),
      error: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn()
    },
    dbService: { getConnection: jest.fn() }
  }),
  { virtual: true }
);

jest.mock('worker_threads', () => {
  // One FRESH object per construction: the backend's death handlers
  // compare the spawned worker against `this.worker` by identity, so a
  // re-spawned worker must be a distinct object for that guard (and its
  // stale handlers) to be testable.
  let current = null;
  const makeWorker = () => {
    let exitResolve = null;
    return {
      on: jest.fn(),
      postMessage: jest.fn(),
      // Worker#terminate returns a promise: the backend chains a catch on it.
      terminate: jest.fn(() => Promise.resolve()),
      once: jest.fn((event, cb) => {
        if (event === 'exit') {
          exitResolve = cb;
        }
      }),
      _fireExit: (code) => {
        if (exitResolve) {
          exitResolve(code);
          exitResolve = null;
        }
      }
    };
  };
  return {
    Worker: jest.fn(() => (current = makeWorker())),
    __currentWorker: () => current
  };
});

const CpuTranslateBackend = require('../../src/adapters/cpu-translation/translation');
const { TRANSLATION_TIMEOUT_MS } = CpuTranslateBackend._internals;

describe('CpuTranslateBackend', () => {
  let backend;
  let mockWorker;
  const { Worker, __currentWorker } = require('worker_threads');

  // The LIVE worker's LAST registered handler: a respawn creates a new
  // worker with its own handlers, so the first worker's handler is stale
  // once the worker was re-spawned. ONE accessor for every suite here —
  // the death suites and the init-failure suite alike.
  const lastHandler = (event) =>
    __currentWorker()
      .on.mock.calls.filter((call) => call[0] === event)
      .pop()[1];

  beforeEach(() => {
    jest.clearAllMocks();
    backend = new CpuTranslateBackend();
    // The backend's own worker: the object its handlers are registered on.
    mockWorker = __currentWorker();
  });

  afterEach(async () => {
    if (backend) {
      const terminatePromise = backend.terminate();
      // Fire exit handler so terminate() resolves without 5s timeout
      if (backend.worker) backend.worker._fireExit(0);
      await terminatePromise;
    }
  });

  describe('constructor', () => {
    it('should initialize with default config when env vars not set', () => {
      const testBackend = new CpuTranslateBackend();
      expect(testBackend.modelId).toBe('Xenova/nllb-200-distilled-600M');
      expect(testBackend.threads).toBe(4);
      expect(testBackend.batches).toBe(5);
      expect(testBackend.worker).toBeDefined();
      expect(testBackend.workerReady).toBe(false);
      expect(testBackend.messageQueue).toBeInstanceOf(Map);
      expect(testBackend.messageId).toBe(0);
      expect(testBackend.initialized).toBe(false);
    });

    it('should initialize with custom config from env vars', () => {
      process.env.TRANSLATION_CPU_MODEL_ID = 'custom/model';
      process.env.TRANSLATION_THREADS = '8';
      process.env.TRANSLATION_BATCHES = '10';

      const customBackend = new CpuTranslateBackend();
      expect(customBackend.modelId).toBe('custom/model');
      expect(customBackend.threads).toBe(8);
      expect(customBackend.batches).toBe(10);

      delete process.env.TRANSLATION_CPU_MODEL_ID;
      delete process.env.TRANSLATION_THREADS;
      delete process.env.TRANSLATION_BATCHES;
    });

    it('should spawn worker and send init message', () => {
      // The worker must exist beside its adapter: a moved adapter with a
      // stale worker path only fails asynchronously in production.
      const workerPath = path.join(
        path.dirname(require.resolve('../../src/adapters/cpu-translation/translation')),
        'cpu-translation-worker.js'
      );
      expect(fs.existsSync(workerPath)).toBe(true);
      // What the adapter actually hands the Worker, not just a name match.
      expect(Worker).toHaveBeenCalledWith(workerPath, expect.anything());
      expect(Worker).toHaveBeenCalledWith(
        expect.stringContaining('cpu-translation-worker.js'),
        expect.objectContaining({
          workerData: expect.objectContaining({
            modelId: expect.any(String),
            threads: expect.any(Number)
          })
        })
      );
      expect(mockWorker.postMessage).toHaveBeenCalledWith({ type: 'init' });
    });
  });

  describe('spawnWorker', () => {
    it('should set up worker event handlers', () => {
      expect(mockWorker.on).toHaveBeenCalledWith('message', expect.any(Function));
      expect(mockWorker.on).toHaveBeenCalledWith('error', expect.any(Function));
      expect(mockWorker.on).toHaveBeenCalledWith('exit', expect.any(Function));
    });

    it('should handle worker error events', () => {
      const errorHandler = mockWorker.on.mock.calls.find((call) => call[0] === 'error')[1];
      const error = new Error('Worker failed');
      errorHandler(error);

      expect(backend.workerReady).toBe(false);
    });

    it('should record thread-level worker errors for fail-fast init', () => {
      const errorHandler = mockWorker.on.mock.calls.find((call) => call[0] === 'error')[1];
      errorHandler(new Error('thread-level failure'));

      expect(backend.workerReady).toBe(false);
      expect(backend.workerError).toBeInstanceOf(Error);
      expect(backend.workerError.message).toBe('thread-level failure');
    });

    it('should handle worker exit with non-zero code', () => {
      const exitHandler = mockWorker.on.mock.calls.find((call) => call[0] === 'exit')[1];
      exitHandler(1);

      expect(backend.worker).toBe(null);
      expect(backend.workerReady).toBe(false);
    });

    it('should handle worker exit with zero code', () => {
      const exitHandler = mockWorker.on.mock.calls.find((call) => call[0] === 'exit')[1];
      exitHandler(0);

      expect(backend.worker).toBe(null);
      expect(backend.workerReady).toBe(false);
    });
  });

  describe("the worker's death (#2739)", () => {
    beforeEach(() => {
      // Every test here starts from a served backend; the model-load test
      // unsets the pair itself.
      backend.initialized = true;
      backend.workerReady = true;
    });

    // The live worker's answer to the pending translation: one home for
    // the shape, so a change to it is one edit, not four.
    const settleLiveTranslation = () =>
      lastHandler('message')({
        type: 'translate',
        success: true,
        data: { messageId: backend.messageId, translations: ['Bonjour'] }
      });

    it('a hard worker death rejects in-flight translations with the real cause', async () => {
      const settled = backend.translate(['Hello'], 'en', 'fr').catch((error) => error);

      // A hard death (OOM kill, native crash) sends no error message.
      lastHandler('exit')(1);

      const error = await settled;
      expect(error.message).toBe('[CPU-BACKEND] Failed to perform translation.');
      // The diagnosis the caller never sees: the death, not a timeout.
      expect(error.cause.message).toMatch(/worker exited/i);
      expect(backend.messageQueue.size).toBe(0);
    });

    it('a hard worker death respawns and re-sends the init handshake', () => {
      const spawnsBefore = Worker.mock.calls.length;

      lastHandler('exit')(1);

      expect(Worker.mock.calls.length).toBe(spawnsBefore + 1);
      expect(backend.worker).not.toBeNull();
      // The fresh worker gets the init handshake, so it reloads and can serve.
      expect(backend.worker.postMessage).toHaveBeenLastCalledWith({ type: 'init' });
    });

    it('a worker that keeps dying is respawned exactly MAX_RESPAWN_ATTEMPTS times', () => {
      const spawnsBefore = Worker.mock.calls.length;

      // Enough deaths to exhaust the bounded attempts (a crashed worker
      // that dies again during every reload must not loop model loads).
      for (let i = 0; i < 10; i++) lastHandler('exit')(1);

      // The EXACT bound: a drift of the constant must fail this test.
      expect(Worker.mock.calls.length).toBe(spawnsBefore + 3);
      expect(backend.worker).toBeNull();
    });

    it('an init success between deaths does not reset the respawn bound', () => {
      const spawnsBefore = Worker.mock.calls.length;

      // The inference-OOM loop: every reload loads cleanly (init success)
      // and dies again at the first request. An init success must not
      // restart the count — only a completed translation does. The init
      // success is delivered through the LIVE worker's handler: a stale
      // one is ignored by identity (so it could never reset the bound).
      for (let i = 0; i < 4; i++) {
        lastHandler('exit')(1);
        lastHandler('message')({ type: 'init', success: true });
      }

      expect(Worker.mock.calls.length).toBe(spawnsBefore + 3);
    });

    it('a completed translation resets the respawn bound', async () => {
      const spawnsBefore = Worker.mock.calls.length;

      // One death, then a worker that loads, serves one translation, and
      // dies again: the served translation proves the worker was healthy,
      // so the count restarts and three more deaths are absorbable. Each
      // message goes through the LIVE worker's handler.
      lastHandler('exit')(1);
      lastHandler('message')({ type: 'init', success: true });
      const settled = backend.translate(['Hello'], 'en', 'fr').then(() => 'done');
      settleLiveTranslation();
      await settled;

      for (let i = 0; i < 3; i++) lastHandler('exit')(1);

      expect(Worker.mock.calls.length).toBe(spawnsBefore + 4);
    });

    it('a stale death handler from a replaced worker does not drain or respawn', async () => {
      const spawnsBefore = Worker.mock.calls.length;

      // Capture the dying worker's handler, let the death be handled (the
      // worker is replaced), then hand the LIVE worker a translation and
      // fire the stale handler late: it must not drain the live queue or
      // spend a respawn on it.
      const staleExit = lastHandler('exit');
      staleExit(1);
      // The fresh worker finished loading: the backend serves again.
      backend.workerReady = true;
      const liveTranslation = backend.translate(['Hello'], 'en', 'fr').catch((error) => error);
      staleExit(1);

      expect(Worker.mock.calls.length).toBe(spawnsBefore + 1);
      expect(backend.messageQueue.size).toBe(1);

      // Cleanup: settle the pending translation the live worker holds.
      settleLiveTranslation();
      await liveTranslation;
    });

    it('a death during model load fails init fast with the real cause', async () => {
      backend.initialized = false;
      backend.workerReady = false;
      const settled = backend.init(60000).catch((error) => error);

      lastHandler('exit')(1);

      const error = await settled;
      expect(error.message).toMatch(/worker exited/i);
    });

    it('a fresh worker clearing init erases the stale death from workerError', () => {
      // The death is recorded first: a thread-level error latches it.
      lastHandler('error')(new Error('thread-level failure'));
      expect(backend.workerError).toBeInstanceOf(Error);

      // The replacement worker loads: the stale death is no longer the
      // backend's current state.
      lastHandler('message')({ type: 'init', success: true });

      expect(backend.workerError).toBeNull();
    });

    it('a shutdown drains the in-flight translations and ignores the late exit', async () => {
      const settled = backend.translate(['Hello'], 'en', 'fr').catch((error) => error);

      // terminate() resolves and nulls the worker; the worker's own exit
      // handler then fires late. With nothing left to serve the queue, the
      // pending translation must reject at terminate() with the shutdown
      // cause, not wait for the one-hour timeout that would mislabel it
      // (#2739) - and the late exit must not touch the queue again.
      const terminatePromise = backend.terminate();
      mockWorker._fireExit(0);
      await terminatePromise;
      expect(backend.worker).toBeNull();

      // A regression that stops terminate() from settling the queue leaves
      // this pending until the one-hour timeout: the test then times out.
      const error = await settled;
      expect(error.cause.message).toMatch(/terminated during shutdown/i);
      expect(backend.messageQueue.size).toBe(0);

      // An entry queued after the shutdown: the late exit must leave it
      // alone (it would reject it with the exit cause if it still drained).
      const reject = jest.fn();
      backend.messageQueue.set(99, { resolve: jest.fn(), reject });
      lastHandler('exit')(0);
      expect(reject).not.toHaveBeenCalled();
      expect(backend.messageQueue.has(99)).toBe(true);
      backend.messageQueue.clear();
    });

    it('the exit that resolves a graceful shutdown does not drain the queue itself', async () => {
      // The production race: the spawn-time exit handler is registered
      // BEFORE terminate()'s once-waiter, so on a graceful exit it fires
      // first, while the worker still holds its slot. It must defer to
      // terminate()'s own drain — the rejections carry the shutdown cause,
      // not the plain-exit cause (a fix that drains here fails this test:
      // the wording below comes from terminate(), not the exit handler).
      const settled = backend.translate(['Hello'], 'en', 'fr').catch((error) => error);

      const terminatePromise = backend.terminate();
      lastHandler('exit')(0);
      mockWorker._fireExit(0);
      await terminatePromise;

      const error = await settled;
      expect(error.cause.message).toMatch(/terminated during shutdown/i);
      expect(backend.messageQueue.size).toBe(0);
    });

    it('a stale message handler from a replaced worker cannot resolve the live queue', async () => {
      const staleMessage = lastHandler('message');
      lastHandler('exit')(1); // the first worker dies: the backend re-spawns
      backend.workerReady = true;
      const liveTranslation = backend.translate(['Hello'], 'en', 'fr').catch((error) => error);

      // The dead worker's late answer, carrying the live translation's id:
      // it must neither resolve the live caller with dead text nor reset
      // the crash-loop bound.
      backend.respawnAttempts = 1;
      staleMessage({
        type: 'translate',
        success: true,
        data: { messageId: backend.messageId, translations: ['dead text'] }
      });

      expect(backend.messageQueue.size).toBe(1);
      expect(backend.respawnAttempts).toBe(1);

      // Cleanup: the live worker answers.
      settleLiveTranslation();
      await expect(liveTranslation).resolves.toEqual(['Bonjour']);
    });

    it('a stale error handler from a replaced worker does not drain the live queue', async () => {
      const staleError = lastHandler('error');
      lastHandler('exit')(1); // the first worker dies: the backend re-spawns
      backend.workerReady = true;
      const liveTranslation = backend.translate(['Hello'], 'en', 'fr').catch((error) => error);

      staleError(new Error('late thread-level failure'));

      expect(backend.messageQueue.size).toBe(1);
      expect(backend.workerError).toBeNull();

      // Cleanup: settle the pending translation the live worker holds.
      settleLiveTranslation();
      await liveTranslation;
    });

    it('a stale exit during shutdown does not null the live worker', () => {
      const staleExit = lastHandler('exit');
      staleExit(1); // the first worker dies: the backend re-spawns
      const liveWorker = backend.worker;
      expect(liveWorker).not.toBeNull();

      // A shutdown in progress, and the replaced worker's exit arrives
      // late: the drain still runs, but the LIVE worker must survive it —
      // nulling it leaves translate() posting to null (the mutation the
      // unconditional `this.worker = null` was, #2739 fix-review 3).
      backend.shuttingDown = true;
      staleExit(1);

      expect(backend.worker).toBe(liveWorker);
    });

    it('a failed re-spawn leaves the backend un-spawned and logs it', () => {
      const { logger } = require('../../shared-lib');
      Worker.mockImplementationOnce(() => {
        throw new Error('thread limit reached');
      });

      lastHandler('exit')(1);

      expect(backend.worker).toBeNull();
      expect(backend.workerReady).toBe(false);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Re-spawn failed: thread limit reached'));
    });

    it('terminate never respawns', async () => {
      const spawnsBefore = Worker.mock.calls.length;
      // The bound is fresh: the one exit below must be absorbed by the
      // shutdown flag, not by an exhausted counter left by another test.
      backend.respawnAttempts = 0;

      const terminatePromise = backend.terminate();
      expect(backend.shuttingDown).toBe(true);
      // The real exit event reaches the 'on' handler AND terminate's 'once'
      // waiter: a shutdown must not re-spawn what it is shutting down.
      lastHandler('exit')(0);
      mockWorker._fireExit(0);
      await terminatePromise;

      expect(Worker.mock.calls.length).toBe(spawnsBefore);
      expect(backend.worker).toBeNull();
    });
  });

  describe('handleWorkerMessage', () => {
    let messageHandler;

    beforeEach(() => {
      messageHandler = mockWorker.on.mock.calls.find((call) => call[0] === 'message')[1];
    });

    it('should handle init success message', () => {
      messageHandler({ type: 'init', success: true });
      expect(backend.workerReady).toBe(true);
    });

    it('should handle init failure message carrying its cause in data', () => {
      messageHandler({ type: 'init', success: false, data: { success: false, error: 'Load failed' } });
      expect(backend.workerReady).toBe(false);
      expect(backend.workerError.message).toBe('[CPU-BACKEND] Worker initialization failed: Load failed');
    });

    it('should handle init failure message carrying a top-level error', () => {
      messageHandler({ type: 'init', success: false, error: 'Load failed' });
      expect(backend.workerReady).toBe(false);
      expect(backend.workerError.message).toBe('[CPU-BACKEND] Worker initialization failed: Load failed');
    });

    it('should prefer the init failure cause from data when both error fields are present', () => {
      messageHandler({
        type: 'init',
        success: false,
        error: 'Top-level failure',
        data: { success: false, error: 'Data failure' }
      });
      expect(backend.workerError.message).toBe('[CPU-BACKEND] Worker initialization failed: Data failure');
    });

    it('should use an explicit fallback when an init failure carries no cause', () => {
      messageHandler({ type: 'init', success: false, data: { success: false } });
      expect(backend.workerError.message).toBe('[CPU-BACKEND] Worker initialization failed: unknown error');
    });

    it('should handle fatal worker error message and reject pending translations', () => {
      const reject = jest.fn();
      backend.messageQueue.set(7, { resolve: jest.fn(), reject });

      messageHandler({ type: 'error', success: false, error: 'EACCES: cache dir not writable' });

      expect(backend.workerReady).toBe(false);
      expect(backend.workerError).toBeInstanceOf(Error);
      expect(backend.workerError.message).toBe('EACCES: cache dir not writable');
      expect(reject).toHaveBeenCalledWith(expect.any(Error));
      expect(backend.messageQueue.has(7)).toBe(false);
    });

    it('should resolve pending promise on translate success', async () => {
      backend.messageQueue.set(1, {
        resolve: jest.fn(),
        reject: jest.fn()
      });

      messageHandler({
        type: 'translate',
        success: true,
        data: { messageId: 1, translations: ['translated text'] }
      });

      expect(backend.messageQueue.has(1)).toBe(false);
    });

    it('should reject pending promise with the translate failure cause from data', () => {
      const reject = jest.fn();
      backend.messageQueue.set(2, {
        resolve: jest.fn(),
        reject
      });

      messageHandler({
        type: 'translate',
        success: false,
        data: { messageId: 2, success: false, error: 'Translation runtime failed' }
      });

      expect(backend.messageQueue.has(2)).toBe(false);
      expect(reject).toHaveBeenCalledWith(expect.any(Error));
      expect(reject.mock.calls[0][0].message).toBe('Translation runtime failed');
    });

    it('should reject pending promise with a top-level translate failure error', () => {
      const reject = jest.fn();
      backend.messageQueue.set(2, {
        resolve: jest.fn(),
        reject
      });

      messageHandler({
        type: 'translate',
        success: false,
        error: 'Top-level translation failure',
        data: { messageId: 2 }
      });

      expect(backend.messageQueue.has(2)).toBe(false);
      expect(reject).toHaveBeenCalledWith(expect.any(Error));
      expect(reject.mock.calls[0][0].message).toBe('Top-level translation failure');
    });

    it('should prefer the translate failure cause from data when both error fields are present', () => {
      const reject = jest.fn();
      backend.messageQueue.set(2, { resolve: jest.fn(), reject });

      messageHandler({
        type: 'translate',
        success: false,
        error: 'Top-level failure',
        data: { messageId: 2, success: false, error: 'Data failure' }
      });

      expect(reject.mock.calls[0][0].message).toBe('Data failure');
    });

    it('should use the generic translate failure when the worker sends no cause', () => {
      const reject = jest.fn();
      backend.messageQueue.set(2, { resolve: jest.fn(), reject });

      messageHandler({ type: 'translate', success: false, data: { messageId: 2 } });

      expect(reject.mock.calls[0][0].message).toBe('Translation failed');
    });

    it('should log warning for unknown message type', () => {
      messageHandler({ type: 'unknown', success: true });
      expect(backend.messageQueue.has(2)).toBe(false);
    });

    it('should handle stale message IDs', () => {
      messageHandler({
        type: 'translate',
        success: true,
        data: { messageId: 999, translations: [] }
      });
      expect(backend.messageQueue.has(999)).toBe(false);
    });
  });

  describe('loadLanguageMap', () => {
    it('should load default NLLB-200 map for unknown model', () => {
      process.env.TRANSLATION_CPU_MODEL_ID = 'unknown/model';
      const testBackend = new CpuTranslateBackend();
      expect(testBackend.languageMap).toBeDefined();
      delete process.env.TRANSLATION_CPU_MODEL_ID;
    });
  });

  describe('getLanguageCode', () => {
    it('should throw when language map not loaded', () => {
      backend.languageMap = null;
      expect(() => backend.getLanguageCode('en')).toThrow('[CPU-BACKEND] Language map not loaded');
    });

    it('should return null for unsupported language code', () => {
      const result = backend.getLanguageCode('xyz');
      expect(result).toBeNull();
    });

    it('reports a language mapped to an empty code as a defect in the map', () => {
      // The map carries the language and maps it to nothing: the shipped map
      // is broken, and the caller must not be answered as if their language
      // were unknown.
      const saved = backend.languageMap.languageMap.fr;
      backend.languageMap.languageMap.fr = '';
      try {
        expect(() => backend.getLanguageCode('fr')).toThrow(/server-side defect/i);
      } finally {
        backend.languageMap.languageMap.fr = saved;
      }
    });
  });

  describe('getSupportedLanguages', () => {
    it('should return empty object when language map not loaded', () => {
      backend.languageMap = null;
      expect(backend.getSupportedLanguages()).toEqual({});
    });
  });

  describe('translate', () => {
    let messageHandler;

    beforeEach(() => {
      messageHandler = mockWorker.on.mock.calls.find((call) => call[0] === 'message')[1];
      backend.initialized = true;
      backend.workerReady = true;
    });

    it('should throw when not initialized', async () => {
      backend.initialized = false;
      await expect(backend.translate(['text'], 'en', 'fr')).rejects.toThrow('[CPU-BACKEND] Backend is not ready.');
    });

    it('should throw when worker not ready', async () => {
      backend.workerReady = false;
      await expect(backend.translate(['text'], 'en', 'fr')).rejects.toThrow('[CPU-BACKEND] Backend is not ready.');
    });

    it('should return empty array for empty input', async () => {
      const result = await backend.translate([], 'en', 'fr');
      expect(result).toEqual([]);
    });

    it('should return empty array for null input', async () => {
      const result = await backend.translate(null, 'en', 'fr');
      expect(result).toEqual([]);
    });

    it('should successfully translate texts', async () => {
      const translatePromise = backend.translate(['Hello'], 'en', 'fr');

      setTimeout(() => {
        messageHandler({
          type: 'translate',
          success: true,
          data: { messageId: 1, translations: ['Bonjour'] }
        });
      }, 10);

      const result = await translatePromise;
      expect(result).toEqual(['Bonjour']);
    });

    it('should reject on translation failure', async () => {
      const translatePromise = backend.translate(['Hello'], 'en', 'fr');

      setTimeout(() => {
        messageHandler({
          type: 'translate',
          success: false,
          error: 'Translation error',
          data: { messageId: 1 }
        });
      }, 10);

      // Error is re-wrapped by translate() catch block
      await expect(translatePromise).rejects.toThrow('[CPU-BACKEND] Failed to perform translation.');
    });

    it('a failed hand-off leaves no queue entry behind (#2696)', async () => {
      // The mechanism (why the hand-off can throw, and why the timer cannot
      // purge the entry afterwards) is documented at the catch site in
      // cpu-translate-backend.js. This test pins the CONTRACT: the mock
      // simulates the throw itself — whatever its cause, the hand-off owns
      // the entry it captured, and a failed hand-off must leave the queue
      // empty.
      mockWorker.postMessage.mockImplementationOnce(() => {
        throw new TypeError('object could not be cloned');
      });

      await expect(backend.translate(['Hello'], 'en', 'fr')).rejects.toThrow(
        '[CPU-BACKEND] Failed to perform translation.'
      );
      expect(backend.messageQueue.size).toBe(0);
    });

    it('should increment messageId for each translation', async () => {
      const promise1 = backend.translate(['text1'], 'en', 'fr');
      setTimeout(() => {
        messageHandler({
          type: 'translate',
          success: true,
          data: { messageId: 1, translations: ['translated1'] }
        });
      }, 10);

      await promise1;
      expect(backend.messageId).toBe(1);

      const promise2 = backend.translate(['text2'], 'en', 'fr');
      setTimeout(() => {
        messageHandler({
          type: 'translate',
          success: true,
          data: { messageId: 2, translations: ['translated2'] }
        });
      }, 10);

      await promise2;
      expect(backend.messageId).toBe(2);
    });

    describe('the translation timeout', () => {
      // The fake clock is installed for the WHOLE block, and restored by
      // afterEach: a test that fails on a timeout must not leave the fake
      // timers behind for the rest of the file.
      beforeEach(() => {
        jest.useFakeTimers();
      });

      afterEach(() => {
        jest.useRealTimers();
      });

      it('bounds the wait at one hour', () => {
        // The bound is a user-visible contract (a translation may wait an
        // hour for a large document), and the suite advances the clock by
        // this very constant — so the VALUE has to be pinned here, or the
        // bound could drift unnoticed.
        expect(TRANSLATION_TIMEOUT_MS).toBe(3600000);
      });

      it('honors TRANSLATION_TIMEOUT_MS from the environment (#2666)', () => {
        // #2666 — the operator knob: a deployment whose callers carry a
        // tighter deadline than the shipped hour must be able to shorten
        // the bound without a code change. The value is read at module
        // load, so the test re-requires the module under isolation.
        process.env.TRANSLATION_TIMEOUT_MS = '5000';
        try {
          let WithOverride;
          jest.isolateModules(() => {
            WithOverride = require('../../src/adapters/cpu-translation/translation');
          });
          expect(WithOverride._internals.TRANSLATION_TIMEOUT_MS).toBe(5000);
        } finally {
          delete process.env.TRANSLATION_TIMEOUT_MS;
        }
      });

      it('arms the per-call timer from the env-provided value, not the shipped default', async () => {
        // The wiring test: `translate()` must arm its setTimeout from the
        // resolved constant. An inline 3600000 at the call site would pass
        // every value assertion above while the knob silently stopped
        // working — a deployment setting 5000 would still be refused at
        // 1 h (#2666's exact regression class). 4999 ms must still be
        // pending; +1 must refuse, naming the ENV value.
        process.env.TRANSLATION_TIMEOUT_MS = '5000';
        let fresh;
        try {
          let WithOverride;
          jest.isolateModules(() => {
            WithOverride = require('../../src/adapters/cpu-translation/translation');
          });
          fresh = new WithOverride();
          // The suite's own translate tests set these on the shared backend
          // (the mock worker never completes init on its own).
          fresh.initialized = true;
          fresh.workerReady = true;
          const translatePromise = fresh.translate(['Hello'], 'en', 'fr');
          const settled = translatePromise.catch((error) => error);
          expect(jest.getTimerCount()).toBe(1);

          jest.advanceTimersByTime(4999);
          expect(await Promise.race([settled, Promise.resolve('PENDING')])).toBe('PENDING');

          jest.advanceTimersByTime(1);
          const error = await settled;
          expect(error.cause.message).toMatch(/Translation timed out after 5000ms/);
        } finally {
          delete process.env.TRANSLATION_TIMEOUT_MS;
          if (fresh) {
            const terminatePromise = fresh.terminate();
            // fresh's OWN worker: each construction gets a fresh mock.
            fresh.worker._fireExit(0);
            await terminatePromise;
          }
        }
      });

      it('falls back to the default when TRANSLATION_TIMEOUT_MS is not a positive integer', () => {
        // Garbage, zero and negatives must not reach setTimeout: a NaN or a
        // sub-millisecond bound would fire immediately and refuse every
        // translation. Values above Node's 32-bit setTimeout ceiling are
        // pinned to the ceiling, not passed through: setTimeout CLAMPS a
        // delay above 2147483647 to 1 ms, so a pass-through would fire
        // immediately and refuse every translation. Scientific notation and
        // decimals are refused too: parseInt('5e9') is 5 — a 5 ms bound
        // nobody asked for — so only the plain decimal integer spelling
        // honors the knob.
        const { logger } = require('../../shared-lib');
        for (const bad of ['abc', '0', '-5', '5e9', '1e10', '60.5']) {
          logger.warn.mockClear();
          logger.info.mockClear();
          process.env.TRANSLATION_TIMEOUT_MS = bad;
          try {
            let WithBad;
            jest.isolateModules(() => {
              WithBad = require('../../src/adapters/cpu-translation/translation');
            });
            expect(WithBad._internals.TRANSLATION_TIMEOUT_MS).toBe(3600000);
            // The refused value says so: a misconfigured knob must not
            // silently become a different bound than the operator set.
            expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`TRANSLATION_TIMEOUT_MS=${bad}`));
            // The applied line is absent — an inverted branch would
            // otherwise slip through on the substring alone.
            expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('TRANSLATION_TIMEOUT_MS='));
          } finally {
            delete process.env.TRANSLATION_TIMEOUT_MS;
          }
        }
      });

      it('pins TRANSLATION_TIMEOUT_MS above the setTimeout ceiling to the ceiling', () => {
        // Node clamps a setTimeout delay above 2147483647 to 1 ms, so an
        // "effectively unbounded" value would refuse every translation ~1 ms
        // after it starts (all that announces it is a per-call stderr
        // TimeoutOverflowWarning). The knob saturates at the ceiling
        // instead — the largest bound setTimeout can actually arm. The
        // 400-digit string is the true Infinity path: parseInt of a value
        // too large for a double rounds to Infinity, and the max clamp
        // catches it like any other over-ceiling value.
        for (const huge of ['5000000000', '9'.repeat(400)]) {
          process.env.TRANSLATION_TIMEOUT_MS = huge;
          try {
            let WithOverflow;
            jest.isolateModules(() => {
              WithOverflow = require('../../src/adapters/cpu-translation/translation');
            });
            expect(WithOverflow._internals.TRANSLATION_TIMEOUT_MS).toBe(2147483647);
          } finally {
            delete process.env.TRANSLATION_TIMEOUT_MS;
          }
        }
      });

      it('says at load what the knob resolved to when it is set and honored', () => {
        // The applied spelling is logged too: an operator reading the boot
        // log can tell the knob took effect without guessing.
        const { logger } = require('../../shared-lib');
        logger.info.mockClear();
        logger.warn.mockClear();
        process.env.TRANSLATION_TIMEOUT_MS = '5000';
        try {
          jest.isolateModules(() => {
            require('../../src/adapters/cpu-translation/translation');
          });
          expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('TRANSLATION_TIMEOUT_MS=5000'));
          // Nothing refused: the honored value draws no knob warn (scoped
          // to the knob name so an unrelated module-load warn elsewhere
          // cannot false-fail this assertion).
          expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('TRANSLATION_TIMEOUT_MS'));
        } finally {
          delete process.env.TRANSLATION_TIMEOUT_MS;
        }
      });

      it('treats a set-but-empty TRANSLATION_TIMEOUT_MS as unset', () => {
        // The .env convention: an operator line left empty (`VAR=`) must
        // not produce a spurious boot warn — empty means unset, silently.
        const { logger } = require('../../shared-lib');
        logger.warn.mockClear();
        logger.info.mockClear();
        process.env.TRANSLATION_TIMEOUT_MS = '';
        try {
          let WithEmpty;
          jest.isolateModules(() => {
            WithEmpty = require('../../src/adapters/cpu-translation/translation');
          });
          expect(WithEmpty._internals.TRANSLATION_TIMEOUT_MS).toBe(3600000);
          expect(logger.warn).not.toHaveBeenCalled();
          expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('TRANSLATION_TIMEOUT_MS='));
        } finally {
          delete process.env.TRANSLATION_TIMEOUT_MS;
        }
      });

      it('rejects the pending translation when its timeout fires', async () => {
        // The timeout must REJECT the pending translation: dropping the queue
        // entry alone left the promise pending forever, so the caller waited
        // on a translation that could never arrive (#2610).
        const translatePromise = backend.translate(['Hello'], 'en', 'fr');
        const settled = translatePromise.catch((error) => error);
        // The bound is armed: a timer that never fires would leave this
        // promise pending forever, and the failure would surface as a
        // test TIMEOUT (a minute of silence) instead of a fast red.
        expect(jest.getTimerCount()).toBe(1);

        jest.advanceTimersByTime(TRANSLATION_TIMEOUT_MS);

        const error = await settled;
        expect(error.message).toBe('[CPU-BACKEND] Failed to perform translation.');
        // The diagnosis the caller never sees (the wrapper carries the
        // generic string): the timeout, not a worker failure.
        expect(error.cause.message).toMatch(/Translation timed out after \d+ms/);
        // The refused request LEAVES the queue: an entry kept for every
        // timed-out translation would grow the queue for the life of the
        // process.
        expect(backend.messageQueue.has(1)).toBe(false);
      });

      it("one translation's timeout never removes another translation's entry", async () => {
        // The timer used to read `this.messageId` at fire time, so a stale
        // timer removed the entry of a LATER translation — that translation
        // could then never be answered (#2610).
        const first = backend.translate(['first'], 'en', 'fr');
        jest.advanceTimersByTime(TRANSLATION_TIMEOUT_MS / 2);
        const second = backend.translate(['second'], 'en', 'fr');

        const firstSettled = first.catch((error) => error);
        jest.advanceTimersByTime(TRANSLATION_TIMEOUT_MS / 2);
        expect((await firstSettled).message).toBe('[CPU-BACKEND] Failed to perform translation.');

        // The second translation is untouched by the first's timer: it is
        // still pending, and the worker still answers it.
        messageHandler({
          type: 'translate',
          success: true,
          data: { messageId: 2, translations: ['deux'] }
        });
        await expect(second).resolves.toEqual(['deux']);
      });

      it('a translation answered before the timeout is not refused by the late timer', async () => {
        const translatePromise = backend.translate(['Hello'], 'en', 'fr');
        messageHandler({
          type: 'translate',
          success: true,
          data: { messageId: 1, translations: ['Bonjour'] }
        });
        await expect(translatePromise).resolves.toEqual(['Bonjour']);

        // The timer is cleared when the promise settles: no timer is left
        // to fire, so the late bound can never refuse the delivered
        // translation.
        expect(jest.getTimerCount()).toBe(0);
        expect(() => jest.advanceTimersByTime(TRANSLATION_TIMEOUT_MS)).not.toThrow();
      });
    });
  });

  describe('init', () => {
    it('should skip initialization if already initialized', async () => {
      backend.initialized = true;
      await expect(backend.init()).resolves.toBeUndefined();
    });

    it('should timeout waiting for worker', async () => {
      backend.initialized = false;
      backend.workerReady = false;

      await expect(backend.init(50)).rejects.toThrow('[CPU-BACKEND] Worker initialization timeout');
    });

    it('should fail fast when worker reported a fatal error', async () => {
      backend.initialized = false;
      backend.workerReady = false;
      backend.workerError = new Error('EACCES: cache dir not writable');

      // A generous timeout proves the error short-circuits the polling loop
      await expect(backend.init(60000)).rejects.toThrow('EACCES: cache dir not writable');
    });

    it('should fail fast when the worker reports an init failure and stays alive', async () => {
      backend.initialized = false;
      backend.workerReady = false;
      const settled = backend.init(60000).catch((error) => error);

      // The worker answers the init with a failure but does not die (a bad
      // model id, a loader OOM it survived): without latching the reason,
      // init() polls to its 20-minute default and reports a timeout
      // instead of the model's own error. The message goes through the
      // LIVE worker's handler (a stale one is ignored by identity).
      lastHandler('message')({
        type: 'init',
        success: false,
        data: { success: false, error: 'model weights not found' }
      });

      const error = await settled;
      expect(error.message).toMatch(/Worker initialization failed: model weights not found/);
    });

    it('a live worker reporting its own init failure replaces a latched thread error', async () => {
      backend.initialized = false;
      backend.workerReady = false;
      const settled = backend.init(60000).catch((error) => error);

      // During init's poll, a thread-level error latches its cause; the
      // worker then reports ITS OWN init failure. The latch must carry the
      // live worker's failure — the current truth — not the stale thread
      // error the poll tick would otherwise report.
      lastHandler('error')(new Error('thread-level failure'));
      lastHandler('message')({
        type: 'init',
        success: false,
        data: { success: false, error: 'model weights not found' }
      });

      const error = await settled;
      expect(error.message).toMatch(/Worker initialization failed: model weights not found/);
    });
  });

  describe('getBackendInfo', () => {
    it('should return complete backend info', () => {
      const info = backend.getBackendInfo();

      expect(info).toMatchObject({
        type: 'cpu',
        model: expect.any(String),
        modelId: expect.any(String),
        codeFormat: expect.any(String),
        threads: expect.any(Number),
        batches: expect.any(Number),
        initialized: false,
        workerReady: false,
        usingWorkerThreads: true
      });
    });

    it('should handle missing language map', () => {
      backend.languageMap = null;
      const info = backend.getBackendInfo();

      expect(info.modelId).toBe(backend.modelId);
      expect(info.codeFormat).toBe('unknown');
    });
  });

  describe('terminate', () => {
    it('should send terminate message and wait for exit', async () => {
      const terminatePromise = backend.terminate();
      mockWorker._fireExit(0);
      await terminatePromise;

      expect(mockWorker.postMessage).toHaveBeenCalledWith({ type: 'terminate' });
      expect(backend.worker).toBeNull();
      expect(backend.workerReady).toBe(false);
    });

    it('should force terminate after timeout', async () => {
      await backend.terminate(1);

      expect(mockWorker.postMessage).toHaveBeenCalledWith({ type: 'terminate' });
      expect(backend.worker).toBeNull();
    });

    it('should do nothing when worker is null', async () => {
      backend.worker = null;
      await expect(backend.terminate()).resolves.toBeUndefined();
    });
  });
});
