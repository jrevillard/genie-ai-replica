/**
 * okfTranslationService — #2594: the OKF browser's client-direct translation.
 *
 * Translates repository content to the selected UI locale through the
 * EXISTING translation endpoints (`translate`, `translate/markdown`), in the
 * same call shape the FAQ surface consumes (translateFaq — the sidebar migrated):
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

import { assertApiClient } from '../ports/api-client';
import httpApiClient from '../adapters/http';

/** The FAQ constant — see the module doc. */
export const SOURCE_LANG = 'en';

const apiClient = assertApiClient(httpApiClient, ['create']);

/**
 * Bounded wait per translation call. Concept bodies run two orders larger
 * than the FAQ body this call shape was built for, and a hung translator
 * must never park the reader's spinner: a call that exceeds the budget is
 * a fallback (the English original, kept) like any other failure.
 */
const TRANSLATE_TIMEOUT_MS = 60000;

/** The options every call carries: the interceptor's error toast stays off
 * (a refused or dead translator is an EXPECTED fallback here — the FAQ
 * precedent never toasted) and the wait is bounded. */
const CALL_OPTIONS = { silent: true, timeout: TRANSLATE_TIMEOUT_MS };

/** True only for a locale the browser should translate INTO. */
export function needsTranslation(locale) {
  return typeof locale === 'string' && locale !== '' && locale !== SOURCE_LANG;
}

// Module-state memos, keyed per locale. Successes only — a failure must be
// retryable (the translator may be back on the next read).
// bodyMemo holds FULL translated documents (up to the concept ceiling, two
// orders larger than the FAQ body this shape was built for), so it is an
// LRU bounded at ~a browsing session's working set; titleMemo holds short
// strings and stays unbounded.
const BODY_MEMO_CAP = 100;
const bodyMemo = new Map();
// #2597 — the FAQ memo: one FAQ document per deployment, so the key is
// just the locale.
const faqMemo = new Map(); // `faq:${locale}` -> { ok, text }
const titleMemo = new Map(); // `${locale}:${title}` -> { ok, text }
function memoBody(key, value) {
  bodyMemo.delete(key);
  bodyMemo.set(key, value);
  if (bodyMemo.size > BODY_MEMO_CAP) {
    const oldest = bodyMemo.keys().next().value;
    bodyMemo.delete(oldest);
  }
}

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
<<<<<<< HEAD
// The one markdown-translate call both memoized arms share: the endpoint,
// payload, non-empty validation and the warn-traced failure. `label` names
// the caller in the warn (ops needs to tell a dead backend from an
// unsupported locale).
async function translateMarkdownDoc(markdown, locale, label) {
  try {
    const res = await apiClient.create(
      'translate/markdown',
      { markdown, source_lang: SOURCE_LANG, target_lang: locale },
      CALL_OPTIONS
    );
    const translated = res && res.data && res.data.translated_markdown;
    return typeof translated === 'string' && translated.length > 0
      ? { ok: true, text: translated }
      : { ok: false, text: markdown };
  } catch (err) {
    // The refusal and the outage land in the same arm: the original, kept.
    console.warn(
      `[okfTranslationService] translate/markdown failed for ${label}:`,
      (err && err.status) || 'no status',
      (err && err.message) || err
    );
    return { ok: false, text: markdown };
  }
}

=======
>>>>>>> origin/main
export async function translateConceptBody(repoId, conceptId, markdown, locale) {
  if (!needsTranslation(locale) || !markdown) return { ok: false, text: markdown || '' };
  const key = `${locale}:${repoId}:${conceptId}`;
  const hit = bodyMemo.get(key);
  // A COPY — the memo entry must not alias into a caller that mutates the
  // result (translateTitles has always copied; this arm matches it) — and a
  // hit refreshes recency.
  if (hit) {
    bodyMemo.delete(key);
    bodyMemo.set(key, hit);
    return { ...hit };
  }
<<<<<<< HEAD
  const result = await translateMarkdownDoc(markdown, locale, `${repoId}/${conceptId}`);
=======
  let result;
  try {
    const res = await apiClient.create(
      'translate/markdown',
      { markdown, source_lang: SOURCE_LANG, target_lang: locale },
      CALL_OPTIONS
    );
    const translated = res && res.data && res.data.translated_markdown;
    result =
      typeof translated === 'string' && translated.length > 0
        ? { ok: true, text: translated }
        : { ok: false, text: markdown };
  } catch (err) {
    // The refusal and the outage land in the same arm: the original, kept
    // — but the failure leaves a trace (ops needs to tell a dead backend
    // from an unsupported locale).
    console.warn(
      `[okfTranslationService] translate/markdown failed for ${repoId}/${conceptId}:`,
      (err && err.status) || 'no status',
      (err && err.message) || err
    );
    result = { ok: false, text: markdown };
  }
>>>>>>> origin/main
  if (result.ok) memoBody(key, result);
  return result;
}

/**
 * Translate the FAQ document (#2597 — the sidebar migrated onto this arm;
 * its own raw fetch was a parallel implementation of this exact contract).
 * One FAQ document per deployment: the memo key is the locale alone.
 *
 * @param {string} markdown - The English FAQ as fetched.
 * @param {string} locale - The selected UI locale.
 * @returns {Promise<{ok: boolean, text: string}>} ok:false carries the
 *   original text — the caller renders it unchanged and says so.
 */
export async function translateFaq(markdown, locale) {
  if (!needsTranslation(locale) || !markdown) return { ok: false, text: markdown || '' };
  const key = `faq:${locale}`;
  const hit = faqMemo.get(key);
  // uncapped and never iterated — no recency refresh to mimic (titleMemo's
  // read shape, not bodyMemo's bounded-LRU one)
  if (hit) return { ...hit };
<<<<<<< HEAD
  const result = await translateMarkdownDoc(markdown, locale, `faq/${locale}`);
=======
  let result;
  try {
    const res = await apiClient.create(
      'translate/markdown',
      { markdown, source_lang: SOURCE_LANG, target_lang: locale },
      CALL_OPTIONS
    );
    const translated = res && res.data && res.data.translated_markdown;
    result =
      typeof translated === 'string' && translated.length > 0
        ? { ok: true, text: translated }
        : { ok: false, text: markdown };
  } catch (err) {
    console.warn(
      `[okfTranslationService] translate/markdown failed for faq/${locale}:`,
      (err && err.status) || 'no status',
      (err && err.message) || err
    );
    result = { ok: false, text: markdown };
  }
>>>>>>> origin/main
  if (result.ok) faqMemo.set(key, result);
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
      const res = await apiClient.create(
        'translate',
        { texts: pending, source_lang: SOURCE_LANG, target_lang: locale },
        CALL_OPTIONS
      );
      const rows = res && res.data && res.data.translated_texts;
      translated = Array.isArray(rows) ? rows : null;
    } catch (err) {
      console.warn(
        '[okfTranslationService] batch title translate failed:',
        (err && err.status) || 'no status',
        (err && err.message) || err
      );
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

export default { SOURCE_LANG, needsTranslation, translateConceptBody, translateFaq, translateTitles };
