'use strict';

// Lazy Proxy shim at the LEGACY path (MR 4studio, #2711) — the 19th slice
// of the hexagonal carry-over. Doctrine (18 prior slices): lazy
// then-guard, write-through MUTABLE STATIC_VALUES, ownKeys dedupe, gOPD
// VALUE descriptors, NO bind in the get trap. The sweep throttle window
// (_lastSweepAt) is process state — it stays HERE, injected into the
// domain as the stampSweep latch; the opportunistic trigger rides the
// onDraftWritten dep.

const STATIC_VALUES = {};
let cached = null;
let _lastSweepAt = 0;

const promote = (name) =>
  function () {
    const { svc } = build();
    return svc[name].apply(svc, arguments);
  };
const storeCall = (name) =>
  function () {
    const { store } = build();
    return store[name].apply(store, arguments);
  };

// Defaults live in code (not in `env`) per the project DRY convention;
// read FRESH per call so a redeploy-free env change takes effect on
// restart without a module-level freeze (the codebase idiom:
// parseInt(env || 'x', 10)).
const DEFAULT_SWEEP_INTERVAL_MS = 3600000; // same value as workers/ingestWorker.js DEFAULT_SWEEP_INTERVAL_MS
function sweepIntervalMs() {
  const n = parseInt(process.env.OKF_STUDIO_DRAFT_SWEEP_INTERVAL_MS || String(DEFAULT_SWEEP_INTERVAL_MS), 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_SWEEP_INTERVAL_MS;
}

/**
 * Opportunistic, THROTTLED sweep trigger for saveDraft. The throttle is
 * checked BEFORE the work and the call is DETACHED — a slow sweep must
 * never delay a step-change write (the topic-link-authoring-service.js:816
 * idiom). Boot-only would mean a long-lived container never sweeps;
 * per-write-only would mean a quiet studio never sweeps. Hence both,
 * sharing this one gate.
 */
function maybeSweepStaleDrafts() {
  const now = Date.now();
  if (now - _lastSweepAt < sweepIntervalMs()) return false;
  // Stamped inside sweepStaleDrafts' finally, but a same-tick burst of
  // writes could still queue two runners before the first lands — claim
  // the window now.
  _lastSweepAt = now;
  const { svc, logger } = build();
  const runner = svc.sweepStaleDrafts();
  runner.catch(() => {}); // the runner never rejects; belt-and-braces
  logger.info('okf.studio_draft.sweep_scheduled', { interval_ms: sweepIntervalMs() });
  return true;
}

function build() {
  if (cached) return cached;
  const dbService = require('../shared-lib/db-connection-service');
  const { logger } = require('../shared-lib/logger');
  const { withSpan } = require('../shared-lib/tracing');
  const { isArangoNotFound } = require('./arango-errors');
  const { createStudioDraftStore } = require('../src/adapters/arangodb/studio-draft-store');
  const domain = require('../src/domain/studio-draft/service');

  const store = createStudioDraftStore({ getDb: () => dbService.getConnection(), logger });
  const svc = domain.createStudioDraftService({
    draftStore: store,
    isArangoNotFound,
    repositoryGetById: (repo_id, opts) => require('./repository-service').getById(repo_id, opts),
    logger,
    withSpan,
    env: process.env,
    stampSweep: () => {
      _lastSweepAt = Date.now();
    },
    onDraftWritten: () => maybeSweepStaleDrafts()
  });
  Object.assign(STATIC_VALUES, {
    // DRAFTS_COLLECTION + SCHEMA_VERSION ride the svc (factory-scoped
    // consts on the return object; the proxy's svc fallthrough serves
    // them — a module-level export would be a second copy of the const).
    ensureCollection: storeCall('ensureCollection'),
    getDraft: promote('getDraft'),
    saveDraft: promote('saveDraft'),
    clearDraft: promote('clearDraft'),
    sweepStaleDrafts: promote('sweepStaleDrafts'),
    maybeSweepStaleDrafts
  });
  cached = { svc, store, logger };
  return cached;
}

const proxy = new Proxy(
  {},
  {
    get(target, prop) {
      if (prop === 'util.inspect.custom' || prop === '__esModule') return undefined;
      build();
      if (prop in STATIC_VALUES) return STATIC_VALUES[prop];
      const { svc } = cached;
      if (prop in svc) return svc[prop];
      return undefined;
    },
    set(target, prop, value) {
      // write-through: jest.spyOn / manual rewrites land in STATIC_VALUES so
      // later reads see them.
      build();
      STATIC_VALUES[prop] = value;
      return true;
    },
    has(target, prop) {
      build();
      if (prop in STATIC_VALUES) return true;
      return prop in cached.svc;
    },
    ownKeys() {
      build();
      return [...new Set([...Reflect.ownKeys(STATIC_VALUES), ...Reflect.ownKeys(cached.svc)])];
    },
    getOwnPropertyDescriptor(target, prop) {
      build();
      if (prop in STATIC_VALUES) {
        return { value: STATIC_VALUES[prop], writable: true, enumerable: true, configurable: true };
      }
      if (cached && prop in cached.svc) {
        return { value: cached.svc[prop], writable: true, enumerable: true, configurable: true };
      }
      return undefined;
    }
  }
);
module.exports = proxy;
