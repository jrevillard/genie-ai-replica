'use strict';

/**
 * #3176 — nowrap chips (`ds-pill`) sitting in flex rows WITHOUT
 * `flex-wrap` could be pushed past their container when the text beside
 * them was long (the class #3162 fixed for one surface, the Studio
 * dashboard card). Every surface below was verified against the source
 * before this gate pinned it; the fix splits the contract across two
 * altitudes:
 *
 *   - the chip's half is SHARED — `.ds-pill-contain` (the cap) and
 *     `.ds-pill-truncate` (the label's ellipsis) live once in
 *     `theme-components.css`, because the pattern exceeded the design
 *     system's own 3-component extraction threshold (nine copies of the
 *     #3162 shape by the time this gate was written). The gate pins the
 *     shared rules' declarations ONCE, and pins per surface that the row
 *     carries its wrap and the template applies the classes — the wrap is
 *     local layout and cannot be shared.
 *   - the concept list's row title is the adjacent symptom of the same
 *     mechanism, reversed: the title row already clips (overflow: hidden
 *     on a flex container), and the clipping hid the index/PII badges
 *     that follow the text. There the title TEXT is its own truncating
 *     flex item (min-width: 0) and the badges are pinned unshrunk, so a
 *     long title truncates and the badges stay visible — a per-surface
 *     mechanism with one instance, nothing to share.
 *
 * jsdom has no layout engine (no box, no overflow), so the rendered guard
 * cannot live here — the source-text pattern is what the sibling
 * `dashboard-card-wrap.test.js` uses. Every declaration is read from ITS
 * OWN rule (a grouped selector list is matched by membership), and
 * removing any of the pinned declarations — or dropping a class from a
 * template — turns this gate red.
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
  concepts: path.join(OKF, 'editor/ConceptList.vue'),
  theme: path.join(__dirname, '../../../theme-components.css')
};

/** One read per file: styleBlock/templateOf re-derive from the cache. */
const CACHE = {};
function sourceOf(key) {
  return (CACHE[key] ??= fs.readFileSync(SOURCES[key], 'utf8'));
}

/** The component's style block, comments stripped (a comment may hold a
 *  brace, which would cut a rule's body short). */
function styleBlock(key) {
  return (
    ((sourceOf(key).match(/<style[^>]*>([\s\S]*?)<\/style>/) || ['', ''])[1] || '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      // collapse the whitespace that follows a '}' so the rule that comes
      // next is still reachable by the lookbehind in rule()
      .replace(/}\s+/g, '}')
  );
}

function templateOf(key) {
  const source = sourceOf(key);
  return source.slice(0, source.indexOf('<style'));
}

/** The declarations of the rule whose selector list CONTAINS `selector` —
 *  a grouped selector list (`.a, .b {`) answers for both. */
const RULE_RE = /(?<=^|\})\s*([^{};]*?)\s*\{([^{}]*)\}/g;
function rule(style, selector) {
  const re = new RegExp(RULE_RE.source, 'g');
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

// name, row selector, template file — the chip's cap and the label's
// truncation are the shared theme classes, asserted once below.
// FILE_CONTAINMENT pins the EXACT per-file occurrence counts: a surface
// that drops its class must fail even when a sibling surface in the same
// file still carries one.
const FILE_CONTAINMENT = {
  access: { contain: 2, truncate: 2 },
  autocorrect: { contain: 1, truncate: 1 },
  dedup: { contain: 2, truncate: 2 },
  pii: { contain: 1, truncate: 0 },
  headtest: { contain: 12, truncate: 12 },
  qi: { contain: 2, truncate: 2 }
};

const CHIP_SURFACES = [
  {
    name: 'access panel head ("Open for all users" beside the title)',
    file: 'access',
    row: '.okf-access__head'
  },
  {
    name: 'access picker row ("has access" beside the pinned username)',
    file: 'access',
    row: '.okf-access__picker-row'
  },
  {
    name: 'autocorrect group head (blank badge beside the concept id)',
    file: 'autocorrect',
    row: '.okf-ac__group-head'
  },
  {
    name: 'dedup group head ("Exact duplicate" beside the member count)',
    file: 'dedup',
    row: '.okf-dedup__group-head'
  },
  {
    name: 'dedup member row (the Keeper chip beside the member title)',
    file: 'dedup',
    row: '.okf-dedup__member'
  },
  {
    name: 'pii resolved head (the resolved count beside the title)',
    file: 'pii',
    row: '.okf-pii__resolved-head'
  },
  {
    name: 'testing lab probe legs (claim/score chips beside the leg label)',
    file: 'headtest',
    row: '.okf-headtest__probe-leg'
  },
  {
    name: 'query inspector abstention row (the chip beside the reason)',
    file: 'qi',
    row: '.qi-detail__abstention'
  },
  {
    name: 'query inspector doc header (the document name beside the Score chip)',
    file: 'qi',
    row: '.qi-detail__doc-header'
  }
];

describe('the shared chip-containment classes (#3176, theme-components.css)', () => {
  const style = sourceOf('theme').replace(/\/\*[\s\S]*?\*\//g, '');

  it('.ds-pill-contain caps the chip (max-width + the min-size zeroing overflow)', () => {
    const body = rule(style, '.ds-pill-contain');
    expectDecl(body, 'max-width: 100%');
    expectDecl(body, 'overflow: hidden');
  });

  it('.ds-pill-truncate truncates the label with an ellipsis, on one line', () => {
    const body = rule(style, '.ds-pill-truncate');
    expectDecl(body, 'overflow: hidden');
    expectDecl(body, 'text-overflow: ellipsis');
    expectDecl(body, 'white-space: nowrap');
  });
});

describe.each(CHIP_SURFACES)('%s: a nowrap chip cannot leave its row (#3176)', (s) => {
  const style = styleBlock(s.file);
  const template = templateOf(s.file);

  it('the row wraps, so the chip drops to its own line', () => {
    // the wrap is inert without the flex context — pin both
    expectDecl(rule(style, s.row), 'display: flex');
    // anchored on the ';' so 'wrap-reverse' cannot satisfy the wrap
    // contract by substring
    expectDecl(rule(style, s.row), 'flex-wrap: wrap;');
  });

  it('the template carries the exact containment census of its file', () => {
    // every capped chip must keep its class even when a sibling surface in
    // the same file still carries one — the counts are exact, not "> 0".
    // A cap without a label span truncates nothing (mid-glyph clip); the
    // census's contain/truncate pair per file is the span-per-pill ratio.
    const want = FILE_CONTAINMENT[s.file];
    expect((template.match(/class="[^"]*ds-pill-contain/g) || []).length).toBe(want.contain);
    expect((template.match(/class="[^"]*ds-pill-truncate/g) || []).length).toBe(want.truncate);
  });
});

describe('testing lab meta-inline cluster: the pill cluster wraps instead of overflowing (#3176)', () => {
  const style = styleBlock('headtest');

  it('the cluster wraps (inline-flex kept — it rides a text line)', () => {
    const body = rule(style, '.okf-headtest__meta-inline');
    expectDecl(body, 'display: inline-flex');
    expectDecl(body, 'flex-wrap: wrap;');
  });
});

describe('free-text truncating elements expose the full value on hover (#3176)', () => {
  it('each unbreakable-token truncation pairs its ellipsis with a title', () => {
    // the codebase convention: .okf-cl__origin and the PII pills pair the
    // ellipsis with :title — the elements this fix made truncate follow it
    expect(templateOf('autocorrect')).toContain('<code class="okf-ac__concept-id" :title="group.concept_id">');
    expect((templateOf('dedup').match(/class="okf-dedup__member-title" :title=/g) || []).length).toBe(2);
    expect((templateOf('concepts').match(/class="okf-cl__row-title-text" :title=/g) || []).length).toBe(2);
    expect(templateOf('qi')).toContain('class="qi-detail__doc-name" :title=');
    // the claim chip renders claim · score — the title must carry both,
    // or a truncated score has no hover recovery
    expect(templateOf('headtest')).toMatch(/:title="`\$\{probePanel\.head\.claim/);
  });
});

describe('dedup member row: the member title truncates instead of pushing its row (#3176)', () => {
  const style = styleBlock('dedup');

  it('the title carries its own truncating class (min-width: 0)', () => {
    const body = rule(style, '.okf-dedup__member-title');
    expectDecl(body, 'min-width: 0');
    expectDecl(body, 'overflow: hidden');
    expectDecl(body, 'text-overflow: ellipsis');
    expectDecl(body, 'white-space: nowrap');
    // its own class, not an element selector: the rule must not reach the
    // Keeper pill's root (a child component's root inherits this scope id)
    expect(templateOf('dedup').match(/class="okf-dedup__member-title"/g) || []).toHaveLength(2);
  });
});

describe('autocorrect group head: the concept id truncates instead of pushing its row (#3194)', () => {
  const style = styleBlock('autocorrect');
  const template = templateOf('autocorrect');

  it('the id is its own truncating flex item (an unbreakable token, min-width: 0)', () => {
    const body = rule(style, '.okf-ac__concept-id');
    expectDecl(body, 'min-width: 0');
    expectDecl(body, 'overflow: hidden');
    expectDecl(body, 'text-overflow: ellipsis');
    expectDecl(body, 'white-space: nowrap');
    expect(template).toContain('class="okf-ac__concept-id"');
  });
});

describe('concept list row title: the title truncates instead of the badges (#3176)', () => {
  const style = styleBlock('concepts');
  const template = templateOf('concepts');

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
