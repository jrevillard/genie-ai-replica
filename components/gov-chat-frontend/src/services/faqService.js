<<<<<<< HEAD
// The help panel's read: the bundled FAQ document. Translation is owned by
// okfTranslationService (translateFaq) — the sidebar renders the markdown
// itself and distinguishes "could not load" from "could not translate" by
// hand.
=======
// The help panel's two reads: the bundled FAQ document and its translation.
// Both ride native fetch because the caller renders the markdown itself and
// distinguishes "could not load" from "could not translate" by hand.
>>>>>>> origin/main

export default {
  /**
   * Read the FAQ markdown shipped with the frontend.
   * @returns {Promise<string>} The markdown
   */
  async loadFaqMarkdown() {
    const response = await fetch('/FAQ.md');
    if (!response.ok) {
      throw new Error('FAQ.md not found');
    }
    return response.text();
<<<<<<< HEAD
=======
  },

  /**
   * Translate a markdown document into the interface language.
   * @param {string} markdown - The English source
   * @param {string} targetLocale - Interface locale
   * @param {string} authToken - Bearer token for the translation route
   * @returns {Promise<string|null>} The translation, or null when none was produced
   */
  async translateMarkdown(markdown, targetLocale, authToken) {
    try {
      const response = await fetch('/api/translate/markdown', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`
        },
        body: JSON.stringify({
          markdown,
          source_lang: 'en',
          target_lang: targetLocale
        })
      });

      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }

      const data = await response.json();
      // A translation is a non-empty string. A response that carries nothing
      // usable is not a translation: the caller keeps the English original.
      if (typeof data.translated_markdown !== 'string' || data.translated_markdown.length === 0) {
        console.error('Translation response carried no translated markdown.');
        return null;
      }
      return data.translated_markdown;
    } catch (error) {
      console.error('Translation failed:', error);
      return null;
    }
>>>>>>> origin/main
  }
};
