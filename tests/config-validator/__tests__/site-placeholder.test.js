// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
/**
 * No page of the prose may carry an UNSUBSTITUTED SCRIPT PLACEHOLDER.
 *
 * A page that is edited by a script is built by string surgery: the script
 * holds a sentence in a variable and writes it into the file. When the
 * surgery forgets to substitute the variable, the file keeps the SCRIPT'S
 * OWN SYNTAX — and the site publishes it verbatim, because a script's own
 * syntax is perfectly valid prose as far as the renderer is concerned.
 *
 * That is not hypothetical: the Phase 1 review of #3127 found a page
 * carrying `resolved (" + CPU_RULE + ").` — the concatenation of a rule
 * the script meant to paste. Hugo rendered it without a murmur (it is
 * valid markdown), the link checker passed (it validates LINKS), and the
 * built HTML carried the artifact to the reader.
 *
 * The rule this gate holds: the prose trees carry prose. A quoted string
 * joined to a NAME by `+` is a script's scratchpad, not a sentence, and a
 * page that carries one is a page whose text was never finished.
 *
 * The detector matches the SHAPE of the leak — a quoted literal joined to
 * an uppercase constant by `+`, joined to another quoted literal — and it
 * reads RUNNING PROSE only: a fenced code block is code, and a page that
 * legitimately shows a concatenation shows it there. The self-test below
 * proves the detector fires on the artifact it exists for and stays quiet
 * on the shapes that look like it.
 *
 * The scan is not vacuous: it enumerates the TRACKED files of each surface
 * (the pipeline's own checkout) and fails when a surface yields nothing at
 * all — a renamed tree, a typo in the list or a checkout without it must
 * not turn the guard off with a green pipeline.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { trackedFiles } = require('../validators/tracked-files');

const REPO = path.join(__dirname, '..', '..', '..');

// The prose trees a scripted edit touches: the published site and the
// repository's own documents (the rule files and the deployment guides are
// read by operators and agents alike). The marp diagram sources count —
// they are prose that ships as a deck.
const TREES = [path.join(REPO, 'site/content'), path.join(REPO, 'docs'), path.join(REPO, '.claude/rules')];

// The single-file prose surfaces at the repository root: the deployment
// template and the changelog are edited by the same scripted edits, and a
// leak in either reaches an operator as surely as one in a page.
const FILES = [path.join(REPO, 'env'), path.join(REPO, 'CHANGELOG.md')];

// The prose file kinds the gate reads: Markdown, the marp diagram sources,
// and the decks' SLIDE prose — the .txt files under a deck's `slides/`
// directory, which build_deck.py reads and publishes as the deck (they are
// the larger prose of the two surfaces: ~480 KB across seven files). A
// LICENSE.txt under a deck's assets is not prose and is not read.
const PROSE = /\.(md|mmd|txt)$/;
const NOT_PROSE = /\/assets\//;

// The leak: a quoted literal joined to an uppercase constant by `+`, joined
// to another quoted literal. The constant is uppercase on purpose — a
// leaked sentence constant is named like a constant, while a prose example
// that joins two ordinary strings joins two ordinary words.
//
// The shape is TWO-SIDED on purpose: the constant sits BETWEEN two quoted
// literals, which is what a script's substitution leaves behind. Widening
// it to a one-sided join (a constant followed by a plus and a quote) was
// tried and matches real pages — `PLACEHOLDER+"` and `'<p>' + String` are
// prose, not leaks — so the gate keeps the shape it can distinguish.
//
// The spacing around the plus signs is NOT part of the shape: a script
// writes `(" + RULE + ")` and `("+RULE+")` alike, so both spacings are
// detected.
const LEAKED_CONCAT = /["']\s*\+\s*[A-Z][A-Z0-9_]*\s*\+\s*["']/;

// A fenced code block is CODE, not prose. The fence may be blockquoted
// (`> ```js`) — this repository's pages use that shape heavily.
const FENCE = /^\s{0,3}(?:>\s*)*(`{3,}|~{3,})(.*)$/;

// The f-string form (`f"... {RULE} ..."`) is deliberately NOT detected: a
// page that documents a Python example may legitimately show one, so the
// shape carries no signal. The concatenation shape does: a prose sentence
// never joins a quoted literal to an UPPERCASE name between two quoted
// literals.

// The lines a fenced block covers, per CommonMark's rules — a TOGGLE is not
// enough, because CommonMark pairs fences by more than parity:
//   - an OPENING fence may carry an info string (```bash);
//   - a CLOSING fence may NOT, and it must use the same character with a
//     length at least the opener's;
//   - a fence line inside an open block that does not close it is CONTENT.
// A toggle pairs on the wrong lines: with ``` / ```bash / ``` the middle
// line is content, and pairing it as a closer hides the real prose that
// follows. The pairing is derived here, and an unterminated block (the scan
// ends inside one) makes the WHOLE file prose — a page whose markdown is
// ambiguous must not hide a leak in its tail.
function codeLines(lines) {
  const inCode = new Set();
  let open = null;
  lines.forEach((line, index) => {
    const match = FENCE.exec(line);
    if (!match) {
      if (open) inCode.add(index);
      return;
    }
    const fence = match[1];
    const rest = match[2];
    if (!open) {
      open = { char: fence[0], length: fence.length };
      return;
    }
    // Inside a block: only a BARE fence of the same character, at least as
    // long as the opener's, closes it. Anything else is content.
    if (fence[0] === open.char && fence.length >= open.length && rest.trim() === '') {
      open = null;
      return;
    }
    inCode.add(index);
  });
  return { inCode, unterminated: open !== null };
}

// The prose files of one surface: a TREE (every tracked prose file under
// it) or a single FILE (the tracked file at exactly that path).
function surfaceFiles(surface) {
  const relative = path.relative(REPO, surface);
  const tracked = trackedFiles(relative);
  if (tracked.length === 0) {
    // A single file is not a directory: trackedFiles(dir) filters by the
    // directory prefix, so the file itself is looked up on its own.
    return trackedFiles().filter((file) => file === relative);
  }
  return tracked.filter((file) => PROSE.test(file) && !NOT_PROSE.test(file));
}

// The anti-vacuity floor, as its own rule so it can be exercised on its
// own: an empty surface means the guard read NOTHING.
function assertSurfaceHasProse(files) {
  expect(files.length).toBeGreaterThan(0);
}

// The scanned surfaces, named the way the repository names them.
function surfaceNames() {
  return [...TREES, ...FILES].map((surface) => path.relative(REPO, surface));
}

function findLeaks(text) {
  const lines = text.split('\n');
  const found = [];
  const { inCode, unterminated } = codeLines(lines);
  lines.forEach((line, index) => {
    if (!unterminated && inCode.has(index)) return;
    if (LEAKED_CONCAT.test(line)) {
      found.push({ line: index + 1, text: line.trim() });
    }
  });
  return found;
}

describe('the prose carries no unsubstituted quoted-literal concatenation', () => {
  it('finds the artifact it exists for', () => {
    // The shape that shipped: a rule the script meant to paste.
    expect(findLeaks('resolved (" + CPU_RULE + ").')).toHaveLength(1);
    // The same leak without the spaces around the plus signs — the spacing
    // is not part of the shape.
    expect(findLeaks('resolved ("+CPU_RULE+").')).toHaveLength(1);
    // The shapes that LOOK like it and must stay quiet.
    expect(findLeaks('the shell joins them with "a" + "b"')).toHaveLength(0);
    expect(findLeaks('`${AGENT_ARANGO_PASSWORD}` is the credential')).toHaveLength(0);
    expect(findLeaks('a sentence about the plus sign and the word or')).toHaveLength(0);
  });

  it('pairs the fences the way CommonMark does', () => {
    // The shape that desynced a toggle: the middle fence carries an info
    // string, so it is CONTENT — the block closes at the third fence and
    // the prose after it is prose.
    const page = [
      '```',
      '**X.Y — Description**',
      '',
      '```bash',
      'npm ci',
      '```',
      '',
      '**Expected**: the gate is green.'
    ].join('\n');
    expect(findLeaks(page)).toHaveLength(0);
    // A leak planted on that prose line is caught — the toggle hid it.
    const leaked = page.replace('**Expected**: the gate is green.', 'resolved (" + CPU_RULE + ").');
    expect(findLeaks(leaked)).toHaveLength(1);
    // A fence of another character does not close a backtick block.
    const mixed = ['```', '~~~', 'resolved (" + CPU_RULE + ").', '```'].join('\n');
    expect(findLeaks(mixed)).toHaveLength(0);
  });

  it('a closer must be at least as long as the opener', () => {
    // CommonMark: the closing fence must be at least as long as the
    // opening one. A three-backtick line inside a FOUR-backtick block is
    // content, so the leak below it is still inside the code block — a
    // rule that accepted the short fence would close the block early and
    // read the code as prose.
    const page = [
      '````js',
      'const url = "https://" + HOST + "/path";',
      '```',
      'resolved (" + CPU_RULE + ").',
      '````'
    ].join('\n');
    expect(findLeaks(page)).toHaveLength(0);
  });

  it('a closer may not carry an info string', () => {
    // CommonMark: a fence line with an info string is content inside an
    // open block, never its closer. A rule that accepted it would close
    // the block early and read the rest as prose.
    const page = ['```', 'npm ci', '```bash', 'resolved (" + CPU_RULE + ").', '```'].join('\n');
    expect(findLeaks(page)).toHaveLength(0);
  });

  it('stays quiet on a code example', () => {
    // A page that legitimately shows a concatenation shows it in a fenced
    // code block — code, not prose.
    const page = [
      'The URL is built by the script:',
      '',
      '```js',
      'const url = "https://" + HOST + "/path";',
      '```',
      '',
      'That is the whole contract.'
    ].join('\n');
    expect(findLeaks(page)).toHaveLength(0);
  });

  it('stays quiet on a blockquoted code example', () => {
    // The repository's pages use the blockquoted fence heavily.
    const page = ['> ```js', '> const url = "https://" + HOST + "/path";', '> ```'].join('\n');
    expect(findLeaks(page)).toHaveLength(0);
  });

  it('reads a file whose fence is never closed', () => {
    // An unterminated fence must not leave the rest of the file unread —
    // that would be a per-file blind spot the surface floor cannot see. The
    // file is therefore read as prose throughout, code block included.
    const page = ['```js', 'const url = "https://" + HOST + "/path";', '', 'resolved (" + CPU_RULE + ").'].join('\n');
    expect(findLeaks(page)).toHaveLength(2);
  });

  it('scans exactly the prose surfaces it names', () => {
    // The surface list is hand-maintained, so it is pinned here: a surface
    // dropped from it (the published site, the decks, the rules, the two
    // root files) would otherwise stop being scanned with no error
    // anywhere — and the CI trigger-coverage check cannot see it either,
    // because the gate's read set is derived from this same list.
    expect(surfaceNames()).toEqual(['site/content', 'docs', '.claude/rules', 'env', 'CHANGELOG.md']);
  });

  it('refuses an empty surface', () => {
    // The anti-vacuity floor, on its own: a surface that yields no prose
    // means the guard read NOTHING, which is a green pipeline that checks
    // nothing.
    expect(() => assertSurfaceHasProse([])).toThrow();
    expect(() => assertSurfaceHasProse(['a.md'])).not.toThrow();
  });

  it('finds no leak in the prose trees', () => {
    const offenders = [];
    for (const surface of [...TREES, ...FILES]) {
      const files = surfaceFiles(surface);
      assertSurfaceHasProse(files);
      for (const file of files) {
        const text = fs.readFileSync(path.join(REPO, file), 'utf8');
        for (const leak of findLeaks(text)) {
          offenders.push(`${file}:${leak.line}: ${leak.text}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
