// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
'use strict';

const { trackedFiles } = require('./tracked-files');
const { escapeRegExp } = require('./js-files');

/**
 * The readers behind the mobile-ds-inventory gate (#3239).
 *
 * Two documents publish the hand-maintained mobile design-system component
 * census and claim it matches the tree:
 *   - `mobile/genie_ai_mobile/CLAUDE.md` — the design-system architecture
 *     sketch, whose `components/` subtree names every primitive file;
 *   - `site/content/en/docs/mobile/ui-component-inventory-mobile.md` — the
 *     Snapshot table's Design-system-primitives row and the Design system
 *     section's Primitives table.
 *
 * The census drifted before (#3235: the sketch sat stale at 4 of 6
 * primitives), and nothing did the verifying. Each reader extracts one
 * document's claims, and EVERY claim is located by its own marker line: a
 * marker that does not match throws — a reworded claim must fail the gate
 * loudly, never retire itself by escaping the regex and passing.
 *
 * One reader per document, the ds-inventory convention: the reading
 * machinery lives here once and the gate spec keeps only the comparisons.
 */

/** Every tracked `.dart` file under the repository-relative `directory` —
 * the set the census counts, restricted to what the pipeline checks out: an
 * untracked scratch file is not a pipeline input, so it must not gate the
 * counts here either (the enumeration rides `trackedFiles`, the package
 * standard). Returned relative to `directory`. */
function dartFiles(directory) {
  return trackedFiles(directory)
    .filter((file) => file.endsWith('.dart'))
    .map((file) => file.slice(directory.length + 1));
}

/** A claim that must exist: the match, or a thrown error naming the
 * document and the marker the reader was looking for. */
function claim(text, pattern, marker, doc) {
  const match = pattern.exec(text);
  if (!match) throw new Error(`mobile-ds-inventory [${doc}]: no claim matching ${marker}`);
  return match;
}

/** The section of a markdown document from its heading to the next heading
 * OF THE SAME LEVEL (or end of file) — an H3 section must not swallow the
 * sibling H3s below it. The heading is matched LINE-ANCHORED: `###
 * Primitives` must open a heading line, never match inside a `####
 * Primitives` sibling (the deeper level carries the marker as a prefix),
 * a longer heading (`### PrimitivesX`) or inline prose — any of those
 * would slice the section at the wrong place and read the wrong table. */
function section(text, headingMarker, doc) {
  const heading = new RegExp(`^${escapeRegExp(headingMarker)}(?!\\w|#)`, 'm').exec(text);
  if (!heading) throw new Error(`mobile-ds-inventory [${doc}]: no section matching ${headingMarker}`);
  const level = /^#+/.exec(headingMarker)[0].length;
  const next = text.indexOf(`\n${'#'.repeat(level)} `, heading.index + headingMarker.length);
  return next === -1 ? text.slice(heading.index) : text.slice(heading.index, next);
}

/** The mobile CLAUDE.md's claim:
 *  - `sketchListed` — the primitive files the architecture sketch names in
 *    its `components/` subtree (the sketch lists the whole design-system
 *    tree; only the primitives subtree IS the census). */
function mobileClaudeMdClaims(text, doc) {
  // The sketch is the fenced block under the Architecture heading of the
  // Design System section — the file carries TWO `### Architecture`
  // headings (the generated OpenAPI client's tree is the earlier one), so
  // the section is anchored through its parent. The first
  // `lib/design_system/` occurrence in the FILE could also be an earlier
  // prose cross-reference: every lookup stays inside the sliced region.
  const region = section(section(text, '## Design System', doc), '### Architecture', doc);
  const sketchMatch = claim(region, /lib\/design_system\//, 'the design-system sketch line', doc);
  // The sketch is the fenced block that CARRIES the marker line — the
  // first ``` of the section is not necessarily this block's. A missing
  // fence is the same loud failure as any other missing marker: slice()
  // would otherwise extend the sketch past its block and harvest names
  // from unrelated ones. One window: the listing is a SUFFIX of the
  // claimed block, from the components/ entry to the closing fence.
  const open = region.lastIndexOf('```', sketchMatch.index);
  const close = region.indexOf('```', sketchMatch.index);
  if (open === -1 || close === -1) {
    throw new Error(`mobile-ds-inventory [${doc}]: the architecture sketch is not a closed fenced block`);
  }
  const block = region.slice(open, close);
  // The tree-drawing prefix class carries [ \t] — NOT \s: \s includes
  // newlines, so a greedy prefix run could start the match on an earlier
  // line and widen the harvest window above the components/ entry.
  const componentsLine = claim(block, /^[│├└ \t─]*components\/\s*$/m, 'the sketch "components/" subtree line', doc);
  const listing = block.slice(componentsLine.index);
  // The harvest accepts any primitive file name: `ds_` is the tree's
  // naming convention, not the census contract — a primitive that drops
  // the prefix must still be listable here, or a correct regeneration
  // would leave the gate permanently red.
  const sketchListed = Array.from(listing.matchAll(/[A-Za-z0-9_-]+\.dart/g), (m) => m[0]);
  if (sketchListed.length === 0) {
    throw new Error(`mobile-ds-inventory [${doc}]: no listed primitives under the sketch "components/" subtree`);
  }
  return { sketchListed };
}

/** The mobile inventory doc's claims:
 *  - `snapshotCount` — the Snapshot table's Design-system-primitives row;
 *  - `snapshotNames` — that row's Where cell (the primitive names, without
 *    the .dart suffix);
 *  - `primitivesFiles` — the Design system section's Primitives table's
 *    first column. */
function mobileDocClaims(text, doc) {
  const snapshotRow = claim(
    text,
    /^\| Design system primitives \(`lib\/design_system\/components\/`\) \|\s*\*\*(\d+)\*\*\s*\| `([^`]+)` \|/m,
    'Snapshot Design system primitives row',
    doc
  );
  const snapshotCount = Number(snapshotRow[1]);
  const snapshotNames = snapshotRow[2]
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  if (snapshotNames.length === 0) {
    throw new Error(`mobile-ds-inventory [${doc}]: the Snapshot primitives row names no primitives`);
  }
  const primitives = section(text, '### Primitives', doc);
  // Same naming-convention note as the sketch harvest: the table cell may
  // carry any primitive file name, not only a `ds_`-prefixed one.
  const primitivesFiles = Array.from(primitives.matchAll(/^\| `([A-Za-z0-9_-]+\.dart)` \|/gm), (m) => m[1]);
  if (primitivesFiles.length === 0) {
    throw new Error(`mobile-ds-inventory [${doc}]: no Primitives table rows`);
  }
  return { snapshotCount, snapshotNames, primitivesFiles };
}

module.exports = { dartFiles, mobileClaudeMdClaims, mobileDocClaims };
