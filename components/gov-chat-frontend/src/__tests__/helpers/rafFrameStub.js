'use strict';

/**
 * A deterministic requestAnimationFrame stub for tests that exercise a
 * component whose work coalesces onto one animation frame (the resize
 * handlers in App.vue and ChatBotComponent.vue).
 *
 * jsdom ships no requestAnimationFrame, and the handlers read
 * window.innerWidth at run time — so a test must be able to set the
 * width, trigger the handler, and run exactly the one coalesced pass,
 * in that order. The stub captures the scheduled callback instead of
 * running it; runFrames() executes what was captured.
 *
 * One owner: the two specs that test the coalesced handlers used to
 * carry private copies of this stub (the same drift gatedStore.js was
 * extracted to stop). Install it in beforeEach, restore the originals
 * in afterEach, call runFrames() where a frame would fire.
 */

let pendingFrames = [];

/**
 * Replace window.requestAnimationFrame / cancelAnimationFrame with the
 * capturing stub. Returns nothing; pair with restoreFrameStub().
 */
function installFrameStub() {
  pendingFrames = [];
  window.requestAnimationFrame = (cb) => {
    pendingFrames.push(cb);
    return pendingFrames.length;
  };
  window.cancelAnimationFrame = () => {};
}

/**
 * Run ONE coalesced pass — every frame scheduled since the last run.
 */
function runFrames() {
  const frames = pendingFrames;
  pendingFrames = [];
  frames.forEach((cb) => cb());
}

/**
 * Restore the original rAF functions and drop any frame left pending.
 * Pass the values your beforeEach captured from window before installing.
 */
function restoreFrameStub(originalRaf, originalCancelRaf) {
  window.requestAnimationFrame = originalRaf;
  window.cancelAnimationFrame = originalCancelRaf;
  pendingFrames = [];
}

module.exports = { installFrameStub, runFrames, restoreFrameStub };
