'use strict';

// ONE home for the agent-seam stream-open ritual the three seam suites
// repeated by hand: a Readable parked behind the axios mock, the client
// request left in flight (its rejection swallowed — the test reads the
// response at its own pace), and the route's 'data' listener confirmed
// attached through ONE bounded wait (an 'error' event with no listener
// crashes the worker instead of failing the test). The test then pushes its
// own frames onto `stream` and awaits `responsePromise` for the finished
// response.
//
// Jest's per-file module registry: this helper's `require('axios')` sees
// each suite's own axios mock, so the mock it configures lands on it.
const { Readable } = require('stream');
const axios = require('axios');

// ONE wait bound for every suite: a listener that never attaches fails the
// guard expect — slowly (500 × 10 ms), never silently.
const LISTENER_WAIT_BOUND = 500;

const defaultTick = () => new Promise((resolve) => setTimeout(resolve, 10));
// The fake-timer suites' tick: setTimeout-based waits never fire under fake
// timers, so those sites settle on the real macrotask queue instead
// (their fake-timer config excludes setImmediate and nextTick).
const immediateTick = () => new Promise(setImmediate);

async function waitForSeamListeners(mockStream, tick) {
  for (let i = 0; i < LISTENER_WAIT_BOUND && mockStream.listenerCount('data') === 0; i++) {
    await (tick || defaultTick)();
  }
  expect(mockStream.listenerCount('data')).toBeGreaterThan(0);
}

// `kick` fires the in-flight request (authPost / postQuery / authDecide /
// directRun — whatever the suite's request wrapper is); its return value
// comes back as `request` (a supertest Request the test may abort) and
// `responsePromise` (the same thenable, its rejection swallowed so the
// kick-off itself never rejects the worker). `stream`: a caller-supplied
// harness stream; default: a fresh empty Readable. `mockPost(stream)`:
// overrides the default resolved-200 mock — the signal-capturing and
// non-200 variants wire their own axios.post behavior there.
async function openSeamStream({ kick, tick, stream, mockPost } = {}) {
  const mockStream = stream || new Readable({ read() {} });
  if (mockPost) {
    mockPost(mockStream);
  } else {
    axios.post.mockResolvedValue({ status: 200, headers: {}, data: mockStream });
  }
  const request = kick();
  const responsePromise = request;
  responsePromise.catch(() => {});
  await waitForSeamListeners(mockStream, tick);
  return { stream: mockStream, request, responsePromise };
}

module.exports = { openSeamStream, waitForSeamListeners, immediateTick };
