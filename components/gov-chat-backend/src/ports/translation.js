// The translation capability the chat and translation domains need: turn
// text into another language through whichever backend the deployment runs.
//
// @typedef {Object} TranslationBackend
// @property {() => Promise<void>} init
//   Load the model (spawns the worker for the CPU one). Rejects when the
//   backend cannot serve; the caller refuses to start on a configured GPU.
// @property {(texts: string[], sourceLang: string, targetLang: string) => Promise<string[]>} translate
//   Translate each text, resolving in input order.
// @property {(sourceLang: string, targetLang: string) => void} resolveLanguagePair
//   Validates the pair against the loaded map and raises the refusal the
//   routes answer with a 400.
// @property {() => Object} getSupportedLanguages
//   The languages this backend can serve.
//
// Two connectors exist (adapters/vllm and adapters/cpu-translation); the
// translation service chooses one and the host injects it.
module.exports = {};
