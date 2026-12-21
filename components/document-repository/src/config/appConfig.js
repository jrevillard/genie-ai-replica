/*
 * This object is used to read and load all of the configurations and make them available to the other components
 */
require('dotenv').config();

// The five pass-through scanning knobs (VIRUS_SCANNING, CLAMSCAN_HOST,
// CLAMSCAN_PORT, CLAMSCAN_LOCAL_FALLBACK, CLAMSCAN_ACTIVE) reach the
// container through compose's `${VAR:-}` empty defaults, so an operator who
// leaves a knob out of .env still delivers '' into the container. Normalize
// once: '' means UNSET for this family — by mechanism, not per-knob
// coincidence (#1064).
const clamEnv = (name) => {
  const value = process.env[name];
  return value === '' ? undefined : value;
};

const config = {
  port: process.env.PORT || 3001,
  nodeEnv: process.env.NODE_ENV || 'development',

  // Database configuration
  database: {
    url: process.env.ARANGO_URL || 'http://arangodb:8529',
    username: process.env.ARANGO_USER || 'root',
    password: process.env.ARANGO_PASSWORD, // Required - no default for security
    databaseName: process.env.ARANGO_DB || 'genie-ai'
  },

  // Dataprep service configuration
  dataprep: {
    host: process.env.DATAPREP_HOST || 'http://dataprep-arango-service',
    port: process.env.DATAPREP_PORT || '5000',

    // This needs to be changed as it cannot be deployed on Kubernetes like this; David F
    ingestPath: '/v1/dataprep/ingest_file',
    retractPath: '/v1/dataprep/retract_file'
    // The task-liveness probe path lives in shared/lib (dataprep-task-status)
    // with the rest of its wire contract: the degraded re-ingest (#1262) and
    // okf-server's ingest worker consume the same implementation.
  },

  // File upload configuration
  upload: {
    maxFilesUpload: parseInt(process.env.MAX_FILES_UPLOAD) || 10, // Maximum number of files that can be uploaded at once
    maxFileSize: parseInt(process.env.MAX_FILE_SIZE) || 50 * 1024 * 1024, // 50MB
    // OKF bundle ingest (POST /api/files/ingest-bundle) carries a whole
    // repository zip as base64-in-JSON — the app's default 10mb JSON cap
    // × 10 (a 1000-concept repo ships ~42 MB of JSON). Default 100 MB.
    bundleMaxBodyMb: parseInt(process.env.OKF_BUNDLE_MAX_MB) || 100,
    uploadDir: process.env.UPLOAD_DIR || './uploads',
    allowedMimeTypes: [
      'application/pdf', // pdf files .pdf
      'application/msword', // word files .doc
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document', // word files .docx
      'application/vnd.ms-excel', // excel files .xls
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', // excel files .xlsx
      'text/markdown', // markdown files .md, .markdown
      'text/plain', // text files .txt (also sent by some browsers for .md)
      'text/html', // html files .html
      'text/csv', // comma/semicolon/tab-separated values .csv
      'application/csv', // non-standard CSV type some Windows exports send
      'application/zip', // browsers sometimes report .docx/.xlsx as zip
      'application/x-zip-compressed' // Windows browsers sometimes report Office files as this
    ],
    allowedExtensions: ['.pdf', '.docx', '.xlsx', '.csv', '.md', '.html', '.txt'],
    requiredIngestionLanguage: process.env.DOCUMENT_INGESTION_LANGUAGE || 'en' // Added per spec
  },

  // Crawler configuration (NEW)
  crawler: {
    // Hard limit on pages to crawl per job to prevent OOM
    maxPages: parseInt(process.env.CRAWLER_MAX_PAGES) || 1000,
    // How often the worker polls for new jobs (in ms)
    pollIntervalMs: parseInt(process.env.CRAWLER_POLL_INTERVAL_MS) || 5000,
    // Number of concurrent page fetches
    workerConcurrency: parseInt(process.env.CRAWLER_WORKER_CONCURRENCY) || 10
  },

  //Labeling configuration
  labels: {
    allowedLevels: ['category', 'service'], // Allowed levels for labels
    allowedStatuses: ['pending', 'active'] // Allowed statuses for labels - not sure what this is for; David F
  },

  // NOTE: no Keycloak/security block — token verification lives in the shared
  // OIDC verifier (components/shared/lib/keycloak-auth-service.js), which
  // reads its env surface (KEYCLOAK_URL, KEYCLOAK_REALM, KEYCLOAK_PUBLIC_URL,
  // KEYCLOAK_BROWSER_ISSUER, KEYCLOAK_JWKS_URL, KEYCLOAK_EXPECTED_ISSUER)
  // directly; the auth middleware only delegates to it.

  //Controls whether or not the clamav service is used for uploaded documents
  virusScanning: clamEnv('VIRUS_SCANNING') === 'true' || false,

  // ClamAV configuration using clamscan library
  clamscan: {
    removeInfected: process.env.CLAMSCAN_REMOVE_INFECTED === 'true' || false,

    // FIX: Check for the string 'false' or use the env var as a path
    quarantineInfected:
      process.env.CLAMSCAN_QUARANTINE_INFECTED === 'false' ? false : process.env.CLAMSCAN_QUARANTINE_INFECTED || false,

    debugMode: process.env.CLAMSCAN_DEBUG_MODE === 'true' || false,

    // FIX: Use a strict === 'true' check, as 'false' string is truthy
    socket: process.env.CLAMSCAN_SOCKET === 'true' || false,

    host: clamEnv('CLAMSCAN_HOST') || '127.0.0.1',

    // FIX: Convert port string to a number
    port: parseInt(clamEnv('CLAMSCAN_PORT'), 10) || 3310,

    // FIX: Convert timeout string to a number
    timeout: parseInt(process.env.CLAMSCAN_TIMEOUT, 10) || 60000,

    // LOCAL mode: default-on, opt-out — falling back to the local binary
    // is what a local-scanner deployment has always done, so `false`
    // disables it rather than `true` enabling it. REMOTE mode
    // (CLAMSCAN_HOST set to a non-local host, #1064): default OFF — no
    // local daemon exists to fall back to, and a fallback attempt would
    // just stall every scan against a socket nothing listens on. An
    // explicit CLAMSCAN_LOCAL_FALLBACK wins in both modes.
    // '' counts as UNSET for this whole family (the clamEnv reader above):
    // compose delivers '' for every knob an operator leaves unset, and
    // treating '' as an explicit value would make the remote-mode default
    // unreachable in exactly the deployment shape this ships to.
    localFallback: (() => {
      const fallback = clamEnv('CLAMSCAN_LOCAL_FALLBACK');
      if (fallback === undefined) {
        const remoteHost = clamEnv('CLAMSCAN_HOST');
        return !remoteHost || ['127.0.0.1', 'localhost', '::1'].includes(remoteHost);
      }
      return fallback !== 'false';
    })(),
    path: process.env.CLAMSCAN_PATH || '/usr/bin/clamdscan',
    active: clamEnv('CLAMSCAN_ACTIVE') !== 'false'
  },

  // Logging configuration
  logging: {
    level: process.env.LOG_LEVEL || 'info'
  }
};

/**
 * Returns a formatted string representation of the configuration object for logging.
 * Sensitive keys (like 'password' or 'jwtSecret') are redacted.
 * @returns {string} A formatted string of the loaded configuration.
 */
config.getFormattedConfiguration = function () {
  // Add any other sensitive keys here in lowercase and they will be redacted
  const sensitiveKeys = ['password', 'arango_password'];

  /**
   * Recursively formats an object for logging.
   * @param {object} obj - The object to format.
   * @param {string} indent - The current indentation level.
   * @returns {string} A formatted string representation of the object.
   */
  const formatRecursive = (obj, indent = '  ') => {
    const lines = [];
    for (const [key, value] of Object.entries(obj)) {
      // Skip logging this function itself
      if (key === 'getFormattedConfiguration') {
        continue;
      }

      // 1. Check for sensitive keys (case-insensitive)
      if (sensitiveKeys.includes(key.toLowerCase())) {
        lines.push(`${indent}${key}: [REDACTED]`);
        continue;
      }

      // 2. Handle nested objects
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        lines.push(`${indent}${key}:`);
        lines.push(formatRecursive(value, indent + '  '));
      }
      // 3. Handle arrays
      else if (Array.isArray(value)) {
        // Truncate long arrays for readability
        if (value.length > 10) {
          lines.push(`${indent}${key}: [${value.slice(0, 10).join(', ')}... (and ${value.length - 10} more)]`);
        } else {
          lines.push(`${indent}${key}: [${value.join(', ')}]`);
        }
      }
      // 4. Handle primitives (string, number, boolean, null)
      else {
        lines.push(`${indent}${key}: ${value}`);
      }
    }
    return lines.join('\n');
  };

  // Using 'this' refers to the 'config' object itself
  return `\n--- Loaded Environment Configuration ---\n${formatRecursive(this)}\n----------------------------------------`;
};

module.exports = config;
