'use strict';

/**
 * #3176 — nowrap chips (`ds-pill`) sitting in flex rows WITHOUT
 * `flex-wrap` could be pushed past their container when the text beside
 * them was long (the class #3162 fixed for one surface, the Studio
 * dashboard card). Every surface below was verified against the source
 * before this gate pinned it; the fix follows the #3162 shape:
 *
 *   1. the row wraps, so the chip drops to its own line instead of being
 *      pushed out;
 *   2. the chip is capped to its container — `max-width: 100%` plus
 *      `overflow: hidden` (the overflow is the load-bearing half: it
 *      zeroes the chip's automatic minimum size, so the nowrap label can
 *      shrink and the chip can fit a container narrower than its label —
 *      the rail resizes down to 170px and locale strings can exceed that);
 *   3. the chip's label truncates with an ellipsis instead of a mid-glyph
 *      clip, which needs the label in its own element.
 *
 * The concept list's row title is the adjacent symptom of the same
 * mechanism, reversed: the title row already clips (overflow: hidden on a
 * flex container), and the clipping hides the index/PII badges that follow
 * the text. There the title TEXT becomes its own truncating flex item
 * (min-width: 0) and the badges are pinned unshrunk, so a long title
 * truncates and the badges stay visible.
 *
 * jsdom has no layout engine (no box, no overflow), so the rendered guard
 * cannot live here — the source-text pattern is what the sibling
 * `dashboard-card-wrap.test.js` uses. Every declaration is read from ITS
 * OWN rule (a grouped selector list is matched by membership), and
 * removing any of the pinned declarations turns this gate red.
 */

const fs = require('fs');
const path = require('path');

const OKF = path.join(__dirname, '../../../components/okf');
const ADMIN = path.join(__dirname, '../../../components/admin');

const SOURCES = {
  access: path.join(OKF, 'editor/AccessPanel.vue'),
  autocorrect: path.join(OKF, 'editor/AutocorrectPanel.vue'),
  dedup: path.join(OKF, 'editor/DedupPanel.vue'),
  pii: path.join(OKF, 'editor/PiiOccurrences.vue'),
  headtest: path.join(OKF, 'editor/TestingLabDialog.vue'),
  qi: path.join(ADMIN, 'QueryInspector/QueryInspectorDetail.vue'),
  concepts: path.join(OKF, 'editor/ConceptList.vue')
};

/** The component's style block, comments stripped (a comment may hold a
 *  brace, which would cut a rule's body short). */
function styleBlock(file) {
  const source = fs.readFileSync(file, 'utf8');
  return (
    ((source.match(/<style[^>]*>([\s\S]*?)<\/style>/) || ['', ''])[1] || '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      // collapse the whitespace that follows a '}' so the rule that comes
      // next is still reachable by the lookbehind in rule()
      .replace(/}\s+/g, '}')
  );
}

function templateOf(file) {
  const source = fs.readFileSync(file, 'utf8');
  return source.slice(0, source.indexOf('<style'));
}

/** The declarations of the rule whose selector list CONTAINS `selector` —
 *  a grouped selector list (`.a, .b {`) answers for both. */
function rule(style, selector) {
  const re = /(?<=^|\})\s*([^{};]*?)\s*\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(style)) !== null) {
    const selectors = m[1]
      .split(',')
      .map((s) => s.trim())
      // a pseudo-class suffix is not part of the selector's identity:
      // `.a:has(.b)` answers for `.a`
      .map((s) => s.split(':')[0].trim());
    if (selectors.includes(selector)) return m[2];
  }
  return null;
}

function expectDecl(body, decl) {
  expect(body).not.toBeNull();
  expect(body).toContain(decl);
}

// name, row selector, chip selector, label-text selector (null = the chip's
// label is a bounded number and cannot overflow)
const CHIP_SURFACES = [
  {
    name: 'access panel head ("Open for all users" beside the title)',
    file: 'access',
    row: '.okf-access__head',
    chip: '.okf-access__pill',
    label: '.okf-access__pill-text'
  },
  {
    name: 'access picker row ("has access" beside the pinned username)',
    file: 'access',
    row: '.okf-access__picker-row',
    chip: '.okf-access__picker-pill',
    label: '.okf-access__picker-pill-text'
  },
  {
    name: 'autocorrect group head (blank badge beside the concept id)',
    file: 'autocorrect',
    row: '.okf-ac__group-head',
    chip: '.okf-ac__pill',
    label: '.okf-ac__pill-text'
  },
  {
    name: 'dedup group head ("Exact duplicate" beside the member count)',
    file: 'dedup',
    row: '.okf-dedup__group-head',
    chip: '.okf-dedup__pill',
    label: '.okf-dedup__pill-text'
  },
  {
    name: 'dedup member row (the Keeper chip beside the member title)',
    file: 'dedup',
    row: '.okf-dedup__member',
    chip: '.okf-dedup__keeper-pill',
    label: '.okf-dedup__keeper-pill-text'
  },
  {
    name: 'pii resolved head (the resolved count beside the title)',
    file: 'pii',
    row: '.okf-pii__resolved-head',
    chip: '.okf-pii__count-pill',
    label: null
  },
  {
    name: 'testing lab probe legs (claim/score chips beside the leg label)',
    file: 'headtest',
    row: '.okf-headtest__probe-leg',
    chip: '.okf-headtest__probe-pill',
    label: '.okf-headtest__probe-pill-text'
  },
  {
    name: 'query inspector abstention row (the chip beside the reason)',
    file: 'qi',
    row: '.qi-detail__abstention',
    chip: '.qi-detail__abstention-pill',
    label: '.qi-detail__abstention-pill-text'
  }
];

describe.each(CHIP_SURFACES)('%s: a nowrap chip cannot leave its row (#3176)', (s) => {
  const style = styleBlock(SOURCES[s.file]);
  const template = templateOf(SOURCES[s.file]);

  it('the row wraps, so the chip drops to its own line', () => {
    expectDecl(rule(style, s.row), 'flex-wrap: wrap');
  });

  it('the chip is capped to the row (max-width + the min-size zeroing overflow)', () => {
    expectDecl(rule(style, s.chip), 'max-width: 100%');
    expectDecl(rule(style, s.chip), 'overflow: hidden');
  });

  it('the label truncates with an ellipsis, in its own element', () => {
    if (s.label === null) return; // bounded number — nothing to truncate
    expectDecl(rule(style, s.label), 'overflow: hidden');
    expectDecl(rule(style, s.label), 'text-overflow: ellipsis');
    expectDecl(rule(style, s.label), 'white-space: nowrap');
    // the label element rides INSIDE the capped chip, in the template
    expect(template).toContain(`class="${s.chip.slice(1)}"`);
    expect(template).toContain(`<span class="${s.label.slice(1)}">`);
  });
});

describe('testing lab probe legs: EVERY capped pill carries a truncating label (#3176)', () => {
  const template = templateOf(SOURCES.headtest);

  it('the label spans are one per capped pill — a capped pill without one clips mid-glyph', () => {
    const pills = (template.match(/class="okf-headtest__probe-pill"/g) || []).length;
    const labels = (template.match(/class="okf-headtest__probe-pill-text"/g) || []).length;
    expect(pills).toBeGreaterThan(0);
    expect(labels).toBe(pills);
  });
});

describe('dedup member row: the member title truncates instead of pushing its row (#3176)', () => {
  const style = styleBlock(SOURCES.dedup);

  it('the title (keeper strong / plain span) is its own truncating flex item', () => {
    const body = rule(style, '.okf-dedup__member strong');
    expect(body).not.toBeNull();
    // the same grouped rule answers for the plain (non-keeper) title span
    // (it also matches the Keeper pill's root through the child component's
    // inherited scope id — the component comment names that overlap)
    expect(rule(style, '.okf-dedup__member > span')).toBe(body);
    expectDecl(body, 'min-width: 0');
    expectDecl(body, 'overflow: hidden');
    expectDecl(body, 'text-overflow: ellipsis');
    expectDecl(body, 'white-space: nowrap');
  });
});

describe('concept list row title: the title truncates instead of the badges (#3176)', () => {
  const style = styleBlock(SOURCES.concepts);
  const template = templateOf(SOURCES.concepts);

  it('the title text is its own truncating flex item (min-width: 0)', () => {
    const body = rule(style, '.okf-cl__row-title-text');
    expectDecl(body, 'min-width: 0');
    expectDecl(body, 'overflow: hidden');
    expectDecl(body, 'text-overflow: ellipsis');
    // the truncation depends on it — not inherited-by-luck from the row
    expectDecl(body, 'white-space: nowrap');
    // and the row the text truncates inside stays single-line
    expectDecl(rule(style, '.okf-cl__row-title'), 'white-space: nowrap');
  });

  it('the badges and the origin tag are pinned unshrunk, so the clipping cannot hide them', () => {
    const body = rule(style, '.okf-cl__row-title .ds-pill');
    expect(body).not.toBeNull();
    expect(body).toContain('flex-shrink: 0');
    // the same grouped rule answers for the origin tag
    expect(rule(style, '.okf-cl__row-title .okf-cl__origin')).toBe(body);
  });

  it('both row templates (root and child) wrap the title in the text element', () => {
    const hits = template.match(/class="okf-cl__row-title-text"/g) || [];
    expect(hits.length).toBe(2);
  });
});
