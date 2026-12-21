// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
/**
 * Shared controller-driver scaffolding for the okf-server controller suites
 * (#2413 — hoisted from three near-identical pasted copies; the #2190/#2191
 * res.set retrofit had to be applied per copy, which is the cost this module
 * removes). Pure plumbing: no assertion lives here.
 *
 * createDriver(reqDefaults) binds the trio to a suite's local defaults:
 * params merge over reqDefaults.params; body/query/headers/okfScopes come
 * from the per-call override; okfIsSuperAdmin is the suite's default
 * authority and the fence tests pass explicit false through the override;
 * user merges reqDefaults.user then over.user over the sub:'u1' base
 * (an explicit over.user: null models the internal call with NO user);
 * suite-only keys (ip, preferred_username) ride in reqDefaults.user /
 * reqDefaults.extra — extra spreads FIRST so an extra can never clobber
 * the merged keys. Suites assert through res.statusCode / res.body;
 * status/json/setHeader/set/send are jest.fn so call-count assertions keep
 * working.
 */
function createDriver(reqDefaults = {}) {
  function fakeReq(over = {}) {
    return {
      ...reqDefaults.extra, // suite-only keys first — the merged keys below always win
      params: { ...(reqDefaults.params || {}), ...(over.params || {}) },
      body: over.body || {},
      query: over.query || {},
      headers: over.headers || {},
      okfScopes: over.okfScopes || [],
      // The suite's default authority preserves the pre-fence privileged
      // caller; the fence tests pass explicit false to exercise the gate.
      okfIsSuperAdmin: over.okfIsSuperAdmin !== undefined ? over.okfIsSuperAdmin : reqDefaults.okfIsSuperAdmin,
      user: over.user === null ? undefined : { sub: 'u1', ...(reqDefaults.user || {}), ...(over.user || {}) }
    };
  }

  function fakeRes() {
    const res = { statusCode: 0, body: undefined, headers: {} };
    res.status = jest.fn((c) => {
      res.statusCode = c;
      return res;
    });
    res.json = jest.fn((b) => {
      res.body = b;
      return res;
    });
    res.setHeader = jest.fn((k, v) => {
      res.headers[k.toLowerCase()] = v; // express stores headers case-insensitively
    });
    // #2190/#2191 — sendConditional stamps validators via res.set (the express
    // alias for setHeader); the mock must carry it or the hot routes throw.
    res.set = jest.fn((k, v) => {
      res.headers[k.toLowerCase()] = v;
      return res;
    });
    res.send = jest.fn((b) => {
      res.body = b;
      return res;
    });
    // #2554 — the conditional GET's 304 answers `res.status(304).end()`:
    // the mock must carry `end` or driving that path throws.
    res.end = jest.fn(() => res);
    return res;
  }

  async function drive(handler, over = {}) {
    const req = fakeReq(over);
    const res = fakeRes();
    const next = jest.fn();
    await handler(req, res, next);
    return { req, res, next };
  }

  return { drive };
}

module.exports = { createDriver };
