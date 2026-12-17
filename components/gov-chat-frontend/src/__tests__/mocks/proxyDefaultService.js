'use strict';

// #2719 — the sibling of mockOkfRepoOps for the Proxy-default service mock:
// every property read answers a NEW `jest.fn().mockResolvedValue(resolved)`,
// so a component reaching any method of the service gets a resolved promise
// instead of a real network call, and no method needs to be enumerated.
//
// The suites that mount the OKF editor stack repeat this scaffold verbatim
// for headTestService / ragasService / modelConfigService (and the same
// shape once for repoOkfService with `{ ok: true }`) — the copy-paste drift
// class the #2354 factory killed for okfRepoOps. ONE owner here.
//
// Usage — call INSIDE the jest.mock factory body:
//
//   jest.mock('@/services/headTestService', () =>
//     require('@/__tests__/mocks/proxyDefaultService').proxyDefaultService());
//
// A test that asserts on a SPECIFIC call must pin a named handle instead —
// the Proxy answers a fresh jest.fn per read, so nothing read off the
// default namespace is assertable. That test writes the explicit
// `{ __esModule, default: { method: mockList } }` mock and does NOT come
// through this factory: the factory is the catch-all default shape only.
//
// @param {object} [resolved] the value every generated mock resolves with.
// @returns {object} the mock namespace: `{ __esModule, default }`.
function proxyDefaultService(resolved = {}) {
  return { __esModule: true, default: new Proxy({}, { get: () => jest.fn().mockResolvedValue(resolved) }) };
}

module.exports = { proxyDefaultService };
