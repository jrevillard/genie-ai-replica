'use strict';

/**
 * The man-locale guard, shared by the web suite
 * (components/gov-chat-frontend/src/__tests__/localeConsistency.test.js) and
 * the debt generator (update-debt.js). The mobile suite
 * (mobile/genie_ai_mobile/test/services/locale_consistency_test.dart)
 * mirrors this logic in Dart over the same data file.
 *
 * A locale leaf is "foreign" when it matches the shared marker vocabulary or
 * is byte-identical to its English source. The remaining debt is pinned per
 * key in man-locale-markers.json: a new offender fails, and a repaired leaf
 * must leave the pin in the same change.
 */

const fs = require('fs');
const path = require('path');

const MARKERS_PATH = path.join(
  __dirname,
  '..',
  '..',
  '..',
  '..',
  '..',
  'tests',
  'i18n-locale-markers',
  'man-locale-markers.json'
);
const MARKER_CLASSES = ['orthography', 'marshallese', 'manx', 'rawEnglish'];

function loadMarkers() {
  return JSON.parse(fs.readFileSync(MARKERS_PATH, 'utf8'));
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// The vocabulary groups are the class names themselves, so the matchers are
// built for exactly the two classes classification knows: a third group in
// the data would be silently ignored, and pretending to be generic would hide
// that.
function buildMatchers(markers) {
  const wordList = (group) => markers.vocabulary[group].words.map(escapeRegex).join('|');
  return {
    orthography: new RegExp(markers.orthography.regex, 'u'),
    marshallese: new RegExp(`\\b(${wordList('marshallese')})\\b`, 'iu'),
    manx: new RegExp(`\\b(${wordList('manx')})\\b`, 'iu')
  };
}

/** The classification, in precedence order (first match wins). */
function classifyLeaf(value, enValue, markers, matchers) {
  if (matchers.orthography.test(value)) return 'orthography';
  if (matchers.marshallese.test(value)) return 'marshallese';
  if (matchers.manx.test(value)) return 'manx';
  if (typeof enValue === 'string' && value === enValue && value.length >= markers.rawEnglishMinLength) {
    return 'rawEnglish';
  }
  return null;
}

/**
 * Every string leaf as [dotted path, value]. Objects and LISTS are walked
 * (a list element's path carries its index) so no string hides inside an
 * array-valued key. The Dart twin walks the same way.
 */
function walkLeaves(node, prefix = '', out = []) {
  if (Array.isArray(node)) {
    node.forEach((v, i) => walkLeaves(v, prefix ? `${prefix}.${i}` : `${i}`, out));
    return out;
  }
  if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) walkLeaves(v, prefix ? `${prefix}.${k}` : k, out);
    return out;
  }
  if (typeof node === 'string') out.push([prefix, node]);
  return out;
}

function getDotted(root, dotted) {
  return dotted.split('.').reduce((a, k) => (a == null ? undefined : a[k]), root);
}

/** The pinned-debt map of a locale tree against its English source. */
function scan(man, en, markers) {
  const matchers = buildMatchers(markers);
  const out = Object.fromEntries(MARKER_CLASSES.map((c) => [c, []]));
  for (const [key, value] of walkLeaves(man)) {
    const cls = classifyLeaf(value, getDotted(en, key), markers, matchers);
    if (cls) out[cls].push(key);
  }
  for (const cls of MARKER_CLASSES) out[cls].sort();
  return out;
}

/**
 * The drift between what the locale carries now and what the pin allows.
 * Any entry fails the suite. Protected subtrees may never appear at all,
 * pinned or not: they are the surfaces a previous wave already recovered.
 *
 * The pin is also held under a per-class CEILING (`budget`), which
 * update-debt.js never rewrites: growing the debt therefore takes two
 * deliberate edits (the regenerated pin AND the budget), both visible in
 * the pin diff, while a repair needs none.
 */
function debtDiff(seen, pinned, markers, platform = 'web') {
  const diff = [];
  const budget = (markers.budget && markers.budget[platform]) || {};
  for (const cls of MARKER_CLASSES) {
    const pin = new Set(pinned[cls] || []);
    const now = new Set(seen[cls]);
    for (const key of seen[cls]) if (!pin.has(key)) diff.push(`${cls}: NEW offender ${key}`);
    for (const key of pin) {
      if (!now.has(key)) diff.push(`${cls}: pinned but clean now ${key} — remove it from the pin`);
    }
    if (typeof budget[cls] !== 'number') {
      diff.push(`${cls}: no budget declared for ${platform}`);
    } else if (pin.size > budget[cls]) {
      diff.push(
        `${cls}: pin grew to ${pin.size} past its ceiling ${budget[cls]} — raise the budget deliberately or repair leaves`
      );
    }
  }
  const subtrees = markers.protectedSubtrees || [];
  for (const cls of MARKER_CLASSES) {
    for (const key of seen[cls]) {
      const subtree = subtrees.find((s) => key === s || key.startsWith(`${s}.`));
      if (subtree) diff.push(`${cls}: protected subtree offender ${key} (${subtree} may not carry foreign leaves)`);
    }
  }
  return diff;
}

module.exports = { MARKERS_PATH, loadMarkers, walkLeaves, scan, debtDiff };
