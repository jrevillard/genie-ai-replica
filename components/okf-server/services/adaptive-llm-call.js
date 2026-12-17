'use strict';

// Lazy Proxy shim at the LEGACY path (leaf wave L5, #2711) — the adaptive
// OpenAI-wire chat call (David 2026-10-20: "this needs to work within
// reason for any selected model") moved to the DOMAIN factory
// src/domain/model-config/adaptive-llm-call.js (the full doc-comment with
// the three vendor-neutral layers and their live origins lives there).
// Doctrine (21 prior slices): lazy then-guard, write-through MUTABLE
// STATIC_VALUES, ownKeys dedupe, gOPD VALUE descriptors, NO bind in the
// get trap; the axios-shaped transport and the logger inject at first
// touch — the axios error/response SHAPES the negotiation reads are part
// of the injected contract, not a require.

const STATIC_VALUES = {
  NO_THINK_PARAMS: require('../src/domain/model-config/adaptive-llm-call').NO_THINK_PARAMS,
  MAX_TOKENS_CEILING: require('../src/domain/model-config/adaptive-llm-call').MAX_TOKENS_CEILING
};
let cached = null;
const promote = (name) =>
  function () {
    const { svc } = build();
    return svc[name].apply(svc, arguments);
  };

function build() {
  if (cached) return cached;
  const axios = require('axios');
  const { logger } = require('../shared-lib/logger');
  const { createAdaptiveLlmCall } = require('../src/domain/model-config/adaptive-llm-call');
  const svc = createAdaptiveLlmCall({
    post: (url, body, config) => axios.post(url, body, config),
    logger
  });
  Object.assign(STATIC_VALUES, {
    adaptiveChatCompletion: promote('adaptiveChatCompletion')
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
      // later reads see them.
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
