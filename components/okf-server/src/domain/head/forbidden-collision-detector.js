// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// #2334 WI-3 — the forbidden-collision detector: DETERMINISTIC, no LLM.
//
// A repository's own forbidden[] list can eat its good queries: a forbidden
// tag whose lemma equals a noun common in the repo's query vocabulary vetoes
// (or nearly vetoes) the very queries the repo should win (shape: forbidden
// cosine ~0.58 against queries that should pass). The advisor only sees the
// veto AFTER the kill; this detector warns BEFORE it — token/lemma overlap
// between each forbidden tag and the repo's POSITIVE queries, with the run's
// MEASURED forbidden_cosine as the evidence.
//
// Pure functions only: no DB, no LLM, no clock. The fail-soft law holds
// trivially — nothing here can fail on a model. Token matching is
// TOKEN-to-TOKEN after normalization, never substring: "art" does not
// match "start" or "partly".

// A compact stopword set: tags like 'law-of-the-sea' must not collide with
// ordinary queries on function words alone — that would mint false cards on
// perfectly clean repos. English core plus the highest-frequency true
// function words of the deployment's other first-class locales (es/pt/fr/de):
// words that never carry content in ANY of them. Deliberately NO 'die'/'est'
// (they are content words in the other languages) and no short words that
// carry meaning in English.
const STOPWORDS = new Set([
  // English
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'for',
  'from',
  'has',
  'have',
  'in',
  'is',
  'it',
  'its',
  'of',
  'on',
  'or',
  'that',
  'the',
  'to',
  'was',
  'were',
  'will',
  'with',
  // es / pt
  'de',
  'del',
  'al',
  'el',
  'los',
  'las',
  'na',
  'da',
  'do',
  'das',
  'dos',
  'em',
  'um',
  'uma',
  'por',
  'para',
  'con',
  'y',
  'o',
  'e',
  // fr
  'le',
  'la',
  'les',
  'des',
  'du',
  'un',
  'une',
  'et',
  'ou',
  // de
  'der',
  'den',
  'dem',
  'ein',
  'eine',
  'und',
  'oder',
  'auf',
  'für',
  'mit',
  'von',
  'zu'
]);

// The reword dictionary (#2334: "reword from fixed dictionary (e.g.
// noun-variant swap) or flag-for-human"). A general noun that keeps
// colliding with the corpus's own query vocabulary maps to the MORE
// SPECIFIC variant the forbidden tag likely means — swapping it in the
// tag moves the tag's embedding away from the generic vocabulary the
// queries share. Extensible; a lemma outside the dictionary produces a
// flag card (a human decision), never a guess.
const NOUN_VARIANTS = {
  act: 'legislation',
  analysis: 'analytics',
  art: 'artwork',
  case: 'lawsuit',
  history: 'historiography',
  model: 'ai-model',
  play: 'gameplay'
};

/**
 * Diacritic fold (NFD + strip combining marks + ß→ss): accented corpora
 * must not fragment into junk tokens ('número' is one token, not
 * ['n','mero'] — the fragment 'n' once cross-matched unrelated words and
 * minted false cards).
 */
function foldDiacritics(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/ß/g, 'ss');
}

/**
 * The ONE word pipeline every consumer shares (#2334 /simplify — the
 * drift class that already bit once): fold → lowercase → split on
 * non-alphanumerics (apostrophes survive inside a token) → strip edge
 * apostrophes → drop empties. tokenize adds the stopword/length law on
 * top; proposalFor needs the raw words so the reword suggestion can
 * rebuild the original tag.
 */
function splitWords(text) {
  return foldDiacritics(text)
    .toLowerCase()
    .split(/[^a-z0-9']+/)
    .map((t) => t.replace(/^'+|'+$/g, ''))
    .filter(Boolean);
}

/**
 * Lowercase, fold diacritics, split on non-alphanumerics, drop stopwords,
 * empties and single-character fragments. Deterministic; null/undefined → [].
 */
function tokenize(text) {
  return splitWords(text).filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

/**
 * Conservative lemma: possessive strip, ies→y, es after s/x/z/ch, plain
 * trailing-s plural. Deliberately refuses to mangle 'analysis'/'status'
 * (the is/us endings are protected). Under-matching is safe; over-matching
 * would mint false cards.
 */
function lemmatize(token) {
  let t = String(token || '').toLowerCase();
  if (!t) return '';
  if (t.length > 2 && t.endsWith("'s")) t = t.slice(0, -2);
  if (t.length > 4 && t.endsWith('ies')) return t.slice(0, -3) + 'y';
  if (t.length > 3 && t.endsWith('es') && /[sxzch]$/.test(t.slice(0, -2))) return t.slice(0, -2);
  if (t.length > 3 && t.endsWith('s') && !/(ss|us|is)$/.test(t)) return t.slice(0, -1);
  return t;
}

/**
 * THE #2303 lost-positive predicate — one definition for the family
 * (#2334 /simplify: the cards and the explain payload's failure
 * classification must agree on what "lost" means, so the detector owns it
 * and explainSuiteFailures calls it). A positive is lost when the
 * under-test did not win it: gate-era rows carry under_test_wins_head;
 * legacy rows (the field absent) are lost when the gate did not claim
 * them. Error rows never count lost. Non-positives are not lost.
 */
function lostPositive(row) {
  if (row.kind !== 'positive' || row.error) return false;
  if (row.under_test_wins_head === false) return true;
  if (row.under_test_wins_head === undefined) return row.head_claimed !== true;
  return false;
}

/**
 * #2332 /simplify — THE steal predicate, exported beside lostPositive:
 * the drift law (total_stolen == sum(summary.steals)) forbids the matrix,
 * the run summary and the failure classification from disagreeing on what
 * a steal IS. A steal is a lost positive (the family predicate above)
 * whose rank winner is ANOTHER repository — a self margin-kill is not a
 * steal.
 */
function isSteal(row, repoId) {
  return lostPositive(row) && !!row.winner && row.winner !== repoId;
}

/**
 * #2338 WI-7 — THE claimed-negative predicate (the third family predicate,
 * beside lostPositive/isSteal): a row the under-test WRONGLY claimed — any
 * non-positive kind whose gate claimed it. The drift law's third member:
 * the explain's failing set, the four-way accounting and the six-class
 * classifier must agree on what "wrongly claimed" means. Junk rows are
 * not claimed.
 */
function claimedNegative(row) {
  return !!row && !!row.kind && row.kind !== 'positive' && !!row.head_claimed;
}

/**
 * The card's proposal: reword (every colliding lemma of the tag has a
 * dictionary variant — swap each and name the swaps) or flag (a human
 * decision). One proposal per card; the tag is the remedy's subject.
 * Words come from splitWords, so a tag always recognizes its own tokens
 * by construction.
 */
function proposalFor(tag, tagLemmas) {
  const words = splitWords(tag);
  const swaps = [];
  const missing = [];
  for (const word of words) {
    const lem = lemmatize(word);
    if (!tagLemmas.includes(lem)) continue; // non-colliding word stays
    // own-property check: a tag literally named 'constructor' must flag
    // for a human, never inherit Object.prototype.constructor into a
    // reword suggestion (the security-review round's note, FIXED).
    const variant = Object.prototype.hasOwnProperty.call(NOUN_VARIANTS, lem) ? NOUN_VARIANTS[lem] : undefined;
    if (variant) swaps.push([word, variant]);
    else missing.push(word);
  }
  // A minted card guarantees non-empty tagLemmas, and every tag lemma
  // traces to a word present in `words` — so this branch always carries
  // the missing names when it fires.
  if (missing.length || !swaps.length) {
    return {
      kind: 'flag',
      tag,
      note: 'no dictionary variant for "' + missing.join('", "') + '" — needs a human decision'
    };
  }
  const suggestion = words.map((w) => {
    const hit = swaps.find(([from]) => from === w);
    return hit ? hit[1] : w;
  });
  return {
    kind: 'reword',
    tag,
    suggestion: suggestion.join('-'),
    note: 'swap the colliding noun: ' + swaps.map(([a, b]) => `${a} -> ${b}`).join(', ')
  };
}

/**
 * Detect forbidden-tag collisions against a run's rows.
 *
 * Only POSITIVE rows can collide: a forbidden tag matching the repo's
 * failing NEGATIVES is the tag WORKING (the advisor proposed it to cover
 * exactly those rows) — counting it would manufacture a self-sabotage
 * signal that does not exist. Negatives a card's tag covers are counted
 * read-only in `negatives_covered`.
 *
 * @param {Array} rows — a run's payload.results[] (query/kind/
 *   under_test_wins_head/head_claimed/error/forbidden_cosine/tag_veto);
 *   junk rows are skipped, everything is tolerant.
 * @param {Array} forbiddenTags — the repo's frontmatter forbidden[] (or any
 *   tag list to test); junk entries are skipped.
 * @returns {Array} cards — one per colliding tag:
 *   { forbidden_tag, colliding_queries: [{query, kind, lost,
 *     forbidden_cosine, tag_veto}], negatives_covered, max_cosine,
 *     proposal }. max_cosine is MEASURED (the max forbidden_cosine the run
 *   recorded on the colliding POSITIVE rows), null when no row carried
 *   one. Cards appear in tag order, colliding queries in row order —
 *   deterministic.
 */
function detectForbiddenCollisions(rows, forbiddenTags) {
  // the tags guard first — the common empty-forbidden case must not pay
  // the O(rows) filter just to produce [].
  const tags = (Array.isArray(forbiddenTags) ? forbiddenTags : []).filter((t) => typeof t === 'string' && t.trim());
  if (!tags.length) return [];
  const list = (Array.isArray(rows) ? rows : []).filter((r) => r && typeof r.query === 'string' && r.query);
  if (!list.length) return [];
  // per-row lemma sets, computed once — the rows are the big side.
  const rowLemmas = list.map((r) => new Set(tokenize(r.query).map(lemmatize)));
  const cards = [];
  for (const tag of tags) {
    const tagLemmas = [...new Set(tokenize(tag).map(lemmatize))];
    if (!tagLemmas.length) continue;
    const positives = [];
    let negativesCovered = 0;
    list.forEach((r, i) => {
      const set = rowLemmas[i];
      if (!tagLemmas.some((l) => set.has(l))) return; // token equality, never substring
      if (r.kind === 'positive') {
        positives.push({
          query: r.query,
          kind: r.kind,
          lost: lostPositive(r),
          forbidden_cosine: typeof r.forbidden_cosine === 'number' ? r.forbidden_cosine : null,
          tag_veto: r.tag_veto || null
        });
      } else {
        negativesCovered += 1;
      }
    });
    if (!positives.length) continue; // the tag covering only negatives is working, not sabotaging
    const measured = positives.map((c) => c.forbidden_cosine).filter((c) => c !== null);
    cards.push({
      forbidden_tag: tag,
      colliding_queries: positives,
      negatives_covered: negativesCovered,
      max_cosine: measured.length ? Math.max(...measured) : null,
      proposal: proposalFor(tag, tagLemmas)
    });
  }
  return cards;
}

module.exports = { tokenize, lemmatize, lostPositive, isSteal, claimedNegative, detectForbiddenCollisions };
