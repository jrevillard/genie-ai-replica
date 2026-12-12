/**
 * okfTranslationService — #2594: the OKF browser's client-direct translation.
 *
 * Translates repository content to the selected UI locale through the
 * EXISTING translation endpoints (`translate`, `translate/markdown`), in the
 * same call shape the FAQ surface ships (RightSideBarComponent):
 * `source_lang: 'en'` as a constant. The deployment's content-language knob
 * (DOCUMENT_INGESTION_LANGUAGE) lives server-side — it governs ingestion and
 * is not this client's to know; the FAQ precedent is the contract.
 *
 * Fallback-first: a failed, refused (400) or empty response keeps the
 * English original and reports ok:false. Reading a concept is never blocked
 * by the translator — the citizen always gets the original rather than an
 * error, and the store's flag lets the dialog say so.
 *
 * The in-session memo (plain Maps, successes only) makes a repeat read of
 * the same (concept, locale) or (title, locale) — back/forward navigation,
 * revisited tree pages — cost zero round trips. Cross-session repeats are
 * absorbed by the backend's permanent Redis cache.
 */

import httpService from './httpService';

/** The FAQ constant — see the module doc. */
export const SOURCE_LANG = 'en';

/** True only for a locale the browser should translate INTO. */
export function needsTranslation(locale) {
  return typeof locale === 'string' && locale !== '' && locale !== SOURCE_LANG;
}

// Module-state memos, keyed per locale. Successes only — a failure must be
// retryable (the translator may be back on the next read).
const bodyMemo = new Map(); // `${locale}:${repoId}:${conceptId}` -> { ok, text }
const titleMemo = new Map(); // `${locale}:${title}` -> { ok, text }

/**
 * Translate one concept's markdown body.
 *
 * @param {string} repoId - The holding repo (memo key component).
 * @param {string} conceptId - The concept (memo key component).
 * @param {string} markdown - The English body as stored.
 * @param {string} locale - The selected UI locale.
 * @returns {Promise<{ok: boolean, text: string}>} ok:false carries the
 *   original text — the caller renders it unchanged.
 */
export async function translateConceptBody(repoId, conceptId, markdown, locale) {
  if (!needsTranslation(locale) || !markdown) return { ok: false, text: markdown || '' };
  const key = `${locale}:${repoId}:${conceptId}`;
  const hit = bodyMemo.get(key);
  if (hit) return hit;
  let result;
  try {
    const res = await httpService.post('translate/markdown', {
      markdown,
      source_lang: SOURCE_LANG,
      target_lang: locale
    });
    const translated = res && res.data && res.data.translated_markdown;
    result =
      typeof translated === 'string' && translated.length > 0
        ? { ok: true, text: translated }
        : { ok: false, text: markdown };
  } catch {
    // The refusal and the outage land in the same arm: the original, kept.
    result = { ok: false, text: markdown };
  }
  if (result.ok) bodyMemo.set(key, result);
  return result;
}

/**
 * Translate a batch of display titles (tree rows) in ONE endpoint call.
 *
 * @param {string[]} titles - The English titles, index-aligned.
 * @param {string} locale - The selected UI locale.
 * @returns {Promise<Array<{ok: boolean, text: string}>>} Index-aligned; a
 *   failed/missing item carries the original.
 */
export async function translateTitles(titles, locale) {
  if (!Array.isArray(titles) || titles.length === 0) return [];
  if (!needsTranslation(locale)) return titles.map((t) => ({ ok: false, text: t }));
  // Dedupe within the batch through the memo: a title seen in an earlier
  // page (or earlier in THIS batch) costs nothing.
  const pending = [];
  const seen = new Set();
  for (const t of titles) {
    const key = `${locale}:${t}`;
    if (!titleMemo.has(key) && !seen.has(key)) {
      seen.add(key);
      pending.push(t);
    }
  }
  if (pending.length > 0) {
    let translated = null;
    try {
      const res = await httpService.post('translate', {
        texts: pending,
        source_lang: SOURCE_LANG,
        target_lang: locale
      });
      const rows = res && res.data && res.data.translated_texts;
      translated = Array.isArray(rows) ? rows : null;
    } catch {
      translated = null;
    }
    pending.forEach((t, i) => {
      const hit = translated && typeof translated[i] === 'string' && translated[i].length > 0;
      if (hit) titleMemo.set(`${locale}:${t}`, { ok: true, text: translated[i] });
    });
  }
  // Map the caller's indexes through the memo — misses keep the original.
  return titles.map((t) => {
    const hit = titleMemo.get(`${locale}:${t}`);
    return hit ? { ...hit } : { ok: false, text: t };
  });
}

export default { SOURCE_LANG, needsTranslation, translateConceptBody, translateTitles };
