'use strict';

require('./setup-env');

// Mock only the infrastructure dependencies. swagger-jsdoc is NOT mocked —
// the spec-building tests below run it for real; swagger-ui-express is
// untouched because we test the exported config objects directly.

jest.mock(
  '../shared-lib',
  () => ({
    logger: {
      info: jest.fn(),
      error: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn()
    },
    dbService: {
      getConnection: jest.fn(() =>
        Promise.resolve({
          version: jest.fn(() => Promise.resolve({ version: '3.12', server: 'arango' }))
        })
      )
    },
    securityHeaders: {},
    SecurityMiddleware: {}
  }),
  { virtual: true }
);

jest.mock('../src/host/http/middleware/keycloak-auth-middleware', () => ({
  keycloakAuthMiddleware: (req, res, next) => next()
}));

const createServiceMock = () => ({
  initialize: jest.fn(() => Promise.resolve()),
  getHealth: jest.fn(() => Promise.resolve({ status: 'ok' }))
});

jest.mock('../src/host/identity/user-profile-service', () => createServiceMock());
jest.mock('../services/admin-dashboard-service', () => createServiceMock());
jest.mock('../src/host/admin/analytics-service', () => createServiceMock());
jest.mock('../services/query-service', () => createServiceMock());
jest.mock('../services/chat-history-service', () => createServiceMock());
jest.mock('../src/host/catalog/service-category-service', () => createServiceMock());
jest.mock('../src/host/identity/session-service', () => createServiceMock());
jest.mock('../src/host/catalog/service-category-service', () => createServiceMock());
jest.mock('../src/host/identity/session-service', () => createServiceMock());
jest.mock('../services/logs-service', () => createServiceMock());
jest.mock('../services/database-operations-service', () => createServiceMock());
jest.mock('../src/host/weather/weather-service', () => createServiceMock());
jest.mock('../services/security-scan-service', () => createServiceMock());
jest.mock('../src/host/chat/translation-service', () => createServiceMock());
jest.mock('../src/host/identity/user-provisioning-service', () => createServiceMock());

const mockUse = jest.fn();
const mockGet = jest.fn();
jest.mock('express', () => {
  const app = {
    use: mockUse,
    get: mockGet,
    post: jest.fn(),
    put: jest.fn(),
    delete: jest.fn(),
    patch: jest.fn(),
    disable: jest.fn(),
    listen: jest.fn(),
    set: jest.fn()
  };
  const Router = jest.fn(() => ({
    get: jest.fn(),
    post: jest.fn(),
    put: jest.fn(),
    delete: jest.fn(),
    patch: jest.fn(),
    use: jest.fn()
  }));
  return Object.assign(
    jest.fn(() => app),
    { Router, json: jest.fn(), static: jest.fn() }
  );
});

jest.mock('helmet', () => jest.fn(() => (req, res, next) => next()));
jest.mock('cors', () => jest.fn(() => (req, res, next) => next()));
jest.mock('morgan', () => jest.fn(() => (req, res, next) => next()));
jest.mock('body-parser', () => ({
  json: () => (req, res, next) => next(),
  urlencoded: () => (req, res, next) => next()
}));

jest.mock('dotenv', () => ({ config: jest.fn() }));
jest.mock('fs', () => ({ existsSync: jest.fn(() => false) }));
jest.mock('path', () => ({
  join: jest.fn((...args) => args.join('/')),
  resolve: jest.fn((...args) => args.join('/')),
  sep: '/'
}));

const originalExit = process.exit;
beforeAll(() => {
  process.exit = jest.fn();
});
afterAll(() => {
  process.exit = originalExit;
});

// Access the exported config objects directly — no capture mocking needed
const { swaggerOptions, swaggerUiSetupOptions } = require('../index');
// File-scope binding: survives jest.resetModules() re-evaluations, so the
// identity assert below holds regardless of test order.
const sharedDefinition = require('../src/host/http/swagger/definition');

// Build the merged spec the way the runtime does. This suite mocks fs and
// path (index.js's uploads-dir probe); the spec build needs the real ones.
// The mocks are put back in a finally so the file's other tests keep
// seeing them.
const buildSpecWithRealFs = (options) => {
  // Resolve swagger-jsdoc through the current module registry: after
  // withApiUrl's resetModules a fresh instance is returned whose internal
  // glob holds the same fresh fs mock patched below; without a reset the
  // cached instance's glob holds the file-level fs mock, which is the one
  // patched. Either way glob reads real fs at call time.
  const fs = require('fs');
  const registrySwaggerJsdoc = require('swagger-jsdoc');
  const path = require('path');
  const mockedFs = { ...fs };
  const mockedPath = { ...path };
  Object.assign(fs, jest.requireActual('fs'));
  Object.assign(path, jest.requireActual('path'));
  try {
    // The runtime object's apis glob is relative to the backend dir;
    // anchor it to this file so the test does not depend on the
    // directory jest was invoked from.
    return registrySwaggerJsdoc({
      ...options,
      apis: [path.join(__dirname, '..', 'src', 'host', 'http', 'routers', '*.js')]
    });
  } finally {
    for (const key of Object.keys(fs)) delete fs[key];
    Object.assign(fs, mockedFs);
    for (const key of Object.keys(path)) delete path[key];
    Object.assign(path, mockedPath);
  }
};

// One spec build shared by every describe that reads the same merged spec
// (the route annotations and the shared schemas do not change between
// tests). The Server URL describe below cannot use it: it re-requires
// index.js after jest.resetModules and builds its own.
const mergedSpec = buildSpecWithRealFs(swaggerOptions);

describe('Swagger Configuration', () => {
  describe('Shared envelope module', () => {
    // index.js must expose the shared module object, not an inlined copy —
    // one envelope for the served spec and the generated client.
    it('exposes the shared swagger-definition module as the runtime envelope', () => {
      expect(swaggerOptions.definition).toBe(sharedDefinition);
    });
  });

  describe('Security Scheme (Task 1)', () => {
    it('should contain KeycloakOAuth2 security scheme (NOT bearerAuth)', () => {
      const schemes = swaggerOptions.definition.components.securitySchemes;
      expect(schemes.KeycloakOAuth2).toBeDefined();
      expect(schemes.bearerAuth).toBeUndefined();
    });

    it('should use oauth2 type with authorizationCode flow (NOT implicit)', () => {
      const scheme = swaggerOptions.definition.components.securitySchemes.KeycloakOAuth2;
      expect(scheme.type).toBe('oauth2');
      expect(scheme.flows.authorizationCode).toBeDefined();
      expect(scheme.flows.implicit).toBeUndefined();
    });

    it('should point authorizationUrl to Keycloak with correct realm path', () => {
      const flow = swaggerOptions.definition.components.securitySchemes.KeycloakOAuth2.flows.authorizationCode;
      expect(flow.authorizationUrl).toBe('https://keycloak.example.com/auth/realms/genie/protocol/openid-connect/auth');
    });

    it('should point tokenUrl to Keycloak with correct realm path', () => {
      const flow = swaggerOptions.definition.components.securitySchemes.KeycloakOAuth2.flows.authorizationCode;
      expect(flow.tokenUrl).toBe('https://keycloak.example.com/auth/realms/genie/protocol/openid-connect/token');
    });

    it('should include openid, profile, and email scopes', () => {
      const scopes = swaggerOptions.definition.components.securitySchemes.KeycloakOAuth2.flows.authorizationCode.scopes;
      expect(scopes.openid).toBeDefined();
      expect(scopes.profile).toBeDefined();
      expect(scopes.email).toBeDefined();
    });

    it('should set global security to KeycloakOAuth2 with openid and profile scopes', () => {
      const security = swaggerOptions.definition.security;
      expect(security).toEqual([{ KeycloakOAuth2: ['openid', 'profile'] }]);
    });
  });

  describe('OAuth2 initOAuth Configuration (Task 1)', () => {
    it('should configure swaggerOptions.oauth with clientId from env', () => {
      expect(swaggerUiSetupOptions).toBeDefined();
      expect(swaggerUiSetupOptions.swaggerOptions.oauth.clientId).toBe('genie-app');
    });

    it('should enable PKCE with usePkceWithAuthorizationCodeGrant: true', () => {
      expect(swaggerUiSetupOptions.swaggerOptions.oauth.usePkceWithAuthorizationCodeGrant).toBe(true);
    });

    it('should set oauth scopes string', () => {
      expect(swaggerUiSetupOptions.swaggerOptions.oauth.scopes).toBe('openid profile email');
    });
  });

  describe('Environment Variable Handling (Task 1)', () => {
    it('should construct URLs using KEYCLOAK_URL and KEYCLOAK_REALM env vars', () => {
      const flow = swaggerOptions.definition.components.securitySchemes.KeycloakOAuth2.flows.authorizationCode;
      expect(flow.authorizationUrl).toMatch(
        /^https:\/\/keycloak\.example\.com\/auth\/realms\/genie\/protocol\/openid-connect\/auth$/
      );
      expect(flow.tokenUrl).toMatch(
        /^https:\/\/keycloak\.example\.com\/auth\/realms\/genie\/protocol\/openid-connect\/token$/
      );
    });

    it('should use KEYCLOAK_CLIENT_ID env var for OAuth clientId', () => {
      expect(process.env.KEYCLOAK_CLIENT_ID).toBe('genie-app');
    });
  });

  describe('Swagger Spec Generation (Task 5)', () => {
    it('should generate the Swagger spec without errors', () => {
      expect(swaggerOptions).toBeDefined();
      expect(swaggerOptions.definition.openapi).toBe('3.0.0');
    });

    it('should resolve every $ref in the route annotations to a defined schema', () => {
      // A $ref to an undefined schema is silent at runtime — swagger-ui
      // loses the model and the client generator drops it. This shipped
      // once: !609 referenced CategoryTree without defining it. Build the
      // merged spec exactly as the runtime does and assert every local
      // schema $ref resolves.
      const spec = mergedSpec;
      const defined = new Set(Object.keys(spec.components?.schemas || {}));
      const refs = new Set();
      const walk = (node) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
          node.forEach(walk);
          return;
        }
        for (const [key, value] of Object.entries(node)) {
          if (key === '$ref' && typeof value === 'string' && value.startsWith('#/components/schemas/')) {
            refs.add(value.replace('#/components/schemas/', ''));
          } else {
            walk(value);
          }
        }
      };
      walk(spec);
      expect(refs.size).toBeGreaterThan(0);
      const dangling = [...refs].filter((name) => !defined.has(name));
      expect(dangling).toEqual([]);
    });
  });

  describe('Event contract split (request wire vs stored document)', () => {
    // The route destructures exactly eventType + eventData from the wire
    // (timestamp is server-set) and the service stores the payload under
    // `data`, so EventRequest documents the request wire and Event stays
    // the stored ArangoDB document shape. A shared schema carrying both
    // spellings made `eventData` vs `data` ambiguous to client authors —
    // a body sending `data` used to be silently dropped (stored as {});
    // the route now refuses it with 400.
    const spec = mergedSpec;
    const eventsOps = spec.paths['/api/analytics/events'];

    it('annotates the POST request body with EventRequest, not Event', () => {
      expect(eventsOps.post.requestBody.content['application/json'].schema).toEqual({
        $ref: '#/components/schemas/EventRequest'
      });
    });

    it('EventRequest carries the request wire: eventType required, eventData, no stored fields', () => {
      const eventRequest = spec.components.schemas.EventRequest;
      expect(eventRequest.required).toEqual(['eventType']);
      expect(Object.keys(eventRequest.properties).sort()).toEqual(['eventData', 'eventType']);
      // Mirrors the runtime truthiness check: an empty eventType is
      // refused with 400.
      expect(eventRequest.properties.eventType.minLength).toBe(1);
    });

    it('Event carries the stored shape: data, no request-wire eventData', () => {
      const event = spec.components.schemas.Event;
      expect('data' in event.properties).toBe(true);
      expect('eventData' in event.properties).toBe(false);
    });

    it('documents the 201 as the save metadata and the GET list as stored Event documents', () => {
      // trackEvent returns the arangojs save() result ({_id, _key, _rev}) —
      // the full persisted document is never in the 201 body — while GET
      // /events returns the stored documents themselves.
      expect(eventsOps.post.responses['201'].content['application/json'].schema.$ref).toBe(
        '#/components/schemas/EventCreated'
      );
      expect(eventsOps.get.responses['200'].content['application/json'].schema.items.$ref).toBe(
        '#/components/schemas/Event'
      );
      // A successful save always carries all three keys.
      expect(spec.components.schemas.EventCreated.required).toEqual(['_id', '_key', '_rev']);
    });
  });

  describe('401 documented on every guarded analytics endpoint (#1295)', () => {
    // Every /api/analytics route sits behind keycloakAuthMiddleware, and
    // POST /events additionally rejects an authenticated token whose claims
    // carry no user identifier. A client author reading the spec must see
    // both 401 sources.
    const spec = mergedSpec;
    const analyticsPaths = Object.keys(spec.paths).filter((p) => p.startsWith('/api/analytics/'));

    it('lists every analytics path', () => {
      expect(analyticsPaths.sort()).toEqual([
        '/api/analytics/dashboard',
        '/api/analytics/events',
        '/api/analytics/metric/{metric}',
        '/api/analytics/records',
        '/api/analytics/satisfaction/gauge',
        '/api/analytics/satisfaction/heatmap',
        '/api/analytics/timeseries/{metricType}'
      ]);
    });

    it('documents a 401 response on every analytics operation', () => {
      const OPERATIONS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];
      const missing = [];
      for (const path of analyticsPaths) {
        for (const [method, op] of Object.entries(spec.paths[path])) {
          if (!OPERATIONS.includes(method)) continue; // path-level keys (parameters, …)
          if (!op.responses || !op.responses['401']) missing.push(`${method.toUpperCase()} ${path}`);
        }
      }
      expect(missing).toEqual([]);
    });
  });

  describe('Server URL vs annotated paths', () => {
    // The exported swaggerOptions capture process.env.API_URL at module
    // load. These tests re-require index.js with API_URL pinned (unset or
    // custom) so the assertions hold no matter what the invoking shell has
    // exported.
    const withApiUrl = (apiUrl, fn) => {
      const setApiUrl = (value) => {
        if (value === undefined) {
          delete process.env.API_URL;
        } else {
          process.env.API_URL = value;
        }
      };
      const previous = process.env.API_URL;
      const previousHandlers = process.listeners('unhandledRejection');
      setApiUrl(apiUrl);
      try {
        jest.resetModules();
        return fn(require('../index'));
      } finally {
        jest.resetModules();
        // Every index.js evaluation registers another module-level
        // unhandledRejection handler (which calls process.exit) — restore
        // the count the file started with.
        process.removeAllListeners('unhandledRejection');
        previousHandlers.forEach((handler) => process.on('unhandledRejection', handler));
        setApiUrl(previous);
      }
    };

    it('default server URL is relative (swagger-ui resolves it against the page origin)', () => {
      withApiUrl(undefined, ({ swaggerOptions }) => {
        const url = swaggerOptions.definition.servers[0].url;
        // A relative URL makes Try-it-out target the origin the docs page is
        // served from — same-origin in dev AND behind the gateway, so no
        // mixed-content or CSP connect-src failure on https deployments.
        expect(url).toBe('/');
      });
    });

    it('a custom absolute API_URL is kept as the suffix-free server base (modulo trim and trailing-slash normalization)', () => {
      withApiUrl('https://gov.example.com/gov', ({ swaggerOptions }) => {
        const url = swaggerOptions.definition.servers[0].url;
        expect(url).toBe('https://gov.example.com/gov');
        // A base carrying its own path joins the annotated paths the same
        // way: one /api, from the path, never doubled.
        const joined = `${url.replace(/\/+$/, '')}/api/queries/{queryId}/responsetime`;
        expect(joined).toMatch(/^https?:\/\//);
        expect(joined).not.toContain('/api/api');
      });
    });

    it('an API_URL with a trailing slash is normalized (a raw join would build //api/... URLs)', () => {
      withApiUrl('https://gov.example.com/', ({ swaggerOptions }) => {
        expect(swaggerOptions.definition.servers[0].url).toBe('https://gov.example.com');
      });
    });

    it('an API_URL is trimmed (a padded value would leak into the server URL)', () => {
      withApiUrl('  https://gov.example.com  ', ({ swaggerOptions }) => {
        expect(swaggerOptions.definition.servers[0].url).toBe('https://gov.example.com');
      });
      withApiUrl(' ', ({ swaggerOptions }) => {
        expect(swaggerOptions.definition.servers[0].url).toBe('/');
      });
    });

    it('an API_URL that is not an absolute http(s) URL is ignored (falls back to the relative default)', () => {
      // A scheme-only value would survive slash-stripping as 'https:' and
      // be served as a broken server entry; a scheme-less host or a URL
      // with embedded whitespace resolves as / serves garbage. All fall
      // back to '/'. Schemes are case-insensitive (RFC 3986).
      withApiUrl('https://', ({ swaggerOptions }) => {
        expect(swaggerOptions.definition.servers[0].url).toBe('/');
      });
      withApiUrl('gov.example.com', ({ swaggerOptions }) => {
        expect(swaggerOptions.definition.servers[0].url).toBe('/');
      });
      withApiUrl('https:// gov.example.com', ({ swaggerOptions }) => {
        expect(swaggerOptions.definition.servers[0].url).toBe('/');
      });
      withApiUrl('https://go\tv.example.com', ({ swaggerOptions }) => {
        // WHATWG parsing strips tab/LF/CR before parsing, so the raw
        // control character must be rejected before the URL is built.
        expect(swaggerOptions.definition.servers[0].url).toBe('/');
      });
      withApiUrl('https://gov.example.com/gov\u0001', ({ swaggerOptions }) => {
        // The same class, outside the whitespace: WHATWG parsing STRIPS a
        // trailing C0 control (\u0001 here), so the parsed URL would be
        // 'https://gov.example.com/gov' while the served value is the raw
        // string — a control byte in the served document, in a form the
        // parser never validated.
        expect(swaggerOptions.definition.servers[0].url).toBe('/');
      });
      withApiUrl('https://gov.example.com/gov"quote', ({ swaggerOptions }) => {
        // WHATWG parsing percent-encodes the quote; the raw string is
        // served, so the served base would differ from the validated one.
        expect(swaggerOptions.definition.servers[0].url).toBe('/');
      });
      withApiUrl('HTTP://gov.example.com', ({ swaggerOptions }) => {
        // Uppercase scheme is a legal absolute URL — accepted verbatim.
        expect(swaggerOptions.definition.servers[0].url).toBe('HTTP://gov.example.com');
      });
    });

    it('an API_URL that is not usable as a server BASE is ignored (a query, a fragment or a space breaks the joined path)', () => {
      // The server base is JOINED with the annotated paths
      // (servers[0].url + '/api/...'), so it must be usable as a base: a
      // query or a fragment would swallow the joined path, and a literal
      // space is not a valid URL (WHATWG parsing only tolerates it by
      // percent-encoding it). WHATWG parsing accepts all three, so the
      // base-usability check is what rejects them — and the served
      // document stays truthful instead of advertising a broken base.
      withApiUrl('https://gov.example.com/gov?tenant=1', ({ swaggerOptions }) => {
        expect(swaggerOptions.definition.servers[0].url).toBe('/');
      });
      withApiUrl('https://gov.example.com/gov#top', ({ swaggerOptions }) => {
        expect(swaggerOptions.definition.servers[0].url).toBe('/');
      });
      withApiUrl('https://gov.example.com/a b', ({ swaggerOptions }) => {
        expect(swaggerOptions.definition.servers[0].url).toBe('/');
      });
    });

    it('every annotated path starts with /api (Try-it-out keeps the prefix for any server base)', () => {
      withApiUrl(undefined, ({ swaggerOptions }) => {
        const spec = buildSpecWithRealFs(swaggerOptions);

        // A route the app actually serves, as declared in query-routes.js.
        const annotatedPath = '/api/queries/{queryId}/responsetime';
        expect(spec.paths).toHaveProperty(annotatedPath);
        // swagger-ui's Try-it-out executes servers[0].url + path, so every
        // annotated path must carry the /api prefix itself. An annotation
        // without it (a natural copy of the router's own mount-relative
        // path) would make Try-it-out drop /api for that route. The join
        // invariant for an absolute base is pinned by the API_URL test
        // above; the relative default joins to the same path verbatim.
        for (const specPath of Object.keys(spec.paths)) {
          expect(specPath).toMatch(/^\/api\//);
        }
      });
    });
  });
});
