// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The AUTHORIZATION DERIVATION's OWN budget (#2629).
//
// The surface rate limit exempts the derivation (GET /api/okf/authz/graphs)
// because in-cluster every caller shares ONE bucket (the proxy's address),
// so the shared budget turned a fleet-scale run into REFUSED RUNS. The
// exemption left the derivation with NO ceiling at all: nothing else in this
// repository bounded it, so a caller holding a valid token could drive the
// per-call JWT verification and the resolver's work without a limit.
//
// This suite pins the dedicated budget that bounds exactly that path: it is
// NOT the surface budget (a fleet-scale derivation spend must never be
// starved by the write surfaces' traffic, and the reverse), it counts only
// the derivation's own shape (a bodyless GET on that exact path), and its
// ceiling is an operator knob (OKF_AUTHZ_RATE_LIMIT_MAX — the measured
// number is the ADR agentic-018 T13 venue run's to take).
jest.mock('../shared-lib/keycloak-auth-service', () => ({ verifyToken: jest.fn() }));
jest.mock('../services/audit-service', () => ({ writeAudit: jest.fn().mockResolvedValue(null) }));
jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }
}));
jest.mock('../shared-lib/db-connection-service', () => ({ getConnection: jest.fn() }));

const request = require('supertest');
const { createApp } = require('../index');

const DERIVATION = '/api/okf/authz/graphs';

describe('the derivation rate limit', () => {
  afterEach(() => {
    delete process.env.OKF_AUTHZ_RATE_LIMIT_MAX;
  });

  it('answers 429 on the derivation once ITS OWN budget is spent', async () => {
    process.env.OKF_AUTHZ_RATE_LIMIT_MAX = '3';
    const app = createApp();
    for (let i = 0; i < 3; i++) {
      const res = await request(app).get(DERIVATION);
      expect(res.status).toBe(401); // the auth gate, not the limiter — the budget is not spent yet
    }
    const exhausted = await request(app).get(DERIVATION);
    expect(exhausted.status).toBe(429);
  });

  it('a spent derivation budget does not starve the protected surface', async () => {
    process.env.OKF_AUTHZ_RATE_LIMIT_MAX = '3';
    const app = createApp();
    for (let i = 0; i < 4; i++) {
      await request(app).get(DERIVATION); // the 4th answers 429 from the derivation budget
    }
    const health = await request(app).get('/health');
    expect(health.status).toBe(200); // the surface budget is a different store
  });

  it('the protected surface does not spend the derivation budget', async () => {
    process.env.OKF_AUTHZ_RATE_LIMIT_MAX = '3';
    const app = createApp();
    for (let i = 0; i < 3; i++) {
      const res = await request(app).get('/health');
      expect(res.status).toBe(200);
    }
    const res = await request(app).get(DERIVATION);
    expect(res.status).toBe(401); // the derivation budget is still whole
  });

  it("only the derivation's own shape spends the budget (a bodyless GET on that path)", async () => {
    process.env.OKF_AUTHZ_RATE_LIMIT_MAX = '3';
    const app = createApp();
    for (let i = 0; i < 3; i++) {
      await request(app).get(DERIVATION); // spend the derivation budget
    }
    expect((await request(app).get(DERIVATION)).status).toBe(429);
    // A GET that CARRIES A BODY is not the derivation's shape (the body is
    // parsed before the auth) — it is the surface limiter's business and
    // never touches the derivation budget.
    const withBody = await request(app)
      .get(DERIVATION)
      .set('Content-Type', 'application/json')
      .send({ pad: 'x'.repeat(1024) });
    expect(withBody.status).toBe(401); // the auth gate — NOT 429 from the derivation budget
  });

  it('OKF_AUTHZ_RATE_LIMIT_MAX=0 disables the budget (explicitly unlimited)', async () => {
    process.env.OKF_AUTHZ_RATE_LIMIT_MAX = '0';
    const app = createApp();
    for (let i = 0; i < 20; i++) {
      const res = await request(app).get(DERIVATION);
      expect(res.status).toBe(401); // the auth gate every time — never a 429
    }
  });

  it('a non-numeric value falls back to the default budget, not to disabled', async () => {
    process.env.OKF_AUTHZ_RATE_LIMIT_MAX = 'garbage';
    const app = createApp();
    for (let i = 0; i < 5; i++) {
      const res = await request(app).get(DERIVATION);
      expect(res.status).toBe(401); // a small spend never trips the default ceiling
    }
  });
});
