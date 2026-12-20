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
const { conformanceTranslation } = require('../ports/translation-port-contract');

function createFakeTranslationBackend({ unhealthy = false, mapDefect } = {}) {
  let languageMap = {
    languageMap: { am: 'amh_Ethi', ar: 'arb_Arab', en: 'eng_Latn', fr: 'fra_Latn' },
    languageNames: { am: 'Amharic', ar: 'Arabic', en: 'English', fr: 'French' }
  };
  if (mapDefect === 'unloaded') languageMap = null;
  else if (mapDefect === 'empty') {
    languageMap = { ...languageMap, languageMap: { ...languageMap.languageMap, en: '' } };
  }
  let initialized = false;

  return {
    async init() {
      if (unhealthy) throw new Error('fake translation backend is unavailable');
      initialized = true;
    },
    async translate(texts, sourceCode, targetCode) {
      if (!initialized) throw new Error('fake translation backend is not initialized');
      return texts.map((text) => conformanceTranslation(text, sourceCode, targetCode));
    },
    getLanguageCode(code) {
      if (!languageMap) throw new Error('fake translation backend: language map not loaded');
      const mapped = ownLanguageCode(languageMap, code);
      if (!mapped) {
        if (hasOwnLanguage(languageMap, code)) {
          throw new Error(`fake translation backend: "${code}" maps to an empty code`);
        }
        return null;
      }
      return mapped;
    },
    getSupportedLanguages() {
      return supportedLanguages(languageMap);
    },
    getBackendInfo() {
      return { model: 'fake-translation-model' };
    }
  };
}

module.exports = { createFakeTranslationBackend };
