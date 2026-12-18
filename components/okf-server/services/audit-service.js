'use strict';

// services/audit-service.js — the INTERIM wiring shim (MR 3b of the
// hexagonal carry-over, #2711). Pure wiring: it constructs the hexagonal
// service (src/domain/audit over the arangodb audit-store adapter) and
// forwards member access. ZERO business logic and zero AQL live here — the
// implementation is ONE (under src/). The construction is LAZY (first
// member access), and the factory's effects are wired here: the shared-lib
// logger + tracing, the clock (plain Date — toISOString() is byte-identical
// to the legacy luxon DateTime.now().toUTC().toISO(), both emit the Z
// spelling) and the active OTel span context for trace_id.

const { trace, context } = require('@opentelemetry/api');

let _svc = null;
function build() {
  if (_svc) return _svc;
  const { createAuditService } = require('../src/domain/audit/service');
  const { createAuditStore } = require('../src/adapters/arangodb/audit-store');
  const dbService = require('../shared-lib/db-connection-service');
  const { logger } = require('../shared-lib/logger');
  const { withSpan } = require('../shared-lib/tracing');
  _svc = createAuditService({
    store: createAuditStore({ getDb: () => dbService.getConnection('default') }),
    logger,
    withSpan,
    clock: () => new Date(),
    readTraceId: () => {
      const activeSpan = trace.getSpan(context.active());
      return activeSpan ? activeSpan.spanContext().traceId : null;
    }
  });
  return _svc;
}

module.exports = new Proxy(
  {},
  {
    get(_t, prop) {
      if (prop === 'then') return undefined; // thenable-guard: never await the shim itself
      const svc = build();
      const v = svc[prop];
      return typeof v === 'function' ? v.bind(svc) : v;
    },
    ownKeys() {
      return Reflect.ownKeys(build());
    },
    getOwnPropertyDescriptor(_t, prop) {
      return Reflect.getOwnPropertyDescriptor(build(), prop);
    }
  }
);
