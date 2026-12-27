'use strict';

const fs = require('fs');
const path = require('path');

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

/** Every `.vue` file under `root`, recursively, with directories named
 * `skipDirs` never descended into — the same set the inventory doc's own
 * command counts (`find … -name '*.vue'` with `__tests__` paths excluded).
 * Returned sorted, relative to `root`. */
function vueFiles(root, skipDirs = ['__tests__']) {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory()) {
        if (!skipDirs.includes(entry.name)) walk(path.join(dir, entry.name));
      } else if (entry.name.endsWith('.vue')) {
        out.push(path.relative(root, path.join(dir, entry.name)));
      }
    }
  };
  walk(root);
  return out;
}

/** A claim that must exist: the match, or a thrown error naming the
 * marker the reader was looking for. */
function claim(text, pattern, marker) {
  const match = pattern.exec(text);
  if (!match) throw new Error(`ds-inventory: no claim matching ${marker}`);
  return match;
}

/** The section of a markdown document from its `## heading` to the next
 * `## ` heading (or end of file). */
function section(text, headingMarker) {
  const start = text.indexOf(headingMarker);
  if (start === -1) throw new Error(`ds-inventory: no section matching ${headingMarker}`);
  const next = text.indexOf('\n## ', start + headingMarker.length);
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
function siteDocClaims(text) {
  const descriptionTotal = Number(
    claim(text, /the (\d+) Vue components in gov-chat-frontend/, 'front-matter "the N Vue components"')[1]
  );
  const bodyTotal = Number(claim(text, /add up to \*\*(\d+)\*\* files/, '"add up to **N** files"')[1]);
  const summary = section(text, '## Summary');
  const summaryTotal = Number(claim(summary, /^\| \*\*Total\*\* \| \*\*(\d+)\*\* \|/m, 'Summary Total row')[1]);
  const summaryDs = Number(
    claim(summary, /^\| Design System primitives \| (\d+) \|/m, 'Summary Design System primitives row')[1]
  );
  const groupRows = Array.from(summary.matchAll(/^\| ([A-Z][^|\n]*?) \| (\d+) \| /gm), (m) => ({
    group: m[1].trim(),
    count: Number(m[2])
  }));
  if (groupRows.length === 0) throw new Error('ds-inventory: no Summary group rows');
  const dsSection = section(text, '## Design System primitives');
  const dsTableFiles = Array.from(
    dsSection.matchAll(/^\| `Ds[A-Za-z0-9]+` \| `ds\/([A-Za-z0-9]+)\.vue` \|/gm),
    (m) => `${m[1]}.vue`
  );
  if (dsTableFiles.length === 0) throw new Error('ds-inventory: no DS section table rows');
  return { descriptionTotal, bodyTotal, summaryTotal, summaryDs, groupRows, dsTableFiles };
}

/** The frontend CLAUDE.md's claims:
 *  - `sketchCount` — the architecture sketch's "(the building blocks, N)";
 *  - `sketchListed` — the .vue files the sketch names explicitly (the
 *    sketch deliberately lists a prefix of the set);
 *  - `sketchMore` — the "… and N more" remainder;
 *  - `dsTableNames` — the DS Component Inventory table's first column. */
function claudeMdClaims(text) {
  const sketchMatch = claim(text, /DS primitive components \(the building blocks, (\d+)\)/, 'sketch "building blocks"');
  const sketchCount = Number(sketchMatch[1]);
  const sketchMore = Number(claim(text, /# … and (\d+) more/, 'sketch "and N more"')[1]);
  // The sketch is the fenced block that CARRIES the marker line — the first
  // ``` of the file is not necessarily this block's. A missing fence is the
  // same loud failure as any other missing marker: slice() would otherwise
  // extend the sketch to the whole document and harvest .vue names from
  // unrelated blocks.
  const open = text.lastIndexOf('```', sketchMatch.index);
  const close = text.indexOf('```', sketchMatch.index);
  if (open === -1 || close === -1) {
    throw new Error('ds-inventory: the architecture sketch is not a closed fenced block');
  }
  const sketch = text.slice(open, close);
  const sketchListed = Array.from(sketch.matchAll(/[│├└─\s](\w+)\.vue\s*(?:#|$)/gm), (m) => `${m[1]}.vue`);
  if (sketchListed.length === 0) throw new Error('ds-inventory: no listed files in the sketch');
  const table = section(text, '### DS Component Inventory');
  const dsTableNames = Array.from(table.matchAll(/^\| \*\*(Ds[A-Za-z0-9]+)\*\* \|/gm), (m) => m[1]);
  if (dsTableNames.length === 0) throw new Error('ds-inventory: no DS Component Inventory rows');
  return { sketchCount, sketchListed, sketchMore, dsTableNames };
}

module.exports = { vueFiles, siteDocClaims, claudeMdClaims };
