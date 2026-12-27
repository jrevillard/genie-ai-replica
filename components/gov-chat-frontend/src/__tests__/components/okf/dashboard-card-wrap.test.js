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
 * The fix has three parts:
 *
 *   1. the META row wraps (the chip drops to its own line) — and the NAME
 *      row, which shares the `.okf-dashboard__card-row` class, does NOT
 *      (it keeps its single truncating line, so a card's height does not
 *      change for the cards the defect never touched);
 *   2. the chip is capped to the card — since #3196 the cap is DsPill's own
 *      (`max-width: 100%; min-width: 0` on `.ds-pill`), pinned in
 *      chip-containment.test.js; this gate pins that every chip of the
 *      template is a DsPill and that no scoped dashboard rule overrides it.
 *      That the chips RENDER as DsPill (the component registers it) is
 *      pinned in lifecycle-ui.test.js, which mounts the dashboard;
 *   3. the chip's label truncates with an ellipsis instead of a mid-glyph
 *      clip — since #3196 that is DsPill's `.ds-pill__label` (pinned in
 *      chip-containment.test.js), and the #3162 scoped copy
 *      (`.okf-dashboard__redrain` cap + `.okf-dashboard__redrain-text`) is
 *      retired; this gate pins that no scoped dashboard rule overrides the
 *      label's truncation.
 *
 * It also pins the two declarations the parts DEPEND on (the row stays a
 * flex container, and the name row keeps its single line), because a change
 * to either brings the defect back while the rest of the gate stays green.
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
  selectorTargets,
  declarations,
  declares,
  elementsOf
} = require('../../helpers/cssSource');

const COMPONENT = path.join(__dirname, '../../../components/okf/StudioDashboard.vue');

const source = fs.readFileSync(COMPONENT, 'utf8');
const style = styleBlockOf(source);
const template = templateOfSource(source);
const RULES = allRulesOf(style);

/** The rules whose subject reaches any of the `tokens`: a selector, or a
 *  RegExp for a family of spellings. */
const rulesOn = (...tokens) => RULES.filter((r) => tokens.some((token) => selectorTargets(r.selector, token)));

/** The rules that declare `all` or any of the properties: `all` is the
 *  shorthand of every property, so `all: unset` takes them all away. */
const declaring = (rules, ...props) =>
  rules.filter((r) => ['all', ...props].some((prop) => declarations(r.body, prop).length > 0));

/** The tag of the chip and of its label, and the universal selector: DsPill
 *  renders both as `<span>` (lifecycle-ui.test.js pins it). The left boundary
 *  keeps a class that ends in `span` from reading as the tag. */
const TAG = /(?<![\w-])(?:span|\*)(?![\w-])/;

/** The rules whose subject is a card row: the base class or the `--meta`
 *  modifier. */
const CARD_ROWS = rulesOn('.okf-dashboard__card-row', '.okf-dashboard__card-row--meta');

describe('Studio dashboard — a card chip cannot leave the card (#3162)', () => {
  it('the meta row wraps, so a chip drops to its own line', () => {
    const meta = rule(style, '.okf-dashboard__card-row--meta');
    expect(meta).not.toBeNull();
    expect(declares(meta, 'flex-wrap', 'wrap')).toBe(true);
  });

  it('the card row stays a flex container — the wrap needs one', () => {
    const row = rule(style, '.okf-dashboard__card-row');
    expect(row).not.toBeNull();
    expect(declares(row, 'display', 'flex')).toBe(true);
  });

  it('no scoped rule overrides the chip, its label or a card row', () => {
    // A later rule with a higher specificity
    // (`.okf-dashboard__card-row--meta .okf-dashboard__redrain { max-width:
    // none; min-width: auto }`) would un-cap the chip while the DsPill gate
    // stayed green. The declarations are resolved over every rule whose
    // subject reaches the element through a name the shared reader reads:
    // the chip through its tag `span` or `*`, its marker class, DsPill's two
    // classes or its `data-state`; its label through its tag or its class; a
    // card row through the base class or its `--meta` modifier; and any of
    // them through a subject that is only pseudo-classes (`> :last-child`),
    // which may be any element. A tag cannot tell one span from another: a
    // rule on another span that declares a pinned property is flagged too,
    // and a row is not read through its tag, because its children are spans
    // as well. Not read: a `:is()` or `:where()` membership written beside
    // another name (`.x:is(.ds-pill)` is read as `.x`), an attribute matched
    // by its operator (`[class*="ds-pill"]`), and an escape whose argument
    // nests parentheses more than once when another compound follows it (that
    // compound is then read as the subject).
    // The cap is `max-width: 100%; min-width: 0`, and the label can only
    // ellipsize as a flex or grid item: a `display` of another kind lets the
    // text paint past the card.
    const chip = rulesOn(
      TAG,
      '.okf-dashboard__redrain',
      '.ds-pill',
      /\.ds-pill--[\w-]+/,
      /\[\s*data-state(?![\w-])[^\]]*\]/
    );
    expect(declaring(chip, 'max-width', 'min-width', 'overflow', 'overflow-x', 'overflow-y', 'display')).toEqual([]);
    // The label's truncation is DsPill's (#3196): a dashboard rule that
    // reaches the label takes its clipping or its ellipsis away — a rule on
    // every span of the row as surely as one on the label's class.
    const label = rulesOn(TAG, '.ds-pill__label');
    expect(
      declaring(label, 'min-width', 'overflow', 'overflow-x', 'overflow-y', 'text-overflow', 'white-space')
    ).toEqual([]);
    // The wrap needs a flex container: the base row rule is the only one that
    // sets a card row's display.
    expect(declaring(CARD_ROWS, 'display').map((r) => r.selectors)).toEqual([['.okf-dashboard__card-row']]);
  });

  it('every chip is a DsPill carrying the marker class, with no consumer label wrapper', () => {
    // A chip that loses the marker class or stops being a DsPill loses the
    // built-in cap and the `:has()` anchor. The chips are matched as chips
    // (not as "elements that still carry the class") — a chip that dropped
    // the class would otherwise slip past this very check.
    const chips = elementsOf(template, 'DsPill');
    expect(chips.length).toBe(3);
    for (const chip of chips) {
      expect(chip.tag).toMatch(/class="okf-dashboard__redrain"/);
      // the label element is DsPill's own `.ds-pill__label` (#3196)
      expect(chip.html).not.toMatch(/okf-dashboard__redrain-text/);
    }
  });

  it('the chip-scoped wrap is the only rule that sets how a card row wraps', () => {
    // A second rule on a card-row selector can take the wrap away while the
    // single-rule checks above stay green. One that wins the cascade does:
    // the same selector again, a rule with a prefix (a scoped `:deep()`), or
    // `!important`, in an at-rule frame or anywhere else — the chip is then
    // pushed past the card again (measured: 56 of 108 chips, up to 114px).
    // `flex-flow` is the shorthand that carries `flex-wrap`, so any value of
    // either counts. The cascade is not computed here: a rule that the wrap
    // rule would outrank is flagged as well.
    // The one rule that wraps is bound to the rows that carry a chip and to
    // no other selector of its own: a wrap on a chip-less row — the name row,
    // or a meta row without a chip — changes the height of every card on the
    // board.
    const setters = declaring(CARD_ROWS, 'flex-wrap', 'flex-flow');
    expect(setters.map((r) => r.selectors)).toEqual([['.okf-dashboard__card-row--meta:has(.okf-dashboard__redrain)']]);
  });

  it('the meta row carries the modifier the wrap rule is bound to', () => {
    // Without the modifier on the row, the wrap never reaches the chip: the
    // chip is then crushed to a sliver and pokes past the card.
    expect(template).toMatch(/class="okf-dashboard__card-row okf-dashboard__card-row--meta"/);
  });
});
