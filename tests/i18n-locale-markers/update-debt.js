#!/usr/bin/env node
'use strict';

/**
 * Regenerate the pinned man-locale debt from the current locale files.
 *
 *   node tests/i18n-locale-markers/update-debt.js
 *
 * Run it ONLY after a deliberate change: a translation repair (the pin
 * shrinks), a new marker (the pin may reclassify), or a locale wave that
 * added foreign leaves (the pin grows — visible in review on purpose, see
 * the note in man-locale-markers.json). The suites then assert the file
 * against the pin; committing the regenerated pin together with the locale
 * change is what keeps the ratchet honest.
 */

const fs = require('fs');
const path = require('path');
const {
  MARKERS_PATH,
  loadMarkers,
  scan
} = require('../../components/gov-chat-frontend/src/__tests__/helpers/man-locale-guard');

const ROOT = path.join(__dirname, '..', '..');

function loadJsLocale(relPath) {
  const src = fs.readFileSync(path.join(ROOT, relPath), 'utf8').replace(/export default/, 'module.exports =');
  const mod = { exports: {} };
  new Function('module', src)(mod);
  return mod.exports;
}

function loadDartLocale(relPath, declaration) {
  const src = fs
    .readFileSync(path.join(ROOT, relPath), 'utf8')
    .replace(new RegExp(`const Map<String, dynamic> ${declaration} =`), 'module.exports =')
    .replace(/;\s*$/, '');
  const mod = { exports: {} };
  new Function('module', src)(mod);
  return mod.exports;
}

const markers = loadMarkers();
markers.debt.web = scan(
  loadJsLocale('components/gov-chat-frontend/src/i18n/locales/man.js'),
  loadJsLocale('components/gov-chat-frontend/src/i18n/locales/en.js'),
  markers
);
markers.debt.mobile = scan(
  loadDartLocale('mobile/genie_ai_mobile/lib/i18n/locales/man.dart', 'manLocale'),
  loadDartLocale('mobile/genie_ai_mobile/lib/i18n/locales/en.dart', 'enLocale'),
  markers
);
// Keep short arrays on one line (prettier does), so a regeneration's diff
// carries only the debt itself. The rewrite is regex-based, so it is applied
// only when it round-trips: an entry containing a comma or a bracket falls
// back to the plain output instead of being silently mangled.
const plain = JSON.stringify(markers, null, 2);
const collapsed = plain.replace(
  /("protectedSubtrees": )\[([^\]]*)\]/s,
  (_, head, body) =>
    `${head}[${body
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean)
      .join(', ')}]`
);
const json = JSON.stringify(JSON.parse(collapsed)) === JSON.stringify(markers) ? collapsed : plain;
fs.writeFileSync(MARKERS_PATH, `${json}\n`);
for (const platform of ['web', 'mobile']) {
  const counts = Object.fromEntries(Object.entries(markers.debt[platform]).map(([k, v]) => [k, v.length]));
  console.log(`${platform}: ${JSON.stringify(counts)}`);
}
