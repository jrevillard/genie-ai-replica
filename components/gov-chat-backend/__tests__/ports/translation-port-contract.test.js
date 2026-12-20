'use strict';

jest.mock('../../shared-lib', () => require('../mocks/shared-lib'), { virtual: true });

const { createFakeTranslationBackend } = require('../helpers/fake-translation-backend');
const {
  describeTranslationPortContract,
  assertPortShape,
  assertBackendInfo,
  assertLanguageLookup,
  assertBrokenMapLookupThrows,
  assertTranslateRejectsBeforeInit,
  assertInitRejectsWhenUnavailable,
  assertTranslateContract
} = require('./translation-port-contract');

describeTranslationPortContract('fake translation backend', {
  create: createFakeTranslationBackend,
  teardown: async () => {}
});

// Mutation gate: each contract assertion must go RED on a backend that breaks
// the clause it states, so a suite that silently passed every implementation
// cannot report conformance.
describe('translation port contract — mutation gate', () => {
  test('port shape rejects a backend missing a port member', () => {
    const broken = createFakeTranslationBackend();
    delete broken.getBackendInfo;
    expect(() => assertPortShape(broken)).toThrow();
  });

  test('port shape rejects a non-function port member', () => {
    const broken = createFakeTranslationBackend();
    broken.translate = 'not-a-function';
    expect(() => assertPortShape(broken)).toThrow();
  });

  test('identity rejects a backend without a model id', () => {
    const broken = createFakeTranslationBackend();
    broken.getBackendInfo = () => ({ model: '' });
    expect(() => assertBackendInfo(broken)).toThrow();
  });

  test('language lookup rejects a backend that resolves an unknown language', () => {
    const broken = createFakeTranslationBackend();
    const original = broken.getLanguageCode.bind(broken);
    broken.getLanguageCode = (code) => (code === '__not_a_language__' ? 'eng_Latn' : original(code));
    expect(() => assertLanguageLookup(broken)).toThrow();
  });

  test('language lookup rejects a backend that answers the wrong code for a supported language', () => {
    const broken = createFakeTranslationBackend();
    const original = broken.getLanguageCode.bind(broken);
    broken.getLanguageCode = (code) => (original(code) ? 'wrong_code' : original(code));
    expect(() => assertLanguageLookup(broken)).toThrow();
  });

  test('language lookup rejects a backend that resolves an inherited key', () => {
    const broken = createFakeTranslationBackend();
    const original = broken.getLanguageCode.bind(broken);
    broken.getLanguageCode = (code) => (code === 'constructor' ? 'eng_Latn' : original(code));
    expect(() => assertLanguageLookup(broken)).toThrow();
  });

  test('broken-map lookup rejects a backend that answers instead of throwing', () => {
    const healthy = createFakeTranslationBackend();
    expect(() => assertBrokenMapLookupThrows(healthy)).toThrow();
  });

  test('language lookup rejects a backend that returns its internal map', () => {
    const broken = createFakeTranslationBackend();
    broken.getSupportedLanguages = () => broken.languageMap.languageMap;
    expect(() => assertLanguageLookup(broken)).toThrow();
  });

  test('translate contract rejects a backend that returns the inputs untranslated', async () => {
    const broken = createFakeTranslationBackend();
    broken.translate = async (texts) => texts;
    await expect(assertTranslateContract(broken)).rejects.toThrow();
  });

  test('translate contract rejects a backend that answers non-empty output for empty input', async () => {
    const broken = createFakeTranslationBackend();
    const original = broken.translate.bind(broken);
    broken.translate = async (texts, source, target) =>
      texts.length === 0 ? ['unexpected'] : original(texts, source, target);
    await expect(assertTranslateContract(broken)).rejects.toThrow();
  });

  test('translate contract rejects a backend that swaps the requested language codes', async () => {
    const broken = createFakeTranslationBackend();
    broken.translate = async (texts, source, target) =>
      texts.map((text) => `${target}>${source}:${text.toUpperCase()}`);
    await expect(assertTranslateContract(broken)).rejects.toThrow();
  });

  test('translate contract rejects a backend that sorts the translations', async () => {
    const broken = createFakeTranslationBackend();
    broken.translate = async (texts, source, target) =>
      [...texts].sort().map((text) => `${source}>${target}:${text.toUpperCase()}`);
    await expect(assertTranslateContract(broken)).rejects.toThrow();
  });

  test('translate contract rejects a backend that reverses the input order', async () => {
    const broken = createFakeTranslationBackend();
    broken.translate = async (texts, source, target) =>
      texts.map((text) => `${source}>${target}:${text.toUpperCase()}`).reverse();
    await expect(assertTranslateContract(broken)).rejects.toThrow();
  });

  test('pre-init rejection rejects a backend that translates before init', async () => {
    const broken = createFakeTranslationBackend();
    broken.translate = async (texts) => texts;
    await expect(assertTranslateRejectsBeforeInit(broken)).rejects.toThrow();
  });

  test('init rejection rejects a backend whose init resolves while unavailable', async () => {
    const broken = createFakeTranslationBackend();
    broken.init = async () => {};
    await expect(assertInitRejectsWhenUnavailable(broken)).rejects.toThrow();
  });
});
