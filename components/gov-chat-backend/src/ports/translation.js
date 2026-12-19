// The translation capability the chat and translation domains need: turn
// text into another language through whichever backend the deployment runs.
//
// Every member must be a function when read: the service's startup shape
// check reads `typeof backend[method] === 'function'`, which a plain method
// satisfies and a getter returning a function also satisfies (the getter is
// invoked). A getter that returns a non-function is rejected.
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
<<<<<<< HEAD
// @property {() => Object} getBackendInfo
//   The connector's identity and, when it has one, its supervisor state:
//   `model` is the cache-relevant model id (the cache key is one consumer);
//   `type`, `initialized`, `workerReady`, `respawnAttempts` and `gaveUp` are
//   read by /api/health (a second production consumer) and are OPTIONAL —
//   a backend without a worker supervisor leaves them undefined, reported
//   as null.
=======
// @property {() => {model?: string}} getBackendInfo
//   The cache-relevant identity of the connector: its model id. The cache
//   key is the only production consumer.
>>>>>>> origin/main
//
// Two connectors exist (adapters/vllm and adapters/cpu-translation); the
// translation service selects one at startup. Host injection is the
// migration's remaining step.
module.exports = {};
