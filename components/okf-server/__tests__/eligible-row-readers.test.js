'use strict';
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
/**
 * #2698 — the eligible-row census, ENFORCED instead of narrated.
 *
 * The predicate `m.repo_id == @r AND m.index_status != "rejected"` was written
 * out at eight sites; a comment beside one of them claimed to census the
 * others and went stale silently. This test walks the component's source and
 * pins WHICH files read the eligible rows, so a new reader fails here until it
 * either routes through concept-meta-service's ELIGIBLE_ROW (or the pager) or
 * is added to the list below with its reason.
 *
 * The precedent is egress-ingress-contract.test.js / safe-frontmatter.test.js:
 * a source sweep as a contract, because a census in prose cannot fail.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OWNER = path.join('services', 'concept-meta-service.js');

/**
 * Every file that reads the eligible rows, and why it is allowed to.
 * A file that reads the collection some other way (a status equality, the
 * browse surface) is not listed: it does not read this row set at all.
 */
const ALLOWED = new Map([
  [OWNER, "the predicate's owner: ELIGIBLE_ROW is declared here, beside the collection it filters"],
  [
    path.join('lib', 'concept-meta-loader.js'),
    'the ONE pager: walks the eligible rows in bounded keyset pages (validation, dedup, the #2695 whole-corpus readers)'
  ],
  [
    path.join('services', 'validation-service.js'),
    'listEligibleIds: one column per eligible row, DELIBERATELY unpaged (it must SEE the rows the keyset walk cannot read)'
  ],
  [
    path.join('services', 'concept-dedup-service.js'),
    'repoVersion: one AGGREGATE row (count + max(updated_at)), not a corpus read'
  ],
  [
    path.join('services', 'llm-curation-service.js'),
    'countLabelledConcepts: one AGGREGATE row over a STRICTER set (curatable rows carrying labels)'
  ]
]);

function harvestJsFiles(dir, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '__tests__') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) harvestJsFiles(full, acc);
    else if (entry.name.endsWith('.js')) acc.push(full);
  }
  return acc;
}

// A reader carries the predicate either LITERALLY (both halves on the file's
// text: `repo_id == @r` AND `index_status != "rejected"`, either quote) or by
// REFERENCE to the one definition. The check is order- and layout-insensitive
// (a query split across concatenated lines still matches) and blind to
// comments by design: a file that only MENTIONS the predicate is still a file
// whose census must be deliberate.
const REPO_HALF = /repo_id\s*==\s*@r\b/;
const REJECTED_HALF = /index_status\s*!=\s*["']rejected["']/;
const BY_REFERENCE = /\bELIGIBLE_ROW\b/;

function carriesEligibleRowPredicate(src) {
  return (REPO_HALF.test(src) && REJECTED_HALF.test(src)) || BY_REFERENCE.test(src);
}

describe('#2698 — the eligible-row readers are a pinned census', () => {
  const files = harvestJsFiles(ROOT);
  const carriers = files
    .filter((f) => carriesEligibleRowPredicate(fs.readFileSync(f, 'utf8')))
    .map((f) => path.relative(ROOT, f))
    .sort();

  test('the sweep is not vacuous — the pager and the owner are seen', () => {
    expect(carriers).toContain(OWNER);
    expect(carriers).toContain(path.join('lib', 'concept-meta-loader.js'));
  });

  test('exactly the pinned readers carry the predicate', () => {
    // A new carrier means a new reader of the eligible rows. Route it through
    // ELIGIBLE_ROW (concept-meta-service) or loadConceptMeta
    // (lib/concept-meta-loader.js) instead; if a one-pass read is genuinely
    // required, add it above WITH its reason.
    expect(carriers).toEqual([...ALLOWED.keys()].sort());
  });

  test('the predicate is spelled ONCE — only its owner carries the literal', () => {
    // The per-file census above cannot see a second spelling INSIDE a file
    // that also references the shared one (a re-inlined copy beside a kept
    // import passes it). This is the drift the whole rule exists against:
    // the literal belongs to ELIGIBLE_ROW alone, every other reader composes
    // it. A deliberate one-off read must change this rule, not sneak past it.
    const literalCarriers = files
      .filter((f) => {
        const src = fs.readFileSync(f, 'utf8');
        return REPO_HALF.test(src) && REJECTED_HALF.test(src);
      })
      .map((f) => path.relative(ROOT, f))
      .sort();
    expect(literalCarriers).toEqual([OWNER]);
  });
});
