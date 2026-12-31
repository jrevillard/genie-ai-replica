#!/usr/bin/env node
/**
 * check-mermaid.mjs — the CI guard that parses every mermaid block in the
 * documentation site.
 *
 * Run:  node scripts/check-mermaid.mjs [contentDir]
 *
 * Docsy renders ```mermaid fences client-side, and nothing in the Hugo
 * build parses a block: a block that fails to parse renders as an empty
 * diagram area in the reader's browser with no error anywhere (#3331).
 * This guard parses each block with the real mermaid parser and fails the
 * job naming the file and the opening fence line.
 *
 * Dependency note: check-links.mjs is deliberately Node-builtins-only with
 * no npm install (#1671). This checker needs the real parser — the
 * standalone @mermaid-js/parser does not cover flowchart/graph — so it
 * imports mermaid + jsdom, pinned and installed by the dedicated
 * `config:docs-mermaid` CI job. mermaid touches DOM globals at import, so
 * a jsdom window is installed before the dynamic import below.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = new URL('.', import.meta.url).pathname;

// ------------------------------------------------------------------ arguments

const positionals = [];
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) positionals.push(args[i]);

const CONTENT = resolve(process.cwd(), positionals[0] ?? join(HERE, '..', 'content', 'en'));

// ------------------------------------------------- mermaid (with jsdom globals)

const { JSDOM } = await import('jsdom');
const dom = new JSDOM('<!DOCTYPE html>');
// mermaid (through DOMPurify) reads window/document at import and inside
// parse(); Node's own global navigator is a getter, so defineProperty.
for (const key of ['window', 'document', 'navigator']) {
  Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true, writable: true });
}
const mermaid = (await import('mermaid')).default;
mermaid.initialize({ startOnLoad: false });

// -------------------------------------------------------------- fence scanner

// Fence semantics shared with check-links.mjs: a fence line opens a block
// when no block is open, and closes it only when bare (no info string) with
// the same fence character and at least the same length, at ANY indentation.
// Any-indent is deliberate: a fence at a list item's content column is a
// real fence per CommonMark even though its raw indent exceeds 3 spaces,
// and a flat line scan cannot know the list context — so the indent is
// unbounded, and the accepted cost is that a top-level fence indented 4+
// spaces (which goldmark renders as literal text) is also collected and
// validated: a broken sample in that shape false-fails CI, and loud beats
// silent for this gate. Over-collection also misreports one rarer shape: a
// top-level indented ```mermaid line followed by a real top-level pair
// makes the checker call the real pair swallowed ("renders NO diagram")
// where goldmark does render it — the gate still fails loudly and the
// report resolves on inspection. A blockquote-prefixed fence line (`> ````…`)
// is NOT matched — the flat scan cannot model goldmark's blockquote
// continuation, and no blockquote fence exists in the tree.
const FENCE_LINE = /^\s*(`{3,}|~{3,})(.*)$/;

/** Collect the mermaid blocks of one file: `{ code, line }` per block, the
 *  line of the opening ```mermaid fence. The language is the FIRST token of
 *  the info string (goldmark's rule), so ` ```mermaid title="x" ` opens a
 *  diagram too. A fence left open at EOF is returned as an unclosed block —
 *  Docsy would render its text raw. A ```mermaid fence line seen while
 *  another block is open is returned as swallowed: a fence that carries an
 *  info string never closes a block, so goldmark keeps that line (and its
 *  diagram) as literal text of the outer block and renders NO diagram
 *  (#3331); when the outer block is itself a mermaid block the swallowed
 *  flag rides on it so the outer block's parse does not double-report the
 *  same mistake. */
function collectMermaidBlocks(source) {
  const blocks = [];
  const swallowed = [];
  let open = null; // { char, length, line, collect, hasSwallowed }
  let code = [];
  // Normalize CRLF first: a fence regex anchored on `$` cannot match a
  // `\r`-terminated line, so an unnormalized CRLF file yields ZERO blocks
  // and the gate silently skips every diagram in it. `\r\n` → `\n` keeps
  // the line count (and every reported line number) identical.
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  for (const [i, text] of lines.entries()) {
    const f = FENCE_LINE.exec(text);
    if (f) {
      const info = f[2].trim();
      const lang = info.split(/\s+/)[0];
      if (open === null) {
        open = { char: f[1][0], length: f[1].length, line: i + 1, collect: lang === 'mermaid', hasSwallowed: false };
        code = [];
        continue;
      }
      if (f[1][0] === open.char && f[1].length >= open.length && info === '') {
        if (open.collect) blocks.push({ code: code.join('\n'), line: open.line, hasSwallowed: open.hasSwallowed });
        open = null;
        continue;
      }
      if (lang === 'mermaid') {
        swallowed.push({ line: i + 1 });
        if (open?.collect) open.hasSwallowed = true;
      }
    }
    if (open?.collect) code.push(text);
  }
  if (open?.collect) blocks.push({ code: code.join('\n'), line: open.line, unclosed: true });
  return { blocks, swallowed };
}

// ------------------------------------------------------------------ the check

function walk(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (e.isFile() && e.name.endsWith('.md')) out.push(p);
  }
  return out.sort();
}

const files = walk(CONTENT);
let blockCount = 0;
const failures = [];

for (const file of files) {
  const rel = relative(CONTENT, file).split('\\').join('/');
  const { blocks, swallowed } = collectMermaidBlocks(readFileSync(file, 'utf8'));
  blockCount += blocks.length;
  for (const block of blocks) {
    if (block.unclosed) {
      failures.push({
        file: rel,
        line: block.line,
        reason: 'unclosed ```mermaid fence — Docsy renders its content as raw text'
      });
      continue;
    }
    // The swallowed report already owns an outer block whose code contains
    // a nested ```mermaid fence — parsing that block reports the swallowed
    // mistake again (possibly with a different message) and buries a
    // DISTINCT error in the same block until the next run. The gate still
    // fails and the distinct error is never silent, only deferred.
    if (block.hasSwallowed) continue;
    try {
      await mermaid.parse(block.code);
    } catch (e) {
      failures.push({ file: rel, line: block.line, reason: String(e.message).trim() });
    }
  }
  for (const s of swallowed) {
    failures.push({
      file: rel,
      line: s.line,
      reason:
        '```mermaid fence inside an open code block — goldmark keeps it as literal text and renders NO diagram; close the outer fence first'
    });
  }
}

if (failures.length === 0) {
  console.log(`check-mermaid: OK — ${blockCount} mermaid block(s) across ${files.length} file(s), all parse.`);
  process.exit(0);
}

console.error(`check-mermaid: ${failures.length} mermaid block(s) failed:\n`);
for (const f of failures) {
  console.error(`  ${f.file}:${f.line}  ${f.reason}`);
}
console.error('');
process.exit(1);
