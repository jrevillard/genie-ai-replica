// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// OKF Server — GENIE.AI Open Knowledge Format governed serving layer (skeleton).
// Shared observability modules (tracing/metrics) MUST be required first for OTel auto-instrumentation.
require('../../shared-lib/tracing');
require('../../shared-lib/metrics');
require('dotenv').config();

const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
<<<<<<< HEAD:components/okf-server/index.js
const { logger } = require('./shared-lib/logger'); // shared logger — imported directly, not the full index
const metricsMiddleware = require('./shared-lib/metrics-middleware'); // shared OTel HTTP metrics → OTLP (MELT)
const healthRoutes = require('./routes/health-routes');
const okfRoutes = require('./routes/okf-routes');
const internalRoutes = require('./routes/internal-routes');
const errorHandler = require('./middleware/error-handler');
// The derivation's own budget (#2629) lives in its middleware module — it
// is mounted on the ROUTE (after the authentication, keyed on the verified
// subject), and this file only needs its exemption predicate for the
// surface limit's skip below.
const { isDerivationRequest } = require('./middleware/derivation-rate-limit');
=======
const { logger } = require('../../shared-lib/logger'); // shared logger — imported directly, not the full index
const metricsMiddleware = require('../../shared-lib/metrics-middleware'); // shared OTel HTTP metrics → OTLP (MELT)
const healthRoutes = require('./http/routers/health-routes.js');
const okfRoutes = require('./http/routers/okf-routes.js');
const internalRoutes = require('./http/routers/internal-routes.js');
const errorHandler = require('./http/middleware/error-handler.js');
>>>>>>> origin/main:components/okf-server/src/host/main.js

/**
 * Create an isolated Express app (createApp pattern for testability).
 * @returns {import('express').Express}
 */
function createApp() {
  const app = express();
  app.set('trust proxy', 1); // trust Kong proxy → correct req.ip for audit source_ip
  app.use(helmet());
  const corsAllowlist = process.env.CORS_ALLOWED_ORIGINS
    ? process.env.CORS_ALLOWED_ORIGINS.split(',')
        .map((o) => o.trim())
        .filter(Boolean)
    : true;
  app.use(cors({ origin: corsAllowlist }));
  // 50mb — whole-crawl mega-concepts (split mode A) and 200-concept ingest
  // batches legitimately carry tens of MB; the outer nginx already allows
  // client_max_body_size 50m. (10mb 413'd a 200-concept batch — 2026-09-01.)
  app.use(express.json({ limit: '50mb' }));
  // #2486/#2498 — the surface rate limit.
  //
  // WHAT IT PROTECTS: the expensive WRITE surfaces — the 50 MB ingest
  // batches, the conversions, the crawls. It is a PER-POD budget (the
  // store is this process's memory): with N replicas behind the Service
  // the deployment-wide allowance is N x 1000 requests per 15 minutes per
  // client IP. It is a per-process guard, NOT a fleet-wide SLO.
  //
  // WHAT IT DOES NOT PROTECT: the authorization derivation
  // (GET /api/okf/authz/graphs). The admission critical path calls it
  // once per agent run, and in-cluster every caller shares ONE bucket
  // (the proxy's address), so a global budget turned a fleet-scale run
  // into REFUSED RUNS — the consumer fails closed. The derivation is a
  // memoized read: the budget it answers to is its OWN dedicated one
  // (#2629, middleware/derivation-rate-limit.js — mounted on the route,
  // after the authentication, keyed on the verified subject), and the
  // ceiling it sustains is what the ADR's acceptance probe measures (see
  // scripts/acceptance/probe_okf_authz_qps.py — its numbers are ONE
  // pod's, not the deployment's).
  app.use(
    rateLimit({
      windowMs: 15 * 60 * 1000,
      max: 1000,
      skip: isDerivationRequest
    })
  );
  app.use(metricsMiddleware()); // OTel HTTP metrics → OTLP → VictoriaMetrics (MELT)
  app.use((req, res, next) => {
    req.startedAt = Date.now();
    next();
  });

  // Public health endpoints (no auth)
  app.use('/health', healthRoutes);
  app.use('/ready', healthRoutes);
  // OKF API surface (auth applied per-route within the router). The INTERNAL
  // surface is mounted FIRST so /api/okf/internal/* is not swallowed by the
  // authenticated router's requireScope gate (Story 4.8-amend).
  app.use('/api/okf/internal', internalRoutes);
  app.use('/api/okf', okfRoutes);

  app.use(errorHandler);
  return app;
}

if (require.main === module) {
  const app = createApp();
  const PORT = process.env.PORT || 3002;
<<<<<<< HEAD:components/okf-server/index.js
  const { assertSchema } = require('./db/collections');
  // Demand the OKF schema BEFORE accepting requests: the migrate tier is its
  // only creator (#2457 - a runtime ensure needs DDL rights the serving
  // credential does not hold), so a missing collection is a misprovisioned
  // deployment and the boot REFUSES with it named - exit 1, never listen.
  // A process that listens without its schema answers /health OK and then
  // fails request after request; the deploy's restart policy retries the
  // exit, and the log names the gap. An ArangoDB that is momentarily down at
  // boot takes the same path (the shared service's own error is the cause).
  // Bounded retry first: a cluster restart brings ArangoDB up after this pod,
  // and the shared service's own retry only covers request-time reconnects -
  // a hard exit on the first refusal would crash-loop through the database's
  // startup. After the window the refusal is real (a misprovisioned schema
  // does not heal) and the exit names it.
  const demand = (attempt = 1) =>
    assertSchema().catch((err) => {
      // Five attempts (~30 s of backoff) stay inside the 80 s liveness
      // window, so the named exit is reachable instead of a liveness kill.
      if (attempt >= 5) throw err;
      logger.warn('OKF schema not reachable yet, retrying', { attempt, error: err.message });
      return new Promise((resolve) => setTimeout(resolve, 3000 * attempt)).then(() => demand(attempt + 1));
    });
  demand().then(
    (collections) => {
      logger.info('OKF control-plane schema present', { collections });
=======
  const { ensureCollections } = require('./db/collections.js');
  // Ensure the four OKF control-plane collections exist BEFORE accepting requests
  // (settles first; non-fatal — logged on failure so boot doesn't hang). The shared
  // db-connection-service retries transient failures.
  ensureCollections()
    .catch((err) => logger.error('OKF collection ensure failed (non-fatal)', { error: err.message }))
    .finally(() => {
>>>>>>> origin/main:components/okf-server/src/host/main.js
      app.listen(PORT, () => logger.info(`OKF Server listening on port ${PORT}`));
      // Story 2.9.4: the ingestion worker drains Pending OKF files docs
      // (crawlWorker pattern). Opt-out via OKF_INGEST_WORKER_ENABLED=false.
      const ingestWorker = require('./workers/ingestWorker.js');
      ingestWorker.start();
      // (David, 2026-09-04) stale conversions self-heal on EVERY restart —
      // the sweep was lazy (first startConversion) and dead jobs sat in the
<<<<<<< HEAD:components/okf-server/index.js
      // UI lanes until someone started a new conversion. The boot sweep is
      // the one-shot; it arms a ROLLING re-sweep (the lease's consequence:
      // a peer replica can die later, and only a later sweep closes its
      // strand — the conversion path has no poll-side reap).
      require('./services/crawl-conversion-service')
=======
      // UI lanes until someone started a new conversion. Boot-time, one-shot.
      require('../../services/crawl-conversion-service')
>>>>>>> origin/main:components/okf-server/src/host/main.js
        .sweepInterruptedOnce()
        .catch((err) => logger.error('Conversion boot sweep failed (non-fatal)', { error: err.message }));
      // 1-8g-w (2026-10-11): same self-heal for async suite runs — the
      // in-memory run lock dies with the process, so every 'running'
      // placeholder after a restart is an orphan. Mark them failed (the
      // poll-side lazy reap in getRunSuite covers the no-restart crash).
      require('./composition')
        .headSuiteService.sweepInterruptedRuns()
        .catch((err) => logger.error('Head-suite run boot sweep failed (non-fatal)', { error: err.message }));
      // Story 8-6: same orphan self-heal for async RAGAS benchmark runs
      // (ragas_run placeholders share the okf_head_test_runs collection).
      require('./composition')
        .ragasSuiteService.sweepInterruptedRuns()
        .catch((err) => logger.error('RAGAS run boot sweep failed (non-fatal)', { error: err.message }));
      // Story 10.5: same shape for the Studio wizard's resumable curation draft —
      // TTL-reap drafts idle past OKF_STUDIO_DRAFT_TTL_DAYS and any whose repo
      // is gone (incl. repos deleted before the cascade shipped). Boot-only
      // would never reap in a quiet studio, so saveDraft also triggers this
      // through the same throttled entry point.
      require('./composition')
        .studioDraftService.sweepStaleDrafts()
        .catch((err) => logger.error('Studio draft boot sweep failed (non-fatal)', { error: err.message }));
      // Same self-heal for async repo-wide PII concept rescans: the in-memory
      // scan lock dies with the process, so every 'running' placeholder after
      // a restart is an orphan whose poll would otherwise spin forever.
      require('../../services/pii-service')
        .sweepInterruptedScans()
        .catch((err) => logger.error('PII scan boot sweep failed (non-fatal)', { error: err.message }));
      // #1205: the concept-document CEILING is derived from the serving-model
      // window the same endpoint dataprep reads (/v1/models). The discovery
      // probe is network I/O and never runs on a write path, so it is kicked
      // here and refreshed on the cache's TTL; until the first probe
      // settles, the ceiling falls back to its static default. Non-fatal:
      // an endpoint that cannot be reached must not stop the server.
      const windowRefresh = require('./composition').llmWindow.startWindowRefresh();
      // The SUCCESS line is applyWindow's own state-change log
      // (ceiling.window.discovered / .overridden) — logging it again here
      // was one incident, two lines. The boot path keeps only the failure
      // arm: applyWindow's change-guard suppresses a cold-boot failure
      // (state starts at unknown), so this .catch is the one honest record.
      windowRefresh.ready.catch((err) =>
        logger.error('OKF ceiling window probe failed (non-fatal)', { error: err.message })
      );
    },
    (err) => {
      logger.error('OKF schema not provisioned', { error: err.message });
      process.exit(1);
    }
  );
}

module.exports = { createApp };
