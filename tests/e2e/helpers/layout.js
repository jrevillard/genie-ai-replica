const { expect } = require('@playwright/test');

// The layout handles the sidebar and grid specs share: the two panels,
// their edge handles (strip + chevron button), and the welcome grid with
// its tiles. A handle rename lands here once; the specs that import
// these never re-type the attribute selector.
const SIDEBAR_LEFT = '[data-testid="sidebar-left"]';
const SIDEBAR_RIGHT = '[data-testid="sidebar-right"]';
const SIDEBAR_HANDLE_LEFT = '[data-testid="sidebar-handle-left"]';
const SIDEBAR_HANDLE_RIGHT = '[data-testid="sidebar-handle-right"]';
const SIDEBAR_HANDLE_BUTTON_LEFT = '[data-testid="sidebar-handle-button-left"]';
const SIDEBAR_HANDLE_BUTTON_RIGHT = '[data-testid="sidebar-handle-button-right"]';
const QUICK_HELP_GRID = '[data-testid="quick-help-grid"]';
const QUICK_HELP_ITEM = '[data-testid="quick-help-item"]';
const QUICK_HELP_GRID_ITEM = `${QUICK_HELP_GRID} ${QUICK_HELP_ITEM}`;

// Sidebar (panel) widths animate over a 0.3 s transition and the layout
// reflows around them. A geometry read must see the transition's end,
// not a mid-flight frame, so a wait on the sidebars polls until every
// selector reports the width of its previous sample AND no animation is
// running on it — bounded by a hard timeout, never by a fixed duration.
//
// The animation state is part of the verdict, not only the width: a
// transition HOLDS its start width for its first frames, so two samples
// taken inside that window read equal widths on a panel that is about
// to move. Measured on a reload with the right panel stored collapsed:
// it read 320 px on both samples and was on its way to 24.
//
// Pass a single selector or an array of them; panels animating in the
// same window settle in the same wait.
async function waitForWidthSettled(page, selectors, timeout = 15000) {
  const sels = Array.isArray(selectors) ? selectors : [selectors];
  let prev = [];
  await expect
    .poll(
      async () => {
        const samples = await page.evaluate(
          (list) =>
            list.map((s) => {
              const matches = document.querySelectorAll(s);
              // A width read must name ONE element: a missing panel and an
              // ambiguous selector are both defects, not a width to wait on.
              if (matches.length !== 1) {
                throw new Error(
                  `waitForWidthSettled: "${s}" matches ${matches.length} elements — the panel to measure is not identified`
                );
              }
              const panel = matches[0];
              // Both halves of the sample are needed: a transition that
              // has just started already reads 'running' while its box
              // still reports the START width. An animation that never
              // ends is not waited on — it never finishes, so waiting
              // would hold every caller to the timeout; a width it
              // actually moves still fails the two-sample rule below.
              const animating = panel
                .getAnimations()
                .some((a) => a.playState === 'running' && a.effect.getComputedTiming().iterations !== Infinity);
              const rect = panel.getBoundingClientRect();
              return { width: Math.round(rect.width), animating };
            }),
          sels
        );
        const settled =
          samples.length > 0 &&
          samples.length === prev.length &&
          samples.every((sample, i) => !sample.animating && sample.width === prev[i].width);
        prev = samples;
        return settled;
      },
      { timeout }
    )
    .toBe(true);
}

module.exports = {
  waitForWidthSettled,
  SIDEBAR_LEFT,
  SIDEBAR_RIGHT,
  SIDEBAR_HANDLE_LEFT,
  SIDEBAR_HANDLE_RIGHT,
  SIDEBAR_HANDLE_BUTTON_LEFT,
  SIDEBAR_HANDLE_BUTTON_RIGHT,
  QUICK_HELP_GRID,
  QUICK_HELP_ITEM,
  QUICK_HELP_GRID_ITEM
};
