'use strict';

/**
 * App.vue — the resize handler's drawer close (#2379).
 *
 * The #2233 rule settles the FIRST VIEW: below the in-flow breakpoint
 * the left drawer mounts closed. The resize handler once re-applied
 * that rule on EVERY resize event, so a drawer the user deliberately
 * opened snapped shut when a mobile soft keyboard, an orientation
 * change or a browser-zoom step fired resize at an unchanged narrow
 * width — and no widen/return cycle ever brought the state back. The
 * handler now force-closes only on the WIDE→NARROW crossing; a resize
 * that never crosses the boundary leaves the user's own choice alone.
 */

const { shallowMount, flushPromises } = require('@vue/test-utils');
const { createStore } = require('vuex');
const { persistWidth } = require('../composables/sidebarLayout');

const mockGetUserFolders = jest.fn().mockResolvedValue([]);
jest.mock('../services/chatHistoryService', () => ({
  default: {
    getUserFolders: (...args) => mockGetUserFolders(...args)
  }
}));

const mockGetUserId = jest.fn(() => 'user-1');
jest.mock('../utils/userUtils', () => ({
  getUserId: (...args) => mockGetUserId(...args)
}));

const mockSetTheme = jest.fn();
jest.mock('../utils/ThemeManager', () => ({
  themeManager: { setTheme: (...args) => mockSetTheme(...args) }
}));

const App = require('../App.vue').default;

// jsdom ships no requestAnimationFrame; the handler coalesces onto one.
// The stub captures the frame so a test can run exactly one coalesced
// pass — the same determinism rule the E2E suite holds.
let pendingFrames = [];

function installFrameStub() {
  pendingFrames = [];
  window.requestAnimationFrame = (cb) => {
    pendingFrames.push(cb);
    return pendingFrames.length;
  };
  window.cancelAnimationFrame = () => {};
}

// Run ONE coalesced pass — the single frame the handler scheduled.
function runFrame() {
  const frames = pendingFrames;
  pendingFrames = [];
  frames.forEach((cb) => cb());
}

function createAppStore(initialize) {
  return createStore({
    state: {},
    getters: {
      isAuthenticated: () => true,
      currentUser: () => ({ id: 'user-1', name: 'Test User' })
    },
    actions: {
      initialize: initialize || (() => Promise.resolve()),
      logout: () => Promise.resolve()
    },
    modules: {
      chatHistory: {
        namespaced: true,
        state: { folders: [] },
        actions: {
          setFolders: () => {},
          clearFolders: () => {}
        }
      }
    }
  });
}

async function mountApp({ initialize = null, awaitInit = true } = {}) {
  const wrapper = shallowMount(App, {
    global: {
      plugins: [createAppStore(initialize)],
      // The template reads $route.meta (the sidebar's route gate) and the
      // store's auth getters; the resize behaviour under test needs none
      // of the router itself.
      mocks: { $route: { meta: { requiresAuth: true }, path: '/' } },
      stubs: { 'router-view': true }
    }
  });
  if (awaitInit) await flushPromises();
  return wrapper;
}

describe('App.vue handleResize — the drawer close is the crossing (#2379)', () => {
  let originalRaf;
  let originalCancelRaf;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    originalRaf = window.requestAnimationFrame;
    originalCancelRaf = window.cancelAnimationFrame;
    installFrameStub();
    window.innerWidth = 1600;
  });

  afterEach(() => {
    window.requestAnimationFrame = originalRaf;
    window.cancelAnimationFrame = originalCancelRaf;
  });

  it('closes an open in-flow sidebar when the viewport crosses into the narrow range', async () => {
    const wrapper = await mountApp();
    // The stored choice applies in flow: the sidebar starts open at 1600.
    expect(wrapper.vm.isSidebarOpen).toBe(true);

    // The REAL event path: the dispatch reaches the handler through the
    // window listener mounted() attached, not through a direct call —
    // a regression that breaks the attachment cannot stay green.
    window.innerWidth = 1399;
    window.dispatchEvent(new Event('resize'));
    runFrame();

    expect(wrapper.vm.isSidebarOpen).toBe(false);
    wrapper.unmount();
  });

  it('keeps a drawer the user opened when a resize stays inside the narrow range', async () => {
    window.innerWidth = 900;
    const wrapper = await mountApp();
    // The first view at a narrow width mounts the drawer closed (#2233);
    // the user then opens it through the handle.
    expect(wrapper.vm.isSidebarOpen).toBe(false);
    wrapper.vm.onLeftCollapsedChange(false);
    expect(wrapper.vm.isSidebarOpen).toBe(true);

    // The soft keyboard / orientation change / zoom step: resize at an
    // unchanged narrow width.
    wrapper.vm.handleResize();
    runFrame();

    expect(wrapper.vm.isSidebarOpen).toBe(true);
    wrapper.unmount();
  });

  it('does not re-open on the narrow→wide crossing (the one-directional rule stands)', async () => {
    window.innerWidth = 900;
    const wrapper = await mountApp();
    expect(wrapper.vm.isSidebarOpen).toBe(false);

    // A resize that stays narrow, then one that widens past the
    // breakpoint: neither may force the drawer's state.
    wrapper.vm.handleResize();
    runFrame();
    window.innerWidth = 1600;
    wrapper.vm.handleResize();
    runFrame();

    expect(wrapper.vm.isSidebarOpen).toBe(false);
    wrapper.unmount();
  });

  // The listener attaches after the ASYNC init (OIDC + folders), so a
  // viewport change in that gap reaches no handler: the width the app
  // reacted to is the one the mount itself saw, not the one the
  // instance was created at. A tracker left at the creation width
  // would read the FIRST resize afterwards as a wide→narrow crossing
  // and force-close a drawer the user opened at the narrow width —
  // the very symptom #2379 removes.
  it('keeps a drawer opened at a narrow width open when the viewport narrowed while the app was still initializing', async () => {
    let releaseInit;
    const initialize = () =>
      new Promise((resolve) => {
        releaseInit = resolve;
      });
    const wrapper = await mountApp({ initialize, awaitInit: false });

    // The gap: the window narrows before the init settles.
    window.innerWidth = 900;
    releaseInit();
    await flushPromises();

    // The first view at the narrow width mounts the drawer closed
    // (#2233); the user then opens it through the handle.
    expect(wrapper.vm.isSidebarOpen).toBe(false);
    wrapper.vm.onLeftCollapsedChange(false);
    expect(wrapper.vm.isSidebarOpen).toBe(true);

    window.dispatchEvent(new Event('resize'));
    runFrame();

    expect(wrapper.vm.isSidebarOpen).toBe(true);
    wrapper.unmount();
  });

  // data() clamps the panel width against the CREATION viewport; the
  // mount-time viewport sync must re-bind, or a panel rendered open
  // sits outside its own maximum until the first resize event.
  it('re-binds the panel width to the real viewport when the app initialized across a viewport change', async () => {
    persistWidth('left', 600);
    let releaseInit;
    const initialize = () =>
      new Promise((resolve) => {
        releaseInit = resolve;
      });
    const wrapper = await mountApp({ initialize, awaitInit: false });

    // The gap: the window narrows while the init is still pending, to a
    // width where the clamp binds.
    window.innerWidth = 1400;
    releaseInit();
    await flushPromises();

    // 1400 - 480 (centre floor) - 320 (right default) - 24 (chrome) = 576
    expect(wrapper.vm.leftSidebarWidth).toBe(576);
    wrapper.unmount();
  });
});
