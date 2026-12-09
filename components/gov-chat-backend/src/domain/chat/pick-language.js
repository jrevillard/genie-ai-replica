// The target language the client asked for, forwarded to OPEA. It validates
// the language against its own map before use, so only a string is sent:
// anything else is dropped here rather than handed to the request model as
// something it has to reject. The normalization is the shared one
// (domain/translation/language-request): the query routes normalize the same
// field for the translation path, and two spellings of one language is how a
// request ends up refused by one path and accepted by the other.
const { normalizeRequestedLanguage } = require('../translation/language-request');

/**
 * @param {{language?: *}|undefined} context - the request's context field
 * @param {{warn: Function}|null} logger - where a dropped non-string value is
 *   reported; optional, the domain never reaches for a platform logger
 * @returns {string|undefined} the canonical language, undefined when none was asked
 */
function pickLanguage(context, logger = null) {
  const language = context?.language;
  if (language != null && typeof language !== 'string') {
    if (logger) {
      logger.warn('pickLanguage.ignored_non_string_language', {
        type: typeof language,
        isArray: Array.isArray(language)
      });
    }
  }
  // An empty language means "no language asked for", which is a normal
  // request and not something to warn about.
  return normalizeRequestedLanguage(language) || undefined;
}

module.exports = { pickLanguage };
