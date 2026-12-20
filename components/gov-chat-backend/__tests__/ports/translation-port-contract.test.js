'use strict';

jest.mock('../../shared-lib', () => require('../mocks/shared-lib'), { virtual: true });

const { createFakeTranslationBackend } = require('../helpers/fake-translation-backend');
const {
  describeTranslationPortContract,
  assertPortShape,
  assertBackendInfo,
  assertLanguageLookup,
  assertTranslateRejectsBeforeInit,
  assertInitRejectsWhenUnavailable,
  assertTranslateContract
} = require('./translation-port-contract');

describeTranslationPortContract('fake translation backend', {
  create: (options) => createFakeTranslationBackend(options),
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

  test('identity rejects a backend without a model id', () => {
    const broken = createFakeTranslationBackend();
    broken.getBackendInfo = () => ({ model: '' });
    expect(() => assertBackendInfo(broken)).toThrow();
  });

  test('language lookup rejects a backend that resolves an unknown language', () => {
    const broken = createFakeTranslationBackend();
    broken.getLanguageCode = () => 'eng_Latn';
    expect(() => assertLanguageLookup(broken)).toThrow();
  });

  test('translate contract rejects a backend that returns the inputs untranslated', async () => {
    const broken = createFakeTranslationBackend();
    broken.translate = async (texts) => texts;
    await expect(assertTranslateContract(broken)).rejects.toThrow();
  });

  test('translate contract rejects a backend that reverses the input order', async () => {
    const broken = createFakeTranslationBackend();
    broken.translate = async (texts) => texts.map((text) => text.toUpperCase()).reverse();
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
