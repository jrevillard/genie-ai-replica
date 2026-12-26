'use strict';

/**
 * #3162 / #3177 — the Studio dashboard card's META row carries the lifecycle
 * chips (redrain, drain failed, queue context) beside the stage caption; the
 * chips are nowrap (ds-pill) and each board lane is a fifth of the board,
 * so in a narrow lane a chip was pushed PAST the card's content box:
 * measured at a 1024px viewport, the chip overflowed the card by 32px while
 * 1280/1440 stayed clean, and the document itself never overflowed (the
 * lanes container scrolls horizontally).
 *
 * The fix has three parts, and this gate pins all three — plus the
 * declarations the parts DEPEND on, because a change to any of them brings
 * the defect back while the rest of the gate stays green:
 *
 *   1. the META row wraps — ONLY when it carries a chip — so the chip drops
 *      to its own line; the NAME row, which shares the
 *      `.okf-dashboard__card-row` class, does NOT wrap (it keeps its single
 *      truncating line, so a card's height does not change for the cards
 *      the defect never touched);
 *   2. the chip is capped to the card — `max-width: 100%` plus
 *      `overflow: hidden` (which zeroes its automatic minimum size) — and
 *      declares NO margin of its own: the cap is the full content box, so a
 *      margin would push the chip's outer edge past it;
 *   3. the chip's label truncates with an ellipsis instead of a mid-glyph
 *      clip, which needs the label in its own element.
 *
 * #3177 — every declaration is resolved over EVERY selector that can reach
 * the element: the chip carries the DS class `ds-pill` as well as
 * `.okf-dashboard__redrain`, the meta row carries the `--meta` modifier on
 * top of the base row class, and `flex-flow` is a shorthand that sets
 * `flex-wrap` (a later `flex-flow: row nowrap` takes the wrap away).
 *
 * The `:has()` wrap needs Chrome 105+ / Safari 15.4+ / Firefox 121+; on
 * older engines the rule is dropped and the chip cap still keeps the chip
 * inside the card (layout degradation, not overflow). The app already
 * relies on `:has()` in `src/charts-apex-overrides.css`.
 *
 * jsdom has no layout engine (no box, no overflow), so the rendered guard
 * cannot live here — the source-text pattern is what the sibling
 * `dashboard-tips.test.js` uses. Every rule is matched by the element its
 * selector SUBJECT actually addresses (a descendant token names an
 * ancestor, not the target), and removing any of the pinned declarations
 * turns this gate red.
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

// The DsPill root carries `.ds-pill` plus its `ds-pill--<variant>` class
// (Pill.vue VARIANTS); any of them can reach one of the card chips.
const CHIP_TOKENS = [
  '.okf-dashboard__redrain',
  '.ds-pill',
  '.ds-pill--accent',
  '.ds-pill--success',
  '.ds-pill--warning',
  '.ds-pill--danger',
  '.ds-pill--info',
  '.ds-pill--neutral'
];
const ROW_TOKENS = ['.okf-dashboard__card-row', '.okf-dashboard__card-row--meta'];
const LABEL_TOKENS = ['.okf-dashboard__redrain-text'];

/** Selector text with every parenthesized pseudo-class argument removed —
 *  balanced, so a comma inside `:has(.a, .b)` cannot split the selector
 *  list. */
function stripPseudoArgs(selector) {
  let out = '';
  let depth = 0;
  for (const c of selector) {
    if (c === '(') depth++;
    else if (c === ')') {
      if (depth > 0) depth--;
    } else if (depth === 0) out += c;
  }
  return out;
}

/** The rightmost compound selector of each selector in a selector list —
 *  the element the rule actually matches (a descendant token only names an
 *  ancestor). Pseudo-class arguments are dropped first so a `:has(.x)`
 *  does not distract the subject. */
function subjects(rule) {
  return stripPseudoArgs(rule.selector)
    .split(',')
    .map(
      (selector) =>
        selector
          .split(/[\s>+~]+/)
          .filter(Boolean)
          .pop() || ''
    );
}

/** Every rule whose SUBJECT names one of `tokens` as a whole class token
 *  (`.ds-pill` matches `.ds-pill`, not `.ds-pill-contain`; the base row
 *  token does not match the `--meta` modifier). */
function targeting(tokens) {
  return allRules().filter((r) =>
    subjects(r).some((subject) => tokens.some((token) => new RegExp('\\' + token + '(?![\\w-])').test(subject)))
  );
}

const declares = (rule, prop) => new RegExp('(^|[;{\\s])' + prop + '\\s*:').test(rule.body);
const countDeclaring = (rules, prop) => rules.filter((r) => declares(r, prop)).length;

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

  it('no rule reaching the chip or the row overrides the cap, overflow, or display (#3177)', () => {
    // A rule through EITHER selector that can reach the element would
    // override on specificity and bring back the #3162 defect: the chip
    // also carries the DS class `.ds-pill`, and the meta row carries the
    // `--meta` modifier on top of the base row class. The EFFECTIVE
    // declarations are resolved over every rule targeting the element: the
    // pinned properties are declared exactly once each.
    const chipRules = targeting(CHIP_TOKENS);
    expect(chipRules.length).toBeGreaterThan(0);
    expect(countDeclaring(chipRules, 'max-width')).toBe(1);
    expect(countDeclaring(chipRules, 'overflow')).toBe(1);

    const rowRules = targeting(ROW_TOKENS);
    expect(rowRules.length).toBeGreaterThan(0);
    expect(countDeclaring(rowRules, 'display')).toBe(1);
    expect(rule('.okf-dashboard__card-row')).toMatch(/display:\s*flex\s*;/);
  });

  it('the chip declares no margin of its own (#3177)', () => {
    // The cap is 100% of the row: any chip margin pushes its outer edge
    // past the card's content box (the pre-wrap margin-left was removed
    // for exactly that).
    const chipRules = targeting(CHIP_TOKENS);
    expect(chipRules.length).toBeGreaterThan(0);
    const withMargin = chipRules.filter((r) => /(^|[;{\s])margin(?:-[a-z-]+)?\s*:/.test(r.body));
    expect(withMargin.map((r) => r.selector)).toEqual([]);
  });

  it('a selector subject ignores pseudo-class arguments, commas included (#3177)', () => {
    const subjectsOf = subjects({
      selector: '.okf-dashboard__card-row--meta:has(.okf-dashboard__redrain, .ds-pill)'
    });
    expect(subjectsOf).toEqual(['.okf-dashboard__card-row--meta:has']);
    expect(subjectsOf.join(' ')).not.toMatch(/ds-pill|redrain/);
  });

  it('the chip-scoped wrap is the only flex-wrap/flex-flow on the meta row (#3177)', () => {
    // A LATER rule on a selector that reaches the meta row — same selector
    // with `flex-wrap: nowrap`, its shorthand `flex-flow: row nowrap`, or a
    // base-class rule with equal specificity such as
    // `.okf-dashboard__card-row:has(.ds-pill)` — would take the wrap away
    // while the gate stayed green: the rule that wraps must be the only one
    // declaring either property on any selector that reaches the row.
    const metaRules = targeting(ROW_TOKENS);
    const flexRules = metaRules.filter((r) => declares(r, 'flex-wrap') || declares(r, 'flex-flow'));
    expect(flexRules.length).toBe(1);
    expect(flexRules[0].body).toMatch(/flex-wrap:\s*wrap\s*;/);
    expect(flexRules[0].selector).toMatch(/\.okf-dashboard__card-row--meta:has\(\.okf-dashboard__redrain\)/);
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

  it('the label rule is the only rule declaring its truncation (#3177)', () => {
    // A later `.okf-dashboard__redrain-text { text-overflow: clip;
    // white-space: normal; }` would restore the mid-glyph clip while
    // `rule()` — which reads the first matching rule — stayed green.
    const labelRules = targeting(LABEL_TOKENS);
    expect(labelRules.length).toBeGreaterThan(0);
    expect(countDeclaring(labelRules, 'overflow')).toBe(1);
    expect(countDeclaring(labelRules, 'text-overflow')).toBe(1);
    expect(countDeclaring(labelRules, 'white-space')).toBe(1);
  });

  it('every chip carries the capped class, its label element and a title matching its label (#3177)', () => {
    // A chip that loses the cap class, or whose label falls out of it, is
    // the defect returning. The chips are matched as chips (not as
    // "elements that still carry the class") — a chip that dropped the
    // class would otherwise slip past this very check. The title must sit on
    // the DsPill itself and carry the full label expression, so hovering a
    // truncated chip reveals exactly the text the ellipsis hid.
    const chips = [];
    const openTag = /<DsPill\b[^>]*>/g;
    let m;
    while ((m = openTag.exec(template)) !== null) {
      const tag = m[0];
      if (tag.endsWith('/>')) {
        chips.push({ tag, block: tag });
        continue;
      }
      const end = template.indexOf('</DsPill>', m.index);
      chips.push({ tag, block: template.slice(m.index, end < 0 ? m.index + tag.length : end) });
    }
    expect(chips.length).toBeGreaterThan(0);
    const titles = [];
    for (const chip of chips) {
      expect(chip.tag).toMatch(/class="okf-dashboard__redrain"/);
      expect(chip.block).toMatch(/okf-dashboard__redrain-text/);
      const title = chip.tag.match(/:title="([^"]*)"/);
      expect(title).not.toBeNull();
      titles.push(title[1]);
    }
    expect(titles).toEqual([
      "translate('okf.dashboard.stage.redraining', 'Re-draining…')",
      "translate('okf.dashboard.stage.drainFailed', 'Ingest failed')",
      'queueLabel(r)'
    ]);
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
