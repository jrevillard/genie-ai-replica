'use strict';

/**
 * #3162/#3196 — the Studio dashboard card's META row carries the lifecycle chips
 * (redrain, drain failed, queue context) beside the stage caption; the
 * chips are nowrap (ds-pill) and each board lane is a fifth of the board,
 * so in a narrow lane a chip was pushed PAST the card's content box:
 * measured at a 1024px viewport, the chip overflowed the card by 32px while
 * 1280/1440 stayed clean, and the document itself never overflowed (the
 * lanes container scrolls horizontally).
 *
 * The fix has three parts, and this gate pins all three — plus the two
 * declarations the parts DEPEND on (the row stays a flex container, and the
 * name row keeps its single line), because a change to either brings the
 * defect back while the rest of the gate stays green:
 *
 *   1. the META row wraps (the chip drops to its own line) — and the NAME
 *      row, which shares the `.okf-dashboard__card-row` class, does NOT
 *      (it keeps its single truncating line, so a card's height does not
 *      change for the cards the defect never touched);
 *   2. the chip is capped to the card — since #3196 the cap is DsPill's own
 *      (`max-width: 100%; overflow: hidden` on `.ds-pill`), so this gate
 *      pins that the chip IS a DsPill and that no scoped rule overrides the
 *      capped properties;
 *   3. the chip's label truncates with an ellipsis instead of a mid-glyph
 *      clip — since #3196 that is DsPill's `.ds-pill__label`, and the
 *      #3162 scoped copy (`.okf-dashboard__redrain` cap +
 *      `.okf-dashboard__redrain-text`) is retired.
 *
 * jsdom has no layout engine (no box, no overflow), so the rendered guard
 * cannot live here — the source-text pattern is what the sibling
 * `dashboard-tips.test.js` uses. The CSS reader is the shared
 * `helpers/cssSource.js` (#3195). Every declaration is read from ITS OWN
 * rule (a modifier class never answers for its base, a grouped selector
 * list is matched by membership), and removing any of the pinned
 * declarations turns this gate red.
 */

const fs = require('fs');
const path = require('path');

const {
  styleBlock: styleBlockOf,
  templateOf: templateOfSource,
  rule,
  allRules: allRulesOf,
  declarations
} = require('../../helpers/cssSource');

const COMPONENT = path.join(__dirname, '../../../components/okf/StudioDashboard.vue');
const PILL = path.join(__dirname, '../../../components/ds/Pill.vue');

const source = fs.readFileSync(COMPONENT, 'utf8');
const style = styleBlockOf(source);
const template = templateOfSource(source);
const pillStyle = styleBlockOf(fs.readFileSync(PILL, 'utf8'));

function allRules() {
  return allRulesOf(style);
}

describe('Studio dashboard — a card chip cannot leave the card (#3162)', () => {
  it('the meta row wraps, so a chip drops to its own line', () => {
    const meta = rule(style, '.okf-dashboard__card-row--meta');
    expect(meta).not.toBeNull();
    expect(declarations(meta, 'flex-wrap')).toContain('wrap');
  });

  it('the NAME row does not wrap — its single truncating line is the card', () => {
    const row = rule(style, '.okf-dashboard__card-row');
    expect(row).not.toBeNull();
    expect(declarations(row, 'flex-wrap')).toEqual([]);
  });

  it('the card row stays a flex container — the wrap needs one', () => {
    const row = rule(style, '.okf-dashboard__card-row');
    expect(row).not.toBeNull();
    expect(declarations(row, 'display')).toContain('flex');
  });

  it('the chip is capped to the card by DsPill, so a long chip label cannot overflow it', () => {
    const pill = rule(pillStyle, '.ds-pill');
    expect(pill).not.toBeNull();
    expect(declarations(pill, 'max-width')).toContain('100%');
    expect(declarations(pill, 'overflow')).toContain('hidden');
  });

  it('no scoped rule overrides the chip cap or the row display', () => {
    // A later rule with a higher specificity (`.okf-dashboard__card-row--meta
    // .okf-dashboard__redrain { max-width: none }`) would unc-cap the chip
    // while the DsPill gate stayed green. The EFFECTIVE declarations are
    // resolved over every rule that targets the chip or the row: the pinned
    // properties are declared exactly once for the row and never for the chip.
    const targets = (token) =>
      allRules().filter((r) => r.selector.split(',').some((s) => new RegExp('\\' + token + '(?![\\w-])').test(s)));
    const chipRules = targets('.okf-dashboard__redrain');
    expect(chipRules.filter((r) => declarations(r.body, 'max-width').length > 0)).toEqual([]);
    expect(chipRules.filter((r) => declarations(r.body, 'overflow').length > 0)).toEqual([]);
    const rowRules = targets('.okf-dashboard__card-row');
    expect(rowRules.filter((r) => declarations(r.body, 'display').length > 0).length).toBe(1);
  });

  it('the chip-scoped wrap is the only flex-wrap on the meta row', () => {
    // A LATER rule with the same selector and `flex-wrap: nowrap` (later
    // source wins) would take the wrap away again while the gate stayed
    // green — the rule that wraps must be the only one that declares it.
    const metaRules = allRules().filter((r) =>
      r.selector.split(',').some((s) => /\.okf-dashboard__card-row--meta(?![\w-])/.test(s))
    );
    expect(metaRules.filter((r) => declarations(r.body, 'flex-wrap').length > 0).length).toBe(1);
  });

  it('the chip label truncates with an ellipsis instead of a mid-glyph clip', () => {
    const label = rule(pillStyle, '.ds-pill__label');
    expect(label).not.toBeNull();
    expect(declarations(label, 'overflow')).toContain('hidden');
    expect(declarations(label, 'text-overflow')).toContain('ellipsis');
    expect(declarations(label, 'white-space')).toContain('nowrap');
  });

  it('every chip is a DsPill carrying the marker class, with no consumer label wrapper', () => {
    // A chip that loses the marker class or stops being a DsPill loses the
    // built-in cap and the `:has()` anchor. The chips are matched as chips
    // (not as "elements that still carry the class") — a chip that dropped
    // the class would otherwise slip past this very check.
    const chips = [];
    const openTag = /<DsPill\b[^>]*>/g;
    let m;
    while ((m = openTag.exec(template)) !== null) {
      const tag = m[0];
      if (tag.endsWith('/>')) {
        chips.push(tag);
        continue;
      }
      const end = template.indexOf('</DsPill>', m.index);
      chips.push(template.slice(m.index, end < 0 ? m.index + tag.length : end));
    }
    expect(chips.length).toBe(3);
    for (const chip of chips) {
      expect(chip).toMatch(/class="okf-dashboard__redrain"/);
      // the label element is DsPill's own `.ds-pill__label` (#3196)
      expect(chip).not.toMatch(/okf-dashboard__redrain-text/);
    }
  });

  it('the wrap reaches only the rows that carry a chip', () => {
    // A chip-LESS row must keep its height: an unconditional wrap on the
    // meta row changed every card on the board.
    expect(style).toMatch(/\.okf-dashboard__card-row--meta:has\(\.okf-dashboard__redrain\)/);
  });

  it('no OTHER rule wraps a card row — a later duplicate would reinstate the defect', () => {
    // The gate reads the FIRST matching rule; a second rule that wraps the
    // card row (in a media query or anywhere else) would put the chip back
    // out of the card while this gate stayed green. The only flex-wrap on a
    // card-row selector is the chip-scoped one.
    const wraps = (r) =>
      ['flex-wrap', 'flex-flow'].some((prop) => declarations(r.body, prop).some((v) => /\bwrap\b/.test(v)));
    const wrappers = allRules().filter(
      (r) =>
        r.selector
          .split(',')
          .map((s) => s.trim().split(':')[0].trim())
          // the class may sit anywhere in the selector chain
          .some((s) => /\.okf-dashboard__card-row\b/.test(s)) && wraps(r)
    );
    expect(wrappers.length).toBe(1);
    expect(wrappers[0].selector).toMatch(/\.okf-dashboard__card-row--meta:has\(\.okf-dashboard__redrain\)/);
  });

  it('the meta row carries the modifier the wrap rule is bound to', () => {
    // Without the modifier on the row, the wrap never reaches the chip: the
    // chip is then crushed to a sliver and pokes past the card.
    expect(template).toMatch(/class="okf-dashboard__card-row okf-dashboard__card-row--meta"/);
  });
});
