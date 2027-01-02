// Copyright (C) 2027 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
'use strict';

const { escapeRegExp } = require('./js-files');

/**
 * The locating machinery shared by the ds-inventory gates (#3245): every
 * claim is located by its own marker line, and a marker that does not match
 * throws — a reworded claim must fail the gate loudly, never retire itself
 * by escaping the regex and passing.
 *
 * One reader per document is the ds-inventory convention: a per-document
 * reader keeps only its document's claims, and this module is the one place
 * the claim/section/fence machinery lives. The mobile (#3239) and frontend
 * (#3231) gates each grew a private copy that had already drifted; the
 * shared `section` is the line-anchored one, so both gates slice sections
 * at real heading lines. Bind the machinery once per gate with the gate's
 * own error-message prefix: every thrown error names the gate that owns
 * the reading, so the two gates' failures stay distinct.
 */

/** Whether `at` sits inside an open ``` fenced code block: the fence
 * delimiters are the ``` line starts (up to three spaces of indent) and
 * each one toggles the open state, so an ODD number of them before `at`
 * means the position is fence content. Line-anchored on purpose: an
 * inline ``` inside a prose line is not a fence delimiter, and the
 * hand-maintained docs the gates read never write one. ```-only on
 * purpose as well: ~~~ fences and 4-space-indented fences are invisible
 * to the parity count, and none of the gated documents write those
 * either (#3418/#3419). */
function insideOpenFence(text, at) {
  const fences = text.slice(0, at).match(/^ {0,3}`{3,}/gm);
  return fences !== null && fences.length % 2 === 1;
}

/** The claim/section/fence machinery bound to one gate's error-message
 * prefix. */
module.exports = (gate) => ({
  /** A claim that must exist: the match, or a thrown error naming the
   * gate, the document and the marker the reader was looking for. */
  claim(text, pattern, marker, doc) {
    const match = pattern.exec(text);
    if (!match) throw new Error(`${gate} [${doc}]: no claim matching ${marker}`);
    return match;
  },

  /** The section of a markdown document from its heading to the next
   * heading OF THE SAME LEVEL (or end of file) — an H3 section must not
   * swallow the sibling H3s below it. The heading is matched LINE-ANCHORED:
   * `### Primitives` must open a heading line, never match inside a `####
   * Primitives` sibling (the deeper level carries the marker as a prefix),
   * a longer heading (`### PrimitivesX`) or inline prose — any of those
   * would slice the section at the wrong place and read the wrong table.
   * The marker must be a heading marker itself: one without leading `#`s
   * names no section and throws a named error instead of an opaque
   * TypeError (#3420). The whole scan is FENCE-AWARE (#3418): a
   * same-level heading line inside an open fenced code block (a bash
   * comment, a markdown sample) is fence content, never an ANCHOR or a
   * BOUNDARY — a raw match would start or truncate the section there and
   * the gate would read the wrong or a partial table. */
  section(text, headingMarker, doc) {
    const levelMatch = /^#+/.exec(headingMarker);
    if (!levelMatch) throw new Error(`${gate} [${doc}]: the marker is not a heading: ${headingMarker}`);
    const headingPattern = new RegExp(`^${escapeRegExp(headingMarker)}(?!\\w|#)`, 'gm');
    let heading = headingPattern.exec(text);
    while (heading && insideOpenFence(text, heading.index)) heading = headingPattern.exec(text);
    if (!heading) throw new Error(`${gate} [${doc}]: no section matching ${headingMarker}`);
    const level = levelMatch[0].length;
    const needle = `\n${'#'.repeat(level)} `;
    let next = -1;
    let from = heading.index + headingMarker.length;
    for (;;) {
      const at = text.indexOf(needle, from);
      if (at === -1) break;
      if (!insideOpenFence(text, at)) {
        next = at;
        break;
      }
      from = at + 1;
    }
    return next === -1 ? text.slice(heading.index) : text.slice(heading.index, next);
  },

  /** The fenced block that CARRIES the claim at `index` — the last ```
   * before it opens, the first ``` after it closes. The first fence of the
   * text is not necessarily this block's, and a missing fence is the same
   * loud failure as any other missing marker: slice() would otherwise
   * extend the sketch past its block and harvest names from unrelated
   * ones. The last ``` before the claim must also be an OPENING fence
   * (#3419): a claim marker reworded into the prose BETWEEN two blocks
   * makes that ``` the previous block's CLOSING fence, and the window
   * would span that prose and harvest names from unrelated lines — the
   * parity check refuses it with the same loud error. */
  fencedBlock(text, index, doc) {
    const open = text.lastIndexOf('```', index);
    const close = text.indexOf('```', index);
    if (open === -1 || close === -1 || !insideOpenFence(text, index)) {
      throw new Error(`${gate} [${doc}]: the architecture sketch is not a closed fenced block`);
    }
    return text.slice(open, close);
  }
});
