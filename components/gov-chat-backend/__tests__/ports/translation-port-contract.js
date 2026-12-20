'use strict';

// The translation port's conformance harness (src/ports/translation.js): ONE
// suite of executable contract assertions, parameterized by the
// implementation. Every adapter of the port runs the same suite through a
// fixture that supplies { create(), teardown() }:
//
// - create(options?) builds a fresh, uninitialized backend instance.
//   `options.unhealthy` asks the fixture for a backend whose upstream cannot
//   serve, so the suite can assert init() rejects.
// - teardown(backend) releases what the instance holds (timers, workers,
//   mocked transports, environment).
//
// The fixture owns the transport double and answers every translation with
// the text upper-cased. That deterministic convention is how the suite
// asserts the order mapping without knowing how the adapter talks to its
// model.

const { BACKEND_PORT_MEMBERS } = require('../../src/host/chat/translation-service');

function assertPortShape(backend) {
  for (const member of BACKEND_PORT_MEMBERS) {
    expect(typeof backend[member]).toBe('function');
  }
}

function pickLanguagePair(backend) {
  const entries = Object.entries(backend.getSupportedLanguages()).filter(
    ([, code]) => typeof code === 'string' && code.length > 0
  );
  expect(entries.length).toBeGreaterThanOrEqual(2);
  const source = entries[0][1];
  const distinct = entries.find(([, code]) => code !== source);
  expect(distinct).toBeDefined();
  return [source, distinct[1]];
}

function assertBackendInfo(backend) {
  const info = backend.getBackendInfo();
  expect(info).toEqual(expect.any(Object));
  expect(typeof info.model).toBe('string');
  expect(info.model.length).toBeGreaterThan(0);
}

function assertLanguageLookup(backend) {
  const languages = backend.getSupportedLanguages();
  expect(languages).toEqual(expect.any(Object));
  const entries = Object.entries(languages).filter(([, code]) => typeof code === 'string' && code.length > 0);
  expect(entries.length).toBeGreaterThanOrEqual(2);
  for (const [canonical, code] of entries) {
    expect(backend.getLanguageCode(canonical)).toBe(code);
  }
  expect(backend.getLanguageCode('__not_a_language__')).toBeNull();
  // An inherited Object.prototype key is not a language the map carries.
  expect(backend.getLanguageCode('constructor')).toBeNull();
}

async function assertTranslateRejectsBeforeInit(backend) {
  const [source, target] = pickLanguagePair(backend);
  await expect(backend.translate(['alpha'], source, target)).rejects.toThrow();
}

async function assertInitRejectsWhenUnavailable(backend) {
  await expect(backend.init()).rejects.toThrow();
}

async function assertTranslateContract(backend) {
  const [source, target] = pickLanguagePair(backend);
  await backend.init();
  await expect(backend.translate([], source, target)).resolves.toEqual([]);
  await expect(backend.translate(['alpha', 'beta'], source, target)).resolves.toEqual(['ALPHA', 'BETA']);
}

function describeTranslationPortContract(name, { create, teardown }) {
  describe(`translation port contract — ${name}`, () => {
    let backend;

    beforeEach(() => {
      backend = create();
    });

    afterEach(async () => {
      if (teardown) await teardown(backend);
    });

    test('exposes every port member as a function', () => {
      assertPortShape(backend);
    });

    test('identifies the model whose language map it serves', () => {
      assertBackendInfo(backend);
    });

    test('resolves a supported language to its model code and an unknown one to null', () => {
      assertLanguageLookup(backend);
    });

    test('rejects translate before init', async () => {
      await assertTranslateRejectsBeforeInit(backend);
    });

    test('rejects init when the backend cannot serve', async () => {
      const failing = create({ unhealthy: true });
      try {
        await assertInitRejectsWhenUnavailable(failing);
      } finally {
        if (teardown) await teardown(failing);
      }
    });

    test('init makes translate serve every input in order', async () => {
      await assertTranslateContract(backend);
    });
  });
}

module.exports = {
  describeTranslationPortContract,
  assertPortShape,
  assertBackendInfo,
  assertLanguageLookup,
  assertTranslateRejectsBeforeInit,
  assertInitRejectsWhenUnavailable,
  assertTranslateContract
};
