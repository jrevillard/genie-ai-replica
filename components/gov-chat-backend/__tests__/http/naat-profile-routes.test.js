// The S2S edge of the NAAT profile sync (GL#1238): fail-closed by flag, by
// bearer token, by realm role; the contract statuses (200/202/400/409).
const request = require('supertest');
const express = require('express');

const spec = require('../../config/naat-profile-dimensions.json');

const { KeycloakDegradedError } = require('../../src/adapters/keycloak/groups');
// requireActual: this file's jest.mock replaces the service module below, and
// these classes must be the REAL ones (identical objects for the router's
// instanceof checks).
const { StaleProfileVersionError, ProfileValidationError } = jest.requireActual(
  '../../src/host/identity/naat-provisioning-service'
);

// Build the app fresh per test with the service module's I/O seams faked at
// the source. The mock module is registered once (jest.mock factories cannot
// reference plain out-of-scope variables — hence the mock* names); each test
// swaps the delegating impls through the mockImpls holder. The real error
// classes flow through so the router's instanceof checks behave.
const mockImpls = {
  reconcile: null,
  getApplied: null,
  queueForRetry: null,
  verifier: null
};

// The auth middleware loads the user-provisioning service barrel; the unit
// contract (see the CI before_script note) is that no suite loads real
// shared-lib — so the middleware is mocked, with a controllable verifier.
jest.mock('../../src/host/http/middleware/keycloak-auth-middleware', () => ({
  keycloakAuthMiddleware: (req, res, next) => next(),
  setTokenVerifier: jest.fn(),
  getTokenVerifier: () => mockImpls.verifier,
  PUBLIC_PATHS: [],
  isPublicRoute: () => false
}));
const mockStale = StaleProfileVersionError;
const mockValidation = ProfileValidationError;

jest.mock('../../src/host/identity/naat-provisioning-service', () => ({
  reconcile: (...args) => mockImpls.reconcile(...args),
  getApplied: (...args) => mockImpls.getApplied(...args),
  queueForRetry: (...args) => mockImpls.queueForRetry(...args),
  StaleProfileVersionError: mockStale,
  ProfileValidationError: mockValidation
}));

function makeApp({ claims, verifyImpl, reconcileImpl, getAppliedImpl, queueForRetryImpl } = {}) {
  mockImpls.reconcile = reconcileImpl || jest.fn().mockResolvedValue({ applied: { added: [], removed: [] } });
  mockImpls.getApplied = getAppliedImpl || jest.fn().mockResolvedValue({ genieSub: 'x', applied: null });
  mockImpls.queueForRetry = queueForRetryImpl || jest.fn();

  const verify =
    verifyImpl ||
    (claims === null
      ? null // route falls through to the (mocked) composition-root verifier
      : jest
          .fn()
          .mockResolvedValue(
            claims || { iss: 'kc', sub: 'svc', realm_access: { roles: ['naat-profile-replicator'] } }
          ));

  const factory = require('../../src/host/http/routers/naat-profile-routes');
  const router = factory({
    dimensionsSpec: spec,
    getDb: async () => ({}),
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    tokenVerifier: verify ? { verify } : null
  });
  const app = express();
  app.use(express.json());
  app.use('/api/internal/naat-profile', router);
  return { app, verify };
}

const post = (app, over = {}) =>
  request(app)
    .post('/api/internal/naat-profile')
    .set('Authorization', `Bearer ${over.token || 'tok'}`)
    .send(
      over.body !== undefined
        ? over.body
        : { genieSub: 'u', iss: 'kc', profile: { sect: 'sunni' }, profileVersion: 1, replicationId: 'r1' }
    );

describe('http/naat-profile-routes', () => {
  afterEach(() => {
    delete process.env.NAAT_SYNC_INTERNAL_ENABLED;
  });

  it('is a 404 when the feature flag is off (fail-closed default)', async () => {
    process.env.NAAT_SYNC_INTERNAL_ENABLED = '0';
    const { app } = makeApp();
    expect((await post(app)).status).toBe(404);
  });

  it('404 when the flag is unset (default is off)', async () => {
    const { app } = makeApp();
    expect((await post(app)).status).toBe(404);
  });

  it('404 on edge-originated calls — the marker header is refused even with the flag on', async () => {
    process.env.NAAT_SYNC_INTERNAL_ENABLED = '1';
    try {
      // No auth header at all: the marker check fires BEFORE auth, so a
      // 404 (not 401) proves the edge rule ran first.
      const { app } = makeApp();
      const res = await request(app).get('/api/internal/naat-profile').set('X-NAAT-Internal-Blocked', '1');
      expect(res.status).toBe(404);
    } finally {
      delete process.env.NAAT_SYNC_INTERNAL_ENABLED;
    }
  });

  it('401 without a bearer token', async () => {
    process.env.NAAT_SYNC_INTERNAL_ENABLED = '1';
    const { app } = makeApp();
    const res = await request(app).post('/api/internal/naat-profile').send({ genieSub: 'u' });
    expect(res.status).toBe(401);
  });

  it('401 with an invalid token', async () => {
    process.env.NAAT_SYNC_INTERNAL_ENABLED = '1';
    const { app } = makeApp({ verifyImpl: jest.fn().mockRejectedValue(new Error('bad')) });
    expect((await post(app, { token: 'forged' })).status).toBe(401);
  });

  it('azp pin: unset accepts any role-bearing client; set rejects a token naming another client', async () => {
    // unset (default): role is the only gate
    process.env.NAAT_SYNC_INTERNAL_ENABLED = '1';
    delete process.env.KC_NAAT_PROFILE_CLIENT_ID;
    let res = await post(
      makeApp({ claims: { iss: 'kc', sub: 'svc', realm_access: { roles: ['naat-profile-replicator'] } } }).app
    );
    expect(res.status).toBe(200);

    // set: the token must NAME the pinned client
    process.env.KC_NAAT_PROFILE_CLIENT_ID = 'naat-profile-client';
    try {
      const named = {
        ...{ iss: 'kc', sub: 'svc', realm_access: { roles: ['naat-profile-replicator'] } },
        azp: 'naat-profile-client'
      };
      expect((await post(makeApp({ claims: named }).app)).status).toBe(200);
      const other = {
        ...{ iss: 'kc', sub: 'svc', realm_access: { roles: ['naat-profile-replicator'] } },
        azp: 'some-other-client'
      };
      res = await post(makeApp({ claims: other }).app);
      expect(res.status).toBe(403);
      expect(res.body.error).toContain('pinned client');
      const unnamed = { ...{ iss: 'kc', sub: 'svc', realm_access: { roles: ['naat-profile-replicator'] } } }; // no azp at all
      expect((await post(makeApp({ claims: unnamed }).app)).status).toBe(403);
    } finally {
      delete process.env.KC_NAAT_PROFILE_CLIENT_ID;
    }
  });

  it('403 when the token lacks the naat-profile-replicator role (a wrong client)', async () => {
    process.env.NAAT_SYNC_INTERNAL_ENABLED = '1';
    const { app } = makeApp({
      claims: { iss: 'kc', sub: 'genie-proxy-service-account', realm_access: { roles: ['admin'] } }
    });
    const res = await post(app);
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/naat-profile-replicator/);
  });

  it('500 fail-closed when no verifier was injected anywhere', async () => {
    process.env.NAAT_SYNC_INTERNAL_ENABLED = '1';
    // No deps.tokenVerifier and the composition root injected nothing: the
    // middleware's getTokenVerifier (mocked here) answers null.
    const savedVerifier = mockImpls.verifier;
    mockImpls.verifier = null;
    const { app } = makeApp({ claims: null, getAppliedImpl: jest.fn() });
    mockImpls.verifier = savedVerifier;
    const res = await request(app)
      .post('/api/internal/naat-profile')
      .set('Authorization', 'Bearer tok')
      .send({ genieSub: 'u' });
    expect(res.status).toBe(500);
    expect(res.body.error).toBe('AUTH_NOT_CONFIGURED');
  });

  it('200 with the applied result when everything checks out', async () => {
    process.env.NAAT_SYNC_INTERNAL_ENABLED = '1';
    const { app } = makeApp({
      reconcileImpl: jest.fn().mockResolvedValue({ applied: { added: ['naat-sect-sunni'], removed: [] } })
    });
    const res = await post(app);
    expect(res.status).toBe(200);
    expect(res.body.applied.added).toEqual(['naat-sect-sunni']);
  });

  it('202 + queued when Keycloak is degraded', async () => {
    process.env.NAAT_SYNC_INTERNAL_ENABLED = '1';
    const queueForRetryImpl = jest.fn();
    const { app } = makeApp({
      reconcileImpl: jest.fn().mockImplementation(() => {
        throw new KeycloakDegradedError('kc down');
      }),
      queueForRetryImpl
    });
    const res = await post(app);
    expect(res.status).toBe(202);
    expect(res.body.queued).toBe(true);
    expect(queueForRetryImpl).toHaveBeenCalledTimes(1);
  });

  it('400 on a validation failure (a real ProfileValidationError instance)', async () => {
    process.env.NAAT_SYNC_INTERNAL_ENABLED = '1';
    const { app } = makeApp({
      reconcileImpl: jest.fn().mockImplementation(() => {
        throw new ProfileValidationError('profileVersion must be a positive integer');
      })
    });
    const res = await post(app, { body: { genieSub: 'u', profileVersion: 0, profile: {} } });
    expect(res.status).toBe(400);
  });

  it('409 on a stale profileVersion, carrying the applied version', async () => {
    process.env.NAAT_SYNC_INTERNAL_ENABLED = '1';
    const { app } = makeApp({
      reconcileImpl: jest.fn().mockImplementation(() => {
        throw new StaleProfileVersionError(5, 3);
      })
    });
    const res = await post(app, { body: { genieSub: 'u', profileVersion: 3, profile: {} } });
    expect(res.status).toBe(409);
    expect(res.body.appliedVersion).toBe(5);
  });

  it('GET diagnostics requires the same role', async () => {
    process.env.NAAT_SYNC_INTERNAL_ENABLED = '1';
    const { app } = makeApp({
      claims: { iss: 'kc', sub: 'svc', realm_access: { roles: [] } },
      getAppliedImpl: jest.fn().mockResolvedValue({ genieSub: 'u', applied: { groups: ['naat-sect-sunni'] } })
    });
    const res = await request(app).get('/api/internal/naat-profile/u').set('Authorization', 'Bearer tok');
    expect(res.status).toBe(403);
  });

  it('GET diagnostics returns the applied state for a valid replicator', async () => {
    process.env.NAAT_SYNC_INTERNAL_ENABLED = '1';
    const { app } = makeApp({
      getAppliedImpl: jest.fn().mockResolvedValue({ genieSub: 'u', applied: { groups: ['naat-sect-sunni'] } })
    });
    const res = await request(app).get('/api/internal/naat-profile/u').set('Authorization', 'Bearer tok');
    expect(res.status).toBe(200);
    expect(res.body.applied.groups).toEqual(['naat-sect-sunni']);
  });
});
