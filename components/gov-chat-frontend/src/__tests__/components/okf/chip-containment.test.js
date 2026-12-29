'use strict';

/**
 * #3176/#3196 — nowrap chips (`DsPill`) sitting in flex rows WITHOUT
 * `flex-wrap` could be pushed past their container when the text beside
 * them was long (the class #3162 fixed for one surface, the Studio
 * dashboard card). Every surface below was verified against the source
 * before this gate pinned it; the fix splits the contract across two
 * altitudes:
 *
 *   - the chip's half is OWNED BY DsPill (#3196): `.ds-pill` caps the chip
 *     to its container (`max-width: 100%`) and the template wraps the slot in
 *     `.ds-pill__label` carrying the ellipsis; trailing controls ride the
 *     optional `.ds-pill__suffix` slot beside the label. Every DsPill is
 *     contained without the consumer opting in; the #3176 utility classes
 *     (`.ds-pill-contain` / `.ds-pill-truncate`) are retired and this gate
 *     asserts no surface still depends on them. The gate pins DsPill's
 *     declarations ONCE, and pins per surface that the row carries its wrap
 *     and that its chips are rendered through DsPill — the wrap is local
 *     layout and cannot be shared.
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
 * `dashboard-card-wrap.test.js` uses. The CSS reader is the shared
 * `helpers/cssSource.js` (#3195). Every declaration is read from ITS OWN
 * rule (a grouped selector list is matched by membership), and removing any
 * of the pinned declarations — or swapping a chip for a bare element —
 * turns this gate red.
 */

const fs = require('fs');
const path = require('path');

const {
  styleBlock: styleBlockOf,
  templateOf: templateOfSource,
  rule,
  allRules,
  selectorTargets,
  isSimpleSelector,
  declarations,
  declares,
  elementsOf,
  elementsWithClass
} = require('../../helpers/cssSource');
const { sourceFiles } = require('../../helpers/sourceFiles');

const OKF = path.join(__dirname, '../../../components/okf');
const ADMIN = path.join(__dirname, '../../../components/admin');
const DS = path.join(__dirname, '../../../components/ds');

const SOURCES = {
  access: path.join(OKF, 'editor/AccessPanel.vue'),
  autocorrect: path.join(OKF, 'editor/AutocorrectPanel.vue'),
  dedup: path.join(OKF, 'editor/DedupPanel.vue'),
  pii: path.join(OKF, 'editor/PiiOccurrences.vue'),
  headtest: path.join(OKF, 'editor/TestingLabDialog.vue'),
  qi: path.join(ADMIN, 'QueryInspector/QueryInspectorDetail.vue'),
  concepts: path.join(OKF, 'editor/ConceptList.vue'),
  ragas: path.join(OKF, 'editor/RagasPanel.vue'),
  pill: path.join(DS, 'Pill.vue')
};

/** One read per file: styleBlock/templateOf re-derive from the cache. */
const CACHE = {};
const STYLE_CACHE = {};
const TEMPLATE_CACHE = {};
function sourceOf(key) {
  return (CACHE[key] ??= fs.readFileSync(SOURCES[key], 'utf8'));
}

function styleBlock(key) {
  return (STYLE_CACHE[key] ??= styleBlockOf(sourceOf(key)));
}

function templateOf(key) {
  return (TEMPLATE_CACHE[key] ??= templateOfSource(sourceOf(key)));
}

/** The rule's EFFECTIVE declaration of `prop` must equal `value`. */
function expectDecl(body, prop, value) {
  expect(body).not.toBeNull();
  expect(declares(body, prop, value)).toBe(true);
}

/** The class token of a surface row's SELECTOR: every row selector below is
 *  `.` + one class name, and the class matcher takes a class NAME (#3273).
 *  A row that carried a compound selector (`.a .b`), a selector list
 *  (`.a, .b`) or a qualifier (`.a.b`, `.a:hover`, `.a[hidden]`) would hand
 *  the matcher a string that is not a class name — the guard then threw a
 *  TypeError naming a CLASS name while the caller passed a SELECTOR, which
 *  sends the reader after the wrong thing. The failure names the selector. */
function classTokenOf(selector) {
  const text = typeof selector === 'string' ? selector.trim() : '';
  const token = text.startsWith('.') ? text.slice(1) : '';
  if (!token || !isSimpleSelector(text) || /[.:[]/.test(token)) {
    throw new Error(`row selector must be "." + one class name, got ${JSON.stringify(selector)}`);
  }
  return token;
}

describe('DsPill owns the chip containment (#3196)', () => {
  const style = styleBlock('pill');
  const pillRules = allRules(style);

  /** Every declaration of `prop` on `selector` across all of DsPill's rules:
   *  a later duplicate or override is part of the list (CSS last-wins). */
  const effective = (selector, prop) =>
    pillRules.filter((r) => selectorTargets(r.selector, selector)).flatMap((r) => declarations(r.body, prop));

  it('.ds-pill caps the chip and can shrink in a flex row without clipping its own box', () => {
    expect(effective('.ds-pill', 'max-width')).toEqual(['100%']);
    expect(effective('.ds-pill', 'min-width')).toEqual(['0']);
    // the root must not clip: with overflow: hidden the focus ring of the
    // controls in the suffix slot is cut (the label clips its own text)
    expect(effective('.ds-pill', 'overflow')).toEqual([]);
    expect(effective('.ds-pill', 'overflow-x')).toEqual([]);
    expect(effective('.ds-pill', 'overflow-y')).toEqual([]);
  });

  it('.ds-pill__label truncates the label with an ellipsis, on one line', () => {
    expect(effective('.ds-pill__label', 'min-width')).toEqual(['0']);
    expect(effective('.ds-pill__label', 'overflow')).toEqual(['hidden']);
    expect(effective('.ds-pill__label', 'text-overflow')).toEqual(['ellipsis']);
    expect(effective('.ds-pill__label', 'white-space')).toEqual(['nowrap']);
  });

  it('.ds-pill__suffix stays unshrunk beside the ellipsizing label', () => {
    expect(effective('.ds-pill__suffix', 'display')).toEqual(['inline-flex']);
    expect(effective('.ds-pill__suffix', 'gap')).toEqual(['var(--space-xs)']);
    expect(effective('.ds-pill__suffix', 'flex-shrink')).toEqual(['0']);
  });

  it('the retired utility classes are gone from every source file under src', () => {
    // Every consumer relies on the built-in containment now: a surface still
    // hand-rolling the mechanism (or a stylesheet still shipping it) means two
    // copies of the contract can drift again — in a view, a second global
    // stylesheet or a template string, not only in a component. The scan
    // covers `src/`; the runtime theme under `public/config` is not source.
    const files = sourceFiles(path.join(__dirname, '../../..'), ['.vue', '.css', '.js'], ['__tests__']);
    // positive control: a narrowed extension list or a moved root must fail
    // here, not leave the gate green over an empty scan
    expect(files).toContain(path.join(__dirname, '../../../theme-components.css'));
    expect(files).toContain(path.join(DS, 'Pill.vue'));
    const leftovers = files.filter((f) => /ds-pill-(contain|truncate)\b/.test(fs.readFileSync(f, 'utf8')));
    expect(leftovers).toEqual([]);
  });
});

// name, row selector, template file — the chip's cap and the label's
// truncation are DsPill's own now, asserted once above. `chipRows` is the
// number of rows of that class that carry a chip, when the class is shared
// (default 1).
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
    row: '.okf-headtest__probe-leg',
    chipRows: 2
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
  },
  {
    name: 'RAGAS chart head (the mixed-judges warning beside the chart title)',
    file: 'ragas',
    row: '.okf-ragas__chart-head'
  }
];

describe('the surface row selectors are class names, not selectors (#3273)', () => {
  it('a row selector that is not "." + one class name is refused, naming the selector', () => {
    // the class matcher takes a class NAME, so a row selector that is not
    // one is a mistake in this file — the failure says which selector
    for (const bad of ['.a .b', '.a, .b', '.a.b', '.a:hover', '.a[hidden]', 'a']) {
      expect(() => classTokenOf(bad)).toThrow(/row selector/);
      expect(() => classTokenOf(bad)).toThrow(bad);
    }
    // an empty selector names nothing either
    expect(() => classTokenOf('')).toThrow(/row selector/);
    expect(classTokenOf('.okf-access__head')).toBe('okf-access__head');
  });
});

describe.each(CHIP_SURFACES)('%s: a nowrap chip cannot leave its row (#3176)', (s) => {
  const style = styleBlock(s.file);
  const template = templateOf(s.file);

  it('the row wraps, so the chip drops to its own line', () => {
    // the wrap is inert without the flex context — pin both
    expectDecl(rule(style, s.row), 'display', 'flex');
    // exact value: 'wrap-reverse' cannot satisfy the wrap contract
    expectDecl(rule(style, s.row), 'flex-wrap', 'wrap');
  });

  it('the row wrap is declared by exactly one rule and no other rule overrides it', () => {
    // rule() answers from top-level rules and never from an at-rule frame; a
    // later duplicate on the same selector (a media query, a second
    // declaration, a descendant override) could still take over in the
    // browser while the check above stayed green. Resolve every rule
    // targeting the row: the pinned declarations are each declared exactly
    // once and no shorthand overrides them.
    const rowRules = allRules(style).filter((r) => selectorTargets(r.selector, s.row));
    expect(rowRules.filter((r) => declarations(r.body, 'display').length > 0).length).toBe(1);
    expect(rowRules.filter((r) => declarations(r.body, 'flex-wrap').length > 0).length).toBe(1);
    expect(rowRules.filter((r) => declarations(r.body, 'flex-flow').length > 0)).toEqual([]);
    expect(rowRules.flatMap((r) => declarations(r.body, 'flex-wrap'))).toEqual(['wrap']);
  });

  it('the row renders its chip through DsPill, which owns the cap', () => {
    // scoped to the row's own markup: a chip swapped for a bare element
    // fails here, while a pill added elsewhere in the file does not. A
    // surface whose class is shared by a row that never carried a chip (the
    // second RAGAS chart head) pins the rows that do.
    const rows = elementsWithClass(template, classTokenOf(s.row));
    const withChip = rows.filter((row) => elementsOf(row.html, 'DsPill').length > 0);
    expect(withChip.length).toBeGreaterThanOrEqual(s.chipRows ?? 1);
  });
});

describe('testing lab chip clusters: the pills wrap, and a pill wider than its row caps inside it (#3176, #3219)', () => {
  const style = styleBlock('headtest');
  const template = templateOf('headtest');

  it('the meta cluster wraps (inline-flex kept — it rides a text line)', () => {
    const body = rule(style, '.okf-headtest__meta-inline');
    expectDecl(body, 'display', 'inline-flex');
    expectDecl(body, 'flex-wrap', 'wrap');
  });

  // A flex item sized from its content has an automatic minimum equal to its
  // widest nowrap pill: without min-width: 0 a pill wider than its row keeps
  // the cluster that wide and DsPill's cap has no room. The automatic minimum
  // exists only on a flex item, so the row that makes each cluster one is
  // pinned with it — in the stylesheet (display: flex) and in the markup (the
  // row holds the cluster).
  it.each([
    ['.okf-headtest__meta-inline', '.okf-headtest__repo-line'],
    ['.okf-headtest__probe-leg', '.okf-headtest__probe-legs']
  ])('%s may shrink below its widest pill in the flex row %s', (cluster, row) => {
    const rows = elementsWithClass(template, classTokenOf(row));
    expect(
      rows.filter((r) => elementsWithClass(r.html, classTokenOf(cluster)).length > 0).length
    ).toBeGreaterThanOrEqual(1);
    const clusters = allRules(style).filter((r) => selectorTargets(r.selector, cluster));
    expect(clusters.flatMap((r) => declarations(r.body, 'min-width'))).toEqual(['0']);
    expect(
      allRules(style)
        .filter((r) => selectorTargets(r.selector, row))
        .flatMap((r) => declarations(r.body, 'display'))
    ).toEqual(['flex']);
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
    expectDecl(body, 'min-width', '0');
    expectDecl(body, 'overflow', 'hidden');
    expectDecl(body, 'text-overflow', 'ellipsis');
    expectDecl(body, 'white-space', 'nowrap');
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
    expectDecl(body, 'min-width', '0');
    expectDecl(body, 'overflow', 'hidden');
    expectDecl(body, 'text-overflow', 'ellipsis');
    expectDecl(body, 'white-space', 'nowrap');
    expect(template).toContain('class="okf-ac__concept-id"');
  });
});

describe('concept list row title: the title truncates instead of the badges (#3176)', () => {
  const style = styleBlock('concepts');
  const template = templateOf('concepts');

  it('the title text is its own truncating flex item (min-width: 0)', () => {
    const body = rule(style, '.okf-cl__row-title-text');
    expectDecl(body, 'min-width', '0');
    expectDecl(body, 'overflow', 'hidden');
    expectDecl(body, 'text-overflow', 'ellipsis');
    // the truncation depends on it — not inherited-by-luck from the row
    expectDecl(body, 'white-space', 'nowrap');
    // and the row the text truncates inside stays single-line
    expectDecl(rule(style, '.okf-cl__row-title'), 'white-space', 'nowrap');
  });

  it('the badges and the origin tag are pinned unshrunk, so the clipping cannot hide them', () => {
    const body = rule(style, '.okf-cl__row-title .ds-pill');
    expect(body).not.toBeNull();
    expectDecl(body, 'flex-shrink', '0');
    // the same grouped rule answers for the origin tag
    expect(rule(style, '.okf-cl__row-title .okf-cl__origin')).toBe(body);
  });

  it('both row templates (root and child) wrap the title in the text element', () => {
    const hits = template.match(/class="okf-cl__row-title-text"/g) || [];
    expect(hits.length).toBe(2);
  });
});
