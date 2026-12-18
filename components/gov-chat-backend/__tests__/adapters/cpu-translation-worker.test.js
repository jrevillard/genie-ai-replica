'use strict';

// The WORKER side of the CPU translation thread protocol. The parent side
// (translation.js) is covered in cpu-translation.test.js with the Worker
// mocked; here the parentPort is the mock and the worker's own message
// handler runs.
//
// NOT covered: the 'init' branch and everything behind it (pipeline creation,
// translation). Init loads the ONNX runtime and the transformers pipeline via
// native dynamic `import()`, which a Jest CJS environment cannot intercept
// without --experimental-vm-modules, and the real model load is not a unit
// contract anyway. What is pinned here is the protocol's guard rails: a
// translation before init, and an unknown message type.
const { EventEmitter } = require('events');

const mockParentPort = new EventEmitter();
mockParentPort.postMessage = jest.fn();

jest.mock('worker_threads', () => ({
  parentPort: mockParentPort,
  workerData: { modelId: 'Xenova/nllb-200-distilled-600M', threads: 2 }
}));
jest.mock(
  '../../shared-lib',
  () => ({ logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() } }),
  { virtual: true }
);

function loadWorker() {
  jest.resetModules();
  mockParentPort.removeAllListeners();
  mockParentPort.postMessage.mockClear();
  require('../../src/adapters/cpu-translation/cpu-translation-worker');
  return mockParentPort.listeners('message')[0];
}

describe('adapters/cpu-translation worker', () => {
  it('refuses a translation before initialization', async () => {
    const handler = loadWorker();

    await handler({ type: 'translate', data: { messageId: 3, texts: ['Hello'], sourceCode: 'en', targetCode: 'fr' } });

    expect(mockParentPort.postMessage).toHaveBeenCalledWith({
      type: 'translate',
      success: false,
      data: { messageId: 3, success: false, error: 'Worker not initialized' }
    });
  });

  it('answers an unknown message type', async () => {
    const handler = loadWorker();

    await handler({ type: 'warp' });

    expect(mockParentPort.postMessage).toHaveBeenCalledWith({
      type: 'warp',
      success: false,
      data: { success: false, error: 'Unknown message type: warp' }
    });
  });
});
