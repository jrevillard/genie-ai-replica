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
 * The detector is deliberately narrow — it matches the SHAPE of the leak
 * (a quoted literal joined to an uppercase constant), not the word "plus",
 * so a page documenting a concatenation, a shell pipeline or a JavaScript
 * expression is not caught by it. The self-test below proves the detector
 * fires on the artifact it exists for and stays quiet on the shapes that
 * look like it.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.join(__dirname, '..', '..', '..');

// The prose trees a scripted edit touches: the published site and the
// repository's own documents (the rule files and the deployment guides
// are read by operators and agents alike).
const TREES = ['site/content', 'docs', '.claude/rules'];

// The leak: a quoted literal joined to an uppercase constant. The constant
// is uppercase on purpose — a leaked sentence constant is named like a
// constant, while a prose example that joins two strings joins two
// ordinary words.
const LEAKED_CONCAT = /["']\s*\+\s+[A-Z][A-Z0-9_]*\s*\+\s*["']/;

// The f-string form (`f"... {RULE} ..."`) is deliberately NOT detected: a
// page that documents a Python example may legitimately show one, so the
// shape carries no signal. The concatenation shape does: a prose sentence
// never joins two quoted literals with a plus sign.

const MARKDOWN = /\.md$/;

function walk(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return out;
    throw error;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (MARKDOWN.test(entry.name)) out.push(full);
  }
  return out;
}

function findLeaks(text) {
  const lines = text.split('\n');
  const found = [];
  lines.forEach((line, index) => {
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

  it('finds no leak in the prose trees', () => {
    const offenders = [];
    for (const tree of TREES) {
      for (const file of walk(path.join(REPO_ROOT, tree))) {
        for (const leak of findLeaks(fs.readFileSync(file, 'utf8'))) {
          offenders.push(`${path.relative(REPO_ROOT, file)}:${leak.line}: ${leak.text}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
