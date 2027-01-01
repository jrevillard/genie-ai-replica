'use strict';

require('../setup-env');

// Mock shared-lib — virtual because it only exists after Docker packaging
jest.mock('../../shared-lib', () => require('../mocks/shared-lib'), { virtual: true });

// Mock user-provisioning-service (used by middleware)
jest.mock('../../src/host/identity/user-provisioning-service', () => ({
  provisionUser: jest.fn(),
  initialize: jest.fn(),
  markUserAsDeleted: jest.fn()
}));

// Mock the TARGET services
jest.mock('../../src/host/identity/user-profile-service', () => ({
  getUserProfile: jest.fn(),
  updateUserProfile: jest.fn(),
  resetUserData: jest.fn()
}));
jest.mock('../../src/host/identity/keycloak-proxy-service', () => ({
  updateOwnProfile: jest.fn(),
  deleteUser: jest.fn()
}));

// Mock ALL other services loaded by index.js (even unused ones)
jest.mock('../../src/host/admin/admin-dashboard-service', () => ({
  getSystemHealth: jest.fn(),
  getDatabaseStats: jest.fn(),
  getLogs: jest.fn(),
  getUserStats: jest.fn(),
  searchLogs: jest.fn(),
  debugYesterdayLogs: jest.fn(),
  backupDatabase: jest.fn(),
  optimizeDatabase: jest.fn(),
  searchUsers: jest.fn(),
  runDiagnostics: jest.fn()
}));
jest.mock('../../src/host/admin/analytics-service', () => ({}));
jest.mock('../../src/host/chat/query-service', () => ({}));
jest.mock('../../src/host/catalog/service-category-service', () => ({}));
jest.mock('../../src/host/weather/weather-service', () => ({}));
jest.mock('../../src/host/identity/session-service', () => ({
  getUserSessions: jest.fn(),
  endSession: jest.fn(),
  createSession: jest.fn()
}));
jest.mock('../../src/host/chat/history/chat-history-service', () => ({
  purgeChatData: jest.fn().mockResolvedValue({ conversations: 0, messages: 0, folders: 0, queries: 0, edges: 0 })
}));
jest.mock('../../src/host/admin/database-operations-service', () => ({}));
jest.mock('../../src/host/chat/translation-service', () => ({}));
jest.mock('../../src/host/admin/logs-service', () => ({
  getLogsSummary: jest.fn()
}));
jest.mock('../../src/host/admin/security-scan-service', () => ({
  getLastScanDetails: jest.fn(),
  runSecurityScan: jest.fn()
}));

// Mock swagger dependencies
jest.mock(
  'swagger-jsdoc',
  () => () => ({
    openapi: '3.0.0',
    info: {},
    components: {},
    security: []
  }),
  { virtual: true }
);
jest.mock(
  'swagger-ui-express',
  () => ({
    serve: [],
    setup: () => (req, res, next) => next()
  }),
  { virtual: true }
);

// Mock keycloak-auth-middleware — allow pass-through, override for 401/403 tests
jest.mock('../../src/host/http/middleware/keycloak-auth-middleware', () => ({
  keycloakAuthMiddleware: {
    authenticate: jest.fn((req, res, next) => next()),
    requireAdmin: jest.fn((req, res, next) => next())
  }
}));

// Prevent process.exit during tests
const originalExit = process.exit;
beforeAll(() => {
  process.exit = jest.fn();
});
afterAll(() => {
  process.exit = originalExit;
});

const { createApp } = require('../../src/host/main');
const request = require('supertest');
const { createValidToken } = require('../fixtures/tokens');

const userProfileService = require('../../src/host/identity/user-profile-service');
const keycloakProxyService = require('../../src/host/identity/keycloak-proxy-service');
const { keycloakAuthMiddleware } = require('../../src/host/http/middleware/keycloak-auth-middleware');

const validToken = createValidToken();

let app;
beforeAll(() => {
  app = createApp({ services: { userProfileService } });
});

beforeEach(() => {
  jest.clearAllMocks();
  keycloakAuthMiddleware.authenticate.mockImplementation((req, res, next) => {
    req.user = { iss_sub: 'http://localhost:8080/realms/genie#user-123', _key: 'user-123' };
    req.claims = { realm_access: { roles: ['offline_access', 'default-roles-genie', 'admin', 'uma_authorization'] } };
    next();
  });
});

function authGet(path) {
  return request(app).get(path).set('Authorization', `Bearer ${validToken}`);
}
function authPost(path, body) {
  return request(app).post(path).set('Authorization', `Bearer ${validToken}`).send(body);
}
function authPut(path, body) {
  return request(app).put(path).set('Authorization', `Bearer ${validToken}`).send(body);
}

// ============================================================
// AC2.1: Auth guard — all endpoints require authentication
// ============================================================
describe('Auth guard', () => {
  it('should return 401 on GET /api/me without token', async () => {
    keycloakAuthMiddleware.authenticate.mockImplementation((req, res) => {
      res.status(401).json({ error: 'TOKEN_INVALID', message: 'Authentication required' });
    });

    const response = await request(app).get('/api/me');
    expect(response.status).toBe(401);
  });

  it('should return 401 on GET /api/me/context without token', async () => {
    keycloakAuthMiddleware.authenticate.mockImplementation((req, res) => {
      res.status(401).json({ error: 'TOKEN_INVALID', message: 'Authentication required' });
    });

    const response = await request(app).get('/api/me/context');
    expect(response.status).toBe(401);
  });

  it('should return 401 on POST /api/me/reset-data without token', async () => {
    keycloakAuthMiddleware.authenticate.mockImplementation((req, res) => {
      res.status(401).json({ error: 'TOKEN_INVALID', message: 'Authentication required' });
    });

    const response = await request(app).post('/api/me/reset-data');
    expect(response.status).toBe(401);
  });

  it('should return 401 on POST /api/me/delete without token', async () => {
    keycloakAuthMiddleware.authenticate.mockImplementation((req, res) => {
      res.status(401).json({ error: 'TOKEN_INVALID', message: 'Authentication required' });
    });

    const response = await request(app).post('/api/me/delete');
    expect(response.status).toBe(401);
  });

  it('should return 401 on PUT /api/me without token', async () => {
    keycloakAuthMiddleware.authenticate.mockImplementation((req, res) => {
      res.status(401).json({ error: 'TOKEN_INVALID', message: 'Authentication required' });
    });

    const response = await request(app).put('/api/me').send({ name: 'test' });
    expect(response.status).toBe(401);
  });
});

// ============================================================
// AC2.2: GET /api/me
// ============================================================
describe('GET /api/me', () => {
  it('should return 200 with user profile', async () => {
    const user = { _key: 'u1', name: 'Test User', email: 'test@example.com' };
    userProfileService.getUserProfile.mockResolvedValue(user);

    const response = await authGet('/api/me');

    expect(response.status).toBe(200);
    expect(response.body).toEqual(user);
  });

  it('should return 500 on service error', async () => {
    userProfileService.getUserProfile.mockRejectedValue(new Error('DB error'));

    const response = await authGet('/api/me');

    expect(response.status).toBe(500);
    // The raw message stays in the catch's log line, never in the body.
    expect(response.body.message).toBe('Internal server error');
  });
});

// ============================================================
// AC2.3: GET /api/me/context
// ============================================================
describe('GET /api/me/context', () => {
  it('should return 200 with sanitized context', async () => {
    const user = { name: 'Test User', roles: ['admin'], emailVerified: true, password: 'secret' };
    userProfileService.getUserProfile.mockResolvedValue(user);

    const response = await authGet('/api/me/context');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ name: 'Test User', role: ['admin'], emailVerified: true });
    expect(response.body).not.toHaveProperty('password');
  });

  it('should return 404 when user not found', async () => {
    userProfileService.getUserProfile.mockResolvedValue(null);

    const response = await authGet('/api/me/context');

    expect(response.status).toBe(404);
    expect(response.body.message).toContain('not found');
  });

  it('should return 500 on service error', async () => {
    userProfileService.getUserProfile.mockRejectedValue(new Error('DB error'));

    const response = await authGet('/api/me/context');

    expect(response.status).toBe(500);
  });

  it('should use default values when user properties are missing', async () => {
    userProfileService.getUserProfile.mockResolvedValue({});

    const response = await authGet('/api/me/context');

    expect(response.status).toBe(200);
    expect(response.body.name).toBe('User');
    // Roles come from JWT claims (set in beforeEach mock), not from ArangoDB user document
    expect(response.body.role).toEqual(['admin']);
    expect(response.body.emailVerified).toBe(false);
  });

  it('should return empty roles when claims.realm_access exists but has no roles', async () => {
    userProfileService.getUserProfile.mockResolvedValue({ name: 'Test User', roles: ['admin'], emailVerified: true });
    keycloakAuthMiddleware.authenticate.mockImplementation((req, res, next) => {
      req.user = { iss_sub: 'http://localhost:8080/realms/genie#user-123', _key: 'user-123' };
      req.claims = { realm_access: {} };
      next();
    });

    const response = await authGet('/api/me/context');

    expect(response.status).toBe(200);
    expect(response.body.role).toEqual([]);
  });
});

// ============================================================
// AC2.4: POST /api/me/reset-data
// ============================================================
describe('POST /api/me/reset-data', () => {
  it('should return 200 on successful reset', async () => {
    userProfileService.resetUserData.mockResolvedValue({
      userKey: 'user-123',
      fieldsPreserved: 12,
      filesDeletionFailed: false,
      success: true
    });

    const response = await authPost('/api/me/reset-data', {});

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(userProfileService.resetUserData).toHaveBeenCalled();
  });

  // #1473: the reset purges the server-side chat history too — the purge
  // runs AFTER the profile reset committed, with the caller's user key and
  // iss_sub, and a purge failure never fails the already-committed reset.
  it('purges the server-side chat history after the profile reset', async () => {
    const chatHistoryService = require('../../src/host/chat/history/chat-history-service');
    userProfileService.resetUserData.mockResolvedValue({
      userKey: 'user-123',
      fieldsPreserved: 12,
      filesDeletionFailed: false,
      success: true
    });

    const response = await authPost('/api/me/reset-data', {});

    expect(response.status).toBe(200);
    expect(chatHistoryService.purgeChatData).toHaveBeenCalledWith(
      'user-123',
      'http://localhost:8080/realms/genie#user-123'
    );
    expect(response.body.chatDeletionFailed).toBe(false);
  });

  it('reports a chat purge failure through the flag, not a 500', async () => {
    const chatHistoryService = require('../../src/host/chat/history/chat-history-service');
    userProfileService.resetUserData.mockResolvedValue({
      userKey: 'user-123',
      fieldsPreserved: 12,
      filesDeletionFailed: false,
      success: true
    });
    chatHistoryService.purgeChatData.mockRejectedValueOnce(new Error('transaction deadlock'));

    const response = await authPost('/api/me/reset-data', {});

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.chatDeletionFailed).toBe(true);
  });

  it('should return 500 on service error', async () => {
    userProfileService.resetUserData.mockRejectedValue(new Error('Reset failed'));

    const response = await authPost('/api/me/reset-data', {});

    expect(response.status).toBe(500);
    expect(response.body.success).toBe(false);
  });

  it('should not trust statusCode from non-AppError errors', async () => {
    // Only typed AppErrors map their own status — any other object carrying a
    // statusCode property (http-errors style, a wrapped driver error) is 500.
    const fake = new Error('upstream said so');
    fake.statusCode = 403;
    userProfileService.resetUserData.mockRejectedValue(fake);

    const response = await authPost('/api/me/reset-data', {});

    expect(response.status).toBe(500);
    expect(response.body.success).toBe(false);
  });

  it('should not leak internal driver error text on unexpected failures', async () => {
    // A raw driver error (e.g. an ArangoDB write-write conflict racing the
    // atomic reset) must not surface its internal message to the client.
    userProfileService.resetUserData.mockRejectedValue(new Error('write write conflict, retries exceeded'));

    const response = await authPost('/api/me/reset-data', {});

    expect(response.status).toBe(500);
    expect(response.body.message).toBe('Failed to reset user data');
  });

  it('should return 404 when the user no longer exists (NotFoundError)', async () => {
    // Stale _key between authentication and reset (user hard-deleted
    // mid-session) — a NotFoundError from the service must surface as 404,
    // not as the generic 500, and must not log error-grade (alerting noise
    // for an ordinary 404 condition).
    const { NotFoundError } = require('../../src/domain/errors');
    const { logger } = require('../../shared-lib');
    userProfileService.resetUserData.mockRejectedValue(new NotFoundError('User with ID user-123 not found'));

    const response = await authPost('/api/me/reset-data', {});

    expect(response.status).toBe(404);
    expect(response.body.success).toBe(false);
    expect(response.body.message).toContain('not found');
    expect(logger.error).not.toHaveBeenCalled();
  });

  // #1442 contract pin: both clients read the TOP-LEVEL filesDeletionFailed
  // flag from the reset-data response body. The route spreads the service
  // result — if that spread ever becomes nested/enveloped or the key is
  // renamed, every client warning branch becomes unreachable while this
  // test goes red.
  it.each([
    ['failed cleanup', true],
    ['clean reset', false]
  ])('should surface filesDeletionFailed as a top-level boolean (%s)', async (_name, flag) => {
    userProfileService.resetUserData.mockResolvedValue({
      userKey: 'user-123',
      fieldsPreserved: 12,
      filesDeletionFailed: flag,
      success: true
    });

    const response = await authPost('/api/me/reset-data', {});

    expect(response.status).toBe(200);
    expect(typeof response.body.filesDeletionFailed).toBe('boolean');
    expect(response.body.filesDeletionFailed).toBe(flag);
    expect(response.body.fieldsPreserved).toBe(12);
  });
});

// ============================================================
// AC2.5: POST /api/me/delete (GDPR)
// ============================================================
describe('POST /api/me/delete', () => {
  it('should return 200 on successful GDPR delete', async () => {
    keycloakProxyService.deleteUser.mockResolvedValue({ filesDeletionFailed: false });

    const response = await authPost('/api/me/delete', {});

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, message: 'Account deleted', filesDeletionFailed: false });
    expect(keycloakProxyService.deleteUser).toHaveBeenCalled();
  });

  // #1460 contract pin: both clients read the TOP-LEVEL filesDeletionFailed
  // flag from the delete response body. If that key is ever renamed, nested or
  // dropped, every client warning branch becomes unreachable while this test
  // goes red.
  it('should surface filesDeletionFailed as a top-level boolean when uploads cleanup failed', async () => {
    keycloakProxyService.deleteUser.mockResolvedValue({ filesDeletionFailed: true });

    const response = await authPost('/api/me/delete', {});

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, message: 'Account deleted', filesDeletionFailed: true });
  });

  it('should return 404 when the user record has vanished (NotFoundError)', async () => {
    // Stale _key between authentication and deletion (account hard-deleted
    // mid-session) — a typed NotFoundError from the service must surface as
    // 404, not as the generic 500, and must not log error-grade (alerting
    // noise for an ordinary 404 condition).
    const { NotFoundError } = require('../../src/domain/errors');
    const { logger } = require('../../shared-lib');
    keycloakProxyService.deleteUser.mockRejectedValue(new NotFoundError('User user-123 not found'));

    const response = await authPost('/api/me/delete', {});

    expect(response.status).toBe(404);
    expect(response.body.success).toBe(false);
    expect(response.body.message).toContain('not found');
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalled();
  });

  it('should return 500 on service error', async () => {
    keycloakProxyService.deleteUser.mockRejectedValue(new Error('Keycloak down'));

    const response = await authPost('/api/me/delete', {});

    expect(response.status).toBe(500);
    expect(response.body.success).toBe(false);
    // Internal driver text must not reach the client
    expect(response.body.message).toBe('Failed to delete account');
  });
});

// ============================================================
// AC2.6: PUT /api/me (profile update)
// ============================================================
describe('PUT /api/me', () => {
  it('should return 200 with JSON body (custom fields only)', async () => {
    const updatedUser = { _key: 'u1', bio: 'Updated bio' };
    userProfileService.updateUserProfile.mockResolvedValue(updatedUser);

    const response = await authPut('/api/me', { bio: 'Updated bio' });

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.user).toEqual(updatedUser);
    expect(keycloakProxyService.updateOwnProfile).not.toHaveBeenCalled();
  });

  it('should forward JIT fields to Keycloak', async () => {
    userProfileService.updateUserProfile.mockResolvedValue({ _key: 'u1' });
    keycloakProxyService.updateOwnProfile.mockResolvedValue(undefined);

    const response = await authPut('/api/me', { firstName: 'New', bio: 'text' });

    expect(response.status).toBe(200);
    expect(keycloakProxyService.updateOwnProfile).toHaveBeenCalledWith(expect.any(String), { firstName: 'New' });
    expect(userProfileService.updateUserProfile).toHaveBeenCalledWith(expect.any(String), { bio: 'text' }, []);
  });

  it('should return 401 when JIT fields present but authorization header missing', async () => {
    userProfileService.updateUserProfile.mockResolvedValue({ _key: 'u1' });

    const response = await request(app).put('/api/me').send({ firstName: 'New' });

    expect(response.status).toBe(401);
    expect(response.body.success).toBe(false);
    expect(keycloakProxyService.updateOwnProfile).not.toHaveBeenCalled();
  });

  it('should return 400 for invalid JSON in multipart data field', async () => {
    const response = await request(app)
      .put('/api/me')
      .set('Authorization', `Bearer ${validToken}`)
      .field('data', 'not-valid-json');

    expect(response.status).toBe(400);
    expect(response.body.success).toBe(false);
    expect(response.body.message).toContain('Invalid');
  });

  it('should return 500 on service error', async () => {
    userProfileService.updateUserProfile.mockRejectedValue(new Error('Update failed'));

    const response = await authPut('/api/me', { bio: 'test' });

    expect(response.status).toBe(500);
    expect(response.body.success).toBe(false);
    // The raw message stays in the catch's log line, never in the body.
    expect(response.body.message).toBe('Internal server error');
  });

  it('should return 409 when Keycloak reports a duplicate email', async () => {
    // The typed Keycloak 409 is genuinely reachable since the Account API
    // contract fix — a duplicate email must reach the client as a
    // conflict, not as the generic 500.
    const error = new Error('Conflict in Keycloak operation (e.g. duplicate email)');
    error.status = 409;
    keycloakProxyService.updateOwnProfile.mockRejectedValue(error);

    const response = await authPut('/api/me', { email: 'taken@example.org' });

    expect(response.status).toBe(409);
    expect(response.body.success).toBe(false);
    expect(response.body.message).toContain('duplicate email');
  });

  it('should return 404 when user not found', async () => {
    const error = new Error('User not found');
    error.status = 404;
    userProfileService.updateUserProfile.mockRejectedValue(error);

    const response = await authPut('/api/me', { bio: 'test' });

    expect(response.status).toBe(404);
    expect(response.body.success).toBe(false);
    expect(response.body.message).toContain('not found');
  });

  it('should return 403 when forbidden', async () => {
    const error = new Error('Forbidden');
    error.status = 403;
    userProfileService.updateUserProfile.mockRejectedValue(error);

    const response = await authPut('/api/me', { bio: 'test' });

    expect(response.status).toBe(403);
    expect(response.body.success).toBe(false);
    expect(response.body.message).toBe('Forbidden');
  });
});

// ============================================================
// AC2.7: Catch-all 404
// ============================================================
describe('Catch-all 404', () => {
  it('should return 404 for unknown /api/me/* routes', async () => {
    const response = await authGet('/api/me/unknown-route');

    expect(response.status).toBe(404);
    expect(response.body.success).toBe(false);
    expect(response.body.message).toContain('Route not found');
  });
});
