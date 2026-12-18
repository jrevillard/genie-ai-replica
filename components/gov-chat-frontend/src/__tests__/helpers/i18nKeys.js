'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Shared i18n key-extraction primitives for the contract suites
 * (localeConsistency, okf-surface-i18n-contract, admin-surface-i18n-contract,
 * okf-laberrors-contract — review 84591: three private copies of the same
 * extraction stack had to agree by discipline; now they agree by import).
 */

/** All leaf paths of a locale tree, dot-joined. */
function flattenKeys(obj, prefix = '') {
  const keys = [];
  for (const [k, v] of Object.entries(obj)) {
    const p = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) keys.push(...flattenKeys(v, p));
    else keys.push(p);
  }
  return keys;
}

/** Dotted-path lookup that treats null/undefined misses the same. */
function deepGet(o, dotted) {
  return dotted.split('.').reduce((a, k) => (a == null ? undefined : a[k]), o);
}

/**
 * Files under a surface spec: a file path is returned as-is; a directory is
 * walked recursively for .vue/.js files (missing paths are skipped, so a
 * surface that has not shipped yet is not an error).
 */
function filesUnder(src, p, acc = []) {
  const full = path.join(src, p);
  if (!fs.existsSync(full)) return acc;
  if (fs.statSync(full).isFile()) {
    acc.push(full);
    return acc;
  }
  for (const e of fs.readdirSync(full, { withFileTypes: true })) {
    const f = path.join(full, e.name);
    if (e.isDirectory()) filesUnder(src, path.relative(src, f), acc);
    else if (/\.(vue|js)$/.test(e.name)) acc.push(f);
  }
  return acc;
}

/**
 * Every catalogue key referenced through a LITERAL translate()/$t() call in
 * the given files, as a Map key -> `file:line` of its first reference.
 * Comments are stripped before scanning (a commented-out call site is not a
 * live reference — the same rule localeConsistency applies), so all suites
 * that share this helper count the same call sites. The pattern decides the
 * namespace: pass /(translate|\$t)\(\s*['"`](okf[A-Za-z0-9_.]*)['"`]/ to
 * anchor on okf.*, or the prefix-free form for whole-surface contracts.
 *
 * The scan runs over the WHOLE source, not line by line (#2886/#2893): the
 * patterns separate the call from its key with \s*, which spans newlines, so
 * a key authored on its own line after `translate(` is a live reference like
 * any other. A per-line scan silently dropped those call sites from every
 * contract that imports this helper, shrinking the guarded set while the
 * pinned count stayed green.
 */
function extractLiteralKeys(files, pattern, base) {
  // matchAll requires a global regex; accept plain patterns from callers.
  const re = pattern.global ? pattern : new RegExp(pattern.source, pattern.flags + 'g');
  const literal = new Map();
  for (const f of files) {
    const src = fs
      .readFileSync(f, 'utf8')
      // Blank a block comment WITHOUT eating its newlines: the reported
      // `file:line` is counted in this stripped text, and collapsing a
      // multi-line comment to one space shifted every line below it.
      .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
      .replace(/(^|[^:])\/\/[^\n]*/g, '$1 ');
    for (const m of src.matchAll(re)) {
      if (!literal.has(m[1])) {
        const line = src.slice(0, m.index).split('\n').length;
        literal.set(m[1], `${path.relative(base, f)}:${line}`);
      }
    }
  }
  return literal;
}

/**
 * The keys of `used` the catalogue does not carry as non-empty strings. One
 * definition shared by the per-key assertion and the tracked-set ratchet of
 * every contract suite, so the two can never disagree about what "missing"
 * means.
 */
function missingCatalogueKeys(used, catalogue) {
  return used.filter((k) => {
    const v = deepGet(catalogue, k);
    return typeof v !== 'string' || v.length === 0;
  });
}

/**
 * Keys the whole-source extraction (#2886/#2893) finds referenced but the en
 * catalogue does not carry yet (#2913). They are PRE-EXISTING gaps, not
 * regressions of the extraction: each is a live translate() call site
 * rendering its English fallback in every locale.
 *
 * ONE SET PER SUITE, and each ratchet asserts exact equality against its own
 * measured remainder: a new gap fails the suite, a key that gets catalogued
 * fails until its line is removed, and a key whose call site disappears also
 * fails (a shared set with an intersection filter could hide that last case
 * forever). Never add a key to silence a NEW failure: fix it or file it
 * first.
 */
const KNOWN_MISSING_ADMIN_KEYS = new Set(['admin.operations.runSecurityScan.skipped', 'details.confirm.killCrawl']);

const KNOWN_MISSING_OKF_KEYS = new Set([
  'okf.editor.autocorrect.staleAfterTip',
  'okf.glossary.cloneSource',
  'okf.publish.piiScanError',
  'okf.steps.publish.noFrontmatter',
  'okf.testingLab.advisor.none',
  'okf.testingLab.error.runTimeout',
  'okf.testingLab.suites.batchEmpty',
  'okf.testingLab.teach.explainNone',
  'okf.validation.tip.list'
]);

module.exports = {
  flattenKeys,
  deepGet,
  filesUnder,
  extractLiteralKeys,
  missingCatalogueKeys,
  KNOWN_MISSING_ADMIN_KEYS,
  KNOWN_MISSING_OKF_KEYS
};
