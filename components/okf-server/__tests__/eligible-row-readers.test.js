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
// The predicate's DECLARATION site: a leaf constant in the domain, the one
// layer every reader (host pager, domain readers, adapter) can import. The
// host-side path (src/host/http/lib/eligible-row.js) re-exports the same
// string, so it counts as a carrier too — but never as a second literal.
const DECLARATION = path.join('src', 'domain', 'eligible-row.js');
const OWNER = path.join('src', 'host', 'http', 'lib', 'eligible-row.js');

/**
 * Every file that reads the eligible rows, and why it is allowed to.
 * A file that reads the collection some other way (a status equality, the
 * browse surface) is not listed: it does not read this row set at all.
 */
const ALLOWED = new Map([
  [
    DECLARATION,
    "the predicate's declaration: ELIGIBLE_ROW is declared here as a leaf constant (imported by the pager, the domain readers and the adapter)"
  ],
  [
    OWNER,
    'the host-side re-export: pins a REFERENCE, not a reader - it re-exports the domain constant for the pager and composition'
  ],
  [
    path.join('src', 'host', 'http', 'lib', 'concept-meta-loader.js'),
    'the ONE pager: walks the eligible rows in bounded keyset pages (validation, dedup, the #2695 whole-corpus readers)'
  ],
  [
    path.join('src', 'host', 'composition.js'),
    'the composition root passes the constant to the factories that take it as a dependency'
  ],
  [
    path.join('src', 'domain', 'validation', 'service.js'),
    'listEligibleIds: one column per eligible row, DELIBERATELY unpaged (it must SEE the rows the keyset walk cannot read)'
  ],
  [
    path.join('src', 'adapters', 'arangodb', 'validation-store.js'),
    'the validation store reads: the conformance-scan corpus and the citation-wiring corpus (the store owns its AQL, composed on the domain constant)'
  ],
  // W3.2 (#3288): llm-curation-store / topic-link-store / frontmatter-store
  // left the BASE-predicate census — they now carry the STRICT variant
  // (skipped rows excluded), pinned by the test below.
  [
    path.join('services', 'concept-meta-service.js'),
    'legacy shim: re-exports the domain constant beside the collection it filters'
  ],
  [path.join('services', 'validation-service.js'), 'legacy shim over the domain validation service'],
  [
    path.join('services', 'concept-dedup-service.js'),
    'legacy shim: repoVersion, one AGGREGATE row (count + max(updated_at)), not a corpus read'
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

// COMMENTS are stripped before the scan: a comment that MENTIONS the
// predicate (or the constant's name) is not a reader. String literals are
// KEPT — the AQL lives inside them, so their text is exactly what the scan
// must see.
function stripComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  let quote = null;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (quote) {
      out += c;
      if (c === '\\') {
        out += d || '';
        i += 2;
        continue;
      }
      if (c === quote) quote = null;
      i += 1;
    } else if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') i += 1;
    } else if (c === '/' && d === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i += 2;
    } else {
      if (c === "'" || c === '"' || c === '`') quote = c;
      out += c;
      i += 1;
    }
  }
  return out;
}

// A reader carries the predicate either LITERALLY (both halves in the file's
// text: `repo_id == <bind>` AND `index_status != "rejected"`; the bind is any
// variable name, so the `@rid` spelling counts like `@r`) or by
// REFERENCE to the one definition (`ELIGIBLE_ROW` as code, never in a
// comment). The check is order- and layout-insensitive (a query split across
// concatenated lines still matches).
const REPO_HALF = /repo_id\s*==\s*@\w+/;
const REJECTED_HALF = /index_status\s*!=\s*["']rejected["']/;
const BY_REFERENCE = /\bELIGIBLE_ROW\b/;

function carriesEligibleRowPredicate(code) {
  return (REPO_HALF.test(code) && REJECTED_HALF.test(code)) || BY_REFERENCE.test(code);
}

describe('#2698 — the eligible-row readers are a pinned census', () => {
  const files = harvestJsFiles(ROOT);
  // Stripped ONCE per file: the carrier census and the literal-carrier check
  // must agree on what counts as code, so they read the same text.
  const codeByFile = new Map(files.map((f) => [f, stripComments(fs.readFileSync(f, 'utf8'))]));
  const carriers = files
    .filter((f) => carriesEligibleRowPredicate(codeByFile.get(f)))
    .map((f) => path.relative(ROOT, f))
    .sort();

  test('the sweep is not vacuous — the pager and the declaration are seen', () => {
    expect(carriers).toContain(DECLARATION);
    expect(carriers).toContain(path.join('src', 'host', 'http', 'lib', 'concept-meta-loader.js'));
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
        const code = codeByFile.get(f);
        return REPO_HALF.test(code) && REJECTED_HALF.test(code);
      })
      .map((f) => path.relative(ROOT, f))
      .sort();
    expect(literalCarriers).toEqual([DECLARATION]);
  });

  test('W3.2 (#3288): the STRICT variant (skipped rows excluded) is spelled at the declaration and used by exactly the three processing readers', () => {
    // skipped rows are not concepts: the LLM-curation pass, the whole-corpus
    // topic-link pass and the frontmatter sample must not spend lanes or
    // write author-graph edges over them. The curator-facing pager stays on
    // the base predicate (a skipped row stays visible for repair).
    const declaration = codeByFile.get(path.join(ROOT, DECLARATION));
    expect(declaration).toContain('ELIGIBLE_ROW_STRICT');
    expect(declaration).toContain('NOT_SKIPPED_ROW'); // the ONE skip clause
    const STRICT_READERS = [
      path.join('src', 'adapters', 'arangodb', 'llm-curation-store.js'),
      path.join('src', 'adapters', 'arangodb', 'topic-link-store.js'),
      path.join('src', 'adapters', 'arangodb', 'frontmatter-store.js')
    ];
    for (const rel of STRICT_READERS) {
      expect(codeByFile.get(path.join(ROOT, rel))).toContain('ELIGIBLE_ROW_STRICT');
    }
    // the redrain reset is the FOURTH skip-semantics site — it interpolates
    // the same clause (it must still UPDATE rejected rows, so it cannot
    // compose ELIGIBLE_ROW_STRICT wholesale)
    expect(
      codeByFile.get(path.join(ROOT, path.join('src', 'adapters', 'arangodb', 'concept-meta-store.js')))
    ).toContain('NOT_SKIPPED_ROW');
  });
});
