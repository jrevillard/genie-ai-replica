// tests/e2e/theme/resizable-sidebars.spec.js
//
// Behaviour of the edge handle both sidebars share: drag to resize,
// click the chevron to collapse, double-click to restore the default
// width — and the clamp that keeps the centre column usable no matter
// what the user does.
//
// Two things this file is built around:
//
//   1. The ladder. Before the widths were user-controlled the ladder
//      was monotonic by construction: widening the window could never
//      hand the centre less room. Once a width is a user choice that
//      stops being true, so the ladder is measured rung by rung rather
//      than assumed. It splits into two bands, and the split is the
//      finding — see the note above `sweepLadder`.
//
//   2. The clamp applies on RESTORE, not only on drag. A drag has live
//      viewport geometry to clamp against; a restore from storage does
//      not. The tests therefore write a deliberately over-wide stored
//      width and assert what the served layout did with it, rather
//      than asserting that a drag would have been clamped.
//
// No per-viewport table is carried here. The column-count expectation
// is derived from the live DOM the way responsive-layout.spec.js
// derives it — panel width, the gap token, --qh-card-min — so a token
// change cannot leave this spec asserting stale numbers.

const { test, expect } = require('@playwright/test');
const { loginViaUI, navigateToChatbot } = require('../helpers/chatbot');
const { assertAdoptedLocale } = require('../helpers/locale');
const { readVisualLayerState } = require('../helpers/welcome');
// The panel and handle selectors are the shared layout constants — one
// definition in helpers/layout.js, re-used by every sidebar spec.
const {
  waitForWidthSettled,
  waitForFontsLoaded,
  SIDEBAR_LEFT: LEFT,
  SIDEBAR_RIGHT: RIGHT,
  SIDEBAR_HANDLE_LEFT: LEFT_HANDLE,
  SIDEBAR_HANDLE_RIGHT: RIGHT_HANDLE,
  SIDEBAR_HANDLE_BUTTON_LEFT: LEFT_HANDLE_BUTTON,
  SIDEBAR_HANDLE_BUTTON_RIGHT: RIGHT_HANDLE_BUTTON,
  QUICK_HELP_GRID_ITEM
} = require('../helpers/layout');

// The centre's usable minimum, from the quick-help grid's own
// arithmetic: two cards of 217 px plus one 32 px gap = 466 px, so 480
// px is the next whole number above it. Mirrors CENTRE_MIN_WIDTH in
// components/gov-chat-frontend/src/composables/sidebarLayout.js; the
// unit test on that module asserts the derivation, so a divergence
// between the two would have to be made deliberately.
//
// It is a floor on the CENTRE COLUMN, which only means something where
// the sidebars are in flow and actually reserving width. Below the
// breakpoint both step off-canvas and the centre is the whole viewport
// minus its own padding — at a 414 px viewport no layout can hand the
// centre 480 px, and asserting it would be asserting the impossible.
const CENTRE_MIN_WIDTH = 480;

// The width at which both sidebars become in-flow reservations. Below
// it they slide off-canvas and reserve nothing. Mirrors
// SIDEBAR_INFLOW_MIN_WIDTH in the layout module.
const IN_FLOW_MIN_WIDTH = 1400;

async function gotoChatbot(page) {
  await navigateToChatbot(page);
  await page.waitForSelector(QUICK_HELP_GRID_ITEM, { timeout: 15000 });
}

// The same invariant responsive-layout.spec.js derives: column count
// follows the panel width, the card minimum and the gap, clamped to
// [1, 4]. Stated here rather than imported so this spec stands on its
// own — but derived, never tabulated.
function expectedColumns(gridWidth, cardMin, gap) {
  return Math.max(1, Math.min(4, Math.floor((gridWidth + gap) / (cardMin + gap))));
}

// Measure the three columns, the handles, and the grid facts the
// invariant reads.
async function measure(page) {
  return await page.evaluate(
    ({ leftSel, rightSel, leftHandleSel, rightHandleSel }) => {
      const q = (s) => document.querySelector(s);
      const rect = (el) => {
        if (!el) return null;
        const b = el.getBoundingClientRect();
        return { left: Math.round(b.left), right: Math.round(b.right), width: Math.round(b.width) };
      };
      const grid = q('[data-testid="quick-help-grid"]');
      const items = grid ? Array.from(grid.querySelectorAll('[data-testid="quick-help-item"]')) : [];
      const gridStyle = grid ? getComputedStyle(grid) : null;
      const rootStyle = getComputedStyle(document.documentElement);
      const parsePx = (raw) => {
        const m = /^([\d.]+)px$/.exec(raw.trim());
        return m ? parseFloat(m[1]) : NaN;
      };
      return {
        viewport: window.innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        left: rect(q(leftSel)),
        centre: rect(q('[data-test-id="chatbot-container"]')),
        right: rect(q(rightSel)),
        leftHandle: rect(q(leftHandleSel)),
        rightHandle: rect(q(rightHandleSel)),
        gridWidth: grid ? Math.round(grid.getBoundingClientRect().width) : null,
        columnCount: new Set(items.map((it) => Math.round(it.getBoundingClientRect().left))).size,
        cardMin: gridStyle ? parsePx(gridStyle.getPropertyValue('--qh-card-min')) : NaN,
        gap: parsePx(rootStyle.getPropertyValue('--space-xl'))
      };
    },
    { leftSel: LEFT, rightSel: RIGHT, leftHandleSel: LEFT_HANDLE, rightHandleSel: RIGHT_HANDLE }
  );
}

// The two open keys, as the browser actually holds them. Reading them
// pins the polarity — the render can be right by coincidence, as each
// side was when the keys meant opposite things.
async function storedOpen(page) {
  return await page.evaluate(() => ({
    left: localStorage.getItem('sidebarOpen'),
    right: localStorage.getItem('sidebarOpenRight')
  }));
}

// A real pointer drag. Playwright's mouse produces trusted events, and
// the handle reads `pointerdown`/`pointermove` off the strip — a
// synthetic dispatchEvent would not exercise the same path a user's
// finger takes.
//
// The grab point is the strip's centre — where the chevron sits, and
// therefore where a user aims. An earlier revision of this helper
// deliberately aimed ABOVE the chevron, because the handle then
// refused presses that landed on it: the helper was faithfully
// testing a gesture no user would perform, while the one they do
// perform did nothing. Both are now the same gesture, and the press
// still starts on the button — so this helper also covers the case
// that broke.
async function dragHandle(page, selector, dx, panelSel) {
  const box = await page.locator(selector).boundingBox();
  expect(box, `${selector} should have a bounding box`).not.toBeNull();
  const startX = box.x + box.width / 2;
  const startY = box.y + box.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  // Several intermediate moves: a single jump exercises the endpoint
  // but not the streaming updates a real drag produces.
  for (let i = 1; i <= 5; i++) {
    await page.mouse.move(startX + (dx * i) / 5, startY);
  }
  await page.mouse.up();
  // The caller measures the geometry next, so the 0.3 s width
  // transition the drag triggered must have run its course.
  await waitForWidthSettled(page, panelSel);
}

// Seed the stored widths, then reload so the RESTORE path is what runs
// — not a live drag that never touched storage.
async function seedAndReload(page, widths) {
  await page.evaluate((w) => {
    localStorage.setItem('sidebarWidthLeft', String(w.left));
    localStorage.setItem('sidebarWidthRight', String(w.right));
    localStorage.setItem('sidebarOpen', 'true');
    localStorage.removeItem('sidebarOpenRight');
  }, widths);
  // The document's own load event, not `networkidle`: on a non-English
  // locale the right sidebar's FAQ translation can stay pending 16–25 s
  // after the panels are up, and every reader below waits for what it
  // needs itself (the grid item, then the panels at rest).
  await page.reload({ waitUntil: 'load', timeout: 30000 });
  await page.waitForSelector(QUICK_HELP_GRID_ITEM, { timeout: 15000 });
  // The restore is a first-render state (read in data(), no transition);
  // the wait is only for the panels to settle before the caller measures.
  await waitForWidthSettled(page, [LEFT, RIGHT]);
}

test.describe('Resizable sidebars behind one handle', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1920, height: 900 });
    await loginViaUI(page);
    // Both panels open at their stored defaults, so the measurements
    // start from a known state.
    await page.evaluate(() => {
      localStorage.removeItem('sidebarWidthLeft');
      localStorage.removeItem('sidebarWidthRight');
      localStorage.setItem('sidebarOpen', 'true');
      localStorage.removeItem('sidebarOpenRight');
    });
    await gotoChatbot(page);
    // The panels open at their defaults through the 0.3 s transition;
    // every measurement in these tests assumes the final geometry.
    await waitForWidthSettled(page, [LEFT, RIGHT]);
  });

  test('both handles exist, sit flush on their panel edge, and are in the tab order', async ({ page }) => {
    const m = await measure(page);
    expect(m.leftHandle, 'left handle should be measurable').not.toBeNull();
    expect(m.rightHandle, 'right handle should be measurable').not.toBeNull();

    // The strip sits INSIDE its panel, flush against the seam with the
    // centre. An earlier revision pulled it across that seam and the
    // centre's content painted over it — the control was focusable and
    // carried the right ARIA, and neither the chevron click nor the
    // drag reached it. Playwright reported the centre "intercepting
    // pointer events" on the element it was trying to click. A control
    // the centre paints over is not a control.
    //
    // One pixel of slack: the panel's 1 px border sits outside the
    // strip's box.
    expect(
      m.leftHandle.right,
      `left handle (left=${m.leftHandle.left}, right=${m.leftHandle.right}) must end at the panel's edge ` +
        `(${m.left.right}) — past it, the centre's content paints over the control`
    ).toBeGreaterThanOrEqual(m.left.right - 1);
    expect(m.leftHandle.right).toBeLessThanOrEqual(m.left.right);
    expect(m.leftHandle.left).toBeGreaterThan(m.left.left);

    expect(
      m.rightHandle.left,
      `right handle (left=${m.rightHandle.left}, right=${m.rightHandle.right}) must start at the panel's edge ` +
        `(${m.right.left}) — past it, the centre's content paints over the control`
    ).toBeGreaterThanOrEqual(m.right.left - 1);
    expect(m.rightHandle.left).toBeLessThanOrEqual(m.right.left + 1);
    expect(m.rightHandle.right).toBeLessThanOrEqual(m.right.right + 1);

    // 24 px wide, per the brief's stated handle zone, and full height so
    // the drag target is not a 24 px dot the user has to hunt for.
    expect(m.leftHandle.width).toBe(24);
    expect(m.rightHandle.width).toBe(24);

    // Focusable, and the chevron inside it is a real button — two
    // focusable things, so a keyboard user reaches both gestures
    // without hunting.
    //
    // The whole strip is one drag surface, chevron included — there is
    // no region of it that refuses a drag, which is the defect a probe
    // hitting the centre used to find. And both the strip and the
    // chevron say so with the cursor: `pointer` on the chevron would
    // promise a click and deny the drag, on the one element the user
    // can actually see.
    for (const [stripSel, buttonSel] of [
      [LEFT_HANDLE, LEFT_HANDLE_BUTTON],
      [RIGHT_HANDLE, RIGHT_HANDLE_BUTTON]
    ]) {
      const strip = page.locator(stripSel);
      await expect(strip).toHaveAttribute('role', 'separator');
      await expect(strip).toHaveAttribute('tabindex', '0');
      await expect(strip).toHaveAttribute('aria-valuenow', /\d+/);
      await expect(page.locator(buttonSel)).toHaveJSProperty('tagName', 'BUTTON');

      const cursors = await page.evaluate(
        ({ stripSel: s, buttonSel: bs }) => {
          const strip = document.querySelector(s);
          const button = document.querySelector(bs);
          return {
            strip: getComputedStyle(strip).cursor,
            button: getComputedStyle(button).cursor,
            stripTouch: getComputedStyle(strip).touchAction,
            buttonTouch: getComputedStyle(button).touchAction
          };
        },
        { stripSel, buttonSel }
      );
      expect(cursors.strip, `${stripSel}: the strip must advertise the drag`).toBe('col-resize');
      expect(cursors.button, `${buttonSel}: the chevron must advertise the drag too, not a click`).toBe('col-resize');
      // Without `touch-action: none` the browser claims a touch drag
      // as a scroll and `pointermove` never arrives.
      expect(cursors.stripTouch, `${stripSel}: touch drag must not be stolen by scroll`).toBe('none');
      expect(cursors.buttonTouch, `${buttonSel}: touch drag must not be stolen by scroll`).toBe('none');
    }

    // And it is actually hittable — an occluded control passes every
    // assertion above and is still unusable. Sampled at the strip's
    // CENTRE, which is where the chevron sits and therefore where a
    // user aims.
    for (const sel of [LEFT_HANDLE, RIGHT_HANDLE]) {
      const hit = await page.evaluate((s) => {
        const strip = document.querySelector(s);
        const r = strip.getBoundingClientRect();
        const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        if (!el) return 'nothing';
        // Whatever is on top must be the handle or inside it. At the
        // strip's centre that is the chevron's icon, so the test asks
        // "is the handle in the hit chain" rather than "is the strip
        // the top node" — the point is that nothing from the CENTRE is
        // in the chain, which is what the occlusion defect put there.
        for (let n = el; n; n = n.parentElement) {
          if (n === strip) return `${n.tagName} ${n.getAttribute('class') || ''} — via ${el.tagName}`;
        }
        return `outside: ${el.tagName} ${el.getAttribute('class') || ''}`;
      }, sel);
      expect(hit, `${sel} must be the topmost element on its own surface — something is painted over it`).toContain(
        'sidebar-handle'
      );
    }
  });

  test('the three controls name their own side', async ({ page }) => {
    // Two separators and two chevrons are four focusable controls in
    // the same view. If they share an accessible name, a screen-reader
    // user hears four identical things and cannot tell which panel any
    // of them acts on. Read from the live DOM in the page's own
    // locale — this is what a screen reader announces.
    const names = await page.evaluate(
      ({ leftStripSel, leftButtonSel, rightStripSel, rightButtonSel }) => {
        const read = (sel) => {
          const el = document.querySelector(sel);
          return el ? el.getAttribute('aria-label') : null;
        };
        return {
          leftStrip: read(leftStripSel),
          leftButton: read(leftButtonSel),
          rightStrip: read(rightStripSel),
          rightButton: read(rightButtonSel),
          lang: document.documentElement.lang || null
        };
      },
      {
        leftStripSel: LEFT_HANDLE,
        leftButtonSel: LEFT_HANDLE_BUTTON,
        rightStripSel: RIGHT_HANDLE,
        rightButtonSel: RIGHT_HANDLE_BUTTON
      }
    );

    for (const [key, value] of Object.entries(names)) {
      if (key === 'lang') continue;
      expect(value, `${key} must carry an accessible name`).toBeTruthy();
    }
    // Every name is distinct — no two controls may share one.
    const all = [names.leftStrip, names.leftButton, names.rightStrip, names.rightButton];
    expect(new Set(all).size, `all four names must differ, got ${JSON.stringify(all)}`).toBe(4);
    // And they name the side, so the difference is meaningful rather
    // than incidental.
    expect(names.leftStrip).not.toBe(names.rightStrip);
    expect(names.leftButton).not.toBe(names.rightButton);
  });

  test('dragging the left handle resizes the left and the centre correspondingly', async ({ page }) => {
    const before = await measure(page);
    // The strip is the left panel's RIGHT edge, so +120 slides it right
    // and the panel grows by 120 — at the centre's expense.
    await dragHandle(page, LEFT_HANDLE, 120, LEFT);
    const after = await measure(page);

    expect(after.left.width).toBeGreaterThan(before.left.width + 100);
    // The exchange is one-for-one and in opposite directions: every
    // pixel the left takes is a pixel the centre loses. Asserting the
    // signs rather than "both grew" is what caught a drag that moved
    // the panel the wrong way.
    const leftDelta = after.left.width - before.left.width;
    const centreDelta = after.centre.width - before.centre.width;
    expect(centreDelta).toBeLessThan(0);
    expect(Math.abs(leftDelta + centreDelta)).toBeLessThanOrEqual(2);
    // The right did not move.
    expect(after.right.width).toBe(before.right.width);
    expect(after.scrollWidth, 'no horizontal overflow after a left drag').toBeLessThanOrEqual(after.viewport);
  });

  test('dragging the right handle resizes the right and the centre correspondingly', async ({ page }) => {
    const before = await measure(page);
    // The right panel's strip is its LEFT edge, so -120 slides it left
    // and the panel grows by 120.
    await dragHandle(page, RIGHT_HANDLE, -120, RIGHT);
    const after = await measure(page);

    expect(after.right.width).toBeGreaterThan(before.right.width + 100);
    const rightDelta = after.right.width - before.right.width;
    const centreDelta = after.centre.width - before.centre.width;
    expect(centreDelta).toBeLessThan(0);
    expect(Math.abs(rightDelta + centreDelta)).toBeLessThanOrEqual(2);
    expect(after.left.width).toBe(before.left.width);
    expect(after.scrollWidth).toBeLessThanOrEqual(after.viewport);
  });

  // The collapsed layout. A flex `gap` sits between the ITEMS, so a
  // collapsed 50 px rail used to be separated from the content by a
  // full 8 px channel on each side — the spacing belongs to the
  // panel, and a collapsed panel owns none of it.
  test('a collapsed rail sits flush against the centre', async ({ page }) => {
    await page.evaluate(() => {
      localStorage.setItem('sidebarOpen', 'false');
      localStorage.setItem('sidebarOpenRight', 'false');
    });
    await page.reload({ waitUntil: 'load', timeout: 30000 });
    await page.waitForSelector(QUICK_HELP_GRID_ITEM, { timeout: 15000 });
    await waitForWidthSettled(page, [LEFT, RIGHT]);

    const m = await measure(page);
    // A collapsed rail is exactly as wide as the control it carries —
    // not wider. The extra 26 px used to be a band of empty panel on
    // the outer side of the chevron, and it read as a stray strip
    // rather than as a collapsed panel. The width is derived from the
    // handle, so the two cannot drift apart.
    expect(m.left.width, 'the left rail is exactly its handle').toBe(m.leftHandle.width);
    expect(m.right.width, 'the right rail is exactly its handle').toBe(m.rightHandle.width);
    // The grip rules are what says "this edge drags". They stay on a
    // collapsed rail — the user asked for them to survive it — so the
    // collapsed control still reads as a splitter and not as a button
    // that happens to sit on the panel's edge.
    const grip = await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      return {
        before: getComputedStyle(el, '::before').content,
        after: getComputedStyle(el, '::after').content
      };
    }, LEFT_HANDLE);
    expect(grip, 'the grip rules survive the collapse').not.toBeNull();
    expect(grip.before, 'the grip rules survive the collapse').not.toBe('none');
    expect(grip.after, 'the grip rules survive the collapse').not.toBe('none');
    expect(
      m.centre.left,
      `no channel between the left rail and the centre: rail ends at ${m.left.right}, centre starts at ${m.centre.left}`
    ).toBe(m.left.right);
    expect(
      m.centre.right,
      `no channel between the centre and the right rail: centre ends at ${m.centre.right}, rail starts at ${m.right.left}`
    ).toBe(m.right.left);
    // The space the channels gave back is now the centre's.
    expect(m.scrollWidth).toBeLessThanOrEqual(m.viewport);
  });

  // The handle must stay on the panel's INNER edge in both states. The
  // left panel used to hide its content with `display: none` when
  // collapsed, which left the handle as the sole flex child — and a
  // sole child lands first, so the handle jumped to the panel's outer
  // edge. A user who collapsed the panel and then decided to widen it
  // had to grab the opposite end from where they had clicked.
  test('the handle stays on the inner edge in both states', async ({ page }) => {
    await page.evaluate(() => {
      localStorage.setItem('sidebarOpen', 'true');
      localStorage.setItem('sidebarOpenRight', 'true');
    });
    await page.reload({ waitUntil: 'load', timeout: 30000 });
    await page.waitForSelector('[data-testid="sidebar-handle-left"]', { timeout: 15000 });
    await waitForWidthSettled(page, [LEFT, RIGHT]);

    const openLeft = await measure(page);
    expect(
      openLeft.leftHandle.left,
      'open: the left handle must be inside its panel, at the inner edge'
    ).toBeGreaterThan(openLeft.left.left);
    // One pixel of slack: the panel's 1 px border sits outside the
    // strip's box.
    expect(
      Math.abs(openLeft.rightHandle.left - openLeft.right.left),
      'open: the right handle must be at its panel inner edge'
    ).toBeLessThanOrEqual(1);

    // Collapse the left and re-measure.
    await page.locator(LEFT_HANDLE_BUTTON).click();
    // The collapse animates; the measurement below asserts the final
    // collapsed geometry.
    await waitForWidthSettled(page, LEFT);
    const collapsedLeft = await measure(page);
    // A collapsed rail IS its handle, so "not on the outer edge" is no
    // longer a question the geometry can ask: the rail is exactly as
    // wide as the control. What must hold is that the control reaches
    // the panel's INNER edge — the same 1 px of slack as the open
    // state, the panel's border box including the 1 px right border
    // while the handle's box does not.
    expect(collapsedLeft.left.width, 'the collapsed rail is exactly its handle').toBe(collapsedLeft.leftHandle.width);
    expect(
      Math.abs(collapsedLeft.leftHandle.right - collapsedLeft.left.right),
      'collapsed: the left handle must reach the panel inner edge'
    ).toBeLessThanOrEqual(1);

    await page.locator(RIGHT_HANDLE_BUTTON).click();
    await waitForWidthSettled(page, RIGHT);
    const collapsedBoth = await measure(page);
    expect(
      Math.abs(collapsedBoth.rightHandle.left - collapsedBoth.right.left),
      'collapsed: the right handle must stay on its inner edge'
    ).toBeLessThanOrEqual(1);
  });

  // A collapse the user cannot keep. The two open keys used to store
  // opposite polarities — the left "open", the right "collapsed" — so
  // `'true'` was an open left panel and a collapsed right one. Nothing
  // noticed, because each side read back its own polarity: the round
  // trip closed on the key that wrote it, and a stored `'true'` on the
  // right rendered a collapsed panel to anyone reading the key by its
  // name. This is the user's path — collapse, reload, look.
  test('a collapse survives a reload on both sides, and "true" means open', async ({ page }) => {
    await page.evaluate(() => {
      localStorage.setItem('sidebarOpen', 'true');
      localStorage.setItem('sidebarOpenRight', 'true');
    });
    await page.reload({ waitUntil: 'load', timeout: 30000 });
    await page.waitForSelector('[data-testid="sidebar-handle-left"]', { timeout: 15000 });
    await waitForWidthSettled(page, [LEFT, RIGHT]);

    const openState = async () => {
      const m = await measure(page);
      return { left: m.left.width, right: m.right.width, stored: await storedOpen(page) };
    };

    let s = await openState();
    expect(s.left, 'a stored "true" must render the left panel open').toBeGreaterThan(300);
    expect(s.right, 'a stored "true" must render the right panel open').toBeGreaterThan(300);

    // Collapse each side with the chevron, then reload. Both must come
    // back collapsed.
    await page.locator(LEFT_HANDLE_BUTTON).click();
    // The collapse persists its state; the assertion waits for the
    // write rather than assuming it has landed.
    await expect
      .poll(async () => (await storedOpen(page)).left, {
        timeout: 15000
      })
      .toBe('false');

    await page.locator(RIGHT_HANDLE_BUTTON).click();
    await expect
      .poll(async () => (await storedOpen(page)).right, {
        timeout: 15000
      })
      .toBe('false');

    // The document's own load event, not `networkidle`: this test reads
    // the panels' geometry and the stored keys, never a late request, and
    // both reloads below wait for exactly those — the handles, then the
    // panels at rest.
    await page.reload({ waitUntil: 'load', timeout: 30000 });
    await page.waitForSelector('[data-testid="sidebar-handle-left"]', { timeout: 15000 });
    await waitForWidthSettled(page, [LEFT, RIGHT]);
    const collapsed = await measure(page);
    expect(collapsed.left.width, 'the left stays collapsed across a reload').toBe(collapsed.leftHandle.width);
    expect(collapsed.right.width, 'the right stays collapsed across a reload').toBe(collapsed.rightHandle.width);

    // And expanding round-trips the other way.
    await page.locator(LEFT_HANDLE_BUTTON).click();
    await page.locator(RIGHT_HANDLE_BUTTON).click();
    // The expansions persist their state; wait for both writes.
    // Expanding stores "true" on both keys.
    await expect
      .poll(() => storedOpen(page), { timeout: 15000 })
      .toEqual({
        left: 'true',
        right: 'true'
      });

    await page.reload({ waitUntil: 'load', timeout: 30000 });
    await page.waitForSelector('[data-testid="sidebar-handle-left"]', { timeout: 15000 });
    await waitForWidthSettled(page, [LEFT, RIGHT]);
    s = await openState();
    expect(s.left, 'the left comes back open').toBeGreaterThan(300);
    expect(s.right, 'the right comes back open').toBeGreaterThan(300);
  });

  // An overflow that only appears on hover slips straight through a
  // suite that never hovers. This one was real: the navbar tooltips
  // were centred on their button and `white-space: nowrap`, so in
  // French "Déconnexion" spanned 1839..1929 at a 1920 px viewport —
  // 9 px past the edge, visible only while hovered.
  test('nothing overflows the viewport with a tooltip hovered, in the longest locale', async ({ page }) => {
    // French carries the longest labels in the set; the assertion is
    // about the viewport, not about one translation.
    await page.evaluate(() => {
      localStorage.setItem('userLocale', 'fr');
      localStorage.setItem('sidebarOpen', 'false');
      localStorage.setItem('sidebarOpenRight', 'true');
    });
    // The document's own load event, not `networkidle`: on a non-English
    // locale the right sidebar's FAQ translation can stay pending long
    // after the navbar and the panels are up (measured 16–25 s on the
    // venue for a locale it does not answer from cache), and this test
    // reads neither it nor any other late request. Each thing it reads
    // waits for itself below.
    await page.reload({ waitUntil: 'load', timeout: 30000 });
    // The adoption pin (#1891): a deployment whose VUE_APP_AVAILABLE_LOCALES
    // whitelist drops 'fr' silently falls back to 'en', whose shorter
    // tooltips render — the overflow assert below would then measure
    // English geometry and pass vacuously, the exact hole #1874 closed in
    // welcome-banner. Prove the seed landed before measuring against it.
    await assertAdoptedLocale(page, 'french tooltip overflow', 'fr');
    await page.waitForSelector('[data-test-id="nav-right"] [data-test-id^="nav-icon-btn-"]', { timeout: 15000 });
    // The tooltip labels are laid out by now, so the reach measured below
    // is the label's own — the overflow claim is about its width.
    await waitForFontsLoaded(page);
    await waitForWidthSettled(page, [LEFT, RIGHT]);

    const buttons = page.locator('[data-test-id="nav-right"] [data-test-id^="nav-icon-btn-"]');
    const count = await buttons.count();
    expect(count, 'the navbar should have icon buttons to hover').toBeGreaterThan(0);

    for (let i = 0; i < count; i++) {
      await buttons.nth(i).hover();
      // The tooltip fades in over a 0.2 s transition and only becomes
      // measurable once it leaves `visibility: hidden` — the state the
      // overflow read below is about.
      await expect(buttons.nth(i).locator('[data-test-id^="nav-tooltip-"]')).toBeVisible({ timeout: 15000 });
      const r = await page.evaluate(() => {
        const vp = window.innerWidth;
        const offenders = [];
        document.querySelectorAll('body *').forEach((el) => {
          const cs = getComputedStyle(el);
          if (cs.position === 'fixed' || cs.visibility === 'hidden' || cs.display === 'none') return;
          const b = el.getBoundingClientRect();
          if (b.width === 0 || b.height === 0) return;
          if (b.right > vp + 0.5) {
            offenders.push({
              tag: el.tagName,
              cls: (el.getAttribute('class') || '').slice(0, 30),
              right: Math.round(b.right)
            });
          }
        });
        return { vp, scrollW: document.documentElement.scrollWidth, offenders: offenders.slice(0, 5) };
      });
      expect(r.offenders, `button ${i} hovered: nothing may reach past the ${r.vp} px viewport`).toEqual([]);
      expect(r.scrollW, `button ${i} hovered: the document must not have widened`).toBeLessThanOrEqual(r.vp);
    }
  });

  // The decorative wave band's box must span the welcome panel's
  // padding box exactly — no bleed past either edge. The banner
  // underneath, by contrast, is full-bleed by design (`width: calc(100%
  // + 2*--space-lg)` plus two negative margins, in flow, so the panel
  // has to clip the banner's overshoot).
  //
  // Three invariants, in three viewport bands:
  //
  //   A. At the file's 1920×900 default the waves' `::after` resolves
  //      to used `margin-left: 0`, used `margin-right: 0`, and used
  //      width equal to the panel's client width (±1 px). The defect
  //      the prior version of this test guarded — "48 px too wide on
  //      one side" — is now stated as the positive "band spans the
  //      panel and overshoots neither edge".
  //
  //   B. Below 1299 px the app strips the overlay's padding
  //      (`@media (max-width: 1299px) { .quick-help-overlay { padding: 0 } }`),
  //      so the banner's bleed becomes real (its box reports past
  //      the overlay's content box on both sides by exactly the
  //      --space-lg token). Measured here rather than trusted.
  //
  //   C. At 2400 and 3200 the height cap binds (the band would want
  //      more than 320 px tall) while its width still tracks the panel,
  //      and the panel draws no horizontal scrollbar with the banner
  //      left in.
  //
  // What this file does NOT assert is the overlay's `overflow-x` — the
  // property doing the clipping. That belongs to the welcome-panel
  // describe in `responsive-layout.spec.js`, which asserts it at 8
  // viewports in both themes with its preconditions hard. It used to be
  // restated here at four widths in one theme; the two states are the
  // same geometry (measured: panel clientWidth 1150 px at 1920, 1024 px
  // at 1024, and the same in both specs at every width they share), and
  // `overflow-x` is a declared property with no width- or state-dependent
  // rule — `hidden` in all 13 states measured across 414..3200 px, both
  // sidebar configurations and both themes. One owner, stated once.
  test('the waves span the panel and the panel clips what bleeds', async ({ page }) => {
    // The Living Intelligence visual layer has to be on for the ::after to
    // render at all (otherwise `getComputedStyle(..., '::after').width` is
    // "auto" and parseFloat returns 0 — every assertion here would fail for
    // an unrelated reason). Asserted rather than skipped: a `return` here
    // leaves this test green having measured nothing, which is the failure
    // mode the companion describe in `responsive-layout.spec.js` — the owner
    // of the same precondition, over the shared read — used to share.
    const visualOn = await readVisualLayerState(page);
    expect(visualOn.hasOverlay, 'the welcome overlay should be present on /chat').toBe(true);
    expect(visualOn.visualOn, 'data-visual="on" must be set for the wave band to render').toBe(true);
    expect(visualOn.gliOn, 'the dashboard wrapper must be an ancestor of the panel').toBe(true);

    // (A) — 1920×900 from `beforeEach`. The clamped-band regression
    // was invisible at this width (panel ≈ 1150 px, below the
    // 320 × 1800/356 ≈ 1617.97 px clamp). The wide-viewport case
    // in (C) below is the one that exercises the clamp.
    const a = await page.evaluate(() => {
      const overlay = document.querySelector('[data-testid="quick-help-overlay"]');
      if (!overlay) return { none: true };
      const after = getComputedStyle(overlay, '::after');
      return {
        none: false,
        afterMarginLeft: parseFloat(after.marginLeft) || 0,
        afterMarginRight: parseFloat(after.marginRight) || 0,
        afterWidth: parseFloat(after.width) || 0,
        panelClientWidth: overlay.clientWidth
      };
    });
    expect(a.none, 'the welcome overlay should be readable at the file default viewport').toBe(false);
    // The wave band's box overshoots neither edge after the fix:
    expect(
      Math.abs(a.afterMarginLeft),
      `the waves' used margin-left must be 0 px (the round-2 fix dropped the ` +
        `over-constrained -24 px); got ${a.afterMarginLeft}px`
    ).toBeLessThanOrEqual(0.5);
    expect(
      Math.abs(a.afterMarginRight),
      `the waves' used margin-right must be 0 px (the round-2 fix dropped the ` +
        `over-constrained -24 px); got ${a.afterMarginRight}px`
    ).toBeLessThanOrEqual(0.5);
    expect(
      Math.abs(a.afterWidth - a.panelClientWidth),
      `the waves' used width (${a.afterWidth}px) must equal the panel's client width ` +
        `(${a.panelClientWidth}px) ±1 px — the band spans the panel exactly`
    ).toBeLessThanOrEqual(1);
    // (B) — switch to 1024×800 (overlay padding stripped by the
    // @media (max-width: 1299px) rule). At this width the banner's
    // box really DOES extend past the overlay's content box by
    // --space-lg on each side; the assertion turns the rule from
    // "trust the computed value" into a measurement.
    await page.setViewportSize({ width: 1024, height: 800 });
    await waitForWidthSettled(page, [LEFT, RIGHT]);

    const spaceLg =
      parseFloat(
        await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--space-lg'))
      ) || 24;

    const b = await page.evaluate(() => {
      const overlay = document.querySelector('[data-testid="quick-help-overlay"]');
      const banner = overlay ? overlay.querySelector('[data-testid="quick-help-banner"]') : null;
      if (!overlay || !banner) return { none: true };
      const oRect = overlay.getBoundingClientRect();
      const bRect = banner.getBoundingClientRect();
      return {
        none: false,
        overlayLeft: oRect.left,
        overlayRight: oRect.right,
        overlayPadding: getComputedStyle(overlay).padding,
        bannerLeft: bRect.left,
        bannerRight: bRect.right
      };
    });
    expect(b.none, 'overlay and banner should be readable at 1024×800').toBe(false);
    expect(
      b.overlayPadding,
      `at 1024×800 the overlay's padding must be stripped by ` +
        `@media (max-width: 1299px); got padding=${b.overlayPadding}`
    ).toBe('0px');
    const rightBleed = b.bannerRight - b.overlayRight;
    const leftBleed = b.bannerLeft - b.overlayLeft;
    expect(
      rightBleed,
      `the banner's box must bleed past the panel's right edge by ≈ --space-lg ` +
        `(${spaceLg}px) at 1024×800 (the @media (max-width: 1299px) rule strips the ` +
        `overlay's padding, so the intentional +48 px width no longer has padding to ` +
        `absorb it); measured right bleed = ${rightBleed}px`
    ).toBeGreaterThanOrEqual(spaceLg - 2);
    expect(leftBleed, `same on the left side; measured left bleed = ${leftBleed}px`).toBeLessThanOrEqual(
      -(spaceLg - 2)
    );
    // And the clipper is what keeps the bleed from becoming a scrollbar —
    // the WELCOME OVERLAY's `overflow-x`, owned by the welcome-panel
    // describe in `responsive-layout.spec.js` (8 viewports x 2 themes,
    // asserted with its preconditions hard rather than skipped). Not
    // restated here.

    // (C) — wide viewports that exercise the height cap. With
    // `inset: auto 0 0; width: auto` and `max-height: 320px`, the
    // band's width is not pinned to the panel's — the cap
    // re-transfers the aspect ratio from the height to the width,
    // and the band resolves to 320 × 1800/356 ≈ 1617.97 px and
    // stops there. The user's screenshot was caught at 1920 with
    // the sidebars collapsed (panel ≈ 1872 px). Repeating the band
    // assertion at 2400 and 3200 makes the regression structurally
    // visible — a band that tracks the panel reads at panel width
    // here, not at 1617.97 px.
    //
    // The block widens the viewport on the state `beforeEach` already set —
    // both sidebars open at their defaults. Note that `beforeEach` opened the
    // LEFT panel (`sidebarOpen: 'true'`) and removed the RIGHT key, which
    // leaves the right panel at its default too, not collapsed; measured at
    // 2400 the panel is 2056 px (2400 - 24 chrome - 320 right), and at 3200
    // it is 2856. The CSS doesn't gate the band's behaviour on viewport
    // width — the cap binds at any width that resolves to a band-height
    // above 320 px.
    for (const wide of [2400, 3200]) {
      await page.setViewportSize({ width: wide, height: 900 });
      await waitForWidthSettled(page, [LEFT, RIGHT]);

      const c = await page.evaluate(() => {
        const overlay = document.querySelector('[data-testid="quick-help-overlay"]');
        if (!overlay) return { none: true };
        const after = getComputedStyle(overlay, '::after');
        return {
          none: false,
          afterWidth: parseFloat(after.width) || 0,
          afterHeight: parseFloat(after.height) || 0,
          panelClientWidth: overlay.clientWidth,
          scrollWidth: overlay.scrollWidth
        };
      });
      expect(c.none, `the welcome overlay should be readable at ${wide}px`).toBe(false);
      // The maximum band height any platform should hand the user:
      const maxBandHeight = 320;
      expect(
        Math.abs(c.afterWidth - c.panelClientWidth),
        `at viewport width ${wide} (panel = ${c.panelClientWidth}px, layer on), ` +
          `the wave ::after's used width (${c.afterWidth}px) must equal the panel's ` +
          `client width ±1 px. The defect that hid before the panel got past ` +
          `~1618 px is "max-height: 320 re-transfers the aspect ratio to the width, ` +
          `and the band stops at 320 × 1800/356 ≈ 1617.97 px". With width: 100% ` +
          `and inset: auto auto 0 0, the band tracks the panel at every size.`
      ).toBeLessThanOrEqual(1);
      // The height may be capped — verify the cap actually binds
      // here, not the width.
      expect(
        c.afterHeight,
        `at viewport width ${wide}, the ::after's used height (${c.afterHeight}px) ` +
          `must be ≤ ${maxBandHeight}px (the cap is supposed to bind — that is what ` +
          `makes the band stop growing vertically past wide panels).`
      ).toBeLessThanOrEqual(maxBandHeight + 0.5);
      // And no horizontal scrollbar: the banner is NOT hidden for this
      // read, so it also proves the panel absorbs the banner's own bleed at
      // a wide viewport — a state the wave-only read in
      // `responsive-layout.spec.js` deliberately does not cover. The
      // measurability is pinned by the c.none assert above (same read, same
      // element), so this assert runs unconditionally.
      expect(
        c.scrollWidth,
        `at viewport ${wide}, overlay.scrollWidth (${c.scrollWidth}px) must be <= ` +
          `overlay.clientWidth (${c.panelClientWidth}px); overflow=${c.scrollWidth - c.panelClientWidth}px`
      ).toBeLessThanOrEqual(c.panelClientWidth);
    }
  });

  test('a drag that starts on the chevron resizes the panel', async ({ page }) => {
    // The gesture the user actually performs. The chevron is 24 px
    // wide in a 24 px strip, so a press on the only visible control
    // targets the button — and an earlier revision of the handle
    // refused exactly that press, which made the feature unreachable
    // for anyone aiming at it. The suite stayed green throughout
    // because its helper grabbed the strip above the chevron and
    // never exercised this path.
    for (const [, buttonSel, panelKey, dx] of [
      [LEFT_HANDLE, LEFT_HANDLE_BUTTON, 'left', 120],
      [RIGHT_HANDLE, RIGHT_HANDLE_BUTTON, 'right', -120]
    ]) {
      const before = (await measure(page))[panelKey].width;
      const btn = await page.locator(buttonSel).boundingBox();
      const startX = btn.x + btn.width / 2;
      const startY = btn.y + btn.height / 2;

      await page.mouse.move(startX, startY);
      await page.mouse.down();
      for (let i = 1; i <= 5; i++) {
        await page.mouse.move(startX + (dx * i) / 5, startY);
      }
      await page.mouse.up();
      // The drag animates the panel width; the measurement must see
      // the transition's end.
      await waitForWidthSettled(page, panelKey === 'left' ? LEFT : RIGHT);

      const after = (await measure(page))[panelKey].width;
      expect(after, `${panelKey}: a drag begun on the chevron must resize (was ${before})`).toBeGreaterThan(
        before + 100
      );
      // …and must not also have collapsed it.
      expect(after, `${panelKey}: the drag must not have collapsed the panel`).toBeGreaterThan(100);
    }
  });

  test('a press on the chevron that never travels collapses instead of resizing', async ({ page }) => {
    for (const [, buttonSel, panelKey] of [
      [LEFT_HANDLE, LEFT_HANDLE_BUTTON, 'left'],
      [RIGHT_HANDLE, RIGHT_HANDLE_BUTTON, 'right']
    ]) {
      const before = (await measure(page))[panelKey].width;
      const btn = await page.locator(buttonSel).boundingBox();
      const x = btn.x + btn.width / 2;
      const y = btn.y + btn.height / 2;

      // A click with a sub-threshold wobble, which is what a real hand
      // does. It must read as a click, not as a 2 px drag.
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 2, y);
      await page.mouse.move(x + 1, y);
      await page.mouse.up();
      // The collapse animates; the width comparison must see the
      // transition's end, not a mid-flight frame.
      await waitForWidthSettled(page, panelKey === 'left' ? LEFT : RIGHT);

      expect(
        (await measure(page))[panelKey].width,
        `${panelKey}: the click should have collapsed the panel`
      ).toBeLessThan(before);

      // Reopen, and confirm the panel returns to the width it had — a
      // wobble that leaked a resize would have moved it.
      await page.locator(buttonSel).click();
      await waitForWidthSettled(page, panelKey === 'left' ? LEFT : RIGHT);
      expect((await measure(page))[panelKey].width, `${panelKey}: the wobble must not have resized the panel`).toBe(
        before
      );
    }
  });

  test('a drag that ends over the chevron does not also collapse', async ({ page }) => {
    // The browser fires a `click` on the chevron after a drag that
    // began there, so without suppression the panel would be resized
    // and collapsed in one gesture.
    for (const [handleSel, panelKey, dx] of [
      [LEFT_HANDLE, 'left', 120],
      [RIGHT_HANDLE, 'right', -120]
    ]) {
      const before = (await measure(page))[panelKey].width;
      // `dragHandle` already waits for the panel width to settle, so
      // the geometry read below sees the transition's end.
      await dragHandle(page, handleSel, dx, panelKey === 'left' ? LEFT : RIGHT);
      const after = (await measure(page))[panelKey].width;
      expect(after, `${panelKey}: a drag ending on the chevron must not collapse it`).toBeGreaterThan(before + 100);
    }
  });

  test('the handle is keyboard-operable from both sides', async ({ page }) => {
    // The arrow keys move the strip in screen space and the panel
    // follows: ArrowRight widens a LEFT panel (the strip is its right
    // edge) and narrows a RIGHT panel (the strip is its left edge).
    // The same convention has to hold for the drag — asserting that one
    // direction widens on both sides is what let the two drift apart
    // once already.
    for (const [sel, panelKey, widenKey] of [
      [LEFT_HANDLE, 'left', 'ArrowRight'],
      [RIGHT_HANDLE, 'right', 'ArrowLeft']
    ]) {
      const before = (await measure(page))[panelKey].width;
      await page.locator(sel).focus();
      await page.keyboard.press(widenKey);
      // The keyboard resize animates like a drag; wait for the width
      // to settle before reading it.
      await waitForWidthSettled(page, panelKey === 'left' ? LEFT : RIGHT);
      const widened = (await measure(page))[panelKey].width;
      expect(widened, `${sel}: ${widenKey} must widen the panel (was ${before})`).toBeGreaterThan(before);

      const narrowKey = widenKey === 'ArrowRight' ? 'ArrowLeft' : 'ArrowRight';
      await page.keyboard.press(narrowKey);
      await waitForWidthSettled(page, panelKey === 'left' ? LEFT : RIGHT);
      const narrowed = (await measure(page))[panelKey].width;
      expect(narrowed, `${sel}: ${narrowKey} must narrow it back to ${before}`).toBeLessThan(widened);
    }
  });

  test('the chevron collapses, and expanding returns the panel to its previous width', async ({ page }) => {
    for (const [, buttonSel, panelKey] of [
      [LEFT_HANDLE, LEFT_HANDLE_BUTTON, 'left'],
      [RIGHT_HANDLE, RIGHT_HANDLE_BUTTON, 'right']
    ]) {
      const before = (await measure(page))[panelKey].width;

      await page.locator(buttonSel).click();
      // The collapse animates; the width comparisons assert the final
      // geometry on both sides of it.
      await waitForWidthSettled(page, panelKey === 'left' ? LEFT : RIGHT);
      const collapsed = await measure(page);
      expect(collapsed[panelKey].width, `${panelKey} should be collapsed`).toBeLessThan(before);

      await page.locator(buttonSel).click();
      await waitForWidthSettled(page, panelKey === 'left' ? LEFT : RIGHT);
      const expanded = await measure(page);
      expect(
        expanded[panelKey].width,
        `${panelKey} must return to the width it had before collapsing (${before})`
      ).toBe(before);
      // Collapsing gives the centre room, so expanding takes it back.
      expect(
        expanded.centre.width,
        'the centre must give up the room it gained while the panel was collapsed'
      ).toBeLessThan(collapsed.centre.width);
    }
  });

  test('double-click restores that side default width', async ({ page }) => {
    for (const [handleSel, panelKey, expected] of [
      [LEFT_HANDLE, 'left', 450],
      [RIGHT_HANDLE, 'right', 320]
    ]) {
      // Move away from the default so the restore is observable.
      await dragHandle(page, handleSel, panelKey === 'left' ? 150 : -150, panelKey === 'left' ? LEFT : RIGHT);
      expect((await measure(page))[panelKey].width, `${panelKey} should have moved off its default`).not.toBe(expected);

      // Double-click the STRIP, off the button. `locator.dblclick()`
      // aims at the element's centre, which is where the chevron sits
      // — so it would exercise the button's click handler (collapse)
      // rather than the strip's restore gesture, and the two clicks
      // toggle the panel instead of restoring it.
      const box = await page.locator(handleSel).boundingBox();
      await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 4);
      // The restore animates; the assertion compares the final width
      // against the exact default.
      await waitForWidthSettled(page, panelKey === 'left' ? LEFT : RIGHT);
      expect((await measure(page))[panelKey].width, `${panelKey} default should be ${expected}`).toBe(expected);
    }
  });

  test('a width restored from storage is clamped to the current viewport, not applied blind', async ({ page }) => {
    // A width that is legal at 2400 px and not affordable at 1400 px.
    await page.setViewportSize({ width: 2400, height: 900 });
    // The panels reflow for the new viewport; the drag's `before`
    // baseline must come from the settled geometry.
    await waitForWidthSettled(page, [LEFT, RIGHT]);
    await dragHandle(page, LEFT_HANDLE, 300, LEFT);
    const wide = await measure(page);
    expect(wide.left.width, 'the wide-viewport drag should have widened the left').toBeGreaterThan(500);
    // The right was never dragged, so it has no stored width of its
    // own — read it with the same fallback the app uses, or the
    // baseline below is understated and "something had to give" cannot
    // be evaluated.
    const stored = await page.evaluate(
      ({ defaultRight }) => ({
        left: Number(localStorage.getItem('sidebarWidthLeft')),
        right: Number(localStorage.getItem('sidebarWidthRight')) || defaultRight
      }),
      { defaultRight: 320 }
    );
    expect(stored.left).toBe(wide.left.width);

    // Same stored value, narrower viewport. The clamp has to run on the
    // way IN — a drag has live geometry to clamp against, a restore
    // from storage does not.
    await page.setViewportSize({ width: 1400, height: 900 });
    await page.reload({ waitUntil: 'load', timeout: 30000 });
    await page.waitForSelector(QUICK_HELP_GRID_ITEM, { timeout: 15000 });
    // The restore path renders through the 0.3 s transition; the
    // clamp assertions below read the settled geometry.
    await waitForWidthSettled(page, [LEFT, RIGHT]);

    const m = await measure(page);
    // The invariant is a property of the PAIR, not of one side. Which
    // side yields is not fixed: at 1400 px a stored pair of 600/480
    // resolves to 600/296 — the left keeps its width and the right gives
    // way — because the two clamps settle by summing to exactly the
    // viewport's budget. Asserting the left in particular turned this
    // test red against correct behaviour.
    const reserved = m.left.width + m.right.width;
    expect(
      m.centre.width,
      `the centre must keep its ${CENTRE_MIN_WIDTH} px usable minimum (left=${m.left.width}, right=${m.right.width})`
    ).toBeGreaterThanOrEqual(CENTRE_MIN_WIDTH);
    expect(
      reserved,
      `the two panels reserved ${reserved} px at ${m.viewport}; the budget for them is ${m.viewport - CENTRE_MIN_WIDTH} px`
    ).toBeLessThanOrEqual(m.viewport - CENTRE_MIN_WIDTH);
    // Something had to give — the stored total does not fit at 1400 px.
    expect(
      reserved,
      `stored total was ${stored.left + stored.right} px; applying it blind would have left the centre at ` +
        `${m.viewport - (stored.left + stored.right)} px`
    ).toBeLessThan(stored.left + stored.right);
    expect(m.scrollWidth).toBeLessThanOrEqual(m.viewport);

    // And the stored width is intact: the clamp is a rendering bound,
    // not a rewrite. Widening the viewport back gives the panel what
    // the user chose.
    await page.setViewportSize({ width: 2400, height: 900 });
    await page.reload({ waitUntil: 'load', timeout: 30000 });
    await page.waitForSelector(QUICK_HELP_GRID_ITEM, { timeout: 15000 });
    await waitForWidthSettled(page, [LEFT, RIGHT]);
    expect(
      (await measure(page)).left.width,
      `the stored ${stored.left} px must come back at 2400 px — the clamp must not have overwritten it`
    ).toBe(stored.left);
  });

  // The real risk. Widening the window must never hand the centre LESS
  // room. With the widths user-controlled that is no longer true by
  // construction, so it is measured rung by rung — including rungs
  // reached with a user-set width rather than the shipped default.
  //
  // The ladder splits into two bands, and the split is the finding.
  // Below IN_FLOW_MIN_WIDTH both panels are off-canvas and reserve
  // nothing, so the centre is the viewport less its padding. At and
  // above it they are in-flow reservations, so the centre is the
  // viewport less whatever the pair settled on. Monotonicity holds
  // WITHIN each band and cannot hold across the boundary: crossing
  // 1399 -> 1400 turns two panels that reserved 0 px into two that
  // reserve up to their combined maximum. That step predates this
  // feature — the shipped defaults already produce it — so it is
  // measured and bounded rather than asserted away. What IS asserted
  // across the step is the thing that must never break: the centre
  // keeps its usable minimum and the page never overflows.
  //
  // One test per composition rather than three sweeps inside one: a
  // sweep is a page reload per rung, so a single failure would
  // otherwise hide which composition caused it and eat the timeout.
  async function sweepLadder(page, label, seedWidths) {
    const LADDER = [414, 769, 1024, 1280, 1400, 1600, 1920];
    const centres = [];
    const rows = [];

    for (const vp of LADDER) {
      await page.setViewportSize({ width: vp, height: 900 });
      // The panels reflow for the new viewport before the rung's
      // measurement is taken.
      await waitForWidthSettled(page, [LEFT, RIGHT]);
      await seedAndReload(page, seedWidths);

      const m = await measure(page);
      rows.push(`  ${vp}: centre=${m.centre.width} left=${m.left.width} right=${m.right.width} cols=${m.columnCount}`);
      centres.push({ vp, width: m.centre.width, left: m.left.width, right: m.right.width });

      expect(m.scrollWidth, `${label} ${vp}: page must not overflow horizontally`).toBeLessThanOrEqual(m.viewport);
      if (vp >= IN_FLOW_MIN_WIDTH) {
        expect(
          m.centre.width,
          `${label} ${vp}: with both panels in flow the centre must keep its ${CENTRE_MIN_WIDTH} px usable ` +
            `minimum (left=${m.left.width}, right=${m.right.width})`
        ).toBeGreaterThanOrEqual(CENTRE_MIN_WIDTH);
      } else {
        // Off-canvas: the panels reserve nothing, so the centre is the
        // viewport less its padding. A stored width leaking into the
        // layout here is exactly what this catches — a panel that is
        // off-canvas but still reserving 600 px shows up as a centre
        // far narrower than the viewport.
        expect(
          m.centre.width,
          `${label} ${vp}: off-canvas panels must reserve nothing, so the centre takes the viewport`
        ).toBeGreaterThan(vp - 64);
      }
      expect(
        m.columnCount,
        `${label} ${vp}: column count must follow the invariant floor((P+G)/(M+G)) clamped to [1,4]`
      ).toBe(expectedColumns(m.gridWidth, m.cardMin, m.gap));
    }

    // Monotonicity within each band, in the widening direction — the
    // direction the invariant is stated in.
    const band = (from, to) => centres.filter((c) => c.vp >= from && c.vp <= to);
    for (const [name, rungs] of [
      ['off-canvas', band(0, IN_FLOW_MIN_WIDTH - 1)],
      ['in flow', band(IN_FLOW_MIN_WIDTH, Infinity)]
    ]) {
      for (let i = 1; i < rungs.length; i++) {
        expect(
          rungs[i].width,
          `${label}: in the ${name} band the centre narrowed from ${rungs[i - 1].width} px at ${rungs[i - 1].vp} ` +
            `to ${rungs[i].width} px at ${rungs[i].vp} (left=${rungs[i].left}, right=${rungs[i].right}). ` +
            `Widening the window must never take room from the content.`
        ).toBeGreaterThanOrEqual(rungs[i - 1].width);
      }
    }

    // Across the boundary: the centre is still the viewport less what
    // the panels actually reserve on the far side of the step.
    const lastOffCanvas = centres.filter((c) => c.vp < IN_FLOW_MIN_WIDTH).pop();
    const firstInFlow = centres.find((c) => c.vp >= IN_FLOW_MIN_WIDTH);
    if (lastOffCanvas && firstInFlow) {
      const reserved = firstInFlow.left + firstInFlow.right;
      expect(
        firstInFlow.width,
        `${label}: crossing into in-flow the centre must still be the viewport less what the panels reserve. ` +
          `Reserved ${reserved} px at ${firstInFlow.vp}; the centre came out ${firstInFlow.width} px.`
      ).toBeGreaterThanOrEqual(firstInFlow.vp - reserved - 32);
    }

    // Printed so a report has the measured ladder, and so a failure
    // shows the whole thing rather than just the rung that tripped.
    console.log(
      `\n[${label}] stored left=${seedWidths.left} right=${seedWidths.right}\n` +
        `  breakpoint step: centre ${lastOffCanvas.width} px at ${lastOffCanvas.vp} -> ` +
        `${firstInFlow.width} px at ${firstInFlow.vp} (reserved ${firstInFlow.left + firstInFlow.right} px)\n` +
        rows.join('\n')
    );
  }

  test('ladder monotonic at both hard caps', async ({ page }) => {
    test.setTimeout(300000);
    await sweepLadder(page, 'both hard caps', { left: 600, right: 480 });
  });

  test('ladder monotonic with a wide left and a default right', async ({ page }) => {
    test.setTimeout(300000);
    // Asymmetric, and the subtle case: neither width is illegal on its
    // own, and the composition is one a user reaches by dragging the
    // left wider and never touching the right.
    await sweepLadder(page, 'wide left, default right', { left: 600, right: 320 });
  });

  test('ladder monotonic with a stored width far above any legal maximum', async ({ page }) => {
    test.setTimeout(300000);
    // Deliberately out of range on every side. If the restore path
    // applied a stored value without clamping, this is the width that
    // empties the centre — and it is the rung that fails first.
    await sweepLadder(page, 'out-of-range stored widths', { left: 4000, right: 4000 });
  });
});
