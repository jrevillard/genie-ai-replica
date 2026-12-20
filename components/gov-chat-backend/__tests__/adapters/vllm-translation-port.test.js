'use strict';

// The vLLM translation adapter runs the shared translation-port conformance
// suite (__tests__/ports/translation-port-contract.js). The transport is the
// http mock: /health, /v1/models and /v1/chat/completions answer
// deterministically, translating each request's text to upper case.

const { EventEmitter } = require('events');

jest.mock('http', () => ({ request: jest.fn() }));
jest.mock('https', () => ({ request: jest.fn() }));
jest.mock('../../shared-lib', () => require('../mocks/shared-lib'), { virtual: true });

const http = require('http');
const https = require('https');
const GpuTranslateBackend = require('../../src/adapters/vllm/translation');
const { describeTranslationPortContract } = require('../ports/translation-port-contract');

const ENV_KEYS = ['VLLM_TRANSLATION_MODEL_ID', 'VLLM_TRANSLATION_ENDPOINT', 'VLLM_API_KEY'];
const savedEnvByBackend = new WeakMap();

function extractRequestText(body) {
  const content = body?.messages?.[0]?.content;
  if (typeof content === 'string') {
    const marker = 'Text: ';
    const at = content.lastIndexOf(marker);
    return at >= 0 ? content.slice(at + marker.length) : content;
  }
  if (Array.isArray(content)) {
    const part = content.find((item) => item && typeof item.text === 'string');
    return part ? part.text : '';
  }
  return '';
}

function installTransport({ unhealthy }) {
  http.request.mockImplementation((options, callback) => {
    const chunks = [];
    const req = new EventEmitter();
    req.write = (chunk) => chunks.push(chunk);
    req.setTimeout = jest.fn();
    req.destroy = jest.fn((error) => {
      if (error) req.emit('error', error);
    });
    req.end = () => {
      process.nextTick(() => {
        const res = new EventEmitter();
        res.setEncoding = () => {};
        res.resume = jest.fn();
        res.statusCode = 200;
        const path = String(options.path);
        if (path.endsWith('/health')) {
          res.statusCode = unhealthy ? 503 : 200;
          callback(res);
          res.emit('end');
          return;
        }
        callback(res);
        if (path.endsWith('/v1/models')) {
          const id = process.env.VLLM_TRANSLATION_MODEL_ID;
          res.emit('data', JSON.stringify({ data: [{ id, max_model_len: 4096 }] }));
          res.emit('end');
          return;
        }
        const text = extractRequestText(JSON.parse(chunks.join('')));
        res.emit(
          'data',
          JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: text.toUpperCase() } }] })
        );
        res.emit('end');
      });
    };
    return req;
  });
  https.request.mockImplementation(() => {
    throw new Error('the conformance transport serves plain http only');
  });
}

function createBackend({ unhealthy = false } = {}) {
  const savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.VLLM_TRANSLATION_MODEL_ID = 'google/gemma-3-4b-it';
  process.env.VLLM_TRANSLATION_ENDPOINT = 'http://vllm-translation.invalid:9031';
  delete process.env.VLLM_API_KEY;
  installTransport({ unhealthy });
  const backend = new GpuTranslateBackend();
  savedEnvByBackend.set(backend, savedEnv);
  return backend;
}

async function teardownBackend(backend) {
  http.request.mockReset();
  https.request.mockReset();
  const savedEnv = savedEnvByBackend.get(backend);
  if (!savedEnv) return;
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  savedEnvByBackend.delete(backend);
}

describeTranslationPortContract('adapters/vllm translation', {
  create: createBackend,
  teardown: teardownBackend
});
