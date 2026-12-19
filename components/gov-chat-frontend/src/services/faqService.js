// The help panel's read: the bundled FAQ document. Translation is owned by
// okfTranslationService (translateFaq) — the sidebar renders the markdown
// itself and distinguishes "could not load" from "could not translate" by
// hand.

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
  }
};
