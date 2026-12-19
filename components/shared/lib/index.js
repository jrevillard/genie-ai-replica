// shared-lib/index.js
const loggerModule = require('./logger'); // Import the module object
const securityHeaders = require('./security-headers');
const SecurityMiddleware = require('./security-middleware');
const dbService = require('./db-connection-service');
const { isExpectedAbsence, hasNotFoundStatus } = require('./arango-absence'); // canonical ArangoDB absence predicate + the shared bare-404 status literal
const { isArangoDuplicateName } = require('./arango-duplicate-name'); // canonical ArangoDB duplicate-name predicate (errorNum 1207 collection/view, 1925 graph)
const { isIngestAlreadyRunning } = require('./dataprep-ingest-contract'); // canonical dataprep ingest-already-running (409 idempotency guard) predicate
const { isDataprepTaskAlive } = require('./dataprep-task-status'); // canonical dataprep task-liveness probe (okf-server + doc-repo)
const validationUtils = require('./validation-utils'); // parsePositiveInt helper
const erasureTombstone = require('./erasure-tombstone'); // GDPR erasure tombstone digest (erasure + provisioning contract)
const meltModule = require('./melt'); // MELT hexagonal seam (port + adapters + client); unconditional so a missing submodule fails loudly with MODULE_NOT_FOUND
const spanAttrs = require('./span-attrs'); // OTel span-attribute vocabulary, mirroring the OPEA overlay
const tracingBaggage = require('./tracing-baggage'); // Propagator factory + baggage scope helper
const { formatSize, readCollectionUsage } = require('./format-utils'); // human-readable byte formatting + arangojs figures() decode
const { createClientCredentialsMinter } = require('./client-credentials'); // ONE client_credentials minter (#1168) — cache/single-flight/failover core
const okfScope = require('./okf-scope'); // the ONE okf:{tenant}:{repo}:{read|admin} grammar (okf-server + BFF)
<<<<<<< HEAD
const { joinAbortSignal } = require('./abort-join'); // caller-abort join with the remove-on-settle discipline
=======
>>>>>>> origin/main

module.exports = {
  logger: loggerModule.logger, // Export the Winston logger instance
  reconfigureLogger: loggerModule.reconfigureLogger,
  parsePositiveInt: validationUtils.parsePositiveInt,
  erasureTombstoneKey: erasureTombstone.erasureTombstoneKey,
  dbService,
  isExpectedAbsence,
  hasNotFoundStatus,
  isArangoDuplicateName,
  isIngestAlreadyRunning,
  isDataprepTaskAlive,
  securityHeaders,
  SecurityMiddleware,
  melt: meltModule,
  spanAttrs,
  tracingBaggage,
  formatSize,
  readCollectionUsage,
  createClientCredentialsMinter,
<<<<<<< HEAD
  // parseOkfScope / OKF_SCOPE_LEVELS / SIGNATURE_VERIFIED_DETAIL stay deep
  // imports of their leaf modules — no component consumes them via the barrel.
  parseOkfScopes: okfScope.parseOkfScopes,
  joinAbortSignal,
=======
  parseOkfScope: okfScope.parseOkfScope,
  parseOkfScopes: okfScope.parseOkfScopes,
  OKF_SCOPE_LEVELS: okfScope.LEVELS
>>>>>>> origin/main
};
