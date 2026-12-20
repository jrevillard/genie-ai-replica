'use strict';

// The vLLM translation adapter runs the shared translation-port conformance
// suite (__tests__/ports/translation-port-contract.js). The transport is the
// http mock: /health, /v1/models and /v1/chat/completions answer
// deterministically, tagging each reply with the source/target codes the
// request carried.

jest.mock('http', () => ({ request: jest.fn() }));
jest.mock('https', () => ({ request: jest.fn() }));
jest.mock('../../shared-lib', () => require('../mocks/shared-lib'), { virtual: true });

const http = require('http');
const https = require('https');
const GpuTranslateBackend = require('../../src/adapters/vllm/translation');
const { createRequestDouble } = require('../helpers/translation-http-stub');
const { describeTranslationPortContract } = require('../ports/translation-port-contract');

const MODEL_ID = 'google/translategemma-4b-it';
const ENV_KEYS = ['VLLM_TRANSLATION_MODEL_ID', 'VLLM_TRANSLATION_ENDPOINT', 'VLLM_API_KEY'];
const savedEnvByBackend = new WeakMap();

function readTranslationRequest(chunks) {
  const body = JSON.parse(chunks.join(''));
  const part = body?.messages?.[0]?.content?.find?.((item) => item && item.type === 'text');
  if (!part) throw new Error('unexpected translation request shape');
  return { sourceCode: part.source_lang_code, targetCode: part.target_lang_code, text: part.text };
}

function installTransport({ unhealthy }) {
  http.request.mockImplementation((options, callback) => {
    const written = [];
    const { req, res } = createRequestDouble({ captureWrite: (chunk) => written.push(chunk) });
    req.end = () => {
      process.nextTick(() => {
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
          res.emit('data', JSON.stringify({ data: [{ id: MODEL_ID, max_model_len: 4096 }] }));
          res.emit('end');
          return;
        }
        const { sourceCode, targetCode, text } = readTranslationRequest(written);
        res.emit(
          'data',
          JSON.stringify({
            choices: [
              { finish_reason: 'stop', message: { content: `${sourceCode}>${targetCode}:${text.toUpperCase()}` } }
            ]
          })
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

function restoreEnv(savedEnv) {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
}

function applyMapDefect(backend, mapDefect) {
  if (mapDefect === 'unloaded') backend.languageMap = null;
  else if (mapDefect === 'empty') backend.languageMap = { ...backend.languageMap, languageMap: { en: '' } };
}

function createBackend({ unhealthy = false, mapDefect } = {}) {
  const savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.VLLM_TRANSLATION_MODEL_ID = MODEL_ID;
  process.env.VLLM_TRANSLATION_ENDPOINT = 'http://vllm-translation.invalid:9031';
  delete process.env.VLLM_API_KEY;
  installTransport({ unhealthy });
  let backend;
  try {
    backend = new GpuTranslateBackend();
  } catch (error) {
    restoreEnv(savedEnv);
    http.request.mockReset();
    https.request.mockReset();
    throw error;
  }
  applyMapDefect(backend, mapDefect);
  savedEnvByBackend.set(backend, savedEnv);
  return backend;
}

async function teardownBackend(backend) {
  http.request.mockReset();
  https.request.mockReset();
  const savedEnv = savedEnvByBackend.get(backend);
  if (!savedEnv) return;
  restoreEnv(savedEnv);
  savedEnvByBackend.delete(backend);
}

describeTranslationPortContract('adapters/vllm translation', {
  create: createBackend,
  teardown: teardownBackend
});
