// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
const { test, expect } = require('@playwright/test');
const { waitForWidthSettled, waitForFontsLoaded, SIDEBAR_LEFT, SIDEBAR_RIGHT } = require('./layout');

/**
 * Unit spec for the layout settle gates, OFFLINE: the browser and the
 * page are fakes.
 *
 * Each panel answers a scripted time series — one entry per read, the
 * last entry holding once the series is spent — and the gate's own
 * page-side read runs AS SOURCE against the fake document, so what is
 * under test is the verdict the helper draws from what the DOM reports
 * (helpers/welcome.spec.js drives the banner gate the same way).
 *
 * The series is the input, the verdict is the output. A fake that
 * answered "settled" by itself would be testing itself.
 */

// What one panel reports at one moment of its series: the box's width,
// whether an animation is running on the panel, and how many times that
// animation repeats (Infinity for one that never ends).
const at = (width, running, iterations = 1) => ({ width, running, iterations });

/**
 * A fake page whose panels answer [series]: an array of entries keyed by
 * selector, one entry consumed per read. `fonts` is what the document
 * reports for its font loading.
 *
 * `reads()` counts the reads, which is how a test says WHEN a wait ended
 * without reaching for a clock.
 */
function fakePage(series = [{}], fonts = 'loaded') {
  const panels = new Map();
  let reads = 0;
  const doc = {
    querySelectorAll: (selector) => {
      if (!panels.has(selector)) throw new Error(`the fake document holds no panel for "${selector}"`);
      return [panels.get(selector)];
    },
    fonts: { status: fonts }
  };
  const page = {
    async evaluate(fn, arg) {
      const entry = series[Math.min(reads, series.length - 1)];
      reads += 1;
      for (const [selector, { width, running, iterations }] of Object.entries(entry)) {
        panels.set(selector, {
          getAnimations: () =>
            running ? [{ playState: 'running', effect: { getComputedTiming: () => ({ iterations }) } }] : [],
          getBoundingClientRect: () => ({ width })
        });
      }
      return new Function('document', 'arg', `return (${fn.toString()})(arg)`)(doc, arg);
    },
    async waitForFunction(expression, _arg, options) {
      // The gate's condition, as the page runs it: the wait resolves only
      // when it comes true, and expires otherwise.
      const satisfied = new Function('document', `return ${expression}`)(doc);
      if (!satisfied) throw new Error(`page.waitForFunction: Timeout ${options.timeout}ms exceeded.`);
      return satisfied;
    }
  };
  return { page, reads: () => reads };
}

test.describe('waitForWidthSettled', () => {
  test('a panel whose transition is running is not settled, even at a width that holds', async () => {
    // The measured failure: on a reload with the right panel stored
    // collapsed, two samples taken inside the transition's first frames
    // both read 320 px, the wait called the layout settled, and the spec
    // measured 320 where the panel was on its way to 24.
    const { page } = fakePage([{ [SIDEBAR_RIGHT]: at(320, true) }]);

    await expect(waitForWidthSettled(page, [SIDEBAR_RIGHT], 300)).rejects.toThrow(/Timeout 300ms exceeded/);
  });

  test('the wait ends on the first at-rest sample that repeats the previous width', async () => {
    const { page, reads } = fakePage([
      { [SIDEBAR_LEFT]: at(24, false), [SIDEBAR_RIGHT]: at(320, true) },
      { [SIDEBAR_LEFT]: at(24, false), [SIDEBAR_RIGHT]: at(320, true) },
      { [SIDEBAR_LEFT]: at(24, false), [SIDEBAR_RIGHT]: at(24, true) },
      { [SIDEBAR_LEFT]: at(24, false), [SIDEBAR_RIGHT]: at(24, false) },
      { [SIDEBAR_LEFT]: at(24, false), [SIDEBAR_RIGHT]: at(24, false) }
    ]);

    await waitForWidthSettled(page, [SIDEBAR_LEFT, SIDEBAR_RIGHT], 5000);

    // The fourth read is the first at-rest sample whose widths repeat
    // the third's — the transition's last frame already carried the
    // final width — and both panels must be at rest for it to count.
    expect(reads()).toBe(4);
  });

  test('a panel at rest from the first read settles on the second', async () => {
    const { page, reads } = fakePage([{ [SIDEBAR_RIGHT]: at(24, false) }]);

    await waitForWidthSettled(page, SIDEBAR_RIGHT, 5000);

    // One read is never a verdict: a single sample has nothing to repeat.
    expect(reads()).toBe(2);
  });

  test('an animation that never ends is not waited on', async () => {
    // A perpetual CSS animation on the panel itself never finishes:
    // waited on, it would hold every caller to the timeout. The panel's
    // width holds, so the layout is at rest for a geometry read.
    const { page, reads } = fakePage([{ [SIDEBAR_RIGHT]: at(24, true, Infinity) }]);

    await waitForWidthSettled(page, [SIDEBAR_RIGHT], 5000);

    expect(reads()).toBe(2);
  });
});

test.describe('waitForFontsLoaded', () => {
  test('resolves once the document reports its fonts loaded', async () => {
    const { page } = fakePage([{}], 'loaded');

    await waitForFontsLoaded(page);
  });

  test('expires while a font load is still pending', async () => {
    const { page } = fakePage([{}], 'loading');

    await expect(waitForFontsLoaded(page)).rejects.toThrow(/page.waitForFunction: Timeout/);
  });
});
