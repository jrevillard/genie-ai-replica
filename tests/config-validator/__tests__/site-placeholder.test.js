// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
/**
 * No page of the prose may carry an UNSUBSTITUTED SCRIPT PLACEHOLDER.
 *
 * A page that is edited by a script is built by string surgery: the script
 * holds a sentence in a variable and writes it into the file. When the
 * surgery forgets to substitute the variable, the file keeps the SCRIPT'S
 * OWN SYNTAX — and the site publishes it verbatim, because a template
 * literal is perfectly valid prose as far as the renderer is concerned.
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
 * an uppercase constant by `+`, in either order — and it reads RUNNING
 * PROSE only: a fenced code block is code, and a page that legitimately
 * shows a concatenation shows it there. The self-test below proves the
 * detector fires on the artifact it exists for and stays quiet on the
 * shapes that look like it.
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

// The prose file kinds the gate reads. A LICENSE.txt under a deck's assets
// is not prose and is not read.
const PROSE = /\.(md|mmd)$/;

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
const LEAKED_CONCAT = /["']\s*\+\s+[A-Z][A-Z0-9_]*\s*\+\s*["']/;

// A fenced code block is CODE, not prose.
const FENCE = /^\s{0,3}(`{3,}|~{3,})/;

// The f-string form (`f"... {RULE} ..."`) is deliberately NOT detected: a
// page that documents a Python example may legitimately show one, so the
// shape carries no signal. The concatenation shape does: a prose sentence
// never joins a quoted literal to a name with a plus sign.

function findLeaks(text) {
  const lines = text.split('\n');
  const found = [];
  let inFence = false;
  lines.forEach((line, index) => {
    if (FENCE.test(line)) {
      inFence = !inFence;
      return;
    }
    if (inFence) return;
    if (LEAKED_CONCAT.test(line)) {
      found.push({ line: index + 1, text: line.trim() });
    }
  });
  return found;
}

describe('the prose carries no unsubstituted script placeholder', () => {
  it('finds the artifact it exists for', () => {
    // The shape that shipped: a rule the script meant to paste.
    expect(findLeaks('resolved (" + CPU_RULE + ").')).toHaveLength(1);
    // The shapes that LOOK like it and must stay quiet.
    expect(findLeaks('the shell joins them with "a" + "b"')).toHaveLength(0);
    expect(findLeaks('`${AGENT_ARANGO_PASSWORD}` is the credential')).toHaveLength(0);
    expect(findLeaks('a sentence about the plus sign and the word or')).toHaveLength(0);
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

  it('finds no leak in the prose trees', () => {
    const offenders = [];
    const scans = [
      // A tree: every tracked prose file under it.
      ...TREES.map((tree) => ({
        files: trackedFiles(path.relative(REPO, tree)).filter((file) => PROSE.test(file))
      })),
      // A single file: the tracked file at exactly that path.
      ...FILES.map((file) => ({
        files: trackedFiles().filter((tracked) => tracked === path.relative(REPO, file))
      }))
    ];
    for (const scan of scans) {
      // The anti-vacuity floor: an empty surface means the guard read
      // NOTHING, which is a green pipeline that checks nothing.
      expect(scan.files.length).toBeGreaterThan(0);
      for (const file of scan.files) {
        const text = fs.readFileSync(path.join(REPO, file), 'utf8');
        for (const leak of findLeaks(text)) {
          offenders.push(`${file}:${leak.line}: ${leak.text}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
