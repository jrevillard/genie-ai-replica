'use strict';

/**
 * #3162 — the Studio dashboard card's row carries the LIFECYCLE PILLS (the
 * redrain / drain-failed / queue-context chips) beside the stage caption
 * ('Step {n} of 10', 'Ingested v{n}'). The pills are nowrap (ds-pill), and
 * each lane is a fifth of the board, so in a narrow lane the pill was
 * pushed PAST the card's content box: measured at a 1024px viewport the
 * pill overflowed the card by 32px while 1280/1440 stayed clean, and the
 * document itself never overflowed (the lane clips what it holds).
 *
 * The fix is the row's `flex-wrap: wrap` — the pill wraps to the next line
 * instead of out of the card. jsdom has no layout engine (no box, no
 * overflow), so this gate reads the component's style block and pins the
 * rule that carries the fix; the same source-text pattern the sibling
 * dashboard spec uses. Removing the declaration turns it red.
 */

const fs = require('fs');
const path = require('path');

const COMPONENT = path.join(__dirname, '../../../components/okf/StudioDashboard.vue');

/** The `.okf-dashboard__card-row` rule's declarations, or null when the
 *  rule is gone. */
function cardRowRule() {
  const src = fs.readFileSync(COMPONENT, 'utf8');
  const m = src.match(/\.okf-dashboard__card-row\s*\{([^}]*)\}/);
  return m ? m[1] : null;
}

describe('Studio dashboard — the card row wraps, so a pill cannot leave the card (#3162)', () => {
  it('declares flex-wrap: wrap on the card row', () => {
    const rule = cardRowRule();
    expect(rule).not.toBeNull();
    expect(rule).toMatch(/flex-wrap:\s*wrap/);
  });

  it('keeps the card row a flex row (the wrap must not replace the layout)', () => {
    const rule = cardRowRule();
    expect(rule).not.toBeNull();
    expect(rule).toMatch(/display:\s*flex/);
  });
});
