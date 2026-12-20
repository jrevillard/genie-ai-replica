'use strict';

// The CPU (worker-thread) translation adapter runs the shared translation-port
// conformance suite (__tests__/ports/translation-port-contract.js). The worker
// is a double: init answers success (or a failure for the unhealthy fixture)
// and each translate request echoes the model-specific codes it received with
// the upper-cased texts in order.

const { EventEmitter } = require('events');

jest.mock('worker_threads', () => ({ Worker: jest.fn() }));
jest.mock('../../shared-lib', () => require('../mocks/shared-lib'), { virtual: true });

const { Worker } = require('worker_threads');
const CpuTranslateBackend = require('../../src/adapters/cpu-translation/translation');
const {
  describeTranslationPortContract,
  conformanceTranslation,
  applyLanguageMapDefect
} = require('../ports/translation-port-contract');

function createWorkerDouble({ unhealthy }) {
  const worker = new EventEmitter();
  worker.postMessage = jest.fn((message) => {
    if (message?.type === 'init') {
      // The adapter registers its message handler before sending init. A
      // failure rides `data`, the shape the real worker posts.
      worker.emit(
        'message',
        unhealthy
          ? { type: 'init', success: false, data: { success: false, error: 'model load failed' } }
          : { type: 'init', success: true }
      );
    } else if (message?.type === 'translate') {
      const { messageId, texts, sourceCode, targetCode } = message.data;
      worker.emit('message', {
        type: 'translate',
        success: true,
        data: {
          messageId,
          translations: texts.map((text) => conformanceTranslation(text, sourceCode, targetCode))
        }
      });
    } else if (message?.type === 'terminate') {
      // terminate() registers its exit waiter after postMessage, so the exit
      // must arrive asynchronously.
      process.nextTick(() => worker.emit('exit', 0));
    }
  });
  worker.terminate = jest.fn(() => {
    process.nextTick(() => worker.emit('exit', 0));
    return Promise.resolve(0);
  });
  return worker;
}

function createBackend({ unhealthy = false, mapDefect } = {}) {
  Worker.mockImplementation(() => createWorkerDouble({ unhealthy }));
  const backend = new CpuTranslateBackend();
  applyLanguageMapDefect(backend, mapDefect);
  return backend;
}

async function teardownBackend(backend) {
  if (backend) await backend.terminate(100);
  Worker.mockReset();
}

describeTranslationPortContract('adapters/cpu-translation translation', {
  create: createBackend,
  teardown: teardownBackend
});
