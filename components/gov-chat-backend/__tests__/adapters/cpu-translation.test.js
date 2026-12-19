// Unit test of the CPU translation backend's request bookkeeping, with the
// worker thread mocked: it pins that an unanswered request fails on the 1h
// timeout instead of hanging, and that each timeout addresses its OWN entry.
const mockWorker = { postMessage: jest.fn(), on: jest.fn(), terminate: jest.fn(() => Promise.resolve()) };

jest.mock('worker_threads', () => ({ Worker: jest.fn(() => mockWorker) }));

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

const CpuTranslateBackend = require('../../src/adapters/cpu-translation/translation');

// Settle the pending microtask chain a `translate` call produces without
// waiting on the (never resolving) translation itself.
async function flushMicrotasks() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

describe('adapters/cpu-translation translation backend', () => {
  let backend;

  beforeEach(() => {
    jest.useFakeTimers();
    mockWorker.postMessage.mockClear();
    backend = new CpuTranslateBackend();
    backend.initialized = true;
    backend.workerReady = true;
    backend.worker = mockWorker;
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

  it('terminates the worker after a fatal worker error so the bounded re-spawn can run', async () => {
    // The worker's uncaughtException handler keeps the thread alive after
    // posting {type:'error'}: without the terminate no 'exit' event arrives
    // and the bounded re-spawn never runs, leaving CPU translation
    // unusable for the rest of the process (#2979).
    mockWorker.terminate.mockClear();
    const pending = backend.translate(['hello'], 'en', 'fr');
    backend.handleWorkerMessage({ type: 'error', error: 'boom' });

    expect(mockWorker.terminate).toHaveBeenCalledTimes(1);
    expect(backend.workerReady).toBe(false);
    // translate() wraps the drained cause; the cause is the worker's error.
    await expect(pending).rejects.toMatchObject({
      message: '[CPU-BACKEND] Failed to perform translation.',
      cause: expect.objectContaining({ message: 'boom' })
    });
    expect(backend.messageQueue.size).toBe(0);
  });
});
