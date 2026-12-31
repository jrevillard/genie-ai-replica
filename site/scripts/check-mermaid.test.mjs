/**
 * Self-test for check-mermaid.mjs — the CI guard that parses every mermaid
 * block in the documentation site.
 *
 * Run:  node --test scripts/check-mermaid.test.mjs
 *
 * The guard is worthless if it cannot fail, so every rejection below plants
 * one real unparsable block and demands that the checker reports it — with
 * the file and the opening fence line, so the report is actionable.
 *
 * The checker imports mermaid + jsdom (pinned by the config:docs-mermaid
 * job); this file stays Node-builtins-only and drives it as a subprocess.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'check-mermaid.mjs');
const fixtureRoots = [];

after(() => {
  for (const root of fixtureRoots) rmSync(root, { recursive: true, force: true });
});

function write(root, rel, body) {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body);
}

function run(contentDir) {
  try {
    const out = execFileSync(process.execPath, [SCRIPT, contentDir], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status ?? 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}

/** A fixture tree that mirrors the real content layout: docs/operate/page.md
 *  plus a section index, so relative paths in the report are exercised. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'check-mermaid-'));
  fixtureRoots.push(root);
  write(root, 'docs/_index.md', '---\ntitle: "Docs"\n---\n\n# Docs\n');
  return root;
}

const VALID_FLOWCHART = [
  '---',
  'title: "Page"',
  '---',
  '',
  '# Page',
  '',
  '```mermaid',
  'flowchart TD',
  '    A[Start] --> B{Choice}',
  '    B -->|yes| C[End]',
  '    B -->|no| D[Other]',
  '```',
  ''
];

test('accepts a tree whose mermaid blocks all parse', () => {
  const root = fixture();
  write(root, 'docs/operate/page.md', VALID_FLOWCHART.join('\n'));
  const r = run(root);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /1 mermaid block/);
});

test('rejects an unparsable mermaid block and names the opening fence line', () => {
  const root = fixture();
  const body = [
    '---',
    'title: "Page"',
    '---',
    '',
    '# Page',
    '',
    '```mermaid',
    'flowchart TD',
    '    A[unclosed --> B',
    '```',
    ''
  ];
  write(root, 'docs/operate/page.md', body.join('\n'));
  const r = run(root);
  assert.equal(r.code, 1);
  assert.match(r.out, /mermaid block/);
  // the opening ```mermaid fence sits on source line 7 — the exact number
  // is asserted so the arithmetic stays pinned
  assert.match(r.out, /docs\/operate\/page\.md:7/);
  assert.match(r.out, /Unclosed node label/);
});

test('rejects a mermaid fence swallowed by an open code block', () => {
  // A fence line that carries an info string never closes a block, so a
  // ```mermaid fence inside an open fence is literal content of the outer
  // block — goldmark never renders a diagram there and the breakage is
  // invisible (#3331: the auth-flow logout diagram shipped exactly so).
  const root = fixture();
  const body = ['```', 'flow', '```mermaid', 'flowchart TD', '    A --> B', '```', ''];
  write(root, 'docs/operate/page.md', body.join('\n'));
  const r = run(root);
  assert.equal(r.code, 1);
  assert.match(r.out, /mermaid block/);
  assert.match(r.out, /docs\/operate\/page\.md:3/);
  assert.match(r.out, /literal/);
});

test('ignores fenced blocks that do not declare mermaid', () => {
  const root = fixture();
  const body = ['```js', 'flowchart TD', '    A[unclosed --> B', '```', ''];
  write(root, 'docs/operate/page.md', body.join('\n'));
  const r = run(root);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /0 mermaid block/);
});

test('parses tilde-fenced mermaid blocks', () => {
  const root = fixture();
  const body = ['~~~mermaid', 'flowchart LR', '    A --> B', '~~~', ''];
  write(root, 'docs/operate/page.md', body.join('\n'));
  const r = run(root);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /1 mermaid block/);
});

test('parses mermaid blocks in a CRLF file', () => {
  // The block COUNT is asserted: a scanner that silently collects nothing
  // would also exit 0 here (no blocks to parse = no failures) — the exact
  // false pass this test guards against.
  const root = fixture();
  write(root, 'docs/operate/page.md', VALID_FLOWCHART.join('\r\n') + '\r\n');
  const r = run(root);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /1 mermaid block/);
});

test('rejects an unparsable block in a CRLF file and names its fence line', () => {
  const root = fixture();
  const body = ['```mermaid', 'flowchart TD', '    A[unclosed --> B', '```', ''].join('\r\n');
  write(root, 'docs/operate/page.md', body);
  const r = run(root);
  assert.equal(r.code, 1);
  assert.match(r.out, /docs\/operate\/page\.md:1/);
  assert.match(r.out, /Unclosed node label/);
});

test('rejects an unclosed mermaid fence', () => {
  const root = fixture();
  const body = ['```mermaid', 'flowchart TD', '    A --> B', ''];
  write(root, 'docs/operate/page.md', body.join('\n'));
  const r = run(root);
  assert.equal(r.code, 1);
  assert.match(r.out, /unclosed/);
  assert.match(r.out, /docs\/operate\/page\.md:1/);
});

test('collects fences whose info string starts with mermaid', () => {
  // goldmark takes the FIRST whitespace-separated token of the info string
  // as the language: ```mermaid title="x" renders a diagram like a bare
  // ```mermaid fence does — and must be validated like one.
  const root = fixture();
  const body = ['```mermaid title="Logout"', 'flowchart TD', '    A[unclosed --> B', '```', ''];
  write(root, 'docs/operate/page.md', body.join('\n'));
  const r = run(root);
  assert.equal(r.code, 1);
  assert.match(r.out, /docs\/operate\/page\.md:1/);
  assert.match(r.out, /Unclosed node label/);
});

test('validates a mermaid fence indented in a list item', () => {
  // A fence at a list item's content column is a real fence per CommonMark
  // (its RAW indent exceeds 3 spaces because the list marker owns some of
  // them), and goldmark renders a live diagram there — the guard must
  // validate it even though a flat line scan cannot know the list context.
  // The deliberate cost: a top-level fence indented 4+ spaces renders as
  // literal text yet is also collected, so a deliberately-broken sample in
  // that shape false-fails CI — loud beats silent for this gate.
  const root = fixture();
  const body = ['1. Step', '', '    ```mermaid', '    flowchart TD', '        A[unclosed --> B', '    ```', ''];
  write(root, 'docs/operate/page.md', body.join('\n'));
  const r = run(root);
  assert.equal(r.code, 1);
  assert.match(r.out, /docs\/operate\/page\.md:3/);
  assert.match(r.out, /Unclosed node label/);
});

test('reports a swallowed fence once, not twice', () => {
  // A ```mermaid line inside an open MERMAID block is swallowed (never
  // renders) and lands in the outer block's code — one authoring mistake
  // must yield one report, not a swallowed line plus a parse error on the
  // outer fence.
  const root = fixture();
  const body = ['```mermaid', 'flowchart TD', '    A --> B', '```mermaid', 'flowchart LR', '    C --> D', '```', ''];
  write(root, 'docs/operate/page.md', body.join('\n'));
  const r = run(root);
  assert.equal(r.code, 1);
  assert.match(r.out, /1 mermaid block\(s\) failed/);
  assert.match(r.out, /docs\/operate\/page\.md:4/);
  assert.match(r.out, /literal/);
});
