'use strict';

// services/version-service.js — the INTERIM wiring shim (MR 4i of the
// hexagonal carry-over, #2711). Pure wiring: it constructs the hexagonal
// service (src/domain/version over the arangodb version-store adapter) and
// forwards member access. ZERO policy and zero AQL live here. The fp:2
// fingerprint hasher (node:crypto), the luxon clock and the metrics counter
// are THIS shim's job (module-scope, once per process); the audit sink, the
// concept-meta manifest refresher and the backing-file settle flip arrive
// as the sibling shims.

const { DateTime } = require('luxon');
const { createHash } = require('node:crypto');
const { logger } = require('../shared-lib/logger');
const { withSpan } = require('../shared-lib/tracing');
const { getMeter } = require('../shared-lib/metrics');
const dbService = require('../shared-lib/db-connection-service');
// ONE identity: the domain module owns VersionError + TRIGGERS; the shim
// re-exports the SAME objects (instanceof across the shim boundary).
const { VersionError, TRIGGERS } = require('../src/domain/version/service');

const STATICS = new Set(['fingerprintOf', 'VersionError', 'TRIGGERS']);

// One resolver for BOTH the get and gOPD traps — a static added to one fork
// but missed in the other would diverge what shim.x returns from what the
// descriptor reports.
const STATIC_VALUES = { VersionError, TRIGGERS };
function resolveStatic(prop) {
  if (prop === 'fingerprintOf') return fingerprintOf;
  return STATIC_VALUES[prop];
}

// The module-scope per-process counter (the legacy shape).
const meter = getMeter();
const opsCounter = meter.createCounter('okf_version_operations_total', {
  description: 'OKF version mint operations'
});
function recordOp(operation, status) {
  try {
    opsCounter.add(1, { operation, status });
  } catch {
    /* meter no-op when observability off */
  }
}

const nowIso = () => DateTime.now().toUTC().toISO();

// The fp:2 format prefix (#1650) — named beside the hasher that applies it
// (the migration is the prefix mismatch itself; see the domain header).
const FINGERPRINT_FORMAT = 'fp:2';

/**
 * Fingerprint a concept set for publish idempotency (#1650, the fp:2 format):
 * one sha256 over the SORTED per-concept lines, each carrying what PUBLISH
 * CERTIFIES — the canonical content_hash (the body) PLUS the state the
 * mint's gates read. Pure — routed without build (the hash format and its
 * full rationale are carried in src/domain/version/service.js).
 */
function fingerprintOf(concepts) {
  const sig = (issues) =>
    (Array.isArray(issues) ? issues : [])
      .filter((i) => i && i.code)
      .map((i) => `${i.code}:${i.severity || 'warning'}`)
      .sort()
      .join(',');
  const summarySig = (summary) => {
    if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return '';
    return Object.keys(summary)
      .sort()
      .map((k) => `${k}:${summary[k]}`)
      .join(',');
  };
  const parts = (concepts || [])
    .map(
      (c) =>
        `${c.concept_id}:${c.content_hash || ''}:${c.pii_state || 'unknown'}:${sig(c.conformance_issues)}:${summarySig(c.pii_hits_summary)}`
    )
    .sort();
  return `${FINGERPRINT_FORMAT}:${createHash('sha256').update(parts.join('\n')).digest('hex')}`;
}

let _svc = null;
function build() {
  if (_svc) return _svc;
  const { createVersionStore } = require('../src/adapters/arangodb/version-store');
  const { createVersionService } = require('../src/domain/version/service');
  _svc = createVersionService({
    store: createVersionStore({ getDb: () => dbService.getConnection('default') }),
    logger,
    withSpan,
    audit: require('../src/host/composition').auditService,
    conceptMeta: require('../src/host/composition').conceptMetaService,
    backingFiles: require('../src/host/composition').backingFileService,
    recordOp,
    nowIso,
    fingerprintOf
  });
  return _svc;
}

module.exports = new Proxy(
  {},
  {
    get(_t, prop) {
      if (prop === 'then') return undefined; // thenable-guard: never await the shim itself
      if (STATICS.has(prop)) return resolveStatic(prop);
      return build()[prop]; // NO bind: this-free closures; a bound wrapper loses jest-mock identity (MR4c)
    },
    set(_t, prop, value) {
      // write through: jest.spyOn and bare automocks must install on the
      // BUILT service so consumers see the mock (the MR4c lesson).
      build()[prop] = value;
      return true;
    },
    defineProperty(_t, prop, desc) {
      Object.defineProperty(build(), prop, desc);
      return true;
    },
    deleteProperty(_t, prop) {
      delete build()[prop];
      return true;
    },
    ownKeys() {
      // build() already carries the re-bound statics — dedupe (MR4b HIGH-2).
      return [...new Set([...Reflect.ownKeys(build()), ...STATICS])];
    },
    getOwnPropertyDescriptor(_t, prop) {
      if (STATICS.has(prop)) {
        const v = resolveStatic(prop);
        return { enumerable: true, configurable: true, get: () => v };
      }
      return Reflect.getOwnPropertyDescriptor(build(), prop);
    }
  }
);
