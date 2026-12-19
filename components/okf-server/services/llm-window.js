'use strict';

// Lazy Proxy shim at the LEGACY path (leaf wave L4, #2711) — the domain
// factory lives in src/domain/model-config/llm-window-service.js (the
// #1205/#1588 three-tier window ladder, doc-commented there). Doctrine
// (20 prior slices): lazy then-guard, write-through MUTABLE STATIC_VALUES,
// ownKeys dedupe, gOPD VALUE descriptors, NO bind in the get trap — and
// ONE composed instance per process (the window state is shared by every
// consumer). Dissolution wave D2: build() no longer wires anything — it
// delegates to the composition barrel's window singleton, so THIS proxy
// and the barrel hand out the SAME instance to every consumer (the
// vllm-model-cache legs, the logger and process.env inject at the
// barrel's first touch).

const STATIC_VALUES = {
  WINDOW_SOURCES: require('../src/domain/model-config/llm-window-service').WINDOW_SOURCES
};
let cached = null;
const promote = (name) =>
  function () {
    const { svc } = build();
    return svc[name].apply(svc, arguments);
  };

function build() {
  if (cached) return cached;
  const composition = require('../src/host/composition');
  const svc = composition.llmWindow;
  Object.assign(STATIC_VALUES, {
    currentWindow: promote('currentWindow'),
    operatorStatedWindow: promote('operatorStatedWindow'),
    refreshIntervalMs: promote('refreshIntervalMs'),
    resolveWindow: promote('resolveWindow'),
    startWindowRefresh: promote('startWindowRefresh'),
    _resetForTesting: promote('_resetForTesting'),
    __setWindowForTesting: promote('__setWindowForTesting')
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
