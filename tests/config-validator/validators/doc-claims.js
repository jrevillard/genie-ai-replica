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
   * would slice the section at the wrong place and read the wrong table. */
  section(text, headingMarker, doc) {
    const heading = new RegExp(`^${escapeRegExp(headingMarker)}(?!\\w|#)`, 'm').exec(text);
    if (!heading) throw new Error(`${gate} [${doc}]: no section matching ${headingMarker}`);
    const level = /^#+/.exec(headingMarker)[0].length;
    const next = text.indexOf(`\n${'#'.repeat(level)} `, heading.index + headingMarker.length);
    return next === -1 ? text.slice(heading.index) : text.slice(heading.index, next);
  },

  /** The fenced block that CARRIES the claim at `index` — the last ```
   * before it opens, the first ``` after it closes. The first fence of the
   * text is not necessarily this block's, and a missing fence is the same
   * loud failure as any other missing marker: slice() would otherwise
   * extend the sketch past its block and harvest names from unrelated
   * ones. */
  fencedBlock(text, index, doc) {
    const open = text.lastIndexOf('```', index);
    const close = text.indexOf('```', index);
    if (open === -1 || close === -1) {
      throw new Error(`${gate} [${doc}]: the architecture sketch is not a closed fenced block`);
    }
    return text.slice(open, close);
  }
});
