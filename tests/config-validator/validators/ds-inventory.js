// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
'use strict';

const { trackedFiles } = require('./tracked-files');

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
 * convention on the frontend side: the reading machinery lives here once
 * and the gate spec keeps only the comparisons.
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

/** A claim that must exist: the match, or a thrown error naming the
 * document and the marker the reader was looking for. */
function claim(text, pattern, marker, doc) {
  const match = pattern.exec(text);
  if (!match) throw new Error(`ds-inventory [${doc}]: no claim matching ${marker}`);
  return match;
}

/** The section of a markdown document from its heading (the marker must
 * start with its own `#`s) to the next heading OF THE SAME LEVEL (or end
 * of file) — an H3 section must not swallow the sibling H3s below it. */
function section(text, headingMarker, doc) {
  const start = text.indexOf(headingMarker);
  if (start === -1) throw new Error(`ds-inventory [${doc}]: no section matching ${headingMarker}`);
  const level = /^#+/.exec(headingMarker)[0].length;
  const next = text.indexOf(`\n${'#'.repeat(level)} `, start + headingMarker.length);
  return next === -1 ? text.slice(start) : text.slice(start, next);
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
    claim(text, /the (\d+) Vue components in gov-chat-frontend/, 'front-matter "the N Vue components"', doc)[1]
  );
  const bodyTotal = Number(claim(text, /add up to \*\*(\d+)\*\* files/, '"add up to **N** files"', doc)[1]);
  const summary = section(text, '## Summary', doc);
  const summaryTotal = Number(claim(summary, /^\| \*\*Total\*\* \| \*\*(\d+)\*\* \|/m, 'Summary Total row', doc)[1]);
  const summaryDs = Number(
    claim(summary, /^\| Design System primitives \| (\d+) \|/m, 'Summary Design System primitives row', doc)[1]
  );
  // A group row is any non-bold row with a numeric count — the bold anchor
  // is what keeps the Total row out, so a lowercase group label is a row
  // like any other, never a silently-dropped one.
  const groupRows = Array.from(summary.matchAll(/^\| ([^\s*|][^|\n]*?) \| (\d+) \| /gm), (m) => ({
    group: m[1].trim(),
    count: Number(m[2])
  }));
  if (groupRows.length === 0) throw new Error(`ds-inventory [${doc}]: no Summary group rows`);
  const dsSection = section(text, '## Design System primitives', doc);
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
    doc
  );
  const sketchCount = Number(sketchMatch[1]);
  const sketchMore = Number(claim(text, /# … and (\d+) more/, 'sketch "and N more"', doc)[1]);
  // The sketch is the fenced block that CARRIES the marker line — the first
  // ``` of the file is not necessarily this block's. A missing fence is the
  // same loud failure as any other missing marker: slice() would otherwise
  // extend the sketch to the whole document and harvest .vue names from
  // unrelated blocks.
  const open = text.lastIndexOf('```', sketchMatch.index);
  const close = text.indexOf('```', sketchMatch.index);
  if (open === -1 || close === -1) {
    throw new Error(`ds-inventory [${doc}]: the architecture sketch is not a closed fenced block`);
  }
  const sketch = text.slice(open, close);
  const sketchListed = Array.from(sketch.matchAll(/[│├└─\s](\w+)\.vue\s*(?:#|$)/gm), (m) => `${m[1]}.vue`);
  if (sketchListed.length === 0) throw new Error(`ds-inventory [${doc}]: no listed files in the sketch`);
  const table = section(text, '### DS Component Inventory', doc);
  const dsTableNames = Array.from(table.matchAll(/^\| \*\*(Ds[A-Za-z0-9]+)\*\* \|/gm), (m) => m[1]);
  if (dsTableNames.length === 0) throw new Error(`ds-inventory [${doc}]: no DS Component Inventory rows`);
  return { sketchCount, sketchListed, sketchMore, dsTableNames };
}

module.exports = { vueFiles, siteDocClaims, claudeMdClaims };
