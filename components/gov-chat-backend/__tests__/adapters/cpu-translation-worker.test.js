'use strict';

// The WORKER side of the CPU translation thread protocol. The parent side
// (translation.js) is covered in cpu-translation.test.js with the Worker
// mocked; here the parentPort is the mock and the worker's own message
// handler runs. The model-loading module is mocked so the init and translate
// failure catches run without a real ONNX/transformers load.
const { EventEmitter } = require('events');

const mockParentPort = new EventEmitter();
mockParentPort.postMessage = jest.fn();
const mockLogger = { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };

jest.mock('worker_threads', () => ({
  parentPort: mockParentPort,
  workerData: { modelId: 'Xenova/nllb-200-distilled-600M', threads: 2 }
}));
jest.mock('../../shared-lib', () => ({ logger: mockLogger }), { virtual: true });
jest.mock('../../src/adapters/cpu-translation/translator-loader', () => ({ loadTranslator: jest.fn() }));

let loadedWorkers = [];

function loadWorker() {
  jest.resetModules();
  jest.clearAllMocks();
  mockParentPort.removeAllListeners();
  const beforeUncaught = new Set(process.listeners('uncaughtException'));
  const beforeUnhandled = new Set(process.listeners('unhandledRejection'));
  require('../../src/adapters/cpu-translation/cpu-translation-worker');
  const { loadTranslator } = require('../../src/adapters/cpu-translation/translator-loader');
  const addedListener = (event, before) => process.listeners(event).find((listener) => !before.has(listener));
  const uncaughtException = addedListener('uncaughtException', beforeUncaught);
  const unhandledRejection = addedListener('unhandledRejection', beforeUnhandled);
  const loaded = {
    handler: mockParentPort.listeners('message')[0],
    loadTranslator,
    uncaughtException,
    unhandledRejection,
    cleanup() {
      if (uncaughtException) process.off('uncaughtException', uncaughtException);
      if (unhandledRejection) process.off('unhandledRejection', unhandledRejection);
    }
  };
  loadedWorkers.push(loaded);
  return loaded;
}

afterEach(() => {
  for (const loaded of loadedWorkers) loaded.cleanup();
  loadedWorkers = [];
});

describe('adapters/cpu-translation worker', () => {
  it('refuses a translation before initialization', async () => {
    const { handler } = loadWorker();

    await handler({ type: 'translate', data: { messageId: 3, texts: ['Hello'], sourceCode: 'en', targetCode: 'fr' } });

    expect(mockParentPort.postMessage).toHaveBeenCalledWith({
      type: 'translate',
      success: false,
      data: { messageId: 3, success: false, error: 'Worker not initialized' }
    });
  });

  it('answers an unknown message type', async () => {
    const { handler } = loadWorker();

    await handler({ type: 'warp' });

    expect(mockParentPort.postMessage).toHaveBeenCalledWith({
      type: 'warp',
      success: false,
      data: { success: false, error: 'Unknown message type: warp' }
    });
  });
});

describe('adapters/cpu-translation worker failure envelopes', () => {
  it.each([
    [new Error('model file unreadable'), 'model file unreadable'],
    ['plain model failure', 'plain model failure'],
    [{ code: 'ENOMEM' }, expect.stringContaining('ENOMEM')],
    [null, 'Unknown worker error']
  ])('posts the init failure envelope for a thrown %p', async (thrown, expected) => {
    const { handler, loadTranslator } = loadWorker();
    loadTranslator.mockRejectedValueOnce(thrown);

    await handler({ type: 'init' });

    expect(mockParentPort.postMessage).toHaveBeenCalledWith({
      type: 'init',
      success: false,
      data: { success: false, error: expected }
    });
  });

  it('posts a stable fallback when the thrown value cannot be coerced to a string', async () => {
    const { handler, loadTranslator } = loadWorker();
    loadTranslator.mockRejectedValueOnce(Object.create(null));

    await handler({ type: 'init' });

    expect(mockParentPort.postMessage).toHaveBeenCalledWith({
      type: 'init',
      success: false,
      data: { success: false, error: 'Unknown worker error' }
    });

    const { handler: throwingHandler, loadTranslator: throwingLoader } = loadWorker();
    const throwing = {};
    Object.defineProperty(throwing, 'message', {
      get() {
        throw new Error('unreadable message');
      }
    });
    throwingLoader.mockRejectedValueOnce(throwing);

    await throwingHandler({ type: 'init' });

    expect(mockParentPort.postMessage).toHaveBeenCalledWith({
      type: 'init',
      success: false,
      data: { success: false, error: 'Unknown worker error' }
    });
  });

  it.each([
    [new Error('translation runtime failed'), 'translation runtime failed'],
    ['plain translation failure', 'plain translation failure'],
    [undefined, 'Unknown worker error']
  ])('posts the translate failure envelope for a thrown %p', async (thrown, expected) => {
    const { handler, loadTranslator } = loadWorker();
    loadTranslator.mockResolvedValueOnce(async () => {
      throw thrown;
    });
    await handler({ type: 'init' });
    mockParentPort.postMessage.mockClear();

    await handler({
      type: 'translate',
      data: { messageId: 5, texts: ['Hello'], sourceCode: 'en', targetCode: 'fr' }
    });

    expect(mockParentPort.postMessage).toHaveBeenCalledWith({
      type: 'translate',
      success: false,
      data: { messageId: 5, success: false, error: expected }
    });
  });

  it('posts the message-handler failure envelope for a malformed message', async () => {
    const { handler } = loadWorker();

    await handler({ type: 'translate' });

    const [posted] = mockParentPort.postMessage.mock.calls[0];
    expect(posted).toMatchObject({
      type: 'translate',
      success: false,
      data: { messageId: undefined }
    });
    expect(posted.error.length).toBeGreaterThan(0);
  });

  it.each([
    ['uncaughtException', new Error('worker crashed'), 'worker crashed'],
    ['unhandledRejection', 'background promise rejected', 'background promise rejected']
  ])('forwards %s to the parent as a fatal error envelope', (event, thrown, expected) => {
    const { [event]: handleFatal } = loadWorker();

    handleFatal(thrown);

    expect(mockParentPort.postMessage).toHaveBeenCalledWith({
      type: 'error',
      success: false,
      error: expected
    });
  });
});
