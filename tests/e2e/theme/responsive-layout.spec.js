// tests/e2e/theme/responsive-layout.spec.js
//
// Layout regression spec for the two narrow-viewport defects the
// quick-help grid used to reproduce, regardless of the Living
// Intelligence visual layer being switched on.
//
// The spec encodes the **invariant** the implementation guarantees
// — column count follows the panel width via auto-fit + a
// four-column cap, not a per-viewport table — so the test cannot
// dictate the layout. From the live DOM the spec reads:
//
//   P = grid bounding box width (the panel auto-fit sees)
//   G = --space-xl (the gap token the grid uses)
//   M = --qh-card-min (the component-local card-min token)
//
// and asserts that the distinct item-left count equals
// `clamp(1, floor((P + G) / (M + G)), 4)`. The cap is asserted
// explicitly elsewhere: a force-removal of `max-width` on the grid
// must break the test at a wide panel (so the cap is doing
// something) and a force to repeat(2, 1fr) at a panel that should
// show 4 columns must show 2 columns against the formula.
//
// The other assertions stay narrow: the chat column is non-zero,
// the page does not horizontally overflow, every card is at least
// the reference's 217 px minus a 20 px tolerance, and the sidebars
// do not overlap the centre by bounding-rect intersection.
//
// A companion describe block checks the welcome panel itself, in
// two parts:
//   - the panel must never offer a horizontal scrollbar; the
//     computed overflow-x must be 'hidden' or 'clip' at every
//     viewport and in both themes. That is the property that
//     decides whether a scrollbar is drawn, and is the property
//     the brief's ruling fixes.
//   - the wave ::after must not extend past the panel's right
//     edge (with the banner hidden for the read so only the wave
//     band can contribute to the overlay's horizontal scroll)
// They are two reads of the same panel at the same viewport, so they
// share one test and one boot: the pair costs 16 sessions instead of
// 32, and the panel's state and its geometry are read in the same
// evaluate rather than in two.

const { test, expect } = require('@playwright/test');
const { loginViaUI, navigateToChatbot, LOGIN_BUDGET_TIMEOUT_MS } = require('../helpers/chatbot');
const { withWelcomeSession, LAYER_STATE_BIND } = require('../helpers/welcome');
const {
  waitForWidthSettled,
  SIDEBAR_LEFT,
  SIDEBAR_RIGHT,
  QUICK_HELP_GRID,
  QUICK_HELP_ITEM,
  QUICK_HELP_GRID_ITEM
} = require('../helpers/layout');

// 217 - 20 = 197 px. See the report for why this is the floor rather
// than the unreachable target.
const CARD_MIN = 197;

async function gotoChatbot(page) {
  await navigateToChatbot(page);
  await page.waitForSelector(QUICK_HELP_GRID_ITEM, { timeout: 15000 });
}

// The sidebar widths animate over a 0.3 s transition and the layout
// reflows around them. A geometry read must see the transition's end,
// not a mid-flight frame — `waitForWidthSettled` (helpers/layout.js)
// polls until every panel's measured width holds steady across two
// consecutive samples, bounded by a hard timeout.

// How many pixels two bounding boxes share: 0 when they are disjoint,
// `min(right) - max(left)` otherwise. Off-canvas panels have rects that
// extend past the viewport, so the width of the intersection is the
// truthful measure where a boolean `boxesOverlap` cannot express "by how
// much".
function overlapWidth(a, b) {
  return Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
}

async function measureLayout(page) {
  // Read the design tokens the spec is supposed to assert against so
  // a future token change doesn't silently invalidate this spec.
  // --qh-card-min is a component-local extension point declared on
  // .quick-help-overlay (the common ancestor of the grid AND the
  // composer wrapper — both read --qh-card-min via the composite
  // --qh-measure, while the grid's own auto-fit reads --qh-card-min
  // directly). Declaring it on the grid alone leaves the wrapper's
  // reference unresolved and the wrapper silently falls back to the
  // overlay's full width — the cascade loss this comment exists to
  // warn against. The brief keeps it out of theme-variables.css on
  // purpose, so this spec reads it from the GRID, which inherits it
  // from that overlay, rather than from :root — the value is the
  // same either way, and the grid is the element the column count
  // below is actually derived from.
  // --space-xl is the global token.
  // Selectors cross the evaluate boundary as arguments: Playwright
  // serializes only the function source, so a Node-scope constant is
  // undefined in the page context.
  const tokens = await page.evaluate((gridSel) => {
    const parsePx = (raw) => {
      const m = /^([\d.]+)px$/.exec(raw.trim());
      return m ? parseFloat(m[1]) : NaN;
    };
    const grid = document.querySelector(gridSel);
    const root = document.documentElement;
    const gridStyle = grid ? window.getComputedStyle(grid) : null;
    const rootStyle = window.getComputedStyle(root);
    return {
      cardMin: gridStyle ? parsePx(gridStyle.getPropertyValue('--qh-card-min')) : NaN,
      gap: parsePx(rootStyle.getPropertyValue('--space-xl'))
    };
  }, QUICK_HELP_GRID);

  const layout = await page.evaluate(
    ({ wrapSel, centreSel, leftSel, rightSel, gridSel, itemSel }) => {
      const wrap = document.querySelector(wrapSel);
      const centre = document.querySelector(centreSel);
      const left = document.querySelector(leftSel);
      const right = document.querySelector(rightSel);
      const grid = document.querySelector(gridSel);
      const items = grid ? Array.from(grid.querySelectorAll(itemSel)) : [];
      const distinctLefts = new Set(items.map((it) => Math.round(it.getBoundingClientRect().left)));
      const cardWidths = items.map((it) => Math.round(it.getBoundingClientRect().width));
      const lr = left && left.getBoundingClientRect();
      const rr = right && right.getBoundingClientRect();
      const cr = centre && centre.getBoundingClientRect();
      const gr = grid && grid.getBoundingClientRect();
      return {
        viewport: window.innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        wrapWidth: wrap ? Math.round(wrap.getBoundingClientRect().width) : null,
        centreWidth: cr ? Math.round(cr.width) : null,
        centreLeft: cr ? Math.round(cr.left) : null,
        centreRight: cr ? Math.round(cr.right) : null,
        centreRect: cr ? { left: Math.round(cr.left), right: Math.round(cr.right), width: Math.round(cr.width) } : null,
        gridWidth: gr ? Math.round(gr.width) : null,
        leftRect: lr ? { left: Math.round(lr.left), right: Math.round(lr.right), width: Math.round(lr.width) } : null,
        rightRect: rr ? { left: Math.round(rr.left), right: Math.round(rr.right), width: Math.round(rr.width) } : null,
        columnCount: distinctLefts.size,
        cardWidths,
        cardMin: Math.min(...(cardWidths.length ? cardWidths : [0]))
      };
    },
    {
      wrapSel: '[data-test-id="main-container"]',
      centreSel: '[data-test-id="chatbot-container"]',
      leftSel: SIDEBAR_LEFT,
      rightSel: SIDEBAR_RIGHT,
      gridSel: QUICK_HELP_GRID,
      itemSel: QUICK_HELP_ITEM
    }
  );

  // Derived: the column-count the invariant says we should have.
  // clamp(1, floor((P + G) / (M + G)), 4).
  const expected =
    Number.isFinite(layout.gridWidth) && tokens.cardMin > 0 && tokens.gap > 0
      ? Math.max(1, Math.min(4, Math.floor((layout.gridWidth + tokens.gap) / (tokens.cardMin + tokens.gap))))
      : null;

  return { ...layout, expectedColumns: expected, tokens };
}

// The in-flow breakpoint: at or above it the panels reserve their space;
// below it they are drawers over the chat (#2233).
const IN_FLOW_MIN_WIDTH = 1400;

function assertNoOverlap(m) {
  // Both sidebars are rendered at every viewport this spec visits: collapsed
  // or off-canvas they stay in the DOM and keep a real box (the
  // narrow-viewport policy translates them, it never display:nones them) —
  // so each rect is pinned non-null AND non-degenerate. A sidebar that
  // stopped rendering goes red here instead of silently skipping the overlap
  // check: a display:none box is non-null but zero-sized, and a zero box
  // intersects nothing.
  expect(m.leftRect, 'left sidebar should be measurable').not.toBeNull();
  expect(m.rightRect, 'right sidebar should be measurable').not.toBeNull();
  expect(m.centreRect, 'centre should be measurable').not.toBeNull();
  expect(m.leftRect.width, 'left sidebar should render a real box').toBeGreaterThan(0);
  expect(m.rightRect.width, 'right sidebar should render a real box').toBeGreaterThan(0);
  // Two policies, one assertion each:
  //
  // In flow (>= the breakpoint) the panels reserve their space, so the
  // bounding rects must not intersect the centre at all.
  //
  // Below it they are drawers over the chat BY DESIGN (#2233): the
  // collapsed panel keeps a 24 px opener strip at the edge - it overlaps
  // the centre on purpose - and an open sheet covers it entirely. What is
  // still forbidden is overlapping by MORE than the panel's own painted
  // width: that would be a strip (or sheet) sitting past its footprint,
  // not at the edge.
  if (m.viewport >= IN_FLOW_MIN_WIDTH) {
    expect(
      overlapWidth(m.leftRect, m.centreRect),
      `left sidebar (left=${m.leftRect.left}, right=${m.leftRect.right}) must not overlap centre (left=${m.centreRect.left}, right=${m.centreRect.right})`
    ).toBe(0);
    expect(
      overlapWidth(m.rightRect, m.centreRect),
      `right sidebar (left=${m.rightRect.left}, right=${m.rightRect.right}) must not overlap centre (left=${m.centreRect.left}, right=${m.centreRect.right})`
    ).toBe(0);
  } else {
    expect(
      overlapWidth(m.leftRect, m.centreRect),
      `left drawer (left=${m.leftRect.left}, right=${m.leftRect.right}, width=${m.leftRect.width}) may overlap the centre only by its own width`
    ).toBeLessThanOrEqual(m.leftRect.width);
    expect(
      overlapWidth(m.rightRect, m.centreRect),
      `right drawer (left=${m.rightRect.left}, right=${m.rightRect.right}, width=${m.rightRect.width}) may overlap the centre only by its own width`
    ).toBeLessThanOrEqual(m.rightRect.width);
  }
}

test.describe('Responsive layout (quick-help grid + sidebar policy)', () => {
  // The beforeEach logs in through the browser — the budget is the
  // login's own ceiling, derived once beside loginViaUI (#1798).
  test.describe.configure({ timeout: LOGIN_BUDGET_TIMEOUT_MS });

  test.beforeEach(async ({ page }) => {
    await loginViaUI(page);
    // Force the left sidebar open at narrow viewports too — the
    // checkScreenSize resize handler in App.vue auto-collapses left
    // sidebars below the policy threshold (currently 1400 px), so the
    // spec's beforeEach sets localStorage to true for default state.
    await page.evaluate(() => localStorage.setItem('sidebarOpen', 'true'));
  });

  const viewports = [2400, 1920, 1600, 1400, 1280, 1024, 769, 414];

  for (const vp of viewports) {
    test(`${vp}x800: layout is non-zero, column count follows the invariant, no overlap`, async ({ page }) => {
      await page.setViewportSize({ width: vp, height: 800 });
      await gotoChatbot(page);
      // The sidebar widths settle through the 0.3s transition and the
      // Vue-driven position reflow; the read below must see the final
      // geometry, so wait until both panels' widths hold steady.
      await waitForWidthSettled(page, SIDEBAR_LEFT);
      await waitForWidthSettled(page, SIDEBAR_RIGHT);

      const m = await measureLayout(page);

      expect(m.viewport, 'viewport should match').toBe(vp);
      expect(m.centreWidth, `centre width should be > 0 (got ${m.centreWidth})`).toBeGreaterThan(0);
      expect(m.scrollWidth, 'page should not overflow horizontally').toBeLessThanOrEqual(m.viewport);
      expect(m.cardMin, `every card width >= ${CARD_MIN} (got ${m.cardMin})`).toBeGreaterThanOrEqual(CARD_MIN);
      // The invariant: column count is determined by panel width, the
      // card minimum and the gap. The spec reads these values from the
      // live DOM rather than carrying a table per viewport.
      expect(m.expectedColumns, 'expected columns should be computable').not.toBeNull();
      expect(
        m.columnCount,
        `column count (${m.columnCount}) must equal the invariant floor((P+G)/(M+G)) clamped to [1,4] ` +
          `which says ${m.expectedColumns} at panel ${m.gridWidth} ` +
          `(${JSON.stringify(m.tokens)})`
      ).toBe(m.expectedColumns);
      assertNoOverlap(m);
    });
  }
});

// Welcome panel invariants.
//
// One describe block guards the welcome panel, in two parts, because
// both are reads of the same panel at the same viewport and theme:
//
// 1. "the panel does not scroll horizontally" — the computed
//    `overflow-x` of the panel must be 'hidden' or 'clip' at every
//    viewport the layout spec covers, in either theme. That is the
//    property the brief's ruling fixes, and the property that decides
//    whether a horizontal scrollbar is drawn.
//
// 2. "the wave ::after does not extend past the panel" — with the
//    banner hidden for the read (its full-bleed is intentional, see
//    below), the overlay's scrollWidth must not exceed its
//    clientWidth. After the ::after fix the wave band's contribution
//    is zero; before it, the band was sized to clientWidth +
//    2*--space-lg and produced the +24 px the brief measured.
//
// Why the waves read hides the banner: below 1299 px the overlay
// declares `padding: 0`, and the banner's `width: calc(100% + 2 *
// var(--space-lg))` + two negative margins bleeds the banner past
// the overlay's right edge by --space-lg. That bleed is intentional
// — the brief: "the banner … is correct … do not touch the banner's
// rule" — so reading the overlay's scrollWidth without isolating the
// ::after would catch that intentional bleed too. With the banner
// hidden, only the wave band can contribute; the regression guards
// the ::after's contribution exactly. `overflow-x` is a declared
// property and reads the same either way, so both parts of the read
// share that one hidden banner.
//
// The suite asserts that the Living Intelligence visual layer is
// actually on, so a build that silently drops it cannot vacuously
// pass against a missing wave pseudo.

const WELCOME_OVERFLOW_VIEWPORTS = [2400, 1920, 1600, 1400, 1280, 1024, 769, 414];
const WELCOME_OVERFLOW_THEMES = ['light', 'dark'];

// One read of the panel: the visual-layer precondition, the computed
// overflow-x, and the wave-only scrollWidth — a single trip across the
// bridge, with the overlay queried once. The layer-state half is the
// shared implementation from helpers/welcome.js, handed in by source
// so this evaluate can compose it with the panel's own geometry.
async function readWelcomePanel(page) {
  const tag = await page.addStyleTag({
    content: '[data-testid="quick-help-overlay"] [data-testid="quick-help-banner"] { display: none !important; }'
  });
  try {
    return await page.evaluate(
      ({ layerSource }) => {
        const layer = new Function(layerSource)()(document);
        const overlay = document.querySelector('[data-testid="quick-help-overlay"]');
        if (!overlay) return { ...layer, overflowX: null, scrollWidth: null, clientWidth: null };
        return {
          ...layer,
          overflowX: getComputedStyle(overlay).overflowX,
          scrollWidth: overlay.scrollWidth,
          clientWidth: overlay.clientWidth
        };
      },
      { layerSource: LAYER_STATE_BIND }
    );
  } finally {
    await tag.evaluate((n) => n.remove());
  }
}

test.describe('Welcome panel does not scroll horizontally', () => {
  // withWelcomeSession logs in through the browser — the budget is the
  // login's own ceiling, derived once beside loginViaUI (#1798).
  test.describe.configure({ timeout: LOGIN_BUDGET_TIMEOUT_MS });

  for (const vp of WELCOME_OVERFLOW_VIEWPORTS) {
    for (const theme of WELCOME_OVERFLOW_THEMES) {
      test(`${vp}px @${theme}: overlay overflow-x is 'hidden' or 'clip', and the wave adds no width`, async ({
        browser
      }) => {
        await withWelcomeSession(
          browser,
          {
            viewport: { width: vp, height: 800 },
            theme
            // The banner's box reaches its final width once the entrance
            // animation withWelcomeSession waits for passes — no fixed
            // settle window is needed for this read.
          },
          async (page) => {
            const m = await readWelcomePanel(page);
            expect(m.hasOverlay, 'welcome overlay should be present in the DOM').toBe(true);
            expect(m.visualOn, 'data-visual="on" must be set for the wave layer to render').toBe(true);
            expect(m.gliOn, 'the dashboard wrapper must be an ancestor of the panel for the wave layer').toBe(true);

            // 1. the property that decides whether the panel draws a
            //    horizontal scrollbar.
            expect(m.overflowX, 'overlay should be readable').not.toBeNull();
            expect(
              m.overflowX,
              `overlay computed overflow-x must be 'hidden' or 'clip' (the property that decides ` +
                `whether the panel draws a horizontal scrollbar). Got '${m.overflowX}' at ` +
                `viewport ${vp}px (${theme}). Setting it back to 'auto' (the previous default after ` +
                `overflow-y: auto) would draw the very scrollbar the brief rules out.`
            ).toMatch(/^(hidden|clip)$/);

            // 2. and with the banner out of the way, the wave band itself
            //    contributes nothing past the panel's content box.
            expect(m.scrollWidth, 'overlay should be readable').not.toBeNull();
            const overflow = m.scrollWidth - m.clientWidth;
            expect(
              m.scrollWidth,
              `with banner hidden, overlay scrollWidth (${m.scrollWidth}px) must be <= ` +
                `clientWidth (${m.clientWidth}px) at viewport ${vp}px (${theme}); ` +
                `wave-only horizontal overflow=${overflow}px ` +
                `(the brief measured +24 here when the ::after box was sized to clientWidth + 2*--space-lg)`
            ).toBeLessThanOrEqual(m.clientWidth);
          }
        );
      });
    }
  }
});
