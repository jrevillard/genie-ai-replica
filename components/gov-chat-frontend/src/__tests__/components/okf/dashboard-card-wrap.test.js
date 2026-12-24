'use strict';

/**
 * #3162 — the Studio dashboard card's META row carries the lifecycle chips
 * (redrain, drain failed, queue context) beside the stage caption; the
 * chips are nowrap (ds-pill) and each board lane is a fifth of the board,
 * so in a narrow lane a chip was pushed PAST the card's content box:
 * measured at a 1024px viewport, the chip overflowed the card by 32px while
 * 1280/1440 stayed clean, and the document itself never overflowed (the
 * lanes container scrolls horizontally).
 *
 * The fix has three parts, and this gate pins all three — plus the two
 * declarations the parts DEPEND on (the row stays a flex container, and the
 * cap subtracts exactly the chip's own margin), because a change to either
 * brings the defect back while the rest of the gate stays green:
 *
 *   1. the META row wraps (the chip drops to its own line) — and the NAME
 *      row, which shares the `.okf-dashboard__card-row` class, does NOT
 *      (it keeps its single truncating line, so a card's height does not
 *      change for the cards the defect never touched);
 *   2. the chip is capped to the card — `max-width: calc(100% -
 *      var(--space-xs))`, the cap leaving room for the chip's own
 *      `margin-left: var(--space-xs)` so the chip's OUTER edge stays
 *      inside — so a chip whose own label is wider than the card (the queue
 *      chip is templated) can never leave it;
 *   3. the chip's label truncates with an ellipsis instead of a mid-glyph
 *      clip, which needs the label in its own element.
 *
 * jsdom has no layout engine (no box, no overflow), so the rendered guard
 * cannot live here — the source-text pattern is what the sibling
 * `dashboard-tips.test.js` uses. Every declaration is read from ITS OWN
 * rule (a modifier class never answers for its base, a grouped selector
 * list is matched by membership), and removing any of the pinned
 * declarations turns this gate red.
 */

const fs = require('fs');
const path = require('path');

const COMPONENT = path.join(__dirname, '../../../components/okf/StudioDashboard.vue');

const source = fs.readFileSync(COMPONENT, 'utf8');

/** The component's style block, comments stripped (a comment may hold a
 *  brace, which would cut a rule's body short). */
const style = ((source.match(/<style[^>]*>([\s\S]*?)<\/style>/) || ['', ''])[1] || '')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  // collapse the whitespace that follows a '}' so the rule that comes next
  // is still reachable by the lookbehind below
  .replace(/}\s+/g, '}');

/** The template (the style block is not part of it). */
const template = source.slice(0, source.indexOf('<style'));

/** The declarations of the rule whose selector list CONTAINS `selector` —
 *  a modifier class (`.okf-dashboard__card-row--meta`) never answers for
 *  its base, and a grouped selector list (`.a, .b {`) answers for both. */
function rule(selector) {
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

/** Every rule in the style block, at any depth (a rule nested in a media
 *  query is a rule too). */
function allRules() {
  const out = [];
  const stack = [];
  let selStart = 0;
  for (let i = 0; i < style.length; i++) {
    const c = style[i];
    if (c === '{') {
      stack.push({ selector: style.slice(selStart, i).trim(), bodyStart: i + 1 });
      selStart = i + 1;
    } else if (c === '}') {
      const frame = stack.pop();
      if (frame) out.push({ selector: frame.selector, body: style.slice(frame.bodyStart, i) });
      selStart = i + 1;
    }
  }
  return out;
}

describe('Studio dashboard — a card chip cannot leave the card (#3162)', () => {
  it('the meta row wraps, so a chip drops to its own line', () => {
    const meta = rule('.okf-dashboard__card-row--meta');
    expect(meta).not.toBeNull();
    expect(meta).toMatch(/flex-wrap:\s*wrap\s*;/);
  });

  it('the NAME row does not wrap — its single truncating line is the card', () => {
    const row = rule('.okf-dashboard__card-row');
    expect(row).not.toBeNull();
    expect(row).not.toMatch(/flex-wrap:\s*wrap/);
  });

  it('the card row stays a flex container — the wrap needs one', () => {
    const row = rule('.okf-dashboard__card-row');
    expect(row).not.toBeNull();
    expect(row).toMatch(/display:\s*flex\s*;/);
  });

  it('the chip is capped to the card, so a long chip label cannot overflow it', () => {
    const chip = rule('.okf-dashboard__redrain');
    expect(chip).not.toBeNull();
    expect(chip).toMatch(/overflow:\s*hidden\s*;/);
    expect(chip).toMatch(/max-width:\s*100%\s*;/);
  });

  it('the chip rule is the only rule on that selector', () => {
    // A later duplicate that un-caps the chip (max-width: none; overflow:
    // visible) would put it back out of the card while the gate stayed
    // green — the gate reads the first matching rule.
    const chipRules = allRules().filter((r) =>
      r.selector
        .split(',')
        .map((s) => s.trim().split(':')[0].trim())
        .includes('.okf-dashboard__redrain')
    );
    expect(chipRules.length).toBe(1);
  });

  it('no other rule overrides the chip cap or the row display', () => {
    // A later rule with a higher specificity (`.okf-dashboard__card-row--meta
    // .okf-dashboard__redrain { max-width: none }`) would unc-cap the chip
    // while the gate — which reads one rule — stayed green. The EFFECTIVE
    // declarations are resolved over every rule that targets the chip or the
    // row: the pinned properties are declared exactly once each.
    const declares = (rule, prop) => new RegExp('(^|[;{\\s])' + prop + '\\s*:').test(rule.body);
    const targets = (token) =>
      allRules().filter((r) => r.selector.split(',').some((s) => new RegExp('\\' + token + '(?![\\w-])').test(s)));
    const chipRules = targets('.okf-dashboard__redrain');
    expect(chipRules.filter((r) => declares(r, 'max-width')).length).toBe(1);
    expect(chipRules.filter((r) => declares(r, 'overflow')).length).toBe(1);
    const rowRules = targets('.okf-dashboard__card-row');
    expect(rowRules.filter((r) => declares(r, 'display')).length).toBe(1);
  });

  it('the chip-scoped wrap is the only flex-wrap on the meta row', () => {
    // A LATER rule with the same selector and `flex-wrap: nowrap` (later
    // source wins) would take the wrap away again while the gate stayed
    // green — the rule that wraps must be the only one that declares it.
    const declares = (rule, prop) => new RegExp('(^|[;{\\s])' + prop + '\\s*:').test(rule.body);
    const metaRules = allRules().filter((r) =>
      r.selector.split(',').some((s) => /\.okf-dashboard__card-row--meta(?![\w-])/.test(s))
    );
    expect(metaRules.filter((r) => declares(r, 'flex-wrap')).length).toBe(1);
  });

  it('the chip label truncates with an ellipsis instead of a mid-glyph clip', () => {
    const label = rule('.okf-dashboard__redrain-text');
    expect(label).not.toBeNull();
    // min-width: 0 is implied — the label is a flex item with
    // overflow: hidden, so its automatic minimum size is already zero.
    expect(label).toMatch(/overflow:\s*hidden\s*;/);
    expect(label).toMatch(/text-overflow:\s*ellipsis\s*;/);
    expect(label).toMatch(/white-space:\s*nowrap\s*;/);
  });

  it('every chip carries the capped class AND its label element', () => {
    // A chip that loses the cap class, or whose label falls out of it, is
    // the defect returning. The chips are matched as chips (not as
    // "elements that still carry the class") — a chip that dropped the
    // class would otherwise slip past this very check.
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
    expect(chips.length).toBeGreaterThan(0);
    for (const chip of chips) {
      expect(chip).toMatch(/class="okf-dashboard__redrain"/);
      expect(chip).toMatch(/okf-dashboard__redrain-text/);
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
    const wraps = /flex-wrap\s*:\s*wrap|flex-flow\s*:[^;]*\bwrap\b/;
    const wrappers = allRules().filter(
      (r) =>
        r.selector
          .split(',')
          .map((s) => s.trim().split(':')[0].trim())
          // the class may sit anywhere in the selector chain
          .some((s) => /\.okf-dashboard__card-row\b/.test(s)) && wraps.test(r.body)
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
