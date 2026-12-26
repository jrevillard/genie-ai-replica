// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The SURFACE RATE LIMIT (#2486, #2498).
//
// The limit protects the expensive write surfaces (the 50 MB ingest
// batches, the conversions, the crawls). It is a PER-POD budget: the store
// is this process's memory, so N replicas allow N x the budget — it is a
// per-process guard, not a fleet-wide SLO.
//
// The AUTHORIZATION DERIVATION (GET /api/okf/authz/graphs) is exempt: the
// admission critical path calls it once per agent run, and in-cluster every
// caller shares ONE bucket (the proxy's address), so a global budget turned
// a fleet-scale run into REFUSED RUNS — the consumer fails closed. The
// derivation is a memoized read; the budget it answers to is its own
// dedicated one (#2629, middleware/derivation-rate-limit.js — mounted on
// the route, after the authentication, keyed on the verified subject),
// never this store.
jest.mock('../shared-lib/keycloak-auth-service', () => ({ verifyToken: jest.fn() }));
jest.mock('../src/domain/audit/service', () => ({
  createAuditService: () => ({ writeAudit: jest.fn().mockResolvedValue(null) })
}));
jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }
}));
jest.mock('../shared-lib/db-connection-service', () => ({ getConnection: jest.fn() }));

const request = require('supertest');
const { createApp } = require('../src/host/main');

const DERIVATION = '/api/okf/authz/graphs';
const BUDGET = 1000; // the per-pod budget of the surface limit

/** Spend the whole surface budget (the next request answers 429). */
async function exhaust(app) {
  for (let i = 0; i < BUDGET; i++) {
    await request(app).get('/health');
  }
}

describe('the surface rate limit', () => {
  it('answers 429 once the protected surface spent its budget', async () => {
    const app = createApp();
    for (let i = 0; i < BUDGET; i++) {
      const res = await request(app).get('/health');
      expect(res.status).toBe(200);
    }
    const exhausted = await request(app).get('/health');
    expect(exhausted.status).toBe(429);
  }, 60000);

  it('a request that is not a GET is not exempt (the derivation is a bodyless GET only)', async () => {
    const app = createApp();
    await exhaust(app);
    const posted = await request(app)
      .post(DERIVATION)
      .set('Content-Type', 'application/json')
      .send({ pad: 'x'.repeat(1024) });
    expect(posted.status).toBe(429);
  }, 60000);

  it('a GET that CARRIES A BODY is not exempt (the body is parsed before the auth)', async () => {
    const app = createApp();
    await exhaust(app);
    // The body is read and parsed BEFORE the authentication, so an
    // unbounded path that accepts a body is a free denial of service: the
    // exemption covers the derivation's own shape — a bodyless GET — and a
    // body-carrying request is bounded like every other one.
    //
    // The body rides a GET on purpose: on a POST the METHOD guard refuses
    // the request first, so the body guard is never reached and deleting it
    // would change nothing the suite could see. The body guard is the one
    // that keeps the exemption from widening the pre-authentication parse
    // surface, so it is the one that gets its own case.
    const withBody = await request(app)
      .get(DERIVATION)
      .set('Content-Type', 'application/json')
      .send({ pad: 'x'.repeat(1024) });
    expect(withBody.status).toBe(429);
  }, 60000);

  it('the trailing-slash spelling of the derivation is exempt too (express routes it)', async () => {
    const app = createApp();
    await exhaust(app);
    const res = await request(app).get(`${DERIVATION}/`);
    expect(res.status).toBe(401);
  }, 60000);

  it('the authorization derivation is exempt — it neither answers 429 nor spends the surface budget', async () => {
    const app = createApp();
    // The derivation answers the AUTH gate, not the limiter: the limit must
    // not touch it.
    for (let i = 0; i < 5; i++) {
      const res = await request(app).get(DERIVATION);
      expect(res.status).toBe(401);
    }
    // Those five calls did NOT spend the surface budget: the budget is
    // still whole (the next 1000 fit, the one after that does not).
    for (let i = 0; i < BUDGET; i++) {
      const res = await request(app).get('/health');
      expect(res.status).toBe(200);
    }
    const exhausted = await request(app).get('/health');
    expect(exhausted.status).toBe(429);
  }, 60000);
});
