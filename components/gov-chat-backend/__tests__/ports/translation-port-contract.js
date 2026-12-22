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
//   mocked transports). It is also called with `undefined` when create()
//   threw after installing fixture state, so it must tolerate that.
//
// The fixture owns the transport double and answers every translation with
// conformanceTranslation — the model-specific codes it was actually handed
// and the text upper-cased. That deterministic convention lets the suite
// assert order and language codes without knowing how the adapter talks to
// its model.

const { assertPort } = require('../../src/domain/port-check');
const { PORT_MEMBERS: BACKEND_PORT_MEMBERS } = require('../../src/ports/translation');

function conformanceTranslation(text, sourceCode, targetCode) {
  return `${sourceCode}>${targetCode}:${text.toUpperCase()}`;
}

function applyLanguageMapDefect(backend, mapDefect) {
  if (mapDefect === 'unloaded') backend.languageMap = null;
  else if (mapDefect === 'empty') {
    backend.languageMap = {
      ...backend.languageMap,
      languageMap: { ...backend.languageMap.languageMap, en: '' }
    };
  }
}

function assertPortShape(backend) {
  assertPort(backend, 'translation', BACKEND_PORT_MEMBERS);
}

function validLanguageEntries(languages) {
  return Object.entries(languages).filter(([, code]) => typeof code === 'string' && code.length > 0);
}

function pickLanguagePair(backend) {
  const entries = validLanguageEntries(backend.getSupportedLanguages());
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
  const entries = Object.entries(languages);
  expect(entries.length).toBeGreaterThanOrEqual(2);
  for (const [canonical, code] of entries) {
    expect(typeof code).toBe('string');
    expect(code.length).toBeGreaterThan(0);
    expect(backend.getLanguageCode(canonical)).toBe(code);
  }
  expect(backend.getLanguageCode('__not_a_language__')).toBeNull();
  // An inherited Object.prototype key is not a language the map carries.
  expect(backend.getLanguageCode('constructor')).toBeNull();
  // The returned table is a copy: a caller's mutation cannot change the map.
  const original = { ...languages };
  languages.__probe__ = 'mutated';
  delete languages[entries[0][0]];
  expect(backend.getSupportedLanguages()).toEqual(original);
}

function assertBrokenMapLookupThrows(backend) {
  expect(() => backend.getLanguageCode('en')).toThrow();
}

async function assertTranslateRejectsBeforeInit(backend) {
  // Let the fixture's asynchronous setup settle (a worker double can report
  // itself ready without init() being called), so the rejection proves
  // init() gates translate rather than a transient not-ready state.
  await new Promise((resolve) => setImmediate(resolve));
  // No language-map read here: the port does not promise the map before init.
  await expect(backend.translate(['beta', 'alpha'], 'en', 'fr')).rejects.toThrow();
}

async function assertInitRejectsWhenUnavailable(backend) {
  await expect(backend.init()).rejects.toThrow();
}

async function assertTranslateContract(backend) {
  await backend.init();
  const [source, target] = pickLanguagePair(backend);
  await expect(backend.translate([], source, target)).resolves.toEqual([]);
  // Non-alphabetical input: an adapter that sorts its answers fails the
  // order assertion, and the tagged codes expose a swapped or hardcoded
  // language pair.
  await expect(backend.translate(['beta', 'alpha'], source, target)).resolves.toEqual([
    conformanceTranslation('beta', source, target),
    conformanceTranslation('alpha', source, target)
  ]);
}

async function withCreated(create, teardown, options, run) {
  let instance;
  try {
    instance = create(options);
    await run(instance);
  } finally {
    await teardown(instance);
  }
}

function describeTranslationPortContract(name, { create, teardown = async () => {} }) {
  describe(`translation port contract — ${name}`, () => {
    let backend = null;
    const getBackend = () => {
      if (!backend) backend = create();
      return backend;
    };

    afterEach(async () => {
      if (!backend) return;
      const instance = backend;
      backend = null;
      await teardown(instance);
    });

    test('exposes every port member as a function', () => {
      assertPortShape(getBackend());
    });

    test('identifies the model whose language map it serves', () => {
      assertBackendInfo(getBackend());
    });

    test('resolves a supported language to its model code and an unknown one to null', async () => {
      await getBackend().init();
      assertLanguageLookup(getBackend());
    });

    test('throws when the language map is not loaded', async () => {
      await withCreated(create, teardown, { mapDefect: 'unloaded' }, assertBrokenMapLookupThrows);
    });

    test('throws when the language map maps a language to an empty code', async () => {
      await withCreated(create, teardown, { mapDefect: 'empty' }, assertBrokenMapLookupThrows);
    });

    test('rejects translate before init', async () => {
      await assertTranslateRejectsBeforeInit(getBackend());
    });

    test('rejects init when the backend cannot serve', async () => {
      await withCreated(create, teardown, { unhealthy: true }, assertInitRejectsWhenUnavailable);
    });

    test('init makes translate serve every input in order', async () => {
      await assertTranslateContract(getBackend());
    });
  });
}

module.exports = {
  describeTranslationPortContract,
  conformanceTranslation,
  applyLanguageMapDefect,
  assertPortShape,
  assertBackendInfo,
  assertLanguageLookup,
  assertBrokenMapLookupThrows,
  assertTranslateRejectsBeforeInit,
  assertInitRejectsWhenUnavailable,
  assertTranslateContract
};
