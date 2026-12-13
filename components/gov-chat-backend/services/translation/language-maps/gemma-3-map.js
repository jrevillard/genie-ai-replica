/**
 * Gemma-3 Language Map
 *
 * Model: google/gemma-3-4b-it or google/gemma-3-1b-it
 * Code Format: ISO 639-1 (2-letter codes)
 * Model Type: gemma
 *
 * Gemma-3 is a general-purpose LLM that can be used for translation via prompt engineering.
 * It uses ISO 639-1 language codes.
 * Reference: https://huggingface.co/google/gemma-3-4b-it
 *
 * The languages, the codes the model is asked for and the language names all
 * come from the language registry (language-registry.json), the single source
 * of the language list shared with the chatqna service. This module only adds
 * what is specific to the model: its name, its type, its code format and the
 * prompt template.
 *
 * Request format:
 * {
 *   model: "google/gemma-3-4b-it",
 *   messages: [{
 *     role: "user",
 *     content: "Translate the following text from English to French. Only return the translation, no explanation.\n<Any passage that is not in English is in the text on purpose (quoted statutes, foreign-language names, terms of art). Translate ONLY the English text; copy every passage in another language through verbatim, unchanged, in its original script.>\n\nText: Hello"
 *   }],
 *   temperature: 0.3,
 *   max_tokens: 4096
 * }
 */

const { modelCodes, languageNames } = require('./language-registry');

module.exports = {
  modelName: 'gemma-3-4b-it',
  modelType: 'gemma',
  codeFormat: 'ISO-639-1',

  // Language code mappings from ISO 639-1 to ISO 639-1 (identity mapping)
  // Gemma-3 supports multilingual tasks via prompting
  languageMap: { ...modelCodes('gemma-3') },

  // Gemma-3 requires prompt-based translation. #2593 — the preserve
  // instruction rides EVERY prompt (see ../preserve-instruction.js):
  // non-source text in a document is there on purpose and passes through
  // verbatim; only the source language is translated.
  promptTemplate: (sourceCode, targetCode, sourceLangName, targetLangName, text) => {
    const { preserveInstruction } = require('../preserve-instruction');
    return (
      `Translate the following text from ${sourceLangName} to ${targetLangName}. Only return the translation, no explanation.\n` +
      `${preserveInstruction(sourceLangName)}\n\nText: ${text}`
    );
  },

  // Language names for prompt generation, from the registry's single source
  languageNames: languageNames()
};
