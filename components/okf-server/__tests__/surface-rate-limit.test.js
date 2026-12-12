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
// derivation is a memoized read and carries no budget of its own.
jest.mock('../shared-lib/keycloak-auth-service', () => ({ verifyToken: jest.fn() }));
jest.mock('../services/audit-service', () => ({ writeAudit: jest.fn().mockResolvedValue(null) }));
jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }
}));
jest.mock('../shared-lib/db-connection-service', () => ({ getConnection: jest.fn() }));

const request = require('supertest');
const { createApp } = require('../index');

const DERIVATION = '/api/okf/authz/graphs';
const BUDGET = 1000; // the per-pod budget of the surface limit

describe('the surface rate limit', () => {
  it('answers 429 once the protected surface spent its budget', async () => {
    const app = createApp();
    for (let i = 0; i < BUDGET; i++) {
      // eslint-disable-next-line no-await-in-loop
      const res = await request(app).get('/health');
      expect(res.status).toBe(200);
    }
    const exhausted = await request(app).get('/health');
    expect(exhausted.status).toBe(429);
  }, 60000);

  it('the authorization derivation is exempt — it neither answers 429 nor spends the surface budget', async () => {
    const app = createApp();
    // The derivation answers the AUTH gate, not the limiter: the limit must
    // not touch it.
    for (let i = 0; i < 5; i++) {
      // eslint-disable-next-line no-await-in-loop
      const res = await request(app).get(DERIVATION);
      expect(res.status).not.toBe(429);
    }
    // Those five calls did NOT spend the surface budget: the budget is
    // still whole (the next 1000 fit, the one after that does not).
    for (let i = 0; i < BUDGET; i++) {
      // eslint-disable-next-line no-await-in-loop
      const res = await request(app).get('/health');
      expect(res.status).toBe(200);
    }
    const exhausted = await request(app).get('/health');
    expect(exhausted.status).toBe(429);
  }, 60000);
});
