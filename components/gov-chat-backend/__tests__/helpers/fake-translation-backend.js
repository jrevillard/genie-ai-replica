'use strict';

// The in-memory translation backend: the port's reference fake, used by tests
// that need a TranslationBackend (src/ports/translation.js) without spawning a
// worker or dialling a model. It carries the port's contract: language-map
// lookups (including the shipped-map defect), init gating and in-order
// translations tagged with the model-specific codes it received (the
// convention the conformance fixtures share).
function createFakeTranslationBackend({ unhealthy = false, mapDefect } = {}) {
  let languageMap = { am: 'amh_Ethi', ar: 'arb_Arab', en: 'eng_Latn', fr: 'fra_Latn' };
  if (mapDefect === 'unloaded') languageMap = null;
  else if (mapDefect === 'empty') languageMap = { ...languageMap, en: '' };
  let initialized = false;

  return {
    async init() {
      if (unhealthy) throw new Error('fake translation backend is unavailable');
      initialized = true;
    },
    async translate(texts, sourceCode, targetCode) {
      if (!initialized) throw new Error('fake translation backend is not initialized');
      return texts.map((text) => `${sourceCode}>${targetCode}:${text.toUpperCase()}`);
    },
    getLanguageCode(code) {
      if (!languageMap) throw new Error('fake translation backend: language map not loaded');
      if (!Object.prototype.hasOwnProperty.call(languageMap, code)) return null;
      const mapped = languageMap[code];
      if (!mapped) throw new Error(`fake translation backend: "${code}" maps to an empty code`);
      return mapped;
    },
    getSupportedLanguages() {
      return { ...(languageMap || {}) };
    },
    getBackendInfo() {
      return { type: 'fake', model: 'fake-translation-model', initialized };
    }
  };
}

module.exports = { createFakeTranslationBackend };
