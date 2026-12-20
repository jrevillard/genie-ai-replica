'use strict';

// The in-memory translation backend: the port's reference fake, used by tests
// that need a TranslationBackend (src/ports/translation.js) without spawning a
// worker or dialling a model. It carries the port's contract: language-map
// lookups, init gating and in-order upper-cased translations (the convention
// the conformance fixtures share).
function createFakeTranslationBackend({ unhealthy = false } = {}) {
  const languageMap = { am: 'amh_Ethi', ar: 'arb_Arab', en: 'eng_Latn', fr: 'fra_Latn' };
  let initialized = false;

  return {
    async init() {
      if (unhealthy) throw new Error('fake translation backend is unavailable');
      initialized = true;
    },
    async translate(texts /* , sourceCode, targetCode */) {
      if (!initialized) throw new Error('fake translation backend is not initialized');
      return texts.map((text) => text.toUpperCase());
    },
    getLanguageCode(code) {
      return Object.prototype.hasOwnProperty.call(languageMap, code) ? languageMap[code] : null;
    },
    getSupportedLanguages() {
      return { ...languageMap };
    },
    getBackendInfo() {
      return { type: 'fake', model: 'fake-translation-model', initialized };
    }
  };
}

module.exports = { createFakeTranslationBackend };
