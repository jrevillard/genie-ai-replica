'use strict';

// The in-memory translation backend: the port's reference fake, used by tests
// that need a TranslationBackend (src/ports/translation.js) without spawning a
// worker or dialling a model. It carries the port's contract over the shipped
// map shape and the shared lookup rules, plus init gating and the conformance
// translation convention the fixtures share.
const {
  ownLanguageCode,
  hasOwnLanguage,
  supportedLanguages
} = require('../../src/domain/translation/language-map-lookup');
const { conformanceTranslation, applyLanguageMapDefect } = require('../ports/translation-port-contract');

function createFakeTranslationBackend({ unhealthy = false, mapDefect } = {}) {
  const backend = {
    languageMap: {
      languageMap: { am: 'amh_Ethi', ar: 'arb_Arab', en: 'eng_Latn', fr: 'fra_Latn' },
      languageNames: { am: 'Amharic', ar: 'Arabic', en: 'English', fr: 'French' }
    },
    initialized: false,
    async init() {
      if (unhealthy) throw new Error('fake translation backend is unavailable');
      this.initialized = true;
    },
    async translate(texts, sourceCode, targetCode) {
      if (!this.initialized) throw new Error('fake translation backend is not initialized');
      return texts.map((text) => conformanceTranslation(text, sourceCode, targetCode));
    },
    getLanguageCode(code) {
      if (!this.languageMap) throw new Error('fake translation backend: language map not loaded');
      const mapped = ownLanguageCode(this.languageMap, code);
      if (!mapped) {
        if (hasOwnLanguage(this.languageMap, code)) {
          throw new Error(`fake translation backend: "${code}" maps to an empty code`);
        }
        return null;
      }
      return mapped;
    },
    getSupportedLanguages() {
      return supportedLanguages(this.languageMap);
    },
    getBackendInfo() {
      return { model: 'fake-translation-model' };
    }
  };
  applyLanguageMapDefect(backend, mapDefect);
  return backend;
}

module.exports = { createFakeTranslationBackend };
