// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The AUTHORIZATION DERIVATION's own budget (#2629).
//
// The surface rate limit exempts the derivation (GET /api/okf/authz/graphs)
// because in-cluster every caller shares ONE bucket (the proxy's address),
// so an IP-keyed derivation budget turned a fleet-scale run into REFUSED
// RUNS (#2486). The exemption left the derivation with no ceiling at all:
// a caller holding a valid token could drive the per-call JWT verification
// and the resolver's work without a limit.
//
// This suite pins the dedicated budget (middleware/derivation-rate-limit.js)
// and the two properties that make it the RIGHT ceiling:
//
// - it counts only AUTHENTICATED derivation spend, mounted after the auth
//   gate: a tokenless or invalid-bearer request costs a plain 401 and never
//   spends anything, so no unauthenticated flood can starve legitimate
//   callers into the #2486 refused-run shape;
// - it keys on the VERIFIED SUBJECT, so every caller carries its own
//   ceiling and the fleet's aggregate allowance scales with its callers —
//   one caller's abuse (or one consumer's retry loop) caps that caller
//   alone.
//
// The knob is OKF_AUTHZ_RATE_LIMIT_MAX (requests per caller per 15
// minutes, default 20000): any value that reduces numerically to 0
// disables the budget, an invalid value falls back to the default — never
// to disabled. The measured ceiling is the ADR agentic-018 T13 venue
// run's to take; the default only bounds abuse.
jest.mock('../shared-lib/keycloak-auth-service', () => ({ verifyToken: jest.fn() }));
jest.mock('../src/domain/audit/service', () => ({
  createAuditService: () => ({ writeAudit: jest.fn().mockResolvedValue(null) })
}));
jest.mock('../services/authz-resolver-service', () => ({
  resolveGraphSet: jest.fn().mockResolvedValue({ graphs: [] })
}));
jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }
}));
jest.mock('../shared-lib/db-connection-service', () => ({ getConnection: jest.fn() }));

const request = require('supertest');

const DERIVATION = '/api/okf/authz/graphs';

// The FIRST freshApp() pays the module graph's one-time load cost: the
// first require of src/host/main transforms and evaluates the whole app
// graph — measured 7.3 s with a cold transform cache locally and 11.9 s
// under the CI job's --coverage, past jest's 5 s default per-test timeout
// (#3271). Pay it once here, in a hook with its own ceiling: every
// freshApp() afterwards re-requires the warm graph in ~0.5 s, so each
// test keeps jest's default assertion window.
beforeAll(() => {
  require('../src/host/main');
}, 30000);

/**
 * A fresh app against a freshly-read knob value: the budget middleware
 * reads OKF_AUTHZ_RATE_LIMIT_MAX once at module load, so each knob value
 * needs its own module registry.
 */
function freshApp(envValue) {
  jest.resetModules();
  if (envValue === undefined) {
    delete process.env.OKF_AUTHZ_RATE_LIMIT_MAX;
  } else {
    process.env.OKF_AUTHZ_RATE_LIMIT_MAX = envValue;
  }
  // The surface test's mock set (same factories, re-registered on the
  // fresh registry): the resolver answers 200 so the budget tests observe
  // the limiter, not the store.
  const keycloak = require('../shared-lib/keycloak-auth-service');
  const { createApp } = require('../src/host/main');
  return {
    app: createApp(),
    /** Authenticate subsequent requests as this subject. */
    asSubject(sub) {
      keycloak.verifyToken.mockResolvedValue({ sub });
    },
    /** Make the auth gate refuse the bearer (verification fails). */
    asUnverifiable() {
      keycloak.verifyToken.mockResolvedValue(null);
    }
  };
}

// The 20s describe timeout: freshApp() re-requires the WHOLE app graph
// (jest.resetModules + createApp) in every test, and a loaded CI runner
// compiles that cold in more than the 5s default — the trip was observed
// live in the W2.3 merge train (the file's FIRST test, timeout, zero
// assertion failures). The wall clock here is module compilation, not the
// behavior under test.
describe('the derivation rate limit', () => {
  afterEach(() => {
    delete process.env.OKF_AUTHZ_RATE_LIMIT_MAX;
  });

  it('answers 429 on the derivation once the CALLER spent its own budget', async () => {
    const h = freshApp('3');
    h.asSubject('caller-a');
    for (let i = 0; i < 3; i++) {
      const res = await request(h.app).get(DERIVATION).set('Authorization', 'Bearer x');
      expect(res.status).toBe(200); // the auth gate and the scope gate pass; the budget is not spent yet
    }
    const exhausted = await request(h.app).get(DERIVATION).set('Authorization', 'Bearer x');
    expect(exhausted.status).toBe(429);
  });

  it('a spent budget caps THAT caller alone (per-subject keying)', async () => {
    const h = freshApp('3');
    h.asSubject('caller-a');
    for (let i = 0; i < 4; i++) {
      await request(h.app).get(DERIVATION).set('Authorization', 'Bearer x'); // the 4th answers 429
    }
    h.asSubject('caller-b');
    const res = await request(h.app).get(DERIVATION).set('Authorization', 'Bearer y');
    expect(res.status).toBe(200); // caller-b's budget is whole
  });

  it('a tokenless flood never spends the budget (the 401 is free)', async () => {
    const h = freshApp('3');
    for (let i = 0; i < 10; i++) {
      const res = await request(h.app).get(DERIVATION);
      expect(res.status).toBe(401); // the auth gate, no crypto — and no spend
    }
    // The budget is still whole: a legitimate caller sails through, then
    // meets its own ceiling at the usual place.
    h.asSubject('caller-a');
    for (let i = 0; i < 3; i++) {
      const res = await request(h.app).get(DERIVATION).set('Authorization', 'Bearer x');
      expect(res.status).toBe(200);
    }
    expect((await request(h.app).get(DERIVATION).set('Authorization', 'Bearer x')).status).toBe(429);
  });

  it('an unverifiable bearer never spends the budget either', async () => {
    const h = freshApp('3');
    h.asSubject('caller-a');
    for (let i = 0; i < 2; i++) {
      await request(h.app).get(DERIVATION).set('Authorization', 'Bearer x');
    }
    // A flood of garbage bearers: refused by the auth gate, no spend.
    h.asUnverifiable();
    for (let i = 0; i < 10; i++) {
      const res = await request(h.app).get(DERIVATION).set('Authorization', 'Bearer garbage');
      expect(res.status).toBe(401);
    }
    // caller-a's third call still answers 200 — the garbage spent nothing —
    // and only caller-a's OWN fourth call meets the ceiling.
    h.asSubject('caller-a');
    const third = await request(h.app).get(DERIVATION).set('Authorization', 'Bearer x');
    expect(third.status).toBe(200);
    const fourth = await request(h.app).get(DERIVATION).set('Authorization', 'Bearer x');
    expect(fourth.status).toBe(429);
  });

  it('the protected surface never spends the derivation budget', async () => {
    const h = freshApp('3');
    h.asSubject('caller-a');
    for (let i = 0; i < 10; i++) {
      const res = await request(h.app).get('/health');
      expect(res.status).toBe(200); // surface traffic; a different mount, a different store
    }
    for (let i = 0; i < 3; i++) {
      const res = await request(h.app).get(DERIVATION).set('Authorization', 'Bearer x');
      expect(res.status).toBe(200); // the derivation budget is whole
    }
    expect((await request(h.app).get(DERIVATION).set('Authorization', 'Bearer x')).status).toBe(429);
  });

  it('every zero spelling disables the budget (explicitly unlimited)', async () => {
    for (const spelling of ['0', '00', '0.0']) {
      const h = freshApp(spelling);
      h.asSubject('caller-a');
      // The discriminator the status codes cannot give at a 20000-request
      // default: the pass-through arm never sets a rate-limit header,
      // while the real limiter always carries the legacy X-RateLimit trio
      // (legacyHeaders defaults on).
      const first = await request(h.app).get(DERIVATION).set('Authorization', 'Bearer x');
      expect(first.status).toBe(200);
      expect(first.headers['x-ratelimit-limit']).toBeUndefined();
      for (let i = 0; i < 19; i++) {
        const res = await request(h.app).get(DERIVATION).set('Authorization', 'Bearer x');
        expect(res.status).toBe(200); // never a 429 — the probe's raw-capacity run rides this
      }
    }
  });

  it('a non-numeric value falls back to the default budget, not to disabled', async () => {
    const h = freshApp('garbage');
    h.asSubject('caller-a');
    // The discriminator: a real limiter carries the legacy X-RateLimit
    // trio, the pass-through arm never does. The fail-safe direction is
    // the contract — an invalid value must ARM the default ceiling, never
    // disable it (a `!Number(raw)` regression would answer 200 with no
    // header, and this assertion fails).
    const first = await request(h.app).get(DERIVATION).set('Authorization', 'Bearer x');
    expect(first.status).toBe(200);
    expect(first.headers['x-ratelimit-limit']).toBe('20000');
    for (let i = 0; i < 4; i++) {
      const res = await request(h.app).get(DERIVATION).set('Authorization', 'Bearer x');
      expect(res.status).toBe(200); // a small spend never trips the default ceiling
    }
  });
}, 20000);
