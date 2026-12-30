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

// Mock the TARGET service
jest.mock('../../src/host/chat/translation-service', () => ({
  translate: jest.fn(),
  translateMarkdown: jest.fn()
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
jest.mock('../../src/host/identity/user-profile-service', () => ({}));
jest.mock('../../src/host/catalog/service-category-service', () => ({}));
jest.mock('../../src/host/weather/weather-service', () => ({}));
jest.mock('../../src/host/admin/database-operations-service', () => ({}));
jest.mock('../../src/host/identity/session-service', () => ({
  getUserSessions: jest.fn(),
  endSession: jest.fn(),
  createSession: jest.fn()
}));
jest.mock('../../src/host/chat/history/chat-history-service', () => ({}));
jest.mock('../../src/host/chat/query-service', () => ({}));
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

const translationService = require('../../src/host/chat/translation-service');
const { keycloakAuthMiddleware } = require('../../src/host/http/middleware/keycloak-auth-middleware');
const { UnsupportedLanguageError } = require('../../src/domain/translation/unsupported-language');

const validToken = createValidToken();

let app;
beforeAll(() => {
  app = createApp({ services: { translationService } });
});

beforeEach(() => {
  jest.clearAllMocks();
  keycloakAuthMiddleware.authenticate.mockImplementation((req, res, next) => next());
});

function authPost(path, body) {
  return request(app).post(path).set('Authorization', `Bearer ${validToken}`).send(body);
}

// ============================================================
// AC4.1: Auth guard — both endpoints require authentication
// ============================================================
describe('Auth guard', () => {
  it('should return 401 on POST /api/translate without token', async () => {
    keycloakAuthMiddleware.authenticate.mockImplementation((req, res) => {
      res.status(401).json({ error: 'TOKEN_INVALID', message: 'Authentication required' });
    });

    const response = await request(app)
      .post('/api/translate')
      .send({ texts: ['hello'], source_lang: 'en', target_lang: 'fr' });
    expect(response.status).toBe(401);
  });

  it('should return 401 on POST /api/translate/markdown without token', async () => {
    keycloakAuthMiddleware.authenticate.mockImplementation((req, res) => {
      res.status(401).json({ error: 'TOKEN_INVALID', message: 'Authentication required' });
    });

    const response = await request(app)
      .post('/api/translate/markdown')
      .send({ markdown: '# Hello', source_lang: 'en', target_lang: 'fr' });
    expect(response.status).toBe(401);
  });
});

// ============================================================
// AC4.2: POST /api/translate
// ============================================================
describe('POST /api/translate', () => {
  it('should return 200 with translated texts', async () => {
    translationService.translate.mockResolvedValue(['Bonjour', 'Monde']);

    const response = await authPost('/api/translate', {
      texts: ['Hello', 'World'],
      source_lang: 'en',
      target_lang: 'fr'
    });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ translated_texts: ['Bonjour', 'Monde'] });
    expect(translationService.translate).toHaveBeenCalledWith(['Hello', 'World'], 'en', 'fr');
  });

  it('should return 400 when texts is missing', async () => {
    const response = await authPost('/api/translate', {
      source_lang: 'en',
      target_lang: 'fr'
    });

    expect(response.status).toBe(400);
    expect(response.body.message).toContain('texts');
    // The code is what tells a client that refused to fail: every 400 of
    // this route carries one, so a client does not have to read the message
    // to know which one it got.
    expect(response.body.error).toBe('MISSING_PARAMETERS');
  });

  it('should return 400 when source_lang is missing', async () => {
    const response = await authPost('/api/translate', {
      texts: ['Hello'],
      target_lang: 'fr'
    });

    expect(response.status).toBe(400);
  });

  it('should return 400 when target_lang is missing', async () => {
    const response = await authPost('/api/translate', {
      texts: ['Hello'],
      source_lang: 'en'
    });

    expect(response.status).toBe(400);
  });

  it('should return 400 when texts is not an array', async () => {
    const response = await authPost('/api/translate', {
      texts: 'not an array',
      source_lang: 'en',
      target_lang: 'fr'
    });

    expect(response.status).toBe(400);
  });

  it('should return 500 when translation service throws', async () => {
    translationService.translate.mockRejectedValue(new Error('Translation engine down'));

    const response = await authPost('/api/translate', {
      texts: ['Hello'],
      source_lang: 'en',
      target_lang: 'fr'
    });

    expect(response.status).toBe(500);
  });

  it('should return 400 when the language is not supported', async () => {
    translationService.translate.mockRejectedValue(new UnsupportedLanguageError('target'));

    const response = await authPost('/api/translate', {
      texts: ['Hello'],
      source_lang: 'en',
      target_lang: 'not-a-language'
    });

    expect(response.status).toBe(400);
    // The body names the refused side only: the value the caller sent is
    // never echoed back. The code tells the client the request was refused
    // rather than failed.
    expect(response.body).toEqual({
      error: 'UNSUPPORTED_LANGUAGE',
      message: 'Unsupported target language'
    });
  });
});

// ============================================================
// AC4.3: POST /api/translate/markdown
// ============================================================
describe('POST /api/translate/markdown', () => {
  it('should return 200 with translated markdown', async () => {
    translationService.translateMarkdown.mockResolvedValue('# Bonjour');

    const response = await authPost('/api/translate/markdown', {
      markdown: '# Hello',
      source_lang: 'en',
      target_lang: 'fr'
    });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ translated_markdown: '# Bonjour' });
    expect(translationService.translateMarkdown).toHaveBeenCalledWith('# Hello', 'en', 'fr');
  });

  it('should return 400 when markdown is missing', async () => {
    const response = await authPost('/api/translate/markdown', {
      source_lang: 'en',
      target_lang: 'fr'
    });

    expect(response.status).toBe(400);
    expect(response.body.message).toContain('markdown');
    expect(response.body.error).toBe('MISSING_PARAMETERS');
  });

  it('should return 400 when source_lang is missing', async () => {
    const response = await authPost('/api/translate/markdown', {
      markdown: '# Hello',
      target_lang: 'fr'
    });

    expect(response.status).toBe(400);
  });

  it('should return 400 when target_lang is missing', async () => {
    const response = await authPost('/api/translate/markdown', {
      markdown: '# Hello',
      source_lang: 'en'
    });

    expect(response.status).toBe(400);
  });

  it('should return 500 when translation service throws', async () => {
    translationService.translateMarkdown.mockRejectedValue(new Error('Markdown engine down'));

    const response = await authPost('/api/translate/markdown', {
      markdown: '# Hello',
      source_lang: 'en',
      target_lang: 'fr'
    });

    expect(response.status).toBe(500);
  });

  it('should return 400 when the language is not supported', async () => {
    translationService.translateMarkdown.mockRejectedValue(new UnsupportedLanguageError('target'));

    const response = await authPost('/api/translate/markdown', {
      markdown: '# Hello',
      source_lang: 'en',
      target_lang: 'not-a-language'
    });

    expect(response.status).toBe(400);
    expect(response.body.message).toContain('Unsupported target language');
  });
});

// ============================================================
// Degraded translation (#3296): a configured-but-unreachable GPU API no
// longer takes the process down — the service starts degraded and the
// translation routes answer a typed 503 while it lasts.
// ============================================================
describe('degraded translation (#3296)', () => {
  const { TranslationUnavailableError } = require('../../src/domain/translation/gpu-unavailable');

  it('POST /api/translate answers 503 GPU_UNAVAILABLE while degraded', async () => {
    translationService.translate.mockRejectedValue(new TranslationUnavailableError());

    const response = await authPost('/api/translate', {
      texts: ['hello'],
      source_lang: 'en',
      target_lang: 'fr'
    });

    expect(response.status).toBe(503);
    expect(response.body.error).toBe('GPU_UNAVAILABLE');
    expect(response.body.message).toContain('unavailable');
  });

  it('POST /api/translate/markdown answers 503 GPU_UNAVAILABLE while degraded', async () => {
    translationService.translateMarkdown.mockRejectedValue(new TranslationUnavailableError());

    const response = await authPost('/api/translate/markdown', {
      markdown: '# Hello',
      source_lang: 'en',
      target_lang: 'fr'
    });

    expect(response.status).toBe(503);
    expect(response.body.error).toBe('GPU_UNAVAILABLE');
  });

  it('the error code survives a module-registry crossing (the code check alone)', async () => {
    // The route classifies by code as well as class (the UnsupportedLanguageError
    // precedent): an error that only carries the code answers 503 too.
    translationService.translate.mockRejectedValue(
      Object.assign(new Error('degraded'), { code: 'GPU_UNAVAILABLE', statusCode: 503 })
    );

    const response = await authPost('/api/translate', {
      texts: ['hello'],
      source_lang: 'en',
      target_lang: 'fr'
    });

    expect(response.status).toBe(503);
    expect(response.body.error).toBe('GPU_UNAVAILABLE');
  });
});
