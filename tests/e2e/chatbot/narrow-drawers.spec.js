// tests/e2e/chatbot/narrow-drawers.spec.js
//
// #2233 — below the 1400 CSS-px in-flow breakpoint both sidebars used to
// become UNREACHABLE: the CSS translated them off-canvas, App.vue
// suppressed the only handle, and the right panel's `visible` class was
// never applied. A browser zoom is the common trigger (1600 px @ 125 %
// = 1280 CSS px), which is why it "worked on other builds".
//
// The contract pinned here, at 1280 CSS px (a zoom-typical width):
//   (1) BOTH drawer handles render and are visible WITHOUT any click —
//       the closed drawers peek at the viewport edges carrying them;
//   (2) clicking the left handle brings the left sheet into view (its box
//       enters the viewport), and clicking again returns the peek;
//   (3) clicking the right handle brings the right sheet into view, and
//       clicking again returns the peek.
//   (4) a right drawer open in flow (wide viewport) closes by itself
//       when the window narrows across the breakpoint — the live-resize
//       path, which a reload-at-every-rung ladder never exercises.
//
// All addresses are the components' own declared handles
// (sidebar-left / sidebar-right / sidebar-handle-button-{side}).

const { test, expect } = require('@playwright/test');
const { withComposerSession } = require('../helpers/welcome');
const { BASE_URL } = require('../helpers/base-url');

const NARROW = { width: 1280, height: 900 };
const WIDE = { width: 1920, height: 900 };

test.describe('narrow-viewport drawers (#2233)', () => {
  test('both handles are visible at 1280 and each opens its sheet into view', async ({ browser }) => {
    await withComposerSession(browser, { viewport: NARROW }, async (page) => {
      await page.goto(`${BASE_URL}/dashboard`, { waitUntil: 'networkidle', timeout: 30000 });

      const leftButton = page.locator('[data-testid="sidebar-handle-button-left"]');
      const rightButton = page.locator('[data-testid="sidebar-handle-button-right"]');
      const leftPanel = page.locator('[data-testid="sidebar-left"]');
      const rightPanel = page.locator('[data-testid="sidebar-right"]');

      // (1) the handles exist WITHOUT any click — this is the exact
      // state the defect zeroed out (a handle query returning []).
      await expect(leftButton).toBeVisible();
      await expect(rightButton).toBeVisible();

      // (2) the LEFT drawer opens: the sheet's box enters the viewport.
      await leftButton.click();
      await expect
        .poll(
          async () => {
            const box = await leftPanel.boundingBox();
            return box ? box.width : 0;
          },
          { timeout: 5000 }
        )
        .toBeGreaterThan(200); // the SHEET (min(100%, 480px)), not the peek strip
      // The width is constant through the slide, so it settles first: the
      // position is what must still converge (the 0.3s transform). Poll it
      // rather than reading once mid-transition.
      await expect
        .poll(
          async () => {
            const box = await leftPanel.boundingBox();
            return box ? Math.round(box.x) : -999;
          },
          { timeout: 5000 }
        )
        .toBeGreaterThanOrEqual(0);

      // ...and closes back to the peek.
      await leftButton.click();
      await expect
        .poll(
          async () => {
            const box = await leftPanel.boundingBox();
            return box ? box.width : 999;
          },
          { timeout: 5000 }
        )
        .toBeLessThanOrEqual(60);

      // (3) the RIGHT drawer opens: the sheet enters from the right edge.
      await rightButton.click();
      await expect
        .poll(
          async () => {
            const box = await rightPanel.boundingBox();
            return box ? box.width : 0;
          },
          { timeout: 5000 }
        )
        .toBeGreaterThan(200);
      // Same convergence: the sheet's right edge must settle inside the
      // viewport (it starts one width past it and slides in over 0.3s).
      await expect
        .poll(
          async () => {
            const box = await rightPanel.boundingBox();
            return box ? Math.round(box.x + box.width) : 9999;
          },
          { timeout: 5000 }
        )
        .toBeLessThanOrEqual(NARROW.width);
      const rightBox = await rightPanel.boundingBox();
      expect(rightBox.x).toBeLessThan(NARROW.width);

      // ...and closes back to its peek.
      await rightButton.click();
      await expect
        .poll(
          async () => {
            const box = await rightPanel.boundingBox();
            return box ? box.width : 999;
          },
          { timeout: 5000 }
        )
        .toBeLessThanOrEqual(60);
    });
  });

  test('a right drawer open in flow closes when the window narrows below the breakpoint', async ({ browser }) => {
    await withComposerSession(browser, { viewport: WIDE }, async (page) => {
      await page.goto(`${BASE_URL}/dashboard`, { waitUntil: 'networkidle', timeout: 30000 });

      const rightPanel = page.locator('[data-testid="sidebar-right"]');

      // In flow at 1920 the right panel is an open reservation (a fresh
      // session's stored-open fallback is "open"), not a drawer.
      await expect
        .poll(
          async () => {
            const box = await rightPanel.boundingBox();
            return box ? box.width : 0;
          },
          { timeout: 5000 }
        )
        .toBeGreaterThan(200);

      // Narrow across the breakpoint: the coalesced resize pass closes
      // the drawer — the peek, without any click.
      await page.setViewportSize(NARROW);
      await expect
        .poll(
          async () => {
            const box = await rightPanel.boundingBox();
            return box ? box.width : 999;
          },
          { timeout: 5000 }
        )
        .toBeLessThanOrEqual(60);
    });
  });
});
