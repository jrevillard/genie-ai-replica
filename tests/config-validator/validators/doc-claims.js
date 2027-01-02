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

/** The fence-delimiter line model, ONE definition for the whole module:
 * ``` and ~~~ line starts (up to three spaces of indent), each delimiter
 * a run of at least three of one character type. Consume only via
 * `match`/`matchAll` — both leave `lastIndex` at 0; a `.test()` or
 * `.exec()` caller would carry state across calls. */
const FENCE_LINE_RE = /^ {0,3}(?:`{3,}|~{3,})/gm;

/** Whether `at` sits inside an open fenced code block: the fence
 * delimiters are the ``` and ~~~ line starts (up to three spaces of
 * indent) and each one toggles the open state, so an ODD number of them
 * before `at` means the position is fence content. A fence delimiter is
 * a RUN of at least three of ONE character type: a line whose leading
 * run is shorter (`~~~) matches neither half of the alternation, while
 * a real delimiter may carry trailing characters (an info string,
 * ```bash) and still toggles.
 *
 * The toggle is deliberately FLAT across the two fence types — a literal
 * ~~~ line inside a ``` sample is counted as that sample's closer,
 * where CommonMark would pair fences by type and length — a
 * pathological-document-only approximation (#3423); the gated
 * documents carry no such shape, and the pairing-aware detector
 * extraction is tracked in #3189. Line-anchored on
 * purpose: an inline ``` or ~~~ inside a prose line is not a fence
 * delimiter, and the hand-maintained docs the gates read never write
 * one. A 4-space-indented fence is not recognized on purpose: in
 * CommonMark it is an indented code block, not a fence, so its content
 * needs no heading protection (#3423). */
function insideOpenFence(text, at) {
  const fences = text.slice(0, at).match(FENCE_LINE_RE);
  return fences !== null && fences.length % 2 === 1;
}

/** The first match of the global `pattern` that sits OUTSIDE an open
 * fenced code block — the one fence-aware "first candidate" scan the
 * section's heading anchor and boundary share (#3418): a candidate
 * inside a fence is fence content, never an anchor or a boundary. The
 * pattern MUST carry the `g` flag. */
function firstOutsideFence(pattern, text) {
  let match = pattern.exec(text);
  while (match && insideOpenFence(text, match.index)) match = pattern.exec(text);
  return match;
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
   * The marker must be a heading marker itself — leading `#`s AND a
   * section name: one without either names no section and throws a named
   * error instead of an opaque TypeError or a silent wrong anchor
   * (#3420). The whole scan is FENCE-AWARE (#3418): a same-level heading
   * line inside an open fenced code block (a bash comment, a markdown
   * sample) is fence content, never an ANCHOR or a BOUNDARY — a raw
   * match would start or truncate the section there and the gate would
   * read the wrong or a partial table. */
  section(text, headingMarker, doc) {
    const levelMatch = /^#+/.exec(headingMarker);
    if (!levelMatch || !/\s\S/.test(headingMarker.slice(levelMatch[0].length))) {
      throw new Error(`${gate} [${doc}]: the marker is not a heading: ${headingMarker}`);
    }
    const heading = firstOutsideFence(new RegExp(`^${escapeRegExp(headingMarker)}(?!\\w|#)`, 'gm'), text);
    if (!heading) throw new Error(`${gate} [${doc}]: no section matching ${headingMarker}`);
    const boundaryPattern = new RegExp(`^${'#'.repeat(levelMatch[0].length)} `, 'gm');
    boundaryPattern.lastIndex = heading.index + 1;
    const boundary = firstOutsideFence(boundaryPattern, text);
    // The boundary match sits ON the boundary line's first character;
    // slicing to boundary.index - 1 ends the slice just before that
    // line's preceding newline.
    return boundary ? text.slice(heading.index, boundary.index - 1) : text.slice(heading.index);
  },

  /** The fenced block that CARRIES the claim at `index` — its enclosing
   * fence-line pair. One fence model everywhere (the line-anchored ```
   * and ~~~ delimiters): an admission parity check AND the window's two
   * bounds read the same delimiters, so an inline ``` or ~~~ inside the
   * block body can never bound the window and the slice runs fence-line
   * to fence-line. A claim marker reworded into the prose BETWEEN two
   * blocks (#3419) sees an EVEN number of delimiters before it — the
   * nearest one is the previous block's CLOSING fence, and the window
   * would span that prose and harvest names from unrelated lines — and
   * a missing or unclosed block is the same loud failure as any other
   * missing marker. */
  fencedBlock(text, index, doc) {
    const fences = Array.from(text.matchAll(FENCE_LINE_RE), (m) => m.index);
    const before = fences.filter((at) => at <= index);
    const close = fences.find((at) => at > index);
    if (before.length % 2 === 0 || close === undefined) {
      throw new Error(`${gate} [${doc}]: the architecture sketch is not a closed fenced block`);
    }
    return text.slice(before[before.length - 1], close);
  }
});
