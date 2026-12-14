'use strict';

// The accessor's fail-fast guards: a registry that disagrees with the maps is
// a require-time error naming the defect, not an empty map that refuses every
// language later with only a warning. Each case loads the accessor against a
// crafted registry.
const REGISTRY_JSON = '../../../src/domain/translation/language-maps/language-registry.json';
const REGISTRY_JS = '../../../src/domain/translation/language-maps/language-registry';

function loadWith(registry) {
  jest.resetModules();
  jest.doMock(REGISTRY_JSON, () => registry);
  return require(REGISTRY_JS);
}

describe('language registry fail-fast guards', () => {
  afterEach(() => {
    jest.dontMock(REGISTRY_JSON);
  });

  it('throws when the model table is missing', () => {
    const registry = loadWith({ languages: { en: { name: 'English' } }, modelCodes: {} });

    expect(() => registry.modelCodes('nllb-200')).toThrow(/no "nllb-200" model-code table/);
  });

  it('throws when the model table is empty', () => {
    const registry = loadWith({ languages: { en: { name: 'English' } }, modelCodes: { 'nllb-200': {} } });

    expect(() => registry.modelCodes('nllb-200')).toThrow(/no "nllb-200" model-code table/);
  });

  it('throws when the languages table is missing', () => {
    const registry = loadWith({ modelCodes: { 'nllb-200': { en: 'eng_Latn' } } });

    expect(() => registry.languageNames()).toThrow(/no languages table/);
  });

  it('throws when a language carries no name', () => {
    const registry = loadWith({
      languages: { en: { name: 'English' }, fr: { name: '' } },
      modelCodes: {}
    });

    expect(() => registry.languageNames()).toThrow(/no name for "fr"/);
  });

  it('returns the table and the names unchanged for a well-formed registry', () => {
    const registry = loadWith({
      languages: { en: { name: 'English' } },
      modelCodes: { 'nllb-200': { en: 'eng_Latn' } }
    });

    expect(registry.modelCodes('nllb-200')).toEqual({ en: 'eng_Latn' });
    expect(registry.languageNames()).toEqual({ en: 'English' });
  });
});
