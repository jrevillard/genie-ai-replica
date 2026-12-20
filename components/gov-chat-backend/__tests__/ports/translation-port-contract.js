'use strict';

// The translation port's conformance harness (src/ports/translation.js): ONE
// suite of executable contract assertions, parameterized by the
// implementation. Every adapter of the port runs the same suite through a
// fixture that supplies { create(), teardown() }:
//
// - create(options?) builds a fresh, uninitialized backend instance.
//   `options.unhealthy` asks the fixture for a backend whose upstream cannot
//   serve, so the suite can assert init() rejects. `options.mapDefect`
//   ('unloaded' | 'empty') asks for a backend whose language map is missing
//   or maps 'en' (present in every shipped map) to an empty code, so the
//   suite can assert getLanguageCode throws on a server-side defect.
// - teardown(backend) releases what the instance holds (timers, workers,
//   mocked transports, environment).
//
// The fixture owns the transport double and answers every translation with
// `${sourceCode}>${targetCode}:${text.toUpperCase()}` — the model-specific
// codes it was actually handed, the text upper-cased. That deterministic
// convention lets the suite assert order and language codes without knowing
// how the adapter talks to its model.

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

function assertBrokenMapLookupThrows(backend) {
  expect(() => backend.getLanguageCode('en')).toThrow();
}

async function assertTranslateRejectsBeforeInit(backend) {
  // Let the fixture's asynchronous setup settle (a worker double can report
  // itself ready without init() being called), so the rejection proves
  // init() gates translate rather than a transient not-ready state.
  await new Promise((resolve) => setImmediate(resolve));
  const [source, target] = pickLanguagePair(backend);
  await expect(backend.translate(['beta', 'alpha'], source, target)).rejects.toThrow();
}

async function assertInitRejectsWhenUnavailable(backend) {
  await expect(backend.init()).rejects.toThrow();
}

async function assertTranslateContract(backend) {
  const [source, target] = pickLanguagePair(backend);
  await backend.init();
  await expect(backend.translate([], source, target)).resolves.toEqual([]);
  // Non-alphabetical input: an adapter that sorts its answers fails the
  // order assertion, and the tagged codes expose a swapped or hardcoded
  // language pair.
  await expect(backend.translate(['beta', 'alpha'], source, target)).resolves.toEqual([
    `${source}>${target}:BETA`,
    `${source}>${target}:ALPHA`
  ]);
}

async function withCreated(create, teardown, options, run) {
  const instance = create(options);
  try {
    await run(instance);
  } finally {
    if (teardown) await teardown(instance);
  }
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

    test('throws when the language map is not loaded', async () => {
      await withCreated(create, teardown, { mapDefect: 'unloaded' }, (defective) => {
        assertBrokenMapLookupThrows(defective);
      });
    });

    test('throws when the language map maps a language to an empty code', async () => {
      await withCreated(create, teardown, { mapDefect: 'empty' }, (defective) => {
        assertBrokenMapLookupThrows(defective);
      });
    });

    test('rejects translate before init', async () => {
      await assertTranslateRejectsBeforeInit(backend);
    });

    test('rejects init when the backend cannot serve', async () => {
      await withCreated(create, teardown, { unhealthy: true }, assertInitRejectsWhenUnavailable);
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
  assertBrokenMapLookupThrows,
  assertTranslateRejectsBeforeInit,
  assertInitRejectsWhenUnavailable,
  assertTranslateContract
};
