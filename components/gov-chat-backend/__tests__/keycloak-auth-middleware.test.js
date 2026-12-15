'use strict';

// Mock shared-lib (the middleware requires it as '../../../../shared-lib' from src/host/http/middleware/)
jest.mock(
  '../shared-lib',
  () => ({
    logger: {
      info: jest.fn(),
      error: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn()
    }
  }),
  { virtual: true }
);

// Mock the token-verifier connector the middleware wires by default
const mockVerifyToken = jest.fn();
const mockCheckUserStatusInKeycloak = jest.fn();
const mockConfiguredIssuers = jest.fn().mockReturnValue(['http://localhost:8080/realms/genie']);
jest.mock('../src/adapters/keycloak/token-verifier', () => ({
  createTokenVerifier: () => ({
    verify: (...args) => mockVerifyToken(...args),
    checkAccountStatus: (...args) => mockCheckUserStatusInKeycloak(...args),
    acceptedIssuers: (...args) => mockConfiguredIssuers(...args)
  })
}));

// The signature-verified marker's key: ONE definition the middleware reads
// (shared-lib/keycloak-auth-markers — a light module; the real auth-service
// is never loaded in this suite, the verifier and provisioning mocks cover
// its only consumers).
const { SIGNATURE_VERIFIED_DETAIL } = require('../../shared/lib/keycloak-auth-markers');

// Mock user-provisioning-service
const mockProvisionUser = jest.fn();
const mockMarkUserAsDeleted = jest.fn();
jest.mock('../src/host/identity/user-provisioning-service', () => ({
  provisionUser: (...args) => mockProvisionUser(...args),
  markUserAsDeleted: (...args) => mockMarkUserAsDeleted(...args)
}));

const {
  keycloakAuthMiddleware,
  setTokenVerifier,
  getTokenVerifier,
  isPublicRoute,
  PUBLIC_PATHS
} = require('../src/host/http/middleware/keycloak-auth-middleware');

// The composition root injects the connector in production; the suite
// injects its mock here.
setTokenVerifier({
  verify: (...args) => mockVerifyToken(...args),
  checkAccountStatus: (...args) => mockCheckUserStatusInKeycloak(...args),
  acceptedIssuers: (...args) => mockConfiguredIssuers(...args)
});

describe('isPublicRoute', () => {
  it('should identify /health as public', () => {
    expect(isPublicRoute('/health')).toBe(true);
  });

  it('should identify /api/health as public', () => {
    expect(isPublicRoute('/api/health')).toBe(true);
  });

  it('should identify /api-docs as public', () => {
    expect(isPublicRoute('/api-docs')).toBe(true);
  });

  it('should identify /api/auth/callback as public', () => {
    expect(isPublicRoute('/api/auth/callback')).toBe(true);
  });

  it('should identify /api/auth/logout/callback as public', () => {
    expect(isPublicRoute('/api/auth/logout/callback')).toBe(true);
  });

  it('should NOT identify /api/auth/login as public (legacy endpoint removed)', () => {
    expect(isPublicRoute('/api/auth/login')).toBe(false);
  });

  it('should NOT identify /api/auth/register as public (legacy endpoint removed)', () => {
    expect(isPublicRoute('/api/auth/register')).toBe(false);
  });

  it('should NOT identify /api/chat as public', () => {
    expect(isPublicRoute('/api/chat')).toBe(false);
  });

  it('should NOT identify /api/me as public', () => {
    expect(isPublicRoute('/api/me')).toBe(false);
  });

  it('should NOT identify /api/admin as public', () => {
    expect(isPublicRoute('/api/admin')).toBe(false);
  });

  it('should NOT identify /api/analytics as public', () => {
    expect(isPublicRoute('/api/analytics')).toBe(false);
  });

  it('should NOT identify /api/files as public', () => {
    expect(isPublicRoute('/api/files')).toBe(false);
  });

  it('should NOT identify /api/categories as public', () => {
    expect(isPublicRoute('/api/categories')).toBe(false);
  });
});

describe('keycloakAuthMiddleware.authenticate', () => {
  let req, res, next;

  beforeEach(() => {
    req = {
      headers: {},
      user: undefined,
      path: '/api/protected',
      originalUrl: '/api/protected'
    };
    res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis()
    };
    next = jest.fn();
    mockVerifyToken.mockReset();
    mockProvisionUser.mockReset();
    mockCheckUserStatusInKeycloak.mockReset();
    mockMarkUserAsDeleted.mockReset();
  });

  it('should return 401 TOKEN_INVALID when no Authorization header is present', async () => {
    await keycloakAuthMiddleware.authenticate(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({
      error: 'TOKEN_INVALID',
      message: 'Missing or malformed Authorization header',
      details: {}
    });
    expect(next).not.toHaveBeenCalled();
  });

  it('should return 401 TOKEN_INVALID when Authorization header does not start with Bearer', async () => {
    req.headers.authorization = 'Basic abc123';

    await keycloakAuthMiddleware.authenticate(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({
      error: 'TOKEN_INVALID',
      message: 'Missing or malformed Authorization header',
      details: {}
    });
    expect(next).not.toHaveBeenCalled();
  });

  it('should return 401 TOKEN_INVALID when Bearer token is empty', async () => {
    req.headers.authorization = 'Bearer ';

    await keycloakAuthMiddleware.authenticate(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({
      error: 'TOKEN_INVALID',
      message: 'Missing or malformed Authorization header',
      details: {}
    });
    expect(next).not.toHaveBeenCalled();
  });

  it('should return 401 TOKEN_EXPIRED when token is expired', async () => {
    req.headers.authorization = 'Bearer valid-token';
    const err = new Error('some-internal-detail-exposed');
    err.code = 'TOKEN_EXPIRED';
    mockVerifyToken.mockRejectedValue(err);

    await keycloakAuthMiddleware.authenticate(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({
      error: 'TOKEN_EXPIRED',
      message: 'Token has expired',
      details: {}
    });
    expect(next).not.toHaveBeenCalled();
  });

  it('should return 503 AUTH_SERVICE_UNAVAILABLE when the auth service is unreachable', async () => {
    // The verifier reports an infrastructure outage as AUTH_SERVICE_UNAVAILABLE.
    // Answering 401 here would send every user to the login page — the
    // frontend's httpService treats 401 as "your session died" (silent token
    // refresh, then a redirect to Keycloak). 503 is the contract it handles,
    // and the same one the document repository already answers.
    req.headers.authorization = 'Bearer valid-token';
    const err = new Error('Authentication service is temporarily unavailable (JWKS fetch failed: fetch failed)');
    err.code = 'AUTH_SERVICE_UNAVAILABLE';
    mockVerifyToken.mockRejectedValue(err);

    await keycloakAuthMiddleware.authenticate(req, res, next);

    expect(res.status).toHaveBeenCalledWith(503);
    // Fixed body: the internal detail stays in the log, never in the response.
    expect(res.json).toHaveBeenCalledWith({
      error: 'AUTH_SERVICE_UNAVAILABLE',
      message: 'Authentication service unavailable',
      details: {}
    });
    expect(next).not.toHaveBeenCalled();
    // No introspection probe on an outage — Keycloak is the thing that is down.
    expect(mockCheckUserStatusInKeycloak).not.toHaveBeenCalled();
  });

  it('should call Keycloak introspection on TOKEN_EXPIRED and mark user as deleted when disabled', async () => {
    // Create a valid JWT format token for issuer extraction
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'test-key' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        sub: '12345678-1234-1234-1234-123456789012',
        iss: 'http://localhost:8080/realms/genie',
        exp: Math.floor(Date.now() / 1000) - 3600
      })
    ).toString('base64url');
    const sig = Buffer.from('mock-signature').toString('base64url');
    const expiredToken = `${header}.${payload}.${sig}`;

    req.headers.authorization = `Bearer ${expiredToken}`;
    const err = new Error('Token expired');
    err.code = 'TOKEN_EXPIRED';
    // A genuinely expired token: jose raised JWTExpired AFTER the signature
    // verified — the rejection carries the probe precondition (#1766).
    err.details = { [SIGNATURE_VERIFIED_DETAIL]: true };
    mockVerifyToken.mockRejectedValue(err);
    mockCheckUserStatusInKeycloak.mockResolvedValue({ active: false, disabled: true });
    mockMarkUserAsDeleted.mockResolvedValue(undefined);

    await keycloakAuthMiddleware.authenticate(req, res, next);

    expect(mockCheckUserStatusInKeycloak).toHaveBeenCalledWith(expiredToken, 'http://localhost:8080/realms/genie');
    expect(mockMarkUserAsDeleted).toHaveBeenCalledWith(
      'http://localhost:8080/realms/genie#12345678-1234-1234-1234-123456789012'
    );
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({
      error: 'TOKEN_EXPIRED',
      message: 'Token has expired',
      details: {}
    });
  });

  it('should not mark user as deleted when Keycloak introspection returns active user', async () => {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'test-key' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        sub: '12345678-1234-1234-1234-123456789012',
        iss: 'http://localhost:8080/realms/genie',
        exp: Math.floor(Date.now() / 1000) - 3600
      })
    ).toString('base64url');
    const sig = Buffer.from('mock-signature').toString('base64url');
    const expiredToken = `${header}.${payload}.${sig}`;

    req.headers.authorization = `Bearer ${expiredToken}`;
    const err = new Error('Token expired');
    err.code = 'TOKEN_EXPIRED';
    // A genuinely expired token: jose raised JWTExpired AFTER the signature
    // verified — the rejection carries the probe precondition (#1766).
    err.details = { [SIGNATURE_VERIFIED_DETAIL]: true };
    mockVerifyToken.mockRejectedValue(err);
    mockCheckUserStatusInKeycloak.mockResolvedValue({ active: true, disabled: false });

    await keycloakAuthMiddleware.authenticate(req, res, next);

    expect(mockCheckUserStatusInKeycloak).toHaveBeenCalledWith(expiredToken, 'http://localhost:8080/realms/genie');
    expect(mockMarkUserAsDeleted).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
  });

  it('should NOT probe Keycloak for a TOKEN_EXPIRED whose signature never verified (#1766)', async () => {
    // A forged token — trusted issuer, past `exp`, broken signature — is
    // classified TOKEN_EXPIRED from the UNVERIFIED payload. The classification
    // is the client contract (expiry outranks the signature failure), but the
    // UserInfo probe is the expiry path's side effect: without the
    // signature-verified precondition, an unauthenticated flood of forged
    // tokens drives one outbound Keycloak GET per request.
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'test-key' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        sub: '12345678-1234-1234-1234-123456789012',
        iss: 'http://localhost:8080/realms/genie',
        exp: Math.floor(Date.now() / 1000) - 3600
      })
    ).toString('base64url');
    const sig = Buffer.from('mock-signature').toString('base64url');
    const forgedToken = `${header}.${payload}.${sig}`;

    req.headers.authorization = `Bearer ${forgedToken}`;
    const err = new Error('Token expired');
    err.code = 'TOKEN_EXPIRED';
    // No `details.signatureVerified`: the expiry came from the unverified payload.
    err.details = {};
    mockVerifyToken.mockRejectedValue(err);

    await keycloakAuthMiddleware.authenticate(req, res, next);

    expect(mockCheckUserStatusInKeycloak).not.toHaveBeenCalled();
    expect(mockMarkUserAsDeleted).not.toHaveBeenCalled();
    // The client classification is unchanged.
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({
      error: 'TOKEN_EXPIRED',
      message: 'Token has expired',
      details: {}
    });
  });

  it('should not mark user as deleted when Keycloak introspection fails (returns null)', async () => {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'test-key' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        sub: '12345678-1234-1234-1234-123456789012',
        iss: 'http://localhost:8080/realms/genie',
        exp: Math.floor(Date.now() / 1000) - 3600
      })
    ).toString('base64url');
    const sig = Buffer.from('mock-signature').toString('base64url');
    const expiredToken = `${header}.${payload}.${sig}`;

    req.headers.authorization = `Bearer ${expiredToken}`;
    const err = new Error('Token expired');
    err.code = 'TOKEN_EXPIRED';
    // A genuinely expired token: jose raised JWTExpired AFTER the signature
    // verified — the rejection carries the probe precondition (#1766).
    err.details = { [SIGNATURE_VERIFIED_DETAIL]: true };
    mockVerifyToken.mockRejectedValue(err);
    mockCheckUserStatusInKeycloak.mockResolvedValue(null); // Introspection failed

    await keycloakAuthMiddleware.authenticate(req, res, next);

    expect(mockCheckUserStatusInKeycloak).toHaveBeenCalled();
    expect(mockMarkUserAsDeleted).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
  });

  it('should not call introspection when the expired token names an issuer the verifier does not trust', async () => {
    // Defense-in-depth pin: the shared verifier resolves the issuer map
    // before reporting expiry, so a TOKEN_EXPIRED always names a trusted
    // iss — this test additionally pins that the middleware refuses to
    // probe a NON-configured issuer, should that verifier contract ever
    // drift (or a caller bypass verifyToken).
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'test-key' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        sub: '12345678-1234-1234-1234-123456789012',
        iss: 'http://10.0.0.5:8500/realms/attacker',
        exp: Math.floor(Date.now() / 1000) - 3600
      })
    ).toString('base64url');
    const sig = Buffer.from('mock-signature').toString('base64url');
    const expiredToken = `${header}.${payload}.${sig}`;

    req.headers.authorization = `Bearer ${expiredToken}`;
    const err = new Error('Token expired');
    err.code = 'TOKEN_EXPIRED';
    // A genuinely expired token: jose raised JWTExpired AFTER the signature
    // verified — the rejection carries the probe precondition (#1766).
    err.details = { [SIGNATURE_VERIFIED_DETAIL]: true };
    mockVerifyToken.mockRejectedValue(err);

    await keycloakAuthMiddleware.authenticate(req, res, next);

    expect(mockCheckUserStatusInKeycloak).not.toHaveBeenCalled();
    expect(mockMarkUserAsDeleted).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({
      error: 'TOKEN_EXPIRED',
      message: 'Token has expired',
      details: {}
    });
  });

  it('should not call introspection when token format is invalid (cannot extract issuer)', async () => {
    req.headers.authorization = 'Bearer invalid-token-format';
    const err = new Error('Token expired');
    err.code = 'TOKEN_EXPIRED';
    mockVerifyToken.mockRejectedValue(err);

    await keycloakAuthMiddleware.authenticate(req, res, next);

    expect(mockCheckUserStatusInKeycloak).not.toHaveBeenCalled();
    expect(mockMarkUserAsDeleted).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
  });

  it('should not call introspection when token has malformed base64url payload', async () => {
    req.headers.authorization = 'Bearer header.invalidbase64==.signature';
    const err = new Error('Token expired');
    err.code = 'TOKEN_EXPIRED';
    mockVerifyToken.mockRejectedValue(err);

    await keycloakAuthMiddleware.authenticate(req, res, next);

    expect(mockCheckUserStatusInKeycloak).not.toHaveBeenCalled();
    expect(mockMarkUserAsDeleted).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
  });

  it('should return 401 TOKEN_INVALID when token verification fails', async () => {
    req.headers.authorization = 'Bearer invalid-token';
    const err = new Error('internal-jose-error-details');
    err.code = 'TOKEN_INVALID';
    mockVerifyToken.mockRejectedValue(err);

    await keycloakAuthMiddleware.authenticate(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({
      error: 'TOKEN_INVALID',
      message: 'Token verification failed',
      details: {}
    });
    expect(next).not.toHaveBeenCalled();
  });

  it('should call next() and set req.user from ArangoDB provisioning result', async () => {
    req.headers.authorization = 'Bearer valid-token';
    const decodedPayload = {
      iss_sub: 'http://localhost:8080/realms/genie#12345678',
      sub: '12345678',
      iss: 'http://localhost:8080/realms/genie',
      aud: 'genie-app',
      email: 'test@example.com',
      name: 'Test User',
      preferred_username: 'testuser',
      realm_access: { roles: ['user', 'admin'] },
      exp: Math.floor(Date.now() / 1000) + 3600,
      iat: Math.floor(Date.now() / 1000)
    };
    mockVerifyToken.mockResolvedValue(decodedPayload);

    const arangoDbUser = {
      _key: 'users/123',
      iss_sub: 'http://localhost:8080/realms/genie#12345678',
      sub: '12345678',
      iss: 'http://localhost:8080/realms/genie',
      email: 'test@example.com',
      name: 'Test User',
      roles: ['user', 'admin'],
      active: true,
      deleted: false,
      createdAt: '2026-03-01T00:00:00.000Z',
      updatedAt: '2026-03-30T00:00:00.000Z'
    };
    mockProvisionUser.mockResolvedValue(arangoDbUser);

    await keycloakAuthMiddleware.authenticate(req, res, next);

    // The auth context rides along so the provisioner's reactivation gate
    // (#1438) can consult Keycloak with the very token that was verified
    expect(mockProvisionUser).toHaveBeenCalledWith(decodedPayload, {
      token: 'valid-token',
      issuer: 'http://localhost:8080/realms/genie'
    });
    expect(next).toHaveBeenCalled();
    // Verify JWT authentication fields, NOT ArangoDB internal fields
    expect(req.user.iss_sub).toBe('http://localhost:8080/realms/genie#12345678');
    expect(req.user.sub).toBe('12345678');
    expect(req.user.email).toBe('test@example.com');
    expect(req.user.roles).toEqual(['user', 'admin']);
    // Do NOT verify req.user._key (ArangoDB internal field)
    expect(res.status).not.toHaveBeenCalled();
  });

  it('should pass through provisioning result when user has no name (uses preferred_username from ArangoDB)', async () => {
    req.headers.authorization = 'Bearer valid-token';
    const decodedPayload = {
      iss_sub: 'http://localhost:8080/realms/genie#12345678',
      sub: '12345678',
      iss: 'http://localhost:8080/realms/genie',
      aud: 'genie-app',
      email: 'test@example.com',
      preferred_username: 'testuser',
      realm_access: { roles: ['user'] },
      exp: Math.floor(Date.now() / 1000) + 3600,
      iat: Math.floor(Date.now() / 1000)
    };
    mockVerifyToken.mockResolvedValue(decodedPayload);
    mockProvisionUser.mockResolvedValue({
      _key: 'users/123',
      iss_sub: 'http://localhost:8080/realms/genie#12345678',
      sub: '12345678',
      iss: 'http://localhost:8080/realms/genie',
      email: 'test@example.com',
      name: 'testuser',
      roles: ['user'],
      active: true,
      deleted: false,
      createdAt: '2026-03-01T00:00:00.000Z',
      updatedAt: '2026-03-30T00:00:00.000Z'
    });

    await keycloakAuthMiddleware.authenticate(req, res, next);

    expect(req.user.name).toBe('testuser');
  });

  it('should handle missing realm_access gracefully', async () => {
    req.headers.authorization = 'Bearer valid-token';
    const decodedPayload = {
      iss_sub: 'http://localhost:8080/realms/genie#12345678',
      sub: '12345678',
      iss: 'http://localhost:8080/realms/genie',
      aud: 'genie-app',
      email: 'test@example.com',
      exp: Math.floor(Date.now() / 1000) + 3600,
      iat: Math.floor(Date.now() / 1000)
    };
    mockVerifyToken.mockResolvedValue(decodedPayload);
    mockProvisionUser.mockResolvedValue({
      _key: 'users/123',
      iss_sub: 'http://localhost:8080/realms/genie#12345678',
      sub: '12345678',
      iss: 'http://localhost:8080/realms/genie',
      email: 'test@example.com',
      name: null,
      roles: [],
      active: true,
      deleted: false,
      createdAt: '2026-03-01T00:00:00.000Z',
      updatedAt: '2026-03-30T00:00:00.000Z'
    });

    await keycloakAuthMiddleware.authenticate(req, res, next);

    expect(req.user.roles).toEqual([]);
  });

  it('should return 403 when provisioning returns a soft-deleted user (defense-in-depth)', async () => {
    req.headers.authorization = 'Bearer valid-token';
    const decodedPayload = {
      iss_sub: 'http://localhost:8080/realms/genie#12345678',
      sub: '12345678',
      iss: 'http://localhost:8080/realms/genie',
      aud: 'genie-app',
      email: 'deleted@example.com',
      exp: Math.floor(Date.now() / 1000) + 3600,
      iat: Math.floor(Date.now() / 1000)
    };
    mockVerifyToken.mockResolvedValue(decodedPayload);
    mockProvisionUser.mockResolvedValue({
      _key: 'users/123',
      iss_sub: 'http://localhost:8080/realms/genie#12345678',
      sub: '12345678',
      iss: 'http://localhost:8080/realms/genie',
      email: 'deleted@example.com',
      name: 'Deleted User',
      roles: [],
      active: false,
      deleted: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-15T00:00:00.000Z'
    });

    await keycloakAuthMiddleware.authenticate(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      error: 'FORBIDDEN',
      message: 'User account is deactivated',
      details: {}
    });
    expect(next).not.toHaveBeenCalled();
  });

  it('should allow re-activated user (provisionUser returns user with deleted=false)', async () => {
    req.headers.authorization = 'Bearer valid-token';
    const decodedPayload = {
      iss_sub: 'http://localhost:8080/realms/genie#12345678',
      sub: '12345678',
      iss: 'http://localhost:8080/realms/genie',
      aud: 'genie-app',
      email: 'reactivated@example.com',
      name: 'Reactivated User',
      realm_access: { roles: ['user'] },
      exp: Math.floor(Date.now() / 1000) + 3600,
      iat: Math.floor(Date.now() / 1000)
    };
    mockVerifyToken.mockResolvedValue(decodedPayload);
    mockProvisionUser.mockResolvedValue({
      _key: 'users/123',
      iss_sub: 'http://localhost:8080/realms/genie#12345678',
      sub: '12345678',
      iss: 'http://localhost:8080/realms/genie',
      email: 'reactivated@example.com',
      name: 'Reactivated User',
      roles: ['user'],
      active: true,
      deleted: false,
      deletedAt: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: expect.any(String)
    });

    await keycloakAuthMiddleware.authenticate(req, res, next);

    expect(next).toHaveBeenCalled();
    expect(req.user.deleted).toBe(false);
    expect(req.user.deletedAt).toBeNull();
    expect(res.status).not.toHaveBeenCalled();
  });

  it('should return 500 PROVISIONING_FAILED when provisioning throws error', async () => {
    req.headers.authorization = 'Bearer valid-token';
    const decodedPayload = {
      iss_sub: 'http://localhost:8080/realms/genie#12345678',
      sub: '12345678',
      iss: 'http://localhost:8080/realms/genie',
      aud: 'genie-app',
      email: 'test@example.com',
      exp: Math.floor(Date.now() / 1000) + 3600,
      iat: Math.floor(Date.now() / 1000)
    };
    mockVerifyToken.mockResolvedValue(decodedPayload);
    mockProvisionUser.mockRejectedValue(new Error('ArangoDB connection refused'));

    await keycloakAuthMiddleware.authenticate(req, res, next);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({
      error: 'PROVISIONING_FAILED',
      message: 'User provisioning failed',
      details: {}
    });
    expect(next).not.toHaveBeenCalled();
  });

  it('should return 401 TOKEN_INVALID with generic message when TokenVerificationError has internal details', async () => {
    req.headers.authorization = 'Bearer token-with-internal-details';
    const err = new Error('http://keycloak:8080/realms/genie exposed URL');
    err.code = 'TOKEN_INVALID';
    mockVerifyToken.mockRejectedValue(err);

    await keycloakAuthMiddleware.authenticate(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({
      error: 'TOKEN_INVALID',
      message: 'Token verification failed',
      details: {}
    });
  });

  it('should return 401 TOKEN_EXPIRED with hardcoded message when TokenVerificationError has internal details', async () => {
    req.headers.authorization = 'Bearer expired-with-internal-details';
    const err = new Error('JWTExpired at epoch 1714435200 for client genie-app');
    err.code = 'TOKEN_EXPIRED';
    mockVerifyToken.mockRejectedValue(err);

    await keycloakAuthMiddleware.authenticate(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({
      error: 'TOKEN_EXPIRED',
      message: 'Token has expired',
      details: {}
    });
  });

  it('should return 401 TOKEN_INVALID with generic message for unknown error type (non-TokenVerificationError)', async () => {
    req.headers.authorization = 'Bearer unexpected-error';
    mockVerifyToken.mockRejectedValue(new TypeError('Cannot read properties of undefined'));

    await keycloakAuthMiddleware.authenticate(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({
      error: 'TOKEN_INVALID',
      message: 'Token verification failed',
      details: {}
    });
  });

  it('should attach JWT claims to req.claims for header construction', async () => {
    req.headers.authorization = 'Bearer valid-token';
    const decodedPayload = {
      iss_sub: 'http://localhost:8080/realms/genie#12345678',
      sub: '12345678',
      iss: 'http://localhost:8080/realms/genie',
      aud: 'genie-app',
      email: 'test@example.com',
      name: 'Test User',
      preferred_username: 'testuser',
      realm_access: { roles: ['user', 'admin'] },
      exp: Math.floor(Date.now() / 1000) + 3600,
      iat: Math.floor(Date.now() / 1000)
    };
    mockVerifyToken.mockResolvedValue(decodedPayload);
    mockProvisionUser.mockResolvedValue({
      _key: 'users/123',
      iss_sub: 'http://localhost:8080/realms/genie#12345678',
      sub: '12345678',
      iss: 'http://localhost:8080/realms/genie',
      email: 'test@example.com',
      name: 'Test User',
      roles: ['user', 'admin'],
      active: true,
      deleted: false,
      createdAt: '2026-03-01T00:00:00.000Z',
      updatedAt: '2026-03-30T00:00:00.000Z'
    });

    await keycloakAuthMiddleware.authenticate(req, res, next);

    expect(req.claims).toBeDefined();
    expect(req.claims.iss).toBe('http://localhost:8080/realms/genie');
    expect(req.claims.sub).toBe('12345678');
    expect(req.claims.realm_access).toEqual({ roles: ['user', 'admin'] });
  });
});

describe('setTokenVerifier', () => {
  it('getTokenVerifier mirrors the injected instance through set/restore', () => {
    // Earlier tests in this file may have left a verifier injected — the
    // getter mirrors whatever the composition root last set, so assert the
    // DELTA, not a global null.
    const before = getTokenVerifier();
    const verifier = {
      acceptedIssuers: jest.fn().mockReturnValue([]),
      verify: jest.fn(),
      checkAccountStatus: jest.fn()
    };
    const restore = setTokenVerifier(verifier);
    expect(getTokenVerifier()).toBe(verifier); // same instance — one verified-identity source
    restore();
    expect(getTokenVerifier()).toBe(before || null);
  });

  it('rejects a connector that token-verifier does not implement the port', () => {
    expect(() => setTokenVerifier({ verify: jest.fn() })).toThrow(
      new TypeError('token-verifier does not implement the port (acceptedIssuers)')
    );
  });

  it('returns a handle that restores the previous verifier', async () => {
    const verifier = {
      verify: jest
        .fn()
        .mockResolvedValue({ iss_sub: 'iss#sub', sub: 'sub', iss: 'http://localhost:8080/realms/genie' }),
      acceptedIssuers: jest.fn().mockReturnValue([]),
      checkAccountStatus: jest.fn()
    };
    const req = { path: '/api/chat', originalUrl: '/api/chat', headers: { authorization: 'Bearer a-token' } };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();

    const restore = setTokenVerifier(verifier);
    await keycloakAuthMiddleware.authenticate(req, res, next);
    expect(verifier.verify).toHaveBeenCalledWith('a-token');

    restore();
    await keycloakAuthMiddleware.authenticate(req, res, next);
    expect(mockVerifyToken).toHaveBeenCalledWith('a-token');
  });
});

describe('requireAdmin', () => {
  let req, res, next;

  beforeEach(() => {
    req = {
      user: undefined,
      path: '/api/admin/something',
      originalUrl: '/api/admin/something'
    };
    res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis()
    };
    next = jest.fn();
  });

  it('should allow access when user has admin role', async () => {
    req.user = {
      _key: 'users/123',
      iss_sub: 'http://localhost:8080/realms/genie#12345678',
      email: 'admin@example.com',
      name: 'Admin User',
      roles: ['user', 'admin']
    };
    req.claims = {
      realm_access: {
        roles: ['user', 'admin']
      }
    };

    keycloakAuthMiddleware.requireAdmin(req, res, next);

    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
  });

  it('should return 403 when user lacks admin role', async () => {
    req.user = {
      _key: 'users/456',
      iss_sub: 'http://localhost:8080/realms/genie#456789',
      email: 'user@example.com',
      name: 'Regular User',
      roles: ['user']
    };
    req.claims = {
      realm_access: {
        roles: ['user']
      }
    };

    keycloakAuthMiddleware.requireAdmin(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      error: 'FORBIDDEN',
      message: 'Admin access required',
      details: {}
    });
  });

  it('should return 403 when claims.realm_access.roles is missing', async () => {
    req.user = {
      _key: 'users/789',
      iss_sub: 'http://localhost:8080/realms/genie#789',
      email: 'no-roles@example.com',
      name: 'No Roles User'
    };
    // No realm_access in claims
    req.claims = {};

    keycloakAuthMiddleware.requireAdmin(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      error: 'FORBIDDEN',
      message: 'Admin access required',
      details: {}
    });
  });

  it('should return 403 when claims.realm_access.roles is not an array', async () => {
    req.user = {
      _key: 'users/999',
      iss_sub: 'http://localhost:8080/realms/genie#999',
      email: 'invalid-roles@example.com',
      name: 'Invalid Roles User'
    };
    req.claims = {
      realm_access: {
        roles: 'not-an-array'
      }
    };

    keycloakAuthMiddleware.requireAdmin(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      error: 'FORBIDDEN',
      message: 'Admin access required',
      details: {}
    });
  });

  it('should return 403 when claims is undefined', async () => {
    req.user = {
      _key: 'users/111',
      iss_sub: 'http://localhost:8080/realms/genie#111',
      email: 'user@example.com',
      name: 'Undefined Claims User'
    };
    req.claims = undefined;

    keycloakAuthMiddleware.requireAdmin(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      error: 'FORBIDDEN',
      message: 'Admin access required',
      details: {}
    });
  });

  it('should return 403 when claims.realm_access exists but has no roles', async () => {
    req.user = {
      _key: 'users/333',
      iss_sub: 'http://localhost:8080/realms/genie#333',
      email: 'no-roles-prop@example.com',
      name: 'No Roles Prop User'
    };
    req.claims = {
      realm_access: {}
    };

    keycloakAuthMiddleware.requireAdmin(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      error: 'FORBIDDEN',
      message: 'Admin access required',
      details: {}
    });
  });

  it('should return 403 when roles array is empty', async () => {
    req.user = {
      _key: 'users/000',
      iss_sub: 'http://localhost:8080/realms/genie#000',
      email: 'empty-roles@example.com',
      name: 'Empty Roles User'
    };
    req.claims = {
      realm_access: {
        roles: []
      }
    };

    keycloakAuthMiddleware.requireAdmin(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      error: 'FORBIDDEN',
      message: 'Admin access required',
      details: {}
    });
  });
});

describe('PUBLIC_PATHS', () => {
  it('should contain required public paths', () => {
    expect(PUBLIC_PATHS).toContain('/health');
    expect(PUBLIC_PATHS).toContain('/api/health');
    expect(PUBLIC_PATHS).toContain('/api-docs');
    expect(PUBLIC_PATHS).toContain('/api/auth/callback');
    expect(PUBLIC_PATHS).toContain('/api/auth/logout/callback');
  });
});
