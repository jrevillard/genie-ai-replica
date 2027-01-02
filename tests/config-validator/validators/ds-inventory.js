// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
'use strict';

const { trackedFiles } = require('./tracked-files');
const { claim, section, fencedBlock } = require('./doc-claims');

/** The error-message prefix: every thrown error names the gate that owns
 * the reading, so the two ds-inventory gates' failures stay distinct. */
const GATE = 'ds-inventory';

/**
 * The readers behind the frontend-ds-inventory gate (#3231).
 *
 * Two documents publish hand-maintained component counts for
 * gov-chat-frontend and claim they match the tree. Each reader extracts
 * one document's claims, and EVERY claim is located by its own marker
 * line: a marker that does not match throws — a reworded claim must fail
 * the gate loudly, never retire itself by escaping the regex and passing.
 *
 * One reader per document, exactly like the cssSource/consumerScan
 * convention on the frontend side: the locating machinery is shared in
 * `./doc-claims` (#3245) and each reader keeps only its document's claims.
 */

/** Every tracked `.vue` file under the repository-relative `directory`,
 * with `__tests__` segments excluded — the set the inventory doc's own
 * command counts (`find … -name '*.vue'` with `__tests__` paths excluded),
 * restricted to what the pipeline checks out: an untracked scratch file
 * is not a pipeline input, so it must not gate the counts here either
 * (the enumeration rides `trackedFiles`, the package standard). Returned
 * relative to `directory`. */
function vueFiles(directory) {
  return trackedFiles(directory)
    .filter((file) => file.endsWith('.vue'))
    .filter((file) => !file.split('/').includes('__tests__'))
    .map((file) => file.slice(directory.length + 1));
}

/** The site inventory doc's claims:
 *  - `descriptionTotal` — the front-matter description's "the N Vue components";
 *  - `bodyTotal` — the body's "add up to **N** files";
 *  - `summaryTotal` — the Summary table's bold Total row;
 *  - `summaryDs` — the Summary table's Design System primitives row;
 *  - `groupRows` — every non-Total Summary row, for the arithmetic check;
 *  - `dsTableFiles` — the File column of the DS section's table (the
 *    component names derive from these: `Ds` + basename). */
function siteDocClaims(text, doc) {
  const descriptionTotal = Number(
    claim(text, /the (\d+) Vue components in gov-chat-frontend/, 'front-matter "the N Vue components"', doc, GATE)[1]
  );
  const bodyTotal = Number(claim(text, /add up to \*\*(\d+)\*\* files/, '"add up to **N** files"', doc, GATE)[1]);
  const summary = section(text, '## Summary', doc, GATE);
  const summaryTotal = Number(
    claim(summary, /^\| \*\*Total\*\* \| \*\*(\d+)\*\* \|/m, 'Summary Total row', doc, GATE)[1]
  );
  const summaryDs = Number(
    claim(summary, /^\| Design System primitives \| (\d+) \|/m, 'Summary Design System primitives row', doc, GATE)[1]
  );
  // A group row is any non-bold row with a numeric count — the bold anchor
  // is what keeps the Total row out, so a lowercase group label is a row
  // like any other, never a silently-dropped one.
  const groupRows = Array.from(summary.matchAll(/^\| ([^\s*|][^|\n]*?) \| (\d+) \| /gm), (m) => ({
    group: m[1].trim(),
    count: Number(m[2])
  }));
  if (groupRows.length === 0) throw new Error(`ds-inventory [${doc}]: no Summary group rows`);
  const dsSection = section(text, '## Design System primitives', doc, GATE);
  const dsTableFiles = Array.from(
    dsSection.matchAll(/^\| `Ds[A-Za-z0-9]+` \| `ds\/([A-Za-z0-9]+)\.vue` \|/gm),
    (m) => `${m[1]}.vue`
  );
  if (dsTableFiles.length === 0) throw new Error(`ds-inventory [${doc}]: no DS section table rows`);
  return { descriptionTotal, bodyTotal, summaryTotal, summaryDs, groupRows, dsTableFiles };
}

/** The frontend CLAUDE.md's claims:
 *  - `sketchCount` — the architecture sketch's "(the building blocks, N)";
 *  - `sketchListed` — the .vue files the sketch names explicitly (the
 *    sketch deliberately lists a prefix of the set);
 *  - `sketchMore` — the "… and N more" remainder;
 *  - `dsTableNames` — the DS Component Inventory table's first column. */
function claudeMdClaims(text, doc) {
  const sketchMatch = claim(
    text,
    /DS primitive components \(the building blocks, (\d+)\)/,
    'sketch "building blocks"',
    doc,
    GATE
  );
  const sketchCount = Number(sketchMatch[1]);
  const sketchMore = Number(claim(text, /# … and (\d+) more/, 'sketch "and N more"', doc, GATE)[1]);
  // The sketch is the fenced block that CARRIES the marker line — the first
  // ``` of the file is not necessarily this block's.
  const sketch = fencedBlock(text, sketchMatch.index, doc, GATE);
  const sketchListed = Array.from(sketch.matchAll(/[│├└─\s](\w+)\.vue\s*(?:#|$)/gm), (m) => `${m[1]}.vue`);
  if (sketchListed.length === 0) throw new Error(`ds-inventory [${doc}]: no listed files in the sketch`);
  const table = section(text, '### DS Component Inventory', doc, GATE);
  const dsTableNames = Array.from(table.matchAll(/^\| \*\*(Ds[A-Za-z0-9]+)\*\* \|/gm), (m) => m[1]);
  if (dsTableNames.length === 0) throw new Error(`ds-inventory [${doc}]: no DS Component Inventory rows`);
  return { sketchCount, sketchListed, sketchMore, dsTableNames };
}

module.exports = { vueFiles, siteDocClaims, claudeMdClaims };
