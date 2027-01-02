// Copyright (C) 2027 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
/**
 * The doc-claims machinery's own regression tests (#3418, #3419, #3420 —
 * the fence/level defects extracted from the !1905 global review of the
 * #3245 consolidation).
 *
 * The ds-inventory gates exercise the machinery through their readers
 * (frontend-ds-inventory.test.js / mobile-ds-inventory.test.js) against
 * fixtures shaped like the real documents; these tests exercise the
 * locating machinery DIRECTLY, because all three defects are latent — no
 * gated document carries a fence-hosted heading line, a claim marker
 * reworded into prose between two blocks, or a non-heading marker — so a
 * reader-level fixture would have to fabricate the pathology anyway.
 */

'use strict';

const docClaims = require('../validators/doc-claims');

const { section, fencedBlock } = docClaims('test-gate');
const DOC = 'fixture.md';

describe('doc-claims section (#3418: fence-aware heading scan)', () => {
  // The fence-hosted `## update counts` line is a bash comment, not a
  // heading: the raw indexOf scan truncated the section there and the
  // gate read a partial table.
  const fencedSummary = [
    '## Summary',
    '',
    '| **Total** | **7** |',
    '',
    '```bash',
    '## update counts',
    '```',
    '',
    'Still summary prose after the fenced block.',
    '',
    '## Next section',
    '',
    'Unrelated content.'
  ].join('\n');

  it('does not truncate the section at a same-level heading line inside a fenced block', () => {
    const summary = section(fencedSummary, '## Summary', DOC);
    expect(summary).toContain('| **Total** | **7** |');
    expect(summary).toContain('## update counts');
    expect(summary).toContain('Still summary prose after the fenced block.');
    expect(summary).not.toContain('## Next section');
    expect(summary).not.toContain('Unrelated content.');
  });

  it('still ends the section at the next real same-level heading', () => {
    const plain = '## A\n\ncontent\n\n## B\n\nlater';
    expect(section(plain, '## A', DOC)).toBe('## A\n\ncontent\n');
  });

  it('does not anchor the section at a same-level heading line inside an earlier fenced block', () => {
    // The anchor is the other half of the fence-aware scan (#3418): a
    // heading line inside a fenced sample BEFORE the real heading must
    // not start the section at fence content.
    const anchoredInFence = [
      '```bash',
      '## Summary — a sample line from the README',
      '```',
      '',
      '## Summary',
      '',
      '| **Total** | **7** |',
      '',
      '## Next section',
      '',
      'Unrelated content.'
    ].join('\n');
    const summary = section(anchoredInFence, '## Summary', DOC);
    expect(summary).toContain('| **Total** | **7** |');
    expect(summary).not.toContain('a sample line from the README');
  });

  it('throws when every anchor candidate is fence content and no real heading exists', () => {
    // The exhaustion path of the fence-aware anchor scan: every match is
    // skipped as fence content, so the marker names no reachable section.
    const onlyInFence = ['```bash', '## Summary', '```', '', 'prose only'].join('\n');
    expect(() => section(onlyInFence, '## Summary', DOC)).toThrow(
      /test-gate \[fixture\.md\]: no section matching ## Summary/
    );
  });

  it('runs the section to end of file when no same-level heading follows', () => {
    const tail = '## Only\n\ncontent\n\n### a deeper heading stays inside';
    expect(section(tail, '## Only', DOC)).toBe(tail);
  });
});

describe('doc-claims fencedBlock (#3419: the open fence must be an opening fence)', () => {
  // The marker sits in PROSE between two closed blocks: the last ```
  // before it is the first block's CLOSING fence, so the old lastIndexOf
  // window spanned the prose between the two blocks instead of failing
  // loudly.
  const markerInProse = [
    '```',
    '├── Button.vue',
    '```',
    '',
    'DS primitive components (the building blocks, 1) — the marker moved out of its block',
    '',
    '```',
    '├── Card.vue',
    '```'
  ].join('\n');

  it('throws the named error when the claim marker sits in prose between two fenced blocks', () => {
    const at = markerInProse.indexOf('DS primitive components');
    expect(() => fencedBlock(markerInProse, at, DOC)).toThrow(
      /test-gate \[fixture\.md\]: the architecture sketch is not a closed fenced block/
    );
  });

  it('returns the claim marker’s own block when the marker is inside a fenced block', () => {
    const text = ['prose', '', '```', '├── Button.vue', '```', '', 'more prose'].join('\n');
    const block = fencedBlock(text, text.indexOf('Button.vue'), DOC);
    expect(block).toContain('├── Button.vue');
    expect(block).not.toContain('prose');
    expect(block).not.toContain('more prose');
  });

  it('finds the block that carries the marker among several', () => {
    const text = ['```', 'first sketch', '```', '', 'prose between', '', '```', 'second sketch', '```'].join('\n');
    const block = fencedBlock(text, text.indexOf('second sketch'), DOC);
    expect(block).toContain('second sketch');
    expect(block).not.toContain('first sketch');
  });

  it('does not bound the window at an inline ``` inside the block body', () => {
    // The bounds and the parity check read the SAME line-anchored fence
    // delimiters: a mid-line ``` inside the sketch (prose mentioning
    // fences) is not a fence line and must not close the window early.
    const text = ['```', '├── Button.vue', 'a sketch line mentioning ``` fences', '├── Card.vue', '```'].join('\n');
    const block = fencedBlock(text, text.indexOf('Button.vue'), DOC);
    expect(block).toContain('├── Button.vue');
    expect(block).toContain('├── Card.vue');
  });
});

describe('doc-claims tilde fences (#3423)', () => {
  // ~~~ fences (CommonMark's other fence form) were invisible to the
  // parity count and to fencedBlock's fence-line list: a heading line
  // inside a tilde-fenced sample re-opened the #3418 truncation
  // pathology, and fencedBlock false-threw on a tilde-fenced sketch.
  const tildeSummary = [
    '## Summary',
    '',
    '| **Total** | **7** |',
    '',
    '~~~bash',
    '## update counts',
    '~~~',
    '',
    'Still summary prose after the fenced block.',
    '',
    '## Next section',
    '',
    'Unrelated content.'
  ].join('\n');

  it('does not truncate the section at a same-level heading line inside a tilde-fenced block', () => {
    const summary = section(tildeSummary, '## Summary', DOC);
    expect(summary).toContain('| **Total** | **7** |');
    expect(summary).toContain('## update counts');
    expect(summary).toContain('Still summary prose after the fenced block.');
    expect(summary).not.toContain('## Next section');
    expect(summary).not.toContain('Unrelated content.');
  });

  it('returns the marker’s own block when the sketch is tilde-fenced', () => {
    const text = ['~~~', '├── Button.vue', '~~~', '', 'more prose'].join('\n');
    const block = fencedBlock(text, text.indexOf('Button.vue'), DOC);
    expect(block).toContain('├── Button.vue');
    expect(block).not.toContain('more prose');
  });

  it('finds the marker’s own block when the document mixes backtick and tilde fences', () => {
    const text = ['```', 'first sketch', '```', '', '~~~', 'second sketch', '~~~'].join('\n');
    const block = fencedBlock(text, text.indexOf('second sketch'), DOC);
    expect(block).toContain('second sketch');
    expect(block).not.toContain('first sketch');
  });

  it('does not treat an inline ~~~ in prose as a fence delimiter', () => {
    // The tilde recognition stays LINE-ANCHORED like the backtick one: a
    // ~~~ inside a prose line is not a fence delimiter and must not flip
    // the parity count or bound the window.
    const text = ['prose mentioning ~~~ inline tildes', '', '~~~', '├── Button.vue', '~~~'].join('\n');
    const block = fencedBlock(text, text.indexOf('Button.vue'), DOC);
    expect(block).toContain('├── Button.vue');
  });

  it('does not treat a mixed-character run as a fence delimiter', () => {
    // A fence is a RUN of one character type (CommonMark): a line like
    // `~~~` (an inline code span opening a line — a leading run shorter
    // than three) matches neither half of a type-separated fence pattern
    // and must not flip the parity count. A real delimiter may carry an
    // info string (```bash) and still toggles — a different case.
    const text = ['`~~~ opens an inline span', '', '~~~', '├── Button.vue', '~~~'].join('\n');
    const block = fencedBlock(text, text.indexOf('Button.vue'), DOC);
    expect(block).toContain('├── Button.vue');
  });
});

describe('doc-claims section (#3420: non-heading marker throws the named error)', () => {
  // A marker without leading #s still MATCHES a prose line here: the old
  // code found the heading, then crashed on the level regex with an
  // opaque `Cannot read properties of null` TypeError carrying no gate or
  // document context.
  const text = ['intro prose', '', 'Summary', '', '## Real section', '', 'later'].join('\n');

  it('throws the named not-a-heading error for a marker without leading #s', () => {
    expect(() => section(text, 'Summary', DOC)).toThrow(
      /test-gate \[fixture\.md\]: the marker is not a heading: Summary/
    );
  });

  it('throws the named not-a-heading error for a heading-only marker with no section name', () => {
    // A bare `###` marker names no specific section: without the name
    // half of the #3420 guard it would silently anchor at the first
    // line of that level — the fixture carries one so the silent path
    // is reachable.
    const bare = ['###', '', 'content under the bare heading'].join('\n');
    expect(() => section(bare, '###', DOC)).toThrow(/test-gate \[fixture\.md\]: the marker is not a heading: ###/);
  });
});
