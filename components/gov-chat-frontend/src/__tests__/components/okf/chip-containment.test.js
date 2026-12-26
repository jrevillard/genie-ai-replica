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
  declarations
} = require('../../helpers/cssSource');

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
  frontmatter: path.join(OKF, 'FrontmatterPanel.vue'),
  curate: path.join(OKF, 'steps/Curate.vue'),
  shell: path.join(OKF, 'editor/RepoEditorShell.vue'),
  chatbot: path.join(__dirname, '../../../components/ChatBotComponent.vue'),
  pill: path.join(DS, 'Pill.vue')
};

/** One read per file: styleBlock/templateOf re-derive from the cache. */
const CACHE = {};
function sourceOf(key) {
  return (CACHE[key] ??= fs.readFileSync(SOURCES[key], 'utf8'));
}

function styleBlock(key) {
  return styleBlockOf(sourceOf(key));
}

function templateOf(key) {
  return templateOfSource(sourceOf(key));
}

/** Every <DsPill> element in a template: its open tag and its full markup.
 *  The open-tag scan respects quoted attribute values (a `>` inside an
 *  expression does not end the tag). */
function dsPillElements(template) {
  const out = [];
  const re = /<DsPill\b/g;
  let m;
  while ((m = re.exec(template)) !== null) {
    let i = m.index + m[0].length;
    let quote = null;
    for (; i < template.length; i++) {
      const c = template[i];
      if (quote) {
        if (c === quote) quote = null;
      } else if (c === '"' || c === "'") {
        quote = c;
      } else if (c === '>') {
        i += 1;
        break;
      }
    }
    const tag = template.slice(m.index, i);
    if (tag.trimEnd().endsWith('/>')) {
      out.push({ tag, html: tag });
      re.lastIndex = i;
      continue;
    }
    const close = /<\/DsPill\s*>/.exec(template.slice(i));
    const end = close ? i + close.index + close[0].length : i;
    out.push({ tag, html: template.slice(m.index, end) });
    re.lastIndex = end;
  }
  return out;
}

/** The rule's EFFECTIVE (last-wins) declaration of `prop` must equal `value`. */
function expectDecl(body, prop, value) {
  expect(body).not.toBeNull();
  const values = declarations(body, prop);
  expect(values.length).toBeGreaterThan(0);
  expect(values[values.length - 1]).toBe(value);
}

describe('DsPill owns the chip containment (#3196)', () => {
  const style = styleBlock('pill');

  /** Every declaration of `prop` on `selector` across all of DsPill's rules:
   *  a later duplicate or override is part of the list (CSS last-wins). */
  const effective = (selector, prop) =>
    allRules(style)
      .filter((r) => r.selector.split(',').some((sel) => sel.trim().split(':')[0].trim() === selector))
      .flatMap((r) => declarations(r.body, prop));

  it('.ds-pill caps the chip and can shrink in a flex row without clipping its own box', () => {
    expect(effective('.ds-pill', 'max-width')).toEqual(['100%']);
    expect(effective('.ds-pill', 'min-width')).toEqual(['0']);
    // the root must not clip: with overflow: hidden the focus ring of the
    // controls in the suffix slot is cut (the label clips its own text)
    expect(effective('.ds-pill', 'overflow')).toEqual([]);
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

  it('the retired utility classes are gone from the theme and every component', () => {
    // Every consumer relies on the built-in containment now: a surface still
    // hand-rolling the mechanism (or the theme still shipping it) means two
    // copies of the contract can drift again.
    const theme = fs.readFileSync(path.join(__dirname, '../../../theme-components.css'), 'utf8');
    expect(theme).not.toMatch(/\.ds-pill-contain\b/);
    expect(theme).not.toMatch(/\.ds-pill-truncate\b/);

    const files = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.vue')) files.push(full);
      }
    };
    walk(path.join(__dirname, '../../../components'));
    const leftovers = files.filter((f) => /ds-pill-(contain|truncate)\b/.test(fs.readFileSync(f, 'utf8')));
    expect(leftovers).toEqual([]);
  });
});

// name, row selector, template file — the chip's cap and the label's
// truncation are DsPill's own now, asserted once above.
// FILE_PILL_CENSUS is a file-level tripwire, not a per-surface assertion:
// every DsPill is capped, so a file that swaps its chips for bare elements
// drops its count. The per-surface contract is the row wrap below.
const FILE_PILL_CENSUS = {
  access: 3,
  autocorrect: 1,
  dedup: 2,
  pii: 4,
  headtest: 29,
  qi: 6,
  ragas: 15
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
  },
  {
    name: 'RAGAS chart head (the mixed-judges warning beside the chart title)',
    file: 'ragas',
    row: '.okf-ragas__chart-head'
  }
];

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
    // rule() returns the FIRST matching rule; a later duplicate on the same
    // selector (a media query, a second declaration) would win in the browser
    // while the first-match check above stayed green. Resolve every rule on
    // the row: the pinned declarations are each declared exactly once.
    const rowRules = allRules(style).filter((r) =>
      r.selector.split(',').some((sel) => sel.trim().split(':')[0].trim() === s.row)
    );
    expect(rowRules.filter((r) => declarations(r.body, 'display').length > 0).length).toBe(1);
    expect(rowRules.filter((r) => declarations(r.body, 'flex-wrap').length > 0).length).toBe(1);
    expect(rowRules.flatMap((r) => declarations(r.body, 'flex-wrap'))).toEqual(['wrap']);
  });

  it('the file renders its chips through DsPill, which owns the cap', () => {
    // file-level census (see FILE_PILL_CENSUS): a surface file that swaps its
    // chips for bare elements drops its count. Counted from the template only,
    // through the parsed <DsPill> open tags.
    expect(dsPillElements(template).length).toBe(FILE_PILL_CENSUS[s.file]);
  });
});

describe('testing lab meta-inline cluster: the pill cluster wraps instead of overflowing (#3176)', () => {
  const style = styleBlock('headtest');

  it('the cluster wraps (inline-flex kept — it rides a text line)', () => {
    const body = rule(style, '.okf-headtest__meta-inline');
    expectDecl(body, 'display', 'inline-flex');
    expectDecl(body, 'flex-wrap', 'wrap');
  });
});

describe('free-text truncating elements expose the full value on hover (#3176, #3196)', () => {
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

  it('free-text pill labels expose the full value on hover now that every pill truncates (#3196)', () => {
    // DsPill's `.ds-pill__label` ellipsizes every capped pill; these carry
    // free-form or long text (server errors, service/context names, translated
    // warnings), so the parsed <DsPill> element must carry a title for each.
    const expectTitled = (key, needle) => {
      const pills = dsPillElements(templateOf(key)).filter((p) => p.html.includes(needle));
      expect(pills.length).toBeGreaterThan(0);
      for (const pill of pills) expect(/\btitle=/.test(pill.html)).toBe(true);
    };
    expectTitled('headtest', 'row.error');
    expectTitled('headtest', 'row.failLabel');
    expectTitled('headtest', 'repo.lifecycle_state');
    expectTitled('headtest', 'probePanel.head.claim');
    expectTitled('ragas', 'runOutcomeLabel(e)');
    expectTitled('ragas', 'suiteBindingLabel');
    expectTitled('ragas', 'trendMixedJudges');
    expectTitled('frontmatter', 'labelsStale');
    expectTitled('curate', 'unsavedTags');
    expectTitled('shell', 'okf.shell.readonly');
    expectTitled('chatbot', 'item.service');
    expectTitled('qi', 'formatConfidence(doc.score)');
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
