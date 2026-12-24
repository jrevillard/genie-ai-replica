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
 * The fix has three parts, and this gate pins all three:
 *   1. the META row wraps (the chip drops to its own line) — and the NAME
 *      row, which shares the `.okf-dashboard__card-row` class, does NOT
 *      (it keeps its single truncating line, so a card's height does not
 *      change for the cards the defect never touched);
 *   2. the chip is capped to the card (its own label can be wider than the
 *      card — the queue chip is templated), so it can never leave the card;
 *   3. the chip's label truncates with an ellipsis instead of a mid-glyph
 *      clip, which needs the label in its own element.
 *
 * jsdom has no layout engine (no box, no overflow), so the rendered guard
 * cannot live here — the source-text pattern is what the sibling
 * `dashboard-tips.test.js` uses. Each declaration is read from ITS OWN
 * rule (not from the first match), and removing any of them turns this
 * gate red.
 */

const fs = require('fs');
const path = require('path');

const COMPONENT = path.join(__dirname, '../../../components/okf/StudioDashboard.vue');

const source = fs.readFileSync(COMPONENT, 'utf8');

/** The component's style block, comments stripped (a comment may hold a
 *  brace, which would cut a rule's body short). */
const style = ((source.match(/<style[^>]*>([\s\S]*?)<\/style>/) || ['', ''])[1] || '').replace(/\/\*[\s\S]*?\*\//g, '');

/** The declarations of the rule whose selector is exactly `selector` — the
 *  selector must be followed by the block's brace, so a modifier class
 *  (`.okf-dashboard__card-row--meta`) never answers for its base. */
function rule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = style.match(new RegExp('(?:^|})\\s*' + escaped + '\\s*\\{([^}]*)\\}'));
  return m ? m[1] : null;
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
    expect(row).not.toMatch(/flex-wrap/);
  });

  it('the chip is capped to the card, so a long chip label cannot overflow it', () => {
    const chip = rule('.okf-dashboard__redrain');
    expect(chip).not.toBeNull();
    // The cap leaves room for the chip's own margin-left, so the chip's
    // OUTER edge stays inside the card's content box.
    expect(chip).toMatch(/max-width:\s*calc\(\s*100%\s*-\s*var\(--space-xs\)\s*\)\s*;/);
    expect(chip).toMatch(/overflow:\s*hidden\s*;/);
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

  it('the chips carry their label in the truncatable element', () => {
    // The three lifecycle chips (redrain, drain failed, queue context) each
    // render their label inside the element the rule above truncates.
    const chips = (source.match(/class="okf-dashboard__redrain-text"/g) || []).length;
    expect(chips).toBe(3);
  });
});
