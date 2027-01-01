// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const { withWelcomeSession, withComposerSession, DEFAULT_SESSION, DEFAULT_VIEWPORT } = require('./welcome');
const chatbot = require('./chatbot');

/**
 * Unit spec for the welcome session's close verdict.
 *
 * The close guarantee is #1888's whole point: the session is closed in
 * the helper's own control flow, whatever the body throws, and the
 * cleanup stays loud without stealing the verdict — a close that itself
 * fails joins the body's error message (which keeps its type, stack and
 * verdict flags), it never replaces the failure that caused the unwind.
 *
 * That contract is pinned here, OFFLINE: the browser, the context and
 * the page are fakes, and the login is swapped through the chatbot
 * module object (the codebase's substitution idiom — helpers/auth.js
 * reads its transport the same way), so every arm of the verdict runs
 * without a venue. The four paths are the ones the helper's doc block
 * names:
 *
 *   body ok    + close ok      the body's value is returned, the context
 *                                 is closed once
 *   body ok    + close fails    the teardown failure throws, and it is a
 *                                 TEARDOWN verdict — the body's value is
 *                                 lost with it, not a body failure
 *   body fails + close ok       the body's error is rethrown AS ITSELF
 *   body fails + close fails    the body's error is rethrown as itself
 *                                 and the close failure JOINS its
 *                                 message
 *
 * The open path's own verdict is pinned beside them: a throw after the
 * context exists closes the context before rethrowing, and a close that
 * fails there joins the OPEN error the same way.
 */

/**
 * The banner, as a fake DOM node and the fake document that holds it.
 *
 * The fake document is a FAITHFUL reader, not a stub that answers
 * anything: it answers for the banner's own handle (a wrong handle
 * reads as absent), it hands the element it was given to
 * getComputedStyle (an element it does not know reads as hidden), and
 * it answers the locale read the way the DOM's documentElement does —
 * `.lang` and `getAttribute('lang')`, and not in every shape a browser
 * accepts. A predicate that asks for the wrong element, or that reads
 * the style of the wrong one, is therefore caught here rather than
 * passing because the fake answered generously.
 */
const BANNER_HANDLE = '[data-testid="quick-help-banner"]';

function fakeBanner({
  width = 800,
  height = 120,
  visibility = 'visible',
  animations = [],
  mounted = true,
  lang = 'en',
  fonts = 'loaded'
} = {}) {
  const element = {
    getBoundingClientRect: () => ({ width, height }),
    getAnimations: () => animations
  };
  const selectors = [];
  const doc = {
    // The locale the app adopted at boot — the app's own signal, read
    // off the document.
    documentElement: {
      lang,
      // The DOM's own read: a respelling of the same read
      // (`getAttribute('lang')`) must reach the fake, not a
      // TypeError.
      getAttribute: (name) => (name === 'lang' ? lang : null)
    },
    // What the document reports for its font loading.
    fonts: { status: fonts },
    querySelector: (selector) => {
      selectors.push(selector);
      return mounted && selector === BANNER_HANDLE ? element : null;
    },
    defaultView: {
      getComputedStyle: (el) => ({ visibility: el === element ? visibility : 'hidden' })
    }
  };
  // The page's storage: the seeds write into it, and nothing reads it
  // back here.
  const storage = { setItem() {} };
  return { doc, storage, selectors };
}

/**
 * A fake browser whose context counts its closes and can refuse to
 * close. The page answers every call the open path makes — the selector
 * wait resolves immediately, and the entrance gate resolves when the
 * banner settles (or throws on its timeout, the way the real page
 * would), because what is under test is the CLOSE, not the page.
 *
 * `lang` is what the fake page reports for <html lang>: the adoption
 * pin reads it, and it is the app's own signal of the locale it
 * adopted at boot.
 *
 * `banner` is the page's banner, and the entrance gate is EVALUATED
 * against it: the gate's own condition, as the page would run it. A
 * banner that fails the gate expires the wait, the way the real wait
 * expires — so the session refuses to open on a banner nobody can
 * measure, and the wiring between the gate and its condition is pinned
 * (not only the condition on its own).
 */
function fakeBrowser({ closeFails = false, lang = 'en', banner } = {}) {
  const log = { closes: 0, contexts: 0, waits: [], reloads: [] };
  const { doc, storage, selectors } = fakeBanner({ lang, ...banner });
  log.selectors = selectors;
  const page = {
    async evaluate(fn, arg) {
      // The callback runs against the fake PAGE, the way the browser
      // runs it: the adoption pin reads <html lang> off the document,
      // the seeds write localStorage. Nothing here knows the helper's
      // source text — the callback's own source is what runs, and the
      // fake answers the document read the way the DOM's documentElement
      // does: `.lang` and `getAttribute('lang')`, not in every shape a
      // browser accepts.
      return new Function('document', 'localStorage', 'arg', `return (${fn.toString()})(arg)`)(doc, storage, arg);
    },
    async waitForSelector(selector) {
      log.waits.push(selector);
      return null;
    },
    async reload(options) {
      log.reloads.push(options);
      return null;
    },
    async waitForFunction(expression) {
      // The gate's condition, as the page runs it: the wait resolves
      // only when it comes true, and expires otherwise.
      const settled = new Function('document', `return ${expression}`)(doc);
      if (!settled) throw new Error('page.waitForFunction: Timeout 15000ms exceeded.');
      return settled;
    }
  };
  const ctx = {
    async newPage() {
      return page;
    },
    async close() {
      log.closes += 1;
      if (closeFails) throw new Error('the context refused to close');
    }
  };
  return {
    log,
    browser: {
      async newContext() {
        log.contexts += 1;
        return ctx;
      }
    }
  };
}

// The login is swapped, not faked around: the helper reads it through
// the module object, and the real one is restored after every test
// (workers=1 means every later spec file sees this module).
const realLoginViaUI = chatbot.loginViaUI;

test.beforeEach(() => {
  chatbot.loginViaUI = async () => {};
});

test.afterEach(() => {
  chatbot.loginViaUI = realLoginViaUI;
});

/**
 * The rejection of a promise, as a value.
 *
 * Every verdict arm below asserts on the error's IDENTITY (the same
 * object the body threw), its stack and its message — one way to catch
 * it, so the arms differ only in what they assert.
 */
const rejection = (promise) =>
  promise.then(
    () => null,
    (e) => e
  );

// The module's public surface is NOT checked here: a caller
// destructuring a name the module no longer exports dies with a
// TypeError at RUN time, on the venue. A CI door for that needs an
// AST-derived gate (a text reader mistakes strings and template
// literals for code, and a hand-copied list is disarmable in the same
// MR) — it is filed as its own issue, #1924.

test('the session viewport is a COPY of the default viewport, not the shared object', () => {
  expect(DEFAULT_SESSION.viewport, 'the session owns its viewport').not.toBe(DEFAULT_VIEWPORT);
  expect(DEFAULT_SESSION.viewport, 'the copy carries the default values').toEqual(DEFAULT_VIEWPORT);
});

test('the compositing settle gate polls on the cadence its doc block claims (#1905)', () => {
  // `expect.poll` reads `intervals` (an ARRAY) and silently ignores an
  // `interval` key — the pre-#1905 code asked for a flat 250 ms and got
  // the default 100/250/500/1000 ramp, with no warning on either side.
  // No offline behavioral pin can see the difference (the wrong key
  // fails nothing, and the cadence lives in Playwright's own poller), so
  // the option NAME is the contract, and the source read is the cheapest
  // independent guard (the documents.spec.js precedent): it fails when
  // the key regresses and survives an identifier-only refactor. The
  // accepted trade-off: hoisting the cadence into a named constant (a
  // behavior-preserving change) also turns this red — the pin reads the
  // literal because the literal IS the contract; update the pin with
  // such a refactor, do not delete it.
  const source = fs.readFileSync(require.resolve('./welcome'), 'utf8');
  expect(source, 'the settle gate asks for the flat 250 ms cadence').toMatch(/intervals: \[250\]/);
  expect(source, 'the ignored singular key is gone').not.toMatch(/\binterval: 250\b/);
});

test.describe('the welcome session closes itself', () => {
  test('a body that succeeds returns its value, and the context is closed once', async () => {
    const { browser, log } = fakeBrowser();

    const measured = await withWelcomeSession(browser, {}, async () => 'the measurement');

    expect(measured, "the body's own resolution is passed through").toBe('the measurement');
    expect(log.closes, 'the context is closed exactly once').toBe(1);
  });

  test('a close that fails after a successful body throws the TEARDOWN failure', async () => {
    const { browser } = fakeBrowser({ closeFails: true });

    // The body's value is lost with the teardown failure — loudly, and
    // the verdict names the teardown, not a body failure that never
    // happened.
    await expect(withWelcomeSession(browser, {}, async () => 'the measurement')).rejects.toThrow(
      /the context refused to close/
    );
  });

  test('a body that throws is rethrown AS ITSELF, and the context is still closed', async () => {
    const { browser, log } = fakeBrowser();
    const bodyError = new Error('the body failed');

    const caught = await rejection(
      withWelcomeSession(browser, {}, async () => {
        throw bodyError;
      })
    );

    expect(caught, 'the body failure is the verdict').toBe(bodyError);
    expect(caught.stack, "the stack is the body's own").toBe(bodyError.stack);
    expect(log.closes, 'a failed body does not skip the close').toBe(1);
  });

  test('a close that fails after a failed body JOINS the body error, which stays the verdict', async () => {
    const { browser, log } = fakeBrowser({ closeFails: true });
    const bodyError = new Error('the body failed');

    const caught = await rejection(
      withWelcomeSession(browser, {}, async () => {
        throw bodyError;
      })
    );

    expect(caught, 'the body failure is still the verdict').toBe(bodyError);
    expect(caught.message, 'the close failure joins the body failure').toContain('the body failed');
    expect(caught.message, 'the close failure is named').toContain('the context refused to close');
    expect(log.closes, 'the close was attempted').toBe(1);
  });

  test('a body that throws a STRING keeps the verdict and the close failure joins it (#1906)', async () => {
    // A thrown primitive is not a mutable Error: the pre-#1906 in-place
    // adornment on it is a sloppy-mode silent no-op — the close failure
    // was swallowed ENTIRELY, the opposite of the loud-cleanup contract.
    // The verdict now travels as a wrapped Error: the original throw is
    // its cause, the close failure joins its message.
    const { browser, log } = fakeBrowser({ closeFails: true });

    const caught = await rejection(
      withWelcomeSession(browser, {}, async () => {
        throw 'the body failed as a string';
      })
    );

    expect(caught, 'the verdict is an Error, not the bare primitive').toBeInstanceOf(Error);
    expect(caught.message, 'the string throw is named').toContain('the body failed as a string');
    expect(caught.message, 'the close failure is named').toContain('the context refused to close');
    expect(caught.cause, 'the original throw is kept as the cause').toBe('the body failed as a string');
    expect(log.closes, 'the close was attempted').toBe(1);
  });

  test('a body that throws NULL keeps the verdict and the close failure joins it (#1906)', async () => {
    // The sharpest pre-#1906 arm: adorning null threw a TypeError out of
    // the cleanup, which REPLACED the verdict — the runner then diagnosed
    // the teardown instead of the cause, the exact failure the helper
    // exists to prevent. The wrap keeps the original (null) as the cause.
    const { browser, log } = fakeBrowser({ closeFails: true });

    const caught = await rejection(
      withWelcomeSession(browser, {}, async () => {
        throw null;
      })
    );

    expect(caught, 'the verdict is an Error, not a TypeError from the cleanup').toBeInstanceOf(Error);
    expect(caught.message, 'the cleanup TypeError did not replace the verdict').not.toContain(
      'Cannot set properties of null'
    );
    expect(caught.message, 'the close failure is named').toContain('the context refused to close');
    expect(caught.cause, 'the original throw is kept as the cause').toBeNull();
    expect(log.closes, 'the close was attempted').toBe(1);
  });

  test('a body that throws a FROZEN Error still gets the close failure joined (#1906)', async () => {
    // The adornment's write is verified, not assumed: a frozen Error
    // makes the in-place write a sloppy-mode silent no-op — the same
    // swallow the wrap path exists to prevent, one trigger narrower.
    // The wrap carries the verdict instead: the frozen error is the
    // cause, its message and the close failure's are both on the wrap.
    const { browser, log } = fakeBrowser({ closeFails: true });
    const frozenError = Object.freeze(new Error('the body failed frozen'));

    const caught = await rejection(
      withWelcomeSession(browser, {}, async () => {
        throw frozenError;
      })
    );

    expect(caught, 'the frozen error cannot carry the suffix — the wrap does').not.toBe(frozenError);
    expect(caught.message, 'the body failure is named').toContain('the body failed frozen');
    expect(caught.message, 'the close failure is named').toContain('the context refused to close');
    expect(caught.cause, 'the original error is kept as the cause').toBe(frozenError);
    expect(log.closes, 'the close was attempted').toBe(1);
  });

  test('a body that throws an object with a THROWING message getter keeps the verdict (#1906)', async () => {
    // The message READ rides the same try as the write: a hostile
    // object whose getter throws must not throw out of the cleanup
    // either — that would replace the verdict with the getter's
    // TypeError, the same verdict-stealing class the wrap path exists
    // to prevent. The wrap carries the verdict; the getter's text never
    // surfaces and the hostile object stays the cause.
    const { browser, log } = fakeBrowser({ closeFails: true });
    const hostile = {
      get message() {
        throw new TypeError('the getter refuses');
      }
    };

    const caught = await rejection(
      withWelcomeSession(browser, {}, async () => {
        throw hostile;
      })
    );

    expect(caught, 'the verdict is the wrap, not the getter TypeError').toBeInstanceOf(Error);
    expect(caught.message, 'the getter throw did not replace the verdict').not.toContain('the getter refuses');
    expect(caught.message, 'the unobtainable message is named honestly, never as a literal undefined').toContain(
      'the body failure has no readable message'
    );
    expect(caught.message, 'the close failure is named').toContain('the context refused to close');
    expect(caught.cause, 'the hostile object is kept as the cause').toBe(hostile);
    expect(log.closes, 'the close was attempted').toBe(1);
  });
});

test.describe('a session that fails to open closes itself too', () => {
  test('a login that fails closes the context and rethrows the login error', async () => {
    const { browser, log } = fakeBrowser();
    const loginError = new Error('the login failed');
    chatbot.loginViaUI = async () => {
      throw loginError;
    };

    const caught = await rejection(withWelcomeSession(browser, {}, async () => 'never runs'));

    expect(caught, 'the login failure is the verdict').toBe(loginError);
    expect(log.closes, 'a failed open does not leak the context').toBe(1);
  });

  test('a close that fails during the unwind JOINS the open error', async () => {
    const { browser, log } = fakeBrowser({ closeFails: true });
    const loginError = new Error('the login failed');
    chatbot.loginViaUI = async () => {
      throw loginError;
    };

    const caught = await rejection(withWelcomeSession(browser, {}, async () => 'never runs'));

    expect(caught, 'the open failure is still the verdict').toBe(loginError);
    expect(caught.message, 'the close failure joins the open failure').toContain('the login failed');
    expect(caught.message, 'the close failure is named').toContain('the context refused to close');
    expect(log.closes, 'the close was attempted').toBe(1);
  });
});

test.describe('the composer session waits for the composer', () => {
  test('it waits for the composer by its declared handle', async () => {
    const { browser, log } = fakeBrowser();

    await withComposerSession(browser, {}, async () => 'the measurement');

    expect(log.waits, 'the composer is waited for by the handle the app declares').toContain(
      '[data-testid="welcome-composer"]'
    );
  });
});

test.describe('the reload waits for the document, not for an idle network', () => {
  test('the session reloads on the load event', async () => {
    const { browser, log } = fakeBrowser();

    await withWelcomeSession(browser, {}, async () => 'the measurement');

    // A `networkidle` reload couples every session to the slowest
    // request the page happens to keep open, and nothing the welcome
    // screen is measured for reads those: on a non-English locale the
    // sidebar's FAQ translation alone outlasted the 30 s budget, which
    // is why the sessions timed out in a full run and passed alone.
    expect(log.reloads, 'the reload must not wait on the network').toEqual([{ waitUntil: 'load', timeout: 30000 }]);
  });
});

test.describe('the seeded locale is proved, not assumed', () => {
  test('a seeded locale with no reload is refused BEFORE a context exists', async () => {
    const { browser, log } = fakeBrowser();

    // The seed lands after the login and only the next boot reads it,
    // so the pair is a contradiction: the session must refuse it rather
    // than open on the locale it booted with.
    await expect(
      withWelcomeSession(browser, { locale: 'fr', reload: false }, async () => 'never runs')
    ).rejects.toThrow(/needs the reload that adopts it/);
    expect(log.contexts, 'no context was opened for a refused session').toBe(0);
  });

  test('a locale the app adopted is accepted', async () => {
    const { browser } = fakeBrowser({ lang: 'fr' });

    const value = await withWelcomeSession(browser, { locale: 'fr' }, async () => 'the measurement');

    expect(value, 'the session ran on the adopted locale').toBe('the measurement');
  });

  test('a locale the app did NOT adopt fails the session', async () => {
    // The app fell back to English (its active-locale set drops 'fr'):
    // every measurement in this session would read the fallback and pass
    // vacuously, so the session says so instead of measuring nothing.
    const { browser } = fakeBrowser({ lang: 'en' });

    await expect(withWelcomeSession(browser, { locale: 'fr' }, async () => 'never runs')).rejects.toThrow(
      /<html lang> reads 'en', not the seeded 'fr'/
    );
  });
});

/**
 * The GATE, at the boundary that matters: the session must refuse to
 * open on a banner nobody can measure.
 *
 * The gate owns the banner's VISIBILITY, not only its presence: a banner
 * that is mounted but hidden (or collapsed to a zero-size box) is not a
 * page anybody can measure — a collapsed banner's box reads zeroed and
 * there is no clip to take, so a capture of it throws; a hidden one
 * keeps its box and paints nothing, so a capture of it reads the page
 * behind it. The gate refuses both, so the session does not open on a
 * banner nobody can measure.
 *
 * These drive the real session against a page whose banner fails the
 * gate: the session must refuse to open. (The gate's own condition is
 * not pinned separately: that would be a private-predicate test beside
 * the real boundary, and it would need an export no caller needs.)
 */
test.describe('the session refuses a banner the gate rejects', () => {
  const refuses = async (banner) => {
    const { browser } = fakeBrowser({ banner });
    await expect(withWelcomeSession(browser, {}, async () => 'never runs')).rejects.toThrow(/waitForFunction: Timeout/);
  };

  test('a banner that is not mounted does not open the session', async () => {
    await refuses({ mounted: false });
  });

  test('a banner with no box does not open the session', async () => {
    // Both axes: a banner that collapsed in width and one that
    // collapsed in height are two different ways to be unmeasurable.
    await refuses({ width: 0, height: 120 });
    await refuses({ width: 800, height: 0 });
  });

  test('a hidden banner does not open the session', async () => {
    await refuses({ visibility: 'hidden' });
  });

  test('a banner whose entrance animation still runs does not open the session', async () => {
    await refuses({ animations: [{ playState: 'running' }] });
  });

  test('a page whose fonts are still loading does not open the session', async () => {
    // A title measured before its font resolves is measured in the
    // fallback's metrics, so the session refuses it the way it refuses
    // a moving banner.
    await refuses({ fonts: 'loading' });
  });

  test('a visible, settled banner opens the session', async () => {
    const { browser, log } = fakeBrowser({ banner: { animations: [{ playState: 'finished' }] } });

    const value = await withWelcomeSession(browser, {}, async () => 'the measurement');

    expect(value, 'the session opened on a measurable banner').toBe('the measurement');
    expect(log.selectors, 'the gate asked for the banner by its handle, and nothing else').toEqual([BANNER_HANDLE]);
  });
});
