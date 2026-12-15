require('./tracing');
require('../../shared-lib/metrics');
require('dotenv').config();
process.env.UV_THREADPOOL_SIZE = process.env.UV_THREADPOOL_SIZE || 128; // Increased from default 4 to support high concurrency
const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const morgan = require('morgan');
const helmet = require('helmet');
const path = require('path');
const fs = require('fs');
const swaggerJsdoc = require('swagger-jsdoc');
const swaggerUi = require('swagger-ui-express');
const { logger, dbService, securityHeaders, SecurityMiddleware } = require('../../shared-lib');
const { keycloakAuthMiddleware, setTokenVerifier } = require('./http/middleware/keycloak-auth-middleware');
const metricsMiddlewareFactory = require('../../shared-lib/metrics-middleware');

// Validate shared-lib imports
logger.info('Validating shared-lib imports:', {
  logger: typeof logger,
  dbService: typeof dbService,
  securityHeaders: typeof securityHeaders,
  SecurityMiddleware: typeof SecurityMiddleware
});
if (!securityHeaders) {
  logger.error('securityHeaders is undefined');
  throw new Error('securityHeaders is undefined');
}
if (!logger || !dbService || !SecurityMiddleware) {
  logger.error('Critical shared-lib components missing:', {
    logger: !!logger,
    dbService: !!dbService,
    SecurityMiddleware: !!SecurityMiddleware
  });
  throw new Error('Critical shared-lib components missing');
}

// Create uploads directory if it doesn't exist
const uploadsDir = path.join(__dirname, '..', '..', process.env.UPLOAD_DIR || 'Uploads');
try {
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
    logger.info(`Created uploads directory: ${uploadsDir}`);
  } else {
    logger.debug(`Uploads directory already exists: ${uploadsDir}`);
  }
} catch (error) {
  logger.error('Failed to create uploads directory:', {
    error: error.message,
    stack: error.stack,
    rawError: JSON.stringify(error, Object.getOwnPropertyNames(error)),
    errorType: error?.constructor?.name || 'Unknown'
  });
}

// Swagger options (stays at module level for swagger-config.test.js compatibility)
const swaggerOptions = {
  definition: require('./http/swagger/definition'),
  apis: [path.join(__dirname, 'http', 'routers', '*.js')]
};

// Generate swagger spec at module level (for swagger-config.test.js compatibility)
let swaggerSpec;
try {
  swaggerSpec = swaggerJsdoc(swaggerOptions);
  logger.info('Swagger specification generated successfully');
} catch (error) {
  logger.error('Failed to generate Swagger spec:', {
    error: error.message,
    stack: error.stack,
    rawError: JSON.stringify(error, Object.getOwnPropertyNames(error)),
    errorType: error?.constructor?.name || 'Unknown'
  });
}

// Swagger UI setup options (called at module level for swagger-config.test.js compatibility)
const swaggerUiSetupOptions = {
  explorer: true,
  customCss: '.swagger-ui .topbar { display: none }',
  swaggerOptions: {
    oauth: {
      clientId: process.env.KEYCLOAK_CLIENT_ID,
      usePkceWithAuthorizationCodeGrant: true,
      scopes: 'openid profile email'
    }
  }
};

// Trigger swaggerUi.setup at module level so swagger-config.test.js captures the options
let swaggerUiMiddleware;
if (swaggerSpec) {
  try {
    swaggerUiMiddleware = swaggerUi.setup(swaggerSpec, swaggerUiSetupOptions);
  } catch (error) {
    logger.error('Failed to setup Swagger UI:', {
      error: error.message,
      stack: error.stack
    });
  }
}

// --- CSP configuration ---
const connectSrcUrls = (
  process.env.CSP_CONNECT_SRC || `'self' http://localhost:3000 ws://localhost:3000 ${process.env.KEYCLOAK_URL}`
).split(' ');

const cspOptions = {
  directives: {
    defaultSrc: ["'self'"],
    scriptSrc: ["'self'", 'cdn.jsdelivr.net'],
    styleSrc: ["'self'", "'unsafe-inline'", 'https://cdnjs.cloudflare.com'],
    imgSrc: ["'self'", 'data:'],
    fontSrc: ["'self'", 'data:', 'https://cdnjs.cloudflare.com'],
    connectSrc: connectSrcUrls,
    frameSrc: ["'none'"],
    objectSrc: ["'none'"],
    baseUri: ["'self'"],
    formAction: ["'self'"],
    frameAncestors: ["'none'"]
  },
  reportOnly: false
};

// --- CORS configuration ---
const allowlist = (process.env.CORS_ALLOWED_ORIGINS || '').split(',');
logger.debug('CORS allowlist configured:', { allowlist });
console.log('allowlist:' + allowlist);

const corsOptions = {
  origin: function (origin, callback) {
    logger.debug('--- CORS CHECK ---', {
      'Request Origin': origin || 'No Origin (e.g., Postman, server-to-server)'
    });

    if (!origin) {
      logger.debug('CORS Allowed: No origin provided.');
      return callback(null, true);
    }

    const isAllowed = allowlist.some((allowedOrigin) => {
      if (allowedOrigin.startsWith('/') && allowedOrigin.endsWith('/')) {
        // Operator-configured regex entry (CORS_ALLOWED_ORIGINS "/pattern/").
        // A malformed pattern must not throw on every request — fall back to
        // strict equality so a bad entry can only ever be more restrictive.
        try {
          const regex = new RegExp(allowedOrigin.slice(1, -1));
          return regex.test(origin);
        } catch (e) {
          logger.warn(`Invalid CORS regex entry "${allowedOrigin}": ${e.message}`);
          return origin === allowedOrigin;
        }
      }
      return origin === allowedOrigin;
    });

    if (isAllowed) {
      logger.debug(`CORS Allowed: Origin "${origin}" is in the allowlist.`);
      callback(null, true);
    } else {
      logger.error(`CORS Denied: Origin "${origin}" is NOT in the allowlist.`);
      callback(new Error(`This origin (${origin}) is not allowed by CORS`));
    }
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
  optionsSuccessStatus: 204
};

// Recursive function to format timestamps
function formatTimestamps(obj) {
  if (Array.isArray(obj)) {
    return obj.map((item) => formatTimestamps(item));
  }
  if (obj === null || typeof obj !== 'object') {
    return obj;
  }
  for (const key in obj) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      if (typeof obj[key] === 'number' && /^\d{10}$/.test(obj[key].toString())) {
        obj[key] = new Date(obj[key] * 1000).toISOString();
      } else if (typeof obj[key] === 'object') {
        obj[key] = formatTimestamps(obj[key]);
      }
    }
  }
  return obj;
}

// Route configuration constants (service names used for route injection)
const ROUTE_CONFIGS = [
  { file: 'user-routes', paths: ['/api/me'], serviceName: 'userProfileService', keycloakAuth: true },
  { file: 'query-routes', paths: ['/api/queries', '/api/query'], serviceName: 'queryService', keycloakAuth: true },
  // #442: the /api/services routes are compatibility redirects to
  // /api/service-categories — they need no service, so none is injected
  // (a redirect must not depend on a service that could fail to load).
  { file: 'service-routes', paths: ['/api/services'], serviceName: null, keycloakAuth: true },
  {
    file: 'chat-history-routes',
    paths: ['/api/chat-history', '/api/chat'],
    serviceName: 'chatHistoryService',
    keycloakAuth: true
  },
  { file: 'analytics-routes', paths: ['/api/analytics'], serviceName: 'analyticsService', keycloakAuth: true },
  {
    file: 'service-category-routes',
    paths: ['/api/service-categories'],
    serviceName: 'serviceCategoryService',
    keycloakAuth: true
  },
  { file: 'auth-routes', paths: ['/api/auth'], serviceName: null },
  {
    file: 'database-operations-routes',
    paths: ['/api/database'],
    serviceName: 'databaseOperationsService',
    keycloakAuth: true
  },
  {
    file: 'admin-routes',
    paths: ['/api/admin'],
    serviceName: 'adminDashboardService',
    extraServiceName: 'logsService',
    keycloakAuth: true
  },
  { file: 'weather-routes', paths: ['/api/weather'], serviceName: 'weatherService', keycloakAuth: true },
  { file: 'translation-routes', paths: ['/api/translate'], serviceName: 'translationService', keycloakAuth: true },
  // GL#1238: NAAT profile replication — INTERNAL network only (no Kong
  // route), feature-flagged, S2S service-JWT auth inside the router.
  { file: 'naat-profile-routes', paths: ['/api/internal/naat-profile'], serviceName: null }
];

/**
 * Creates a configured Express application.
 * @param {Object} [options]
 * @param {Object} [options.services] - Service instances for route injection.
 *   When provided, routes are mounted with these services. Keys must match
 *   ROUTE_CONFIGS serviceName values: userProfileService, queryService,
 *   serviceCategoryService, chatHistoryService, analyticsService, logsService,
 *   databaseOperationsService, adminDashboardService, weatherService, translationService
 * @returns {import('express').Express} Configured Express app (not listening).
 */
function createApp({ services = {} } = {}) {
  const app = express();

  // App config
  app.disable('etag');
  app.disable('x-powered-by');

  // Security headers and trust proxy
  app.use(securityHeaders);
  app.set('trust proxy', 1);

  // Debug middleware for IP and request details
  app.use((req, res, next) => {
    const ip = req.ip || req.headers['x-forwarded-for'] || req.connection.remoteAddress;
    logger.debug(`Request IP details:`, {
      ip: ip,
      xForwardedFor: req.headers['x-forwarded-for'],
      realIp: req.headers['x-real-ip'],
      path: req.path,
      method: req.method,
      headers: req.headers
    });
    next();
  });

  // Custom morgan format
  app.use(
    morgan(':method :url :status :response-time ms - Headers: :req[content-type] :req[user-agent]', {
      stream: {
        write: (message) => {
          logger.info(`HTTP_REQUEST: ${message.trim()}`);
        }
      }
    })
  );

  // Block access to sensitive paths
  app.use((req, res, next) => {
    try {
      if (
        req.path.match(/\/\.[^/]+/) ||
        req.path.includes('/BitKeeper') ||
        req.path.includes('/.git') ||
        req.path.includes('/.env')
      ) {
        logger.warn(`SECURITY: Blocked access to sensitive path: ${req.path}`, {
          ip: req.ip,
          method: req.method,
          userAgent: req.get('User-Agent') || 'none'
        });
        return res.status(404).json({ message: 'Not Found' });
      }
      next();
    } catch (error) {
      logger.error('Sensitive path middleware error:', {
        error: error.message,
        stack: error.stack,
        rawError: JSON.stringify(error, Object.getOwnPropertyNames(error)),
        errorType: error?.constructor?.name || 'Unknown'
      });
      res.status(500).json({ message: 'Internal server error' });
    }
  });

  // Swagger UI middleware (uses spec generated at module level)
  if (swaggerSpec && swaggerUiMiddleware) {
    app.use('/api-docs', swaggerUi.serve, swaggerUiMiddleware);
    app.get('/api-docs.json', (req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.send(swaggerSpec);
    });
  }

  // Helmet middleware
  try {
    app.use(
      helmet({
        contentSecurityPolicy: cspOptions,
        xssFilter: true,
        hsts: {
          maxAge: 31536000,
          includeSubDomains: true
        }
      })
    );
    logger.info('Helmet middleware applied with CSP from environment variables');
  } catch (error) {
    logger.error('Failed to apply helmet middleware:', {
      error: error.message,
      stack: error.stack,
      rawError: JSON.stringify(error, Object.getOwnPropertyNames(error)),
      errorType: error?.constructor?.name || 'Unknown'
    });
  }

  // CORS middleware
  try {
    app.use(cors(corsOptions));
    app.options('*', cors(corsOptions));
    logger.info('CORS middleware applied with debugging');
  } catch (error) {
    logger.error('Failed to apply CORS middleware:', {
      error: error.message,
      stack: error.stack
    });
  }

  // Apply security middleware
  try {
    SecurityMiddleware.applySecurityMiddleware(app);
    logger.info('Security middleware applied');
  } catch (error) {
    logger.error('Failed to apply security middleware:', {
      error: error.message,
      stack: error.stack,
      rawError: JSON.stringify(error, Object.getOwnPropertyNames(error)),
      errorType: error?.constructor?.name || 'Unknown'
    });
  }

  // Custom application metrics (HTTP counter + duration histogram)
  app.use(metricsMiddlewareFactory());

  // Body parser
  app.use(bodyParser.json({ limit: '50mb' }));
  app.use(bodyParser.urlencoded({ extended: true, limit: '50mb' }));

  // Format timestamps in response data
  app.use((req, res, next) => {
    try {
      const originalJson = res.json;
      res.json = function (body) {
        if (body && typeof body === 'object') {
          body = formatTimestamps(body);
        }
        return originalJson.call(this, body);
      };
      next();
    } catch (error) {
      logger.error('Timestamp formatting middleware error:', {
        error: error.message,
        stack: error.stack,
        rawError: JSON.stringify(error, Object.getOwnPropertyNames(error)),
        errorType: error?.constructor?.name || 'Unknown'
      });
      next(error);
    }
  });

  // Configure static file serving for Uploads
  try {
    app.use(
      '/Uploads',
      (req, res, next) => {
        if (req.path === '/' || req.path === '') {
          return res.status(404).json({ message: 'Not Found' });
        }
        next();
      },
      express.static(uploadsDir)
    );
    logger.info('Static file serving configured for Uploads');
  } catch (error) {
    logger.error('Failed to configure static file serving for Uploads:', {
      error: error.message,
      stack: error.stack,
      rawError: JSON.stringify(error, Object.getOwnPropertyNames(error)),
      errorType: error?.constructor?.name || 'Unknown'
    });
  }

  // Secure static serving for frontend files
  try {
    app.use(
      express.static(path.join(__dirname, '..', '..', 'dist'), {
        setHeaders: (res, staticPath) => {
          if (staticPath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache');
          } else if (staticPath.endsWith('.js') || staticPath.endsWith('.css')) {
            res.setHeader('Cache-Control', 'public, max-age=86400');
          }
        }
      })
    );
    logger.info('Static file serving configured for dist');
  } catch (error) {
    logger.error('Failed to configure static file serving for dist:', {
      error: error.message,
      stack: error.stack,
      rawError: JSON.stringify(error, Object.getOwnPropertyNames(error)),
      errorType: error?.constructor?.name || 'Unknown'
    });
  }

  // Health check endpoint
  app.get('/api/health', (req, res) => {
    try {
      const now = new Date();
      const formattedDate = now.toISOString().replace('T', ' ').substring(0, 19);
      // The translation backend's supervisor state (#2842): a CPU worker that
      // hit the re-spawn bound stays unavailable until the process restarts,
      // and that fact must be observable here, not only in the log. The
      // injected service may be absent (the route is static and answers
      // before initialization): then every field is reported as not known.
      let translation;
      try {
        const info = services.translationService?.getBackendInfo?.() ?? {};
        // Normalized to null, not omitted: the backends report different
        // field sets (the GPU one has no worker supervisor), and an absent
        // key reads as "fine" while null reads as "not reported".
        translation = {
          backend: info.type ?? null,
          initialized: info.initialized ?? null,
          workerReady: info.workerReady ?? null,
          respawnAttempts: info.respawnAttempts ?? null,
          gaveUp: info.gaveUp ?? null
        };
      } catch (infoError) {
        // The endpoint is public: the detail stays in the log, the caller
        // gets a fixed marker.
        logger.warn('Translation backend info unavailable', {
          error: String(infoError?.message ?? infoError)
        });
        translation = { error: 'unavailable' };
      }
      res.json({
        status: 'ok',
        serverTime: formattedDate,
        uptime: Math.floor(process.uptime()) + ' seconds',
        translation
      });
    } catch (error) {
      logger.error('Health check endpoint error:', {
        error: error.message,
        stack: error.stack,
        rawError: JSON.stringify(error, Object.getOwnPropertyNames(error)),
        errorType: error?.constructor?.name || 'Unknown'
      });
      res.status(500).json({ message: 'Health check failed' });
    }
  });

  // Robots.txt handler
  app.get('/robots.txt', (req, res) => {
    try {
      res.type('text/plain');
      res.send('User-agent: *\nDisallow: /api/\nDisallow: /Uploads/');
    } catch (error) {
      logger.error('Robots.txt endpoint error:', {
        error: error.message,
        stack: error.stack,
        rawError: JSON.stringify(error, Object.getOwnPropertyNames(error)),
        errorType: error?.constructor?.name || 'Unknown'
      });
      res.status(500).json({ message: 'Failed to serve robots.txt' });
    }
  });

  // Sitemap.xml handler
  app.get('/sitemap.xml', (req, res) => {
    try {
      res.type('application/xml');
      res.send(
        '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n</urlset>'
      );
    } catch (error) {
      logger.error('Sitemap.xml endpoint error:', {
        error: error.message,
        stack: error.stack,
        rawError: JSON.stringify(error, Object.getOwnPropertyNames(error)),
        errorType: error?.constructor?.name || 'Unknown'
      });
      res.status(500).json({ message: 'Failed to serve sitemap.xml' });
    }
  });

  // Route registration — always attempt; routes requiring missing services are skipped
  registerRoutes(app, services || {});

  // Root endpoint
  app.get('/', (req, res) => {
    try {
      logger.info('Accessed root endpoint');
      res.json({
        message: 'Welcome to the Government Services API',
        apiDocumentation: '/api-docs',
        availableEndpoints: ROUTE_CONFIGS.map((config) => config.paths).flat()
      });
    } catch (error) {
      logger.error('Root endpoint error:', {
        error: error.message,
        stack: error.stack,
        rawError: JSON.stringify(error, Object.getOwnPropertyNames(error)),
        errorType: error?.constructor?.name || 'Unknown'
      });
      res.status(500).json({ message: 'Failed to serve root endpoint' });
    }
  });

  // Error handling middleware
  app.use((err, req, res, _next) => {
    logger.error(`Error processing ${req.method} ${req.url}:`, {
      error: err.message || 'Unknown error',
      stack: err.stack || 'No stack trace',
      rawError: JSON.stringify(err, Object.getOwnPropertyNames(err)),
      errorType: err?.constructor?.name || 'Unknown',
      method: req.method,
      url: req.url,
      ip: req.ip,
      userAgent: req.get('User-Agent') || 'none'
    });
    // Typed errors (AppError subclasses) carry their own status code.
    // Typed errors with an explicit `body` (e.g. VlUnavailableError)
    // forward that body verbatim so the route layer's contract shape
    // reaches the client — `{error, message}` instead of just `{message}`.
    // The body is the error AUTHOR's own client-facing contract (every
    // current author — the VictoriaLogs typed trio — writes fixed prose), so
    // it is not masked here; the unvouched arm below is.
    if (err.statusCode) {
      if (err.body && typeof err.body === 'object') {
        return res.status(err.statusCode).json(err.body);
      }
      // A 4xx message is the typed client contract (AppError's own
      // sentences). A 5xx-carrying fault is an UNEXPECTED internal fault (a
      // driver, transport or upstream error wrapped with a status): its raw
      // text can name internal hosts, ports and query text, so it stays in
      // the log line above and the client gets the fixed sentence — the same
      // masking the untyped arm applies (#2964). The status itself is kept:
      // it is the outage family a monitor reads, and it is not text.
      if (err.statusCode < 500) {
        return res.status(err.statusCode).json({ message: err.message });
      }
    }
    res.status(err.statusCode || 500).json({
      message: 'An unexpected error occurred',
      error: process.env.NODE_ENV === 'development' ? err.message : undefined
    });
  });

  // 404 handler
  app.use((req, res) => {
    logger.warn(`404 Not Found: ${req.method} ${req.url}`, {
      ip: req.ip,
      userAgent: req.get('User-Agent') || 'none'
    });
    res.status(404).json({ message: 'Resource not found' });
  });

  return app;
}

function registerRoutes(app, services) {
  // Log route configurations
  logger.info('Route configurations:', {
    routes: ROUTE_CONFIGS.map((config) => ({
      file: config.file,
      paths: config.paths,
      service: config.serviceName ? (services[config.serviceName] ? 'loaded' : 'missing') : 'null'
    }))
  });

  // Literal specs in one map, built once: the import-boundary gate sees every
  // edge. A route file that fails to load throws here, before the loop - a
  // boot failure, not a silently skipped route.
  const routeModules = {
    'user-routes': require('./http/routers/user-routes'),
    'query-routes': require('./http/routers/query-routes'),
    'service-routes': require('./http/routers/service-routes'),
    'chat-history-routes': require('./http/routers/chat-history-routes'),
    'analytics-routes': require('./http/routers/analytics-routes'),
    'service-category-routes': require('./http/routers/service-category-routes'),
    'auth-routes': require('./http/routers/auth-routes'),
    'database-operations-routes': require('./http/routers/database-operations-routes'),
    'admin-routes': require('./http/routers/admin-routes'),
    'translation-routes': require('./http/routers/translation-routes'),
    'weather-routes': require('./http/routers/weather-routes'),
    // GL#1238: the NAAT profile replication edge (fail-closed, its own S2S
    // auth inside the router — no keycloakAuth, no Kong route).
    'naat-profile-routes': require('./http/routers/naat-profile-routes')
  };

  // Load and mount routes
  for (const config of ROUTE_CONFIGS) {
    logger.info(`Processing route file: ${config.file}`);

    // Loaded by the hoisted literal map above; a load failure is a boot error.
    const routeModule = routeModules[config.file];
    logger.debug(`Route module ${config.file} loaded`);

    // Instantiate route
    const service = config.serviceName ? services[config.serviceName] : null;
    const extraService = config.extraServiceName ? services[config.extraServiceName] : null;

    // Skip routes that require a service when it's not provided
    if (config.serviceName && !service) {
      logger.debug(`Skipping ${config.file}: service ${config.serviceName} not provided`);
      continue;
    }

    let routeInstance;
    try {
      logger.debug(`Instantiating route ${config.file} with service: ${service ? service.constructor.name : 'null'}`);
      if (config.file === 'admin-routes') {
        routeInstance = routeModule(service, extraService);
      } else if (config.file === 'auth-routes') {
        // auth-routes exports a plain router (no factory function)
        routeInstance = routeModule;
      } else {
        routeInstance = routeModule(service);
      }
      if (!routeInstance || typeof routeInstance.use !== 'function') {
        throw new Error(`Route instance for ${config.file} is not a valid Express router`);
      }
      logger.info(`Route instance for ${config.file} created successfully`);
    } catch (error) {
      logger.error(`Failed to instantiate route ${config.file}:`, {
        error: error.message,
        stack: error.stack,
        rawError: JSON.stringify(error, Object.getOwnPropertyNames(error)),
        errorType: error?.constructor?.name || 'Unknown'
      });
      console.error(`[ERROR] Failed to instantiate route ${config.file}:`, {
        message: error.message || 'No message',
        stack: error.stack || 'No stack',
        rawError: JSON.stringify(error, Object.getOwnPropertyNames(error)),
        type: error?.constructor?.name || 'Unknown'
      });
      logger.warn(`Skipping ${config.file}: route instance not created`);
      continue;
    }

    // Mount routes
    for (const routePath of config.paths) {
      try {
        logger.info(`Mounting ${config.file} at ${routePath}`);
        if (config.keycloakAuth) {
          app.use(routePath, keycloakAuthMiddleware.authenticate, routeInstance);
        } else {
          app.use(routePath, routeInstance);
        }
        logger.info(`${config.file.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())} Module: LOADED`);
        logger.debug(
          `Route ${config.file} mounted at ${routePath} with service: ${service ? service.constructor.name : 'no service'}`
        );
        logger.info('Total routes in stack:', app._router.stack.length);
      } catch (error) {
        logger.error(`Failed to mount route ${config.file} at ${routePath}:`, {
          error: error.message,
          stack: error.stack,
          rawError: JSON.stringify(error, Object.getOwnPropertyNames(error)),
          errorType: error?.constructor?.name || 'Unknown'
        });
        console.error(`[ERROR] Failed to mount route ${config.file} at ${routePath}:`, {
          message: error.message || 'No message',
          stack: error.stack || 'No stack',
          rawError: JSON.stringify(error, Object.getOwnPropertyNames(error)),
          type: error?.constructor?.name || 'Unknown'
        });
        logger.warn(`Skipping ${config.file} at ${routePath}: route not mounted`);
      }
    }
  }
}

// Initialize services
async function initializeServices() {
  logger.info('Starting service initialization');
  logger.debug('Logger level:', logger.level || 'unknown');

  // Validate environment variables
  const requiredEnvVars = [
    'ARANGO_URL',
    'ARANGO_DB',
    'ARANGO_USER',
    'ARANGO_PASSWORD',
    'KEYCLOAK_URL',
    'KEYCLOAK_REALM',
    'KEYCLOAK_CLIENT_ID'
  ];
  const missingEnvVars = requiredEnvVars.filter((key) => !process.env[key]);
  if (missingEnvVars.length > 0) {
    logger.error('Missing required environment variables:', { missing: missingEnvVars });
    throw new Error(`Missing environment variables: ${missingEnvVars.join(', ')}`);
  }

  // Validate required secrets in production
  const isProduction = process.env.NODE_ENV === 'production';
  if (isProduction) {
    const requiredSecrets = ['TRANSLATION_CACHE_PASSWORD'];
    const missingSecrets = requiredSecrets.filter(
      (key) => !process.env[key] || process.env[key].includes('default') || process.env[key].includes('change')
    );
    if (missingSecrets.length > 0) {
      logger.error('Missing or insecure secrets in production:', { missing: missingSecrets });
      throw new Error(`Production requires secure values for: ${missingSecrets.join(', ')}`);
    }
  }

  // Log ArangoDB configuration
  logger.debug('ArangoDB configuration:', {
    ARANGO_URL: process.env.ARANGO_URL,
    ARANGO_DB: process.env.ARANGO_DB,
    ARANGO_USER: process.env.ARANGO_USER,
    ARANGO_PASSWORD: process.env.ARANGO_PASSWORD ? '***' : 'undefined'
  });

  // Pre-initialization connection test
  logger.info('Performing pre-initialization connection test');
  let defaultDbConnection;
  try {
    const defaultConnection = await Promise.race([
      dbService.getConnection('default'),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Pre-initialization connection test timed out')), 30000)
      )
    ]);
    logger.info('Pre-initialization connection test successful');
    defaultDbConnection = defaultConnection;

    try {
      const version = await defaultConnection.version();
      logger.debug('ArangoDB version:', { version: version.version, server: version.server });
    } catch (versionError) {
      logger.error('Failed to get ArangoDB version:', {
        error: versionError.message,
        stack: versionError.stack,
        rawError: JSON.stringify(versionError, Object.getOwnPropertyNames(versionError)),
        errorType: versionError?.constructor?.name || 'Unknown'
      });
    }
  } catch (error) {
    logger.error('Pre-initialization connection test failed:', {
      error: error.message || 'Unknown error',
      stack: error.stack || 'No stack trace',
      rawError: JSON.stringify(error, Object.getOwnPropertyNames(error)),
      errorType: error?.constructor?.name || 'Unknown'
    });
    throw error;
  }

  // UserProvisioningService is initialized below (schema/index work) and is
  // also required by the auth middleware, so its connector factories are
  // injected before anything uses it.
  require('./identity/user-provisioning-service').setAdapterFactories({
    createRedisCacheClient: require('../adapters/redis/cache-client').createRedisCacheClient,
    createUserDeletionStore: require('../adapters/arangodb/user-deletion-store').createUserDeletionStore,
    createUserProvisioningStore: require('../adapters/arangodb/user-provisioning-store').createUserProvisioningStore
  });

  // GL#1238: the NAAT profile reconciler's ports, injected the same way —
  // the Keycloak admin-groups connector (its OWN client-credentials minter:
  // naat-provisioner-client, never genie-proxy-client) and the ArangoDB
  // last-applied store. Lazy: nothing here runs unless the flag is on and a
  // replication arrives.
  require('./identity/naat-provisioning-service').setAdapterFactories({
    createGroups: require('../adapters/keycloak/groups').createKeycloakGroups,
    createStore: require('../adapters/arangodb/naat-profile-store').createNaatProfileStore
  });

  // GL#1238: the replication edge's DB handle (the router itself cannot
  // deep-import the connection service — the import-contract gate pins
  // own-property members only).
  require('./http/routers/naat-profile-routes').setRouteDeps({
    getDb: () => dbService.getConnection('default')
  });

  const services = {};

  // Import services individually with error handling
  let userProfileService, adminDashboardService, analyticsService, queryService;
  let chatHistoryService, serviceCategoryService, logsService;
  let databaseOperationsService, weatherService, securityScanService, translationService;

  // Static map of the services the composition root loads: literal specs,
  // so the import-boundary gate sees every edge (no non-literal require).
  const serviceModules = {
    UserProfileService: require('./identity/user-profile-service'),
    AnalyticsService: require('./admin/analytics-service'),
    AdminDashboardService: require('./admin/admin-dashboard-service'),
    QueryService: require('./chat/query-service'),
    ServiceCategoryService: require('./catalog/service-category-service'),
    LogsService: require('./admin/logs-service'),
    WeatherService: require('./weather/weather-service'),
    DatabaseOperationsService: require('./admin/database-operations-service'),
    TranslationService: require('./chat/translation-service'),
    SecurityScanService: require('./admin/security-scan-service'),
    ChatHistoryService: require('./chat/history/chat-history-service')
  };

  const importService = (name) => {
    const module = serviceModules[name];
    if (!module) throw new Error(`Unknown service: ${name}`);
    logger.debug(`Service ${name} imported successfully`);
    return module;
  };

  try {
    userProfileService = await importService('UserProfileService');
    adminDashboardService = await importService('AdminDashboardService');
    analyticsService = await importService('AnalyticsService');
    queryService = await importService('QueryService');
    chatHistoryService = await importService('ChatHistoryService');
    serviceCategoryService = await importService('ServiceCategoryService');
    logsService = await importService('LogsService');
    databaseOperationsService = await importService('DatabaseOperationsService');
    weatherService = await importService('WeatherService');
    securityScanService = await importService('SecurityScanService');
    translationService = await importService('TranslationService');

    // Initialize user provisioning schema (indexes, legacy cleanup)
    const userProvisioningService = require('./identity/user-provisioning-service');
    await userProvisioningService.initialize();

    logger.info('Constructing service map');
    const serviceMap = {
      serviceCategoryService: { instance: serviceCategoryService, name: 'ServiceCategoryService' },
      userProfileService: { instance: userProfileService, name: 'UserProfileService' },
      adminDashboardService: { instance: adminDashboardService, name: 'AdminDashboardService' },
      analyticsService: { instance: analyticsService, name: 'AnalyticsService' },
      databaseOperationsService: { instance: databaseOperationsService, name: 'DatabaseOperationsService' },
      queryService: { instance: queryService, name: 'QueryService' },
      chatHistoryService: { instance: chatHistoryService, name: 'ChatHistoryService' },
      logsService: { instance: logsService, name: 'LogsService' },
      weatherService: { instance: weatherService, name: 'WeatherService' },
      securityScanService: { instance: securityScanService, name: 'SecurityScanService' },
      translationService: { instance: translationService, name: 'TranslationService' }
    };

    // Validate services
    logger.info('Validating services');
    for (const [key, { instance, name }] of Object.entries(serviceMap)) {
      try {
        if (!instance) {
          logger.error(`Service ${name} is undefined`);
          throw new Error(`Service ${name} is undefined`);
        }
        services[key] = instance;
        logger.debug(`${name} singleton loaded`, {
          methods: Object.getOwnPropertyNames(instance.__proto__).filter((m) => m !== 'constructor')
        });
      } catch (validationError) {
        logger.error(`Failed to validate service ${name}:`, {
          error: validationError.message || 'Unknown error',
          stack: validationError.stack || 'No stack trace',
          rawError: JSON.stringify(validationError, Object.getOwnPropertyNames(validationError)),
          errorType: validationError?.constructor?.name || 'Unknown'
        });
        throw validationError;
      }
    }

    // Add delay to capture async rejections
    await new Promise((resolve) => setTimeout(resolve, 1000));

    // Validate AdminDashboardService specifically
    if (services.adminDashboardService && typeof services.adminDashboardService.getSystemHealth !== 'function') {
      logger.warn('AdminDashboardService missing getSystemHealth method');
    }

    // The chat-history service owns no Arango handle: its port connector (the
    // adapter) is injected here, before init adopts it. Required lazily, like
    // the services above, so importing the host does not load the driver.
    // Reuse the handle the pre-initialization test already resolved: another
    // getConnection() repeats its health check and log lines for nothing
    // (the pre-init catch rethrows, so the handle is always set here).
    const chatHistoryDb = defaultDbConnection;
    const { createChatHistory } = require('../adapters/arangodb/chat-history');
    services.chatHistoryService.setConnector(createChatHistory({ getDb: () => chatHistoryDb }));
    services.chatHistoryService.setHelpers({
      documentKey: require('../adapters/arangodb/document-key').documentKey
    });

    // ServiceCategoryService's connector must be in place before its init()
    // runs in the loop below: the composition root builds it from the handle
    // the pre-initialization test already resolved.
    services.serviceCategoryService.setCatalogStore(
      require('../adapters/arangodb/catalog-store').createCatalogStore({ getDb: () => defaultDbConnection })
    );
    services.analyticsService.setAnalyticsStore(
      require('../adapters/arangodb/analytics-store').createAnalyticsStore({ getDb: () => defaultDbConnection })
    );
    services.queryService.setLlmChat(require('../adapters/opea/llm-chat'));
    services.translationService.setAdapterDeps({
      createRedisCacheClient: require('../adapters/redis/cache-client').createRedisCacheClient,
      CpuTranslateBackend: require('../adapters/cpu-translation/translation'),
      GpuTranslateBackend: require('../adapters/vllm/translation')
    });
    services.queryService.setScopeCatalog(
      require('../adapters/arangodb/scope-catalog').createScopeCatalog({ getDb: () => defaultDbConnection })
    );
    services.queryService.setQueryDiscovery(
      require('../adapters/arangodb/query-discovery').createQueryDiscovery({ getDb: () => defaultDbConnection })
    );
    services.queryService.setQueryStore(
      require('../adapters/arangodb/query-store').createQueryStore({ getDb: () => defaultDbConnection })
    );
    services.queryService.setUserDirectory(
      require('../adapters/arangodb/user-directory').createUserDirectory({ getDb: () => defaultDbConnection })
    );
    services.queryService.setQueryEdges(
      require('../adapters/arangodb/query-edges').createQueryEdges({ getDb: () => defaultDbConnection })
    );
    services.queryService.setConversationStore(
      require('../adapters/arangodb/conversation-store').createConversationStore({ getDb: () => defaultDbConnection })
    );
    services.databaseOperationsService.setConnectors({
      collectionUsage: require('../adapters/arangodb/collection-usage').createCollectionUsage({
        getDb: () => defaultDbConnection
      }),
      maintenance: require('../adapters/arangodb/database-maintenance').createDatabaseMaintenance({
        getDb: () => defaultDbConnection
      })
    });
    services.adminDashboardService.setConnectors({
      collectionUsage: require('../adapters/arangodb/collection-usage').createCollectionUsage({
        getDb: () => defaultDbConnection
      }),
      activeUsers: require('../adapters/arangodb/active-users').createActiveUsers({
        getDb: () => defaultDbConnection
      }),
      userDirectory: require('../adapters/arangodb/user-directory').createUserDirectory({
        getDb: () => defaultDbConnection
      }),
      analyticsStore: require('../adapters/arangodb/analytics-store').createAnalyticsStore({
        getDb: () => defaultDbConnection
      }),
      logReader: require('../adapters/victorialogs/log-reader')
    });
    services.logsService.setLogReader(require('../adapters/victorialogs/log-reader'));
    // The auth middleware is mounted onto the app after this runs, so the
    // verifier is in place before the first request.
    setTokenVerifier(require('../adapters/keycloak/token-verifier').createTokenVerifier());
    const retrievalConfigClient = require('./chat/retrieval-config-client');
    retrievalConfigClient.setConnector(
      require('../adapters/okf/retrieval-config').createRetrievalConfigConnector({
        baseUrl: retrievalConfigClient.OKF_SERVER_URL,
        timeoutMs: retrievalConfigClient.REQUEST_TIMEOUT_MS
      })
    );
    require('./identity/keycloak-proxy-service').setStoreFactories({
      createUserDirectory: require('../adapters/arangodb/user-directory').createUserDirectory,
      createUserDeletionStore: require('../adapters/arangodb/user-deletion-store').createUserDeletionStore
    });
    services.userProfileService.setConnectors({
      fileStore: require('../adapters/local-fs/file-store').createFileStore({
        uploadDir: services.userProfileService.uploadDir,
        logger
      }),
      profileStore: require('../adapters/arangodb/user-profile-store').createUserProfileStore({
        getDb: () => defaultDbConnection
      })
    });
    require('./identity/session-service').setSessionStore(
      require('../adapters/arangodb/session-store').createSessionStore({
        getDb: () => defaultDbConnection,
        logger
      })
    );

    // Initialize services with detailed error logging and optional service handling
    logger.info('Initializing services');
    const initPromises = [
      { service: services.serviceCategoryService, name: 'ServiceCategoryService' },
      { service: services.userProfileService, name: 'UserProfileService' },
      { service: services.adminDashboardService, name: 'AdminDashboardService' },
      { service: services.analyticsService, name: 'AnalyticsService' },
      { service: services.databaseOperationsService, name: 'DatabaseOperationsService' },
      { service: services.queryService, name: 'QueryService' },
      { service: services.chatHistoryService, name: 'ChatHistoryService' },
      { service: services.logsService, name: 'LogsService' },
      // Marked optional: true to prevent boot failure on rate limits
      { service: services.weatherService, name: 'WeatherService', optional: true },
      { service: services.translationService, name: 'TranslationService' }
    ];

    for (const { service, name, optional } of initPromises) {
      logger.info(`Initializing ${name}`);
      try {
        if (typeof service.init === 'function') await service.init();
        logger.info(`${name} initialized successfully`);
      } catch (initError) {
        logger.error(`Failed to initialize ${name}:`, {
          error: initError.message || 'Unknown error',
          stack: initError.stack || 'No stack trace',
          rawError: JSON.stringify(initError, Object.getOwnPropertyNames(initError)),
          errorType: initError?.constructor?.name || 'Unknown'
        });

        // If service is optional, log a warning but don't throw
        if (optional) {
          logger.warn(
            `⚠️ Optional service ${name} failed to initialize. Continuing startup without it. Reason: ${initError.message}`
          );
        } else {
          throw initError;
        }
      }
    }

    // Set dependencies
    logger.info('Setting service dependencies');
    try {
      if (
        services.queryService &&
        services.analyticsService &&
        typeof services.queryService.setAnalyticsService === 'function'
      ) {
        services.queryService.setAnalyticsService(services.analyticsService);
        logger.debug('QueryService.setAnalyticsService completed');
      }
      if (
        services.queryService &&
        services.chatHistoryService &&
        typeof services.queryService.setChatHistoryService === 'function'
      ) {
        services.queryService.setChatHistoryService(services.chatHistoryService);
        logger.debug('QueryService.setChatHistoryService completed');
      }
      if (
        services.adminDashboardService &&
        services.logsService &&
        typeof services.adminDashboardService.setLogsService === 'function'
      ) {
        services.adminDashboardService.setLogsService(services.logsService);
        logger.debug('AdminDashboardService.setLogsService completed');
      }
      if (
        services.adminDashboardService &&
        services.securityScanService &&
        typeof services.adminDashboardService.setSecurityScanService === 'function'
      ) {
        services.adminDashboardService.setSecurityScanService(services.securityScanService);
        logger.debug('AdminDashboardService.setSecurityScanService completed');
      }
      // WeatherService takes its weather-provider connector from here: the
      // composition root is the only host file that requires an adapter.
      if (services.weatherService && typeof services.weatherService.setWeatherProvider === 'function') {
        services.weatherService.setWeatherProvider(require('../adapters/open-meteo/weather-provider'));
        logger.debug('WeatherService.setWeatherProvider completed');
      }
      if (services.securityScanService && typeof services.securityScanService.setHttpProbe === 'function') {
        services.securityScanService.setHttpProbe(require('../adapters/self-probe/http-client'));
        logger.debug('SecurityScanService.setHttpProbe completed');
      }
    } catch (error) {
      logger.error('Failed to set service dependencies:', {
        error: error.message,
        stack: error.stack,
        rawError: JSON.stringify(error, Object.getOwnPropertyNames(error)),
        errorType: error?.constructor?.name || 'Unknown'
      });
      throw error;
    }

    logger.info('Service initialization completed', {
      initialized: Object.keys(services).filter((key) => services[key]).length,
      failed: Object.keys(services).filter((key) => !services[key]).length
    });

    return services;
  } catch (error) {
    logger.error('Service initialization process failed:', {
      error: error.message || 'Unknown error',
      stack: error.stack || 'No stack trace',
      rawError: JSON.stringify(error, Object.getOwnPropertyNames(error)),
      errorType: error?.constructor?.name || 'Unknown'
    });
    throw error;
  }
}

// Start the server
async function startApp() {
  logger.info('Starting application');
  const services = await initializeServices();
  logger.info('Services initialized successfully');

  const app = createApp({ services });
  const PORT = process.env.PORT || 3000;

  try {
    const server = app.listen(PORT, () => {
      logger.info(`Server is running on port ${PORT}`);
      // Path only: the process cannot know the public base nginx fronts it
      // with, and a localhost URL would be unreachable in every deployed
      // topology (only nginx 80/443 is exposed). The port is on the line
      // above.
      logger.info('API Documentation available at: /api-docs');
    });
    // Set server timeout to 1 hour (must match Kong/NGINX streaming timeouts)
    if (typeof server.setTimeout === 'function') {
      server.setTimeout(3600000);
    }
    logger.info(`Server timeout set to 3600 seconds`);
  } catch (error) {
    logger.error('Failed to start server:', {
      error: error.message,
      stack: error.stack,
      rawError: JSON.stringify(error, Object.getOwnPropertyNames(error)),
      errorType: error?.constructor?.name || 'Unknown'
    });
    throw error;
  }
}

// Catch unhandled promise rejections
process.on('unhandledRejection', (reason, promise) => {
  logger.error('Unhandled Rejection at:', {
    promise: promise.toString(),
    reason: reason?.message || 'Unknown reason',
    stack: reason?.stack || 'No stack trace',
    rawReason: JSON.stringify(reason, Object.getOwnPropertyNames(reason)),
    errorType: reason?.constructor?.name || 'Unknown'
  });
  process.exit(1);
});

// Auto-start only when run directly
if (require.main === module) {
  start();
}

function start() {
  return startApp().catch((error) => {
    logger.error('Application startup failed:', {
      error: error.message,
      stack: error.stack,
      rawError: JSON.stringify(error, Object.getOwnPropertyNames(error)),
      errorType: error?.constructor?.name || 'Unknown'
    });
    process.exit(1);
  });
}

module.exports = { createApp, swaggerOptions, swaggerUiSetupOptions, start };
