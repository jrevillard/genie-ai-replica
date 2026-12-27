// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// concept-splitter — lossless splitting of an oversized concept document.
//
// WHY THIS EXISTS
//
// Contextual Retrieval builds a "document context" for a document and truncates
// it to a budget derived from the serving model's context window. When a
// document is larger than that budget, chunks drawn from the end of it are
// embedded against a description of the *start* of the document, which degrades
// both the chunk embedding and the graph entities extracted from it. Nothing
// fails; the ingest reports success. So a concept document larger than the
// budget must not persist, and splitting is the required remedy.
//
// WHY NOT reuse segmentMarkdown
//
// The producer-documents domain service has `segmentMarkdown`, which splits on H1-H3. It is
// unsuitable here: it DROPS sections below MIN_SEGMENT_CHARS (silently losing
// content, unacceptable for a lossless split), it caps at MAX_SEGMENTS_PER_FILE
// by merging the overflow tail, and it has no maximum section SIZE — the only
// bound that matters here.
//
// LOSSLESSNESS IS STRUCTURAL, NOT A CONVENTION
//
// Every piece this returns is a half-open LINE RANGE [start, end) into the
// document's own line array, and the ranges are contiguous, ordered, and cover
// the whole document. Concatenating them therefore reproduces the original
// byte-for-byte, by construction rather than by care. An earlier draft merged
// by inserting blank lines between units, which silently altered documents that
// had no blank line at that point; the tests assert the round-trip against real
// corpus bodies, so that class of bug cannot pass.
//
// UNSPLITTABLE IS A REAL ANSWER
//
// When one heading section is larger than the ceiling — measured, one Wikipedia
// page carries a 315,919-character section — there is no split that preserves
// meaning. Rather than hard-wrap mid-sentence and pretend the document is fine,
// the caller is told to shorten the source.

'use strict';

const DEFAULT_CEILING = 250000;

const IS_HEADING = (line) => /^#{1,6}\s+\S/.test(line);
const IS_BLANK = (line) => line.trim() === '';

/**
 * Split `body` into pieces that each fit `ceiling` characters, or report that it
 * cannot be split without damaging it.
 *
 * Decomposition escalates only as far as it must: markdown headings, then
 * blank-line-delimited paragraphs, then line boundaries. A unit that already
 * fits is never decomposed further.
 *
 * @param {string} body raw concept body (frontmatter already stripped)
 * @param {number} [ceiling] maximum characters per part
 * @returns {{parts: string[], unsplittable: boolean, reason: string|null, ceiling: number}}
 */
function splitConceptBody(body, ceiling = DEFAULT_CEILING) {
  if (typeof body !== 'string') {
    return { parts: [], unsplittable: true, reason: 'body is not a string', ceiling };
  }
  const limit = Math.max(1, Math.floor(ceiling));

  if (body.length === 0) return { parts: [''], unsplittable: false, reason: null, ceiling: limit };
  if (body.length <= limit) return { parts: [body], unsplittable: false, reason: null, ceiling: limit };

  // Preserve the document's own line ending so re-joining is byte-exact.
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const lines = body.split(/\r?\n/);
  const lenOf = (from, to) => lines.slice(from, to).join(eol).length;

  /** Contiguous [start,end) groups cut at every line satisfying `pred`. */
  function boundaries(start, end, pred) {
    const out = [];
    let cut = start;
    for (let i = start; i < end; i += 1) {
      if (pred(lines[i])) {
        // The line itself opens the next group; nothing to close off.
        if (i === cut) continue;
        // A leading run of blank lines carries no content of its own. Cutting
        // there hands greedyMerge a content-free piece, and greedyMerge
        // finalises a piece as soon as adding the NEXT one would overflow — so
        // when the following group sits within one character of the ceiling,
        // that blank run is emitted as a part of its own. The caller inherits
        // the document's title, links and sources into every part, so the
        // result is a real, linkable, empty page in the graph. Leave `cut`
        // where it is and let the first real group absorb the blank run.
        if (cut === start && lines.slice(cut, i).every(IS_BLANK)) continue;
        out.push([cut, i]);
        cut = i;
      }
    }
    if (cut < end) out.push([cut, end]);
    return out;
  }

  /** Combine adjacent ranges while the combined span still fits. */
  function greedyMerge(pieces) {
    const out = [];
    let start = pieces[0][0];
    let end = pieces[0][1];
    for (let i = 1; i < pieces.length; i += 1) {
      if (lenOf(start, pieces[i][1]) <= limit) {
        end = pieces[i][1];
      } else {
        out.push([start, end]);
        [start, end] = pieces[i];
      }
    }
    out.push([start, end]);
    return out;
  }

  function splitRange(start, end) {
    if (lenOf(start, end) <= limit) return [[start, end]];

    for (const pred of [IS_HEADING, IS_BLANK]) {
      const groups = boundaries(start, end, pred);
      if (groups.length <= 1) continue;
      const pieces = [];
      for (const [s, e] of groups) {
        const sub = splitRange(s, e);
        if (!Array.isArray(sub)) return sub; // propagate unsplittable
        pieces.push(...sub);
      }
      return greedyMerge(pieces);
    }

    // Line boundaries — the last resort that still preserves content.
    if (end - start > 1) {
      const pieces = [];
      for (let i = start; i < end; i += 1) {
        const sub = splitRange(i, i + 1);
        if (!Array.isArray(sub)) return sub;
        pieces.push([i, i + 1]);
      }
      return greedyMerge(pieces);
    }

    return {
      unsplittable: true,
      reason:
        `a single ${lenOf(start, end)}-character line exceeds the ${limit}-character ceiling and has no ` +
        `heading, paragraph, or line boundary to split on — shorten the source content for this concept`
    };
  }

  /**
   * A part must never be blank unless it is the only part. `boundaries` already
   * refuses to open a group with blank lines, but greedyMerge can still finalise
   * a tiny piece ahead of a group that is itself within one character of the
   * ceiling, so this enforces the invariant rather than trusting the recursion
   * to have done it: merge the blank range forward, re-splitting the union when
   * the merge would breach the ceiling.
   */
  function absorbBlankParts(ranges) {
    let guard = 0;
    while (ranges.length > 1 && guard < 64) {
      guard += 1;
      const at = ranges.findIndex(([a, b]) => lines.slice(a, b).join(eol).trim() === '');
      if (at === -1) return ranges;
      const union = [ranges[at][0], ranges[at + 1][1]];
      if (lenOf(union[0], union[1]) <= limit) {
        ranges.splice(at, 2, union);
      } else {
        const sub = splitRange(union[0], union[1]);
        if (!Array.isArray(sub)) return ranges;
        ranges.splice(at, 2, ...sub);
      }
    }
    return ranges;
  }

  let result = splitRange(0, lines.length);
  if (Array.isArray(result)) result = absorbBlankParts(result);
  if (!Array.isArray(result)) {
    return { parts: [], unsplittable: true, reason: result.reason, ceiling: limit };
  }
  return {
    parts: result.map(([from, to]) => lines.slice(from, to).join(eol)),
    unsplittable: false,
    reason: null,
    ceiling: limit
  };
}

/** Suffix a split part's path: `foo.md` → `foo-part-2.md`. Part 1 is unsuffixed
 * so every inbound link keeps resolving to a document that still exists.
 * (#1577: moved here verbatim from ingest-service — the identity convention
 * belongs with the lossless engine that defines the parts; ingest-service
 * re-exports it for its existing consumers.) */
function partPath(path, index) {
  if (index === 0) return path;
  // #1863 — compose from the BASE path: an existing -part-N suffix is
  // stripped (re-splitting a part must never compound the suffix), and the
  // new sibling number continues AFTER the re-split row's own part number
  // (re-splitting foo-part-2.md yields foo-part-3.md.., never
  // foo-part-2-part-3.md). A fresh path carries no suffix — its own number
  // is 1, so the first sibling is -part-2 (the historical convention).
  const raw = String(path || 'concept');
  const m = raw.match(/^(.*)-part-(\d+)\.md$/i);
  const base = m ? m[1] : raw.replace(/\.md$/i, '');
  const ownPart = m ? Number(m[2]) : 1;
  return `${base}-part-${index + ownPart}.md`;
}

// THE per-document part cap — ONE definition for every splitter consumer
// (2026-11-14, the /simplify reuse round: producer-service's segmentation cap
// and the split operation's part cap were two copies of the same literal,
// able to drift silently). The producer service takes it as maxSegmentsPerFile
// (composition); the split operation uses it as its TOO_MANY_PARTS cap.
const MAX_PARTS = 200;

module.exports = { splitConceptBody, partPath, MAX_PARTS, DEFAULT_CEILING };
