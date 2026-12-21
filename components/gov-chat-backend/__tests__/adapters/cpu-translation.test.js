// Unit test of the CPU translation backend's request bookkeeping, with the
// worker thread mocked: it pins that an unanswered request fails on the 1h
// timeout instead of hanging, and that each timeout addresses its OWN entry.
// The worker-supervisor describe pins the bounded re-spawn policy's death
// paths (#2851: a failed init must not strand a live-but-unusable worker)
// and the give-up surface (#2842: the state the crawl supervisor reports in
// /health, this backend reports in getBackendInfo).

// One worker mock per spawn: the re-spawn path is observable through the
// constructor's call count and each spawned mock's own handlers.
function makeWorkerMock() {
  const handlers = {};
  const onceHandlers = {};
  const emit = (event, ...args) => {
    for (const handler of handlers[event] || []) handler(...args);
    // `once` is once: a handler registered through it runs on this emission
    // only, exactly as worker_threads' Worker behaves.
    const once = onceHandlers[event] || [];
    onceHandlers[event] = [];
    for (const handler of once) handler(...args);
  };
  return {
    handlers,
    emit,
    postMessage: jest.fn(),
    terminate: jest.fn(() => Promise.resolve(1)),
    on: jest.fn((event, handler) => {
      handlers[event] = handlers[event] || [];
      handlers[event].push(handler);
    }),
    once: jest.fn((event, handler) => {
      onceHandlers[event] = onceHandlers[event] || [];
      onceHandlers[event].push(handler);
    })
  };
}

jest.mock('worker_threads', () => ({ Worker: jest.fn() }));
const { Worker: mockWorkerCtor } = require('worker_threads');

// The adapter pulls shared-lib through the runtime path; under Jest it is a
// virtual module (same pattern as the translation-service suite).
jest.mock(
  '../../shared-lib',
  () => ({
    // The real helpers, not copies: the timeout knob's parser is the thing
    // under test (its clamping and fallback are pinned by its own suite).
    ...jest.requireActual('../../../shared/lib/validation-utils'),
    parseTranslationTimeoutMs: jest.requireActual('../../../shared/lib/translation-timeout-knob')
      .parseTranslationTimeoutMs,
    logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }
  }),
  { virtual: true }
);

const { logger } = require('../../shared-lib');
const CpuTranslateBackend = require('../../src/adapters/cpu-translation/translation');

// Settle the pending microtask chain a `translate` call produces without
// waiting on the (never resolving) translation itself.
async function flushMicrotasks() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

describe('adapters/cpu-translation translation backend', () => {
  let backend;
  let workerMock;

  beforeEach(() => {
    jest.useFakeTimers();
    workerMock = makeWorkerMock();
    mockWorkerCtor.mockReset();
    mockWorkerCtor.mockImplementation(() => workerMock);
    backend = new CpuTranslateBackend();
    backend.initialized = true;
    backend.workerReady = true;
    backend.worker = workerMock;
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('rejects an unanswered translation on the 1h timeout instead of hanging', async () => {
    let outcome = 'pending';
    backend.translate(['hello'], 'en', 'fr').then(
      () => {
        outcome = 'resolved';
      },
      () => {
        outcome = 'rejected';
      }
    );

    jest.advanceTimersByTime(3600000);
    await flushMicrotasks();

    expect(outcome).toBe('rejected');
    expect(backend.messageQueue.size).toBe(0);
  });

  it('times out both in-flight translations, each on its own entry', async () => {
    const outcomes = ['pending', 'pending'];
    backend.translate(['a'], 'en', 'fr').then(
      () => {
        outcomes[0] = 'resolved';
      },
      () => {
        outcomes[0] = 'rejected';
      }
    );
    backend.translate(['b'], 'en', 'fr').then(
      () => {
        outcomes[1] = 'resolved';
      },
      () => {
        outcomes[1] = 'rejected';
      }
    );

    jest.advanceTimersByTime(3600000);
    await flushMicrotasks();

    // A timer that reads the shared counter at fire time would remove the
    // second entry and leave the first request pending forever.
    expect(outcomes).toEqual(['rejected', 'rejected']);
    expect(backend.messageQueue.size).toBe(0);
  });
});

describe('adapters/cpu-translation worker supervisor (#2851, #2842)', () => {
  let backend;
  let spawnedWorkers;

  const currentWorker = () => spawnedWorkers[spawnedWorkers.length - 1];

  beforeEach(() => {
    jest.useFakeTimers();
    // The logger mock is shared across suites in this file: a leftover call
    // must not satisfy a warn assertion.
    jest.clearAllMocks();
    spawnedWorkers = [];
    mockWorkerCtor.mockReset();
    mockWorkerCtor.mockImplementation(() => {
      const worker = makeWorkerMock();
      spawnedWorkers.push(worker);
      return worker;
    });
    backend = new CpuTranslateBackend();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('terminates a worker whose init failed during boot and never re-spawns before the backend served (#2851)', async () => {
    const first = currentWorker();
    first.emit('message', {
      type: 'init',
      success: false,
      data: { success: false, error: 'model file unreadable' }
    });

    // The unusable thread is gone — it holds no model memory until process exit.
    expect(first.terminate).toHaveBeenCalledTimes(1);
    // The real init failure is latched, not the terminate()'s plain exit artifact.
    expect(backend.workerError).toBeInstanceOf(Error);
    expect(backend.workerError.message).toContain('Worker initialization failed: model file unreadable');
    // terminate()'s own exit must not overwrite the real cause with the
    // plain-exit wording (the `workerError ||= cause` precedence).
    first.emit('exit', 1);
    expect(backend.workerError.message).toContain('Worker initialization failed: model file unreadable');
    // No re-spawn before the backend served: the boot failure is init()'s problem.
    expect(mockWorkerCtor).toHaveBeenCalledTimes(1);

    // init() fails fast on the real cause instead of polling until the timeout.
    await expect(backend.init()).rejects.toThrow('Worker initialization failed: model file unreadable');
  });

  it('treats a failed init on a re-spawned worker as a death: terminate, then bounded re-spawn (#2851)', async () => {
    // The backend already served — the re-spawn path exists only here.
    backend.initialized = true;

    // The first worker dies; the supervisor re-spawns.
    currentWorker().emit('exit', 1);
    expect(mockWorkerCtor).toHaveBeenCalledTimes(2);
    expect(backend.respawnAttempts).toBe(1);

    // The re-spawned worker reports an init failure: terminated, and its exit
    // rides the same death path (drain + bounded re-spawn) instead of
    // stranding a live-but-unusable thread.
    const respawned = currentWorker();
    respawned.emit('message', {
      type: 'init',
      success: false,
      data: { success: false, error: 'unreadable after reload' }
    });
    expect(respawned.terminate).toHaveBeenCalledTimes(1);
    respawned.emit('exit', 1);
    expect(mockWorkerCtor).toHaveBeenCalledTimes(3);
    expect(backend.respawnAttempts).toBe(2);

    // A completed translation resets the crash-loop counter (the same reset
    // the exit-path deaths feed).
    backend.workerReady = true;
    const pending = backend.translate(['hi'], 'en', 'fr');
    currentWorker().emit('message', {
      type: 'translate',
      success: true,
      data: { messageId: 1, translations: ['bonjour'] }
    });
    await pending;
    expect(backend.respawnAttempts).toBe(0);
  });

  it('terminates a worker that reported a fatal error so its exit rides the bounded re-spawn (#2979)', async () => {
    backend.initialized = true;
    backend.workerReady = true;
    const first = currentWorker();
    const pending = backend.translate(['hello'], 'en', 'fr');
    first.emit('message', { type: 'error', error: 'boom' });

    // The worker's uncaughtException handler keeps the thread alive after
    // posting the message: without the terminate no 'exit' event arrives,
    // and the backend stays live-but-unusable for the process's life.
    expect(first.terminate).toHaveBeenCalledTimes(1);
    expect(backend.workerReady).toBe(false);
    // The in-flight translation is drained with the worker's real cause.
    await expect(pending).rejects.toMatchObject({
      message: '[CPU-BACKEND] Failed to perform translation.',
      cause: expect.objectContaining({ message: 'boom' })
    });
    expect(backend.messageQueue.size).toBe(0);

    // terminate()'s exit is an ordinary death: drain + bounded re-spawn.
    first.emit('exit', 1);
    expect(mockWorkerCtor).toHaveBeenCalledTimes(2);
    expect(backend.respawnAttempts).toBe(1);
  });

  it('gives up after the re-spawn bound and surfaces the give-up in getBackendInfo (#2842)', () => {
    backend.initialized = true;

    // Four deaths in a row: the initial worker plus the three re-spawns the
    // bound allows. Every death is a failed init — terminate + exit, the
    // #2851 path — but any death shape feeds the same bound.
    for (let death = 0; death < 4; death++) {
      const worker = currentWorker();
      worker.emit('message', {
        type: 'init',
        success: false,
        data: { success: false, error: 'still unreadable' }
      });
      worker.emit('exit', 1);
    }

    // 1 initial + 3 re-spawns — the 4th death hits the bound, no 5th worker.
    expect(mockWorkerCtor).toHaveBeenCalledTimes(4);
    expect(backend.respawnGaveUp).toBe(true);

    const info = backend.getBackendInfo();
    expect(info.gaveUp).toBe(true);
    expect(info.respawnAttempts).toBe(3);
  });

  it('latches the give-up when a re-spawn cannot spawn at all (#2842)', () => {
    backend.initialized = true;

    mockWorkerCtor.mockImplementationOnce(() => {
      throw new Error('thread limit reached');
    });
    currentWorker().emit('exit', 1);

    // No worker, no future exit, no further re-spawn: the give-up state must
    // not report a recoverable backend.
    expect(backend.respawnGaveUp).toBe(true);
    expect(backend.getBackendInfo().gaveUp).toBe(true);
  });

  it('a rejected terminate does not become an unhandled rejection (#2851)', async () => {
    const first = currentWorker();
    first.terminate.mockImplementationOnce(() => Promise.reject(new Error('thread already gone')));

    first.emit('message', {
      type: 'init',
      success: false,
      data: { success: false, error: 'unreadable' }
    });
    await flushMicrotasks();

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Worker terminate failed: thread already gone'));
  });

  it('a successful re-spawn clears the give-up latch (#2842)', () => {
    backend.initialized = true;
    // The re-spawn's init postMessage throws: the worker is assigned anyway.
    mockWorkerCtor.mockImplementationOnce(() => {
      const worker = makeWorkerMock();
      worker.postMessage.mockImplementationOnce(() => {
        throw new Error('post failed');
      });
      spawnedWorkers.push(worker);
      return worker;
    });
    currentWorker().emit('exit', 1);
    expect(backend.respawnGaveUp).toBe(true);

    // The half-spawned worker exits later; the next re-spawn initializes.
    currentWorker().emit('exit', 1);
    currentWorker().emit('message', { type: 'init', success: true });

    expect(backend.respawnGaveUp).toBe(false);
    expect(backend.getBackendInfo().gaveUp).toBe(false);
  });

  it('a rejected terminate during the shutdown timeout does not become an unhandled rejection (#2851)', async () => {
    backend.workerReady = true;
    backend.worker.terminate.mockImplementationOnce(() => Promise.reject(new Error('gone at shutdown')));

    const done = backend.terminate(5000);
    jest.advanceTimersByTime(5000);
    await done;
    await flushMicrotasks();

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Worker terminate failed: gone at shutdown'));
  });

  it('reports no give-up while the supervisor still has budget', () => {
    backend.initialized = true;
    currentWorker().emit('exit', 1);

    const info = backend.getBackendInfo();
    expect(info.gaveUp).toBe(false);
    expect(info.respawnAttempts).toBe(1);
  });
});
