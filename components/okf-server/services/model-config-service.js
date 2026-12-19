'use strict';

// Lazy Proxy shim at the LEGACY path (MR 4mc, #2711) — the 18th slice of
// the hexagonal carry-over. Doctrine (17 prior slices): lazy then-guard,
// write-through MUTABLE STATIC_VALUES, ownKeys dedupe, gOPD VALUE
// descriptors, NO bind in the get trap.

const STATIC_VALUES = {
  PROVIDERS: require('../src/domain/model-config/service').PROVIDERS,
  SERVICES: require('../src/domain/model-config/service').SERVICES
};
let cached = null;
const promote = (name) =>
  function () {
    const { svc } = build();
    return svc[name].apply(svc, arguments);
  };

function build() {
  if (cached) return cached;
  const dbService = require('../shared-lib/db-connection-service');
  const { logger } = require('../shared-lib/logger');
  const { withSpan } = require('../shared-lib/tracing');
  const { isArangoNotFound } = require('../src/host/composition').arangoErrors;
  const auditService = require('../src/host/composition').auditService;
  const modelCache = require('../src/host/composition').vllmModelCache;
  const { createModelConfigStore } = require('../src/adapters/arangodb/model-config-store');
  const domain = require('../src/domain/model-config/service');

  const store = createModelConfigStore({ getDb: () => dbService.getConnection(), isArangoNotFound, logger });
  const svc = domain.createModelConfigService({
    store,
    randomUUID: () => require('node:crypto').randomUUID(),
    isArangoNotFound,
    auditService,
    modelCache,
    openAiModelsUrl: (base) => require('../src/domain/model-config/llm-url').openAiModelsUrl(base),
    openAiChatUrl: (base) => require('../src/domain/model-config/llm-url').openAiChatUrl(base),
    adaptiveChatCompletion: (...a) => require('../src/host/composition').adaptiveLlmCall.adaptiveChatCompletion(...a),
    withSpan,
    env: process.env
  });
  Object.assign(STATIC_VALUES, {
    listConfigs: promote('listConfigs'),
    createConfig: promote('createConfig'),
    updateConfig: promote('updateConfig'),
    copyConfig: promote('copyConfig'),
    activateConfig: promote('activateConfig'),
    deactivateConfig: promote('deactivateConfig'),
    deleteConfig: promote('deleteConfig'),
    listModels: promote('listModels'),
    listModelsPreview: promote('listModelsPreview'),
    testConnection: promote('testConnection'),
    resolveModelOverride: promote('resolveModelOverride'),
    judgeFidelity: promote('judgeFidelity'),
    ensureCollection: promote('ensureCollection')
  });
  cached = { svc };
  return cached;
}

const proxy = new Proxy(
  {},
  {
    get(target, prop) {
      if (prop === 'util.inspect.custom' || prop === '__esModule') return undefined;
      build();
      if (prop in STATIC_VALUES) return STATIC_VALUES[prop];
      const { svc } = cached;
      if (prop in svc) return svc[prop];
      return undefined;
    },
    set(target, prop, value) {
      // write-through: jest.spyOn / manual rewrites land in STATIC_VALUES so
      // later reads see them (the ragas suites spy resolveModelOverride).
      build();
      STATIC_VALUES[prop] = value;
      return true;
    },
    has(target, prop) {
      build();
      if (prop in STATIC_VALUES) return true;
      return prop in cached.svc;
    },
    ownKeys() {
      build();
      return [...new Set([...Reflect.ownKeys(STATIC_VALUES), ...Reflect.ownKeys(cached.svc)])];
    },
    getOwnPropertyDescriptor(target, prop) {
      build();
      if (prop in STATIC_VALUES) {
        return { value: STATIC_VALUES[prop], writable: true, enumerable: true, configurable: true };
      }
      if (cached && prop in cached.svc) {
        return { value: cached.svc[prop], writable: true, enumerable: true, configurable: true };
      }
      return undefined;
    }
  }
);
module.exports = proxy;
