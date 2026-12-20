'use strict';

// The vLLM translation adapter runs the shared translation-port conformance
// suite (__tests__/ports/translation-port-contract.js). The transport is the
// shared HTTP double: /health, /v1/models and /v1/chat/completions answer
// deterministically, tagging each reply with the source/target codes the
// request carried.

jest.mock('http', () => ({ request: jest.fn() }));
jest.mock('https', () => ({ request: jest.fn() }));
jest.mock('../../shared-lib', () => require('../mocks/shared-lib'), { virtual: true });

const http = require('http');
const https = require('https');
const { serveTranslationHttp } = require('../helpers/translation-http-stub');
const {
  describeTranslationPortContract,
  conformanceTranslation,
  applyLanguageMapDefect
} = require('../ports/translation-port-contract');

const MODEL_ID = 'google/translategemma-4b-it';
const ENV_KEYS = ['VLLM_TRANSLATION_MODEL_ID', 'VLLM_TRANSLATION_ENDPOINT', 'VLLM_API_KEY'];
const savedEnv = {};
let GpuTranslateBackend;

beforeAll(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.VLLM_TRANSLATION_MODEL_ID = MODEL_ID;
  process.env.VLLM_TRANSLATION_ENDPOINT = 'http://vllm-translation.invalid:9031';
  delete process.env.VLLM_API_KEY;
  https.request.mockImplementation(() => {
    throw new Error('the conformance transport serves plain http only');
  });
  // Required after the env is set: the adapter captures VLLM_API_KEY at load.
  GpuTranslateBackend = require('../../src/adapters/vllm/translation');
});

afterAll(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function readTranslationRequest(body) {
  const part = body?.messages?.[0]?.content?.find?.((item) => item && item.type === 'text');
  if (!part) throw new Error('unexpected translation request shape');
  return { sourceCode: part.source_lang_code, targetCode: part.target_lang_code, text: part.text };
}

function installTransport({ unhealthy }) {
  serveTranslationHttp({
    health: { status: unhealthy ? 503 : 200 },
    models: { json: { data: [{ id: MODEL_ID, max_model_len: 4096 }] } },
    chat: {
      respond: (body) => {
        const { sourceCode, targetCode, text } = readTranslationRequest(body);
        return {
          choices: [
            { finish_reason: 'stop', message: { content: conformanceTranslation(text, sourceCode, targetCode) } }
          ]
        };
      }
    }
  });
}

function createBackend({ unhealthy = false, mapDefect } = {}) {
  installTransport({ unhealthy });
  const backend = new GpuTranslateBackend();
  applyLanguageMapDefect(backend, mapDefect);
  return backend;
}

async function teardownBackend() {
  http.request.mockReset();
}

describeTranslationPortContract('adapters/vllm translation', {
  create: createBackend,
  teardown: teardownBackend
});
