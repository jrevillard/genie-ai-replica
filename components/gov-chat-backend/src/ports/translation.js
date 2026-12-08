// The translation capability the chat and translation domains need: turn
// text into another language through whichever backend the deployment runs.
//
// Every member is a METHOD (the service's startup shape check reads
// `typeof ... === 'function'`); a member exposed as a getter property does
// not satisfy this port.
//
// @typedef {Object} TranslationBackend
// @property {() => Promise<void>} init
//   Load the model (spawns the worker for the CPU one). Rejects when the
//   backend cannot serve; the caller refuses to start on a configured GPU.
// @property {(texts: string[], sourceLangCode: string, targetLangCode: string) => Promise<string[]>} translate
//   Translate each text, resolving in input order. The codes are the
//   MODEL-specific ones (eng_Latn, fra_Latn) produced by the service's
//   resolution, never the caller's canonical 'en'/'fr'.
// @property {(code: string) => string|null} getLanguageCode
//   The model code for a canonical language, null when the map lacks it.
//   Throws when the map is not loaded or maps the language to an empty
//   code: those are server-side defects, never "unknown language".
// @property {() => Object} getSupportedLanguages
//   The languages this backend can serve.
// @property {() => Object} getBackendInfo
//   Type, model id and readiness of the connector (the cache key reads its
//   model id).
//
// Two connectors exist (adapters/vllm and adapters/cpu-translation); the
// translation service selects one at startup. Host injection is the
// migration's remaining step.
module.exports = {};
