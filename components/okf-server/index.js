// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// OKF Server — GENIE.AI Open Knowledge Format governed serving layer (skeleton).
// Shared observability modules (tracing/metrics) MUST be required first for OTel auto-instrumentation.
require('./shared-lib/tracing');
require('./shared-lib/metrics');
require('dotenv').config();

const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const { parsePositiveInt } = require('./shared-lib/validation-utils');
const { logger } = require('./shared-lib/logger'); // shared logger — imported directly, not the full index
const metricsMiddleware = require('./shared-lib/metrics-middleware'); // shared OTel HTTP metrics → OTLP (MELT)
const healthRoutes = require('./routes/health-routes');
const okfRoutes = require('./routes/okf-routes');
const internalRoutes = require('./routes/internal-routes');
const errorHandler = require('./middleware/error-handler');

/** The authorization derivation — the path the surface limit exempts. */
const DERIVATION_PATH = '/api/okf/authz/graphs';

/**
 * The derivation's OWN budget default (#2629): requests per 15 minutes.
 * Deliberately ~20x the fleet-scale derivation spend that exhausted the
 * shared surface budget (#2486) and an order of magnitude below what a
 * valid-token caller can drive (the derivation is a JWT verification plus
 * a memoized read — hundreds of QPS on one pod). The MEASURED ceiling is
 * the ADR agentic-018 T13 venue run's to take
 * (scripts/acceptance/probe_okf_authz_qps.py); this default only has to
 * bound abuse without ever shaping a legitimate fleet-scale run.
 */
const DERIVATION_BUDGET_DEFAULT = 20000;

/**
 * Is this request the authorization derivation?
 *
 * The exemption is narrow on purpose. The JSON body reader is mounted
 * BEFORE the authentication, so a body on an unbounded path costs a full
 * read and parse before the 401 — an unbounded path that accepts a body is
 * a free denial of service. The derivation is a bodyless GET, so the
 * exemption covers exactly that: never a request that carries a body, and
 * never another method.
 */
function isDerivationRequest(req) {
  if (req.method !== 'GET') return false;
  if (req.path !== DERIVATION_PATH && req.path !== `${DERIVATION_PATH}/`) return false;
  if (req.headers['transfer-encoding']) return false;
  const length = Number(req.headers['content-length'] || 0);
  return !(length > 0);
}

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
  // #2629 — the DERIVATION's own budget. The surface limit below exempts
  // the authorization derivation (GET /api/okf/authz/graphs), and that
  // exemption left it with NO ceiling in this repository: every call pays
  // a JWT verification plus the resolver's work, so a caller holding a
  // valid token could drive the pod's CPU without a limit. This budget
  // counts ONLY the derivation's own shape (the exact requests the surface
  // limit skips — the two stores are disjoint by construction), so a
  // fleet-scale derivation spend is never starved by the write surfaces'
  // traffic, and the reverse. It is sized by OKF_AUTHZ_RATE_LIMIT_MAX;
  // the explicit `0` disables it (the measured T13 ceiling is the venue
  // run's to take — express-rate-limit 7 refuses a 0 limit, so "off" is
  // this skip branch, never a passed 0).
  const rawDerivationMax = (process.env.OKF_AUTHZ_RATE_LIMIT_MAX ?? '').trim();
  const derivationUnlimited = rawDerivationMax === '0';
  app.use(
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: parsePositiveInt(rawDerivationMax || undefined, DERIVATION_BUDGET_DEFAULT, { min: 1 }),
      skip: (req) => derivationUnlimited || !isDerivationRequest(req)
    })
  );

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
  // memoized read: the budget it answers to is the dedicated one above
  // (#2629), and the ceiling it sustains is what the ADR's acceptance
  // probe measures (see scripts/acceptance/probe_okf_authz_qps.py — its
  // numbers are ONE pod's, not the deployment's).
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
      app.listen(PORT, () => logger.info(`OKF Server listening on port ${PORT}`));
      // Story 2.9.4: the ingestion worker drains Pending OKF files docs
      // (crawlWorker pattern). Opt-out via OKF_INGEST_WORKER_ENABLED=false.
      const ingestWorker = require('./workers/ingestWorker');
      ingestWorker.start();
      // (David, 2026-09-04) stale conversions self-heal on EVERY restart —
      // the sweep was lazy (first startConversion) and dead jobs sat in the
      // UI lanes until someone started a new conversion. The boot sweep is
      // the one-shot; it arms a ROLLING re-sweep (the lease's consequence:
      // a peer replica can die later, and only a later sweep closes its
      // strand — the conversion path has no poll-side reap).
      require('./services/crawl-conversion-service')
        .sweepInterruptedOnce()
        .catch((err) => logger.error('Conversion boot sweep failed (non-fatal)', { error: err.message }));
      // 1-8g-w (2026-10-11): same self-heal for async suite runs — the
      // in-memory run lock dies with the process, so every 'running'
      // placeholder after a restart is an orphan. Mark them failed (the
      // poll-side lazy reap in getRunSuite covers the no-restart crash).
      require('./services/head-suite-service')
        .sweepInterruptedRuns()
        .catch((err) => logger.error('Head-suite run boot sweep failed (non-fatal)', { error: err.message }));
      // Story 8-6: same orphan self-heal for async RAGAS benchmark runs
      // (ragas_run placeholders share the okf_head_test_runs collection).
      require('./services/ragas-suite-service')
        .sweepInterruptedRuns()
        .catch((err) => logger.error('RAGAS run boot sweep failed (non-fatal)', { error: err.message }));
      // Story 10.5: same shape for the Studio wizard's resumable curation draft —
      // TTL-reap drafts idle past OKF_STUDIO_DRAFT_TTL_DAYS and any whose repo
      // is gone (incl. repos deleted before the cascade shipped). Boot-only
      // would never reap in a quiet studio, so saveDraft also triggers this
      // through the same throttled entry point.
      require('./services/studio-draft-service')
        .sweepStaleDrafts()
        .catch((err) => logger.error('Studio draft boot sweep failed (non-fatal)', { error: err.message }));
      // Same self-heal for async repo-wide PII concept rescans: the in-memory
      // scan lock dies with the process, so every 'running' placeholder after
      // a restart is an orphan whose poll would otherwise spin forever.
      require('./services/pii-service')
        .sweepInterruptedScans()
        .catch((err) => logger.error('PII scan boot sweep failed (non-fatal)', { error: err.message }));
      // #1205: the concept-document CEILING is derived from the serving-model
      // window the same endpoint dataprep reads (/v1/models). The discovery
      // probe is network I/O and never runs on a write path, so it is kicked
      // here and refreshed on the cache's TTL; until the first probe
      // settles, the ceiling falls back to its static default. Non-fatal:
      // an endpoint that cannot be reached must not stop the server.
      const windowRefresh = require('./services/llm-window').startWindowRefresh();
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
