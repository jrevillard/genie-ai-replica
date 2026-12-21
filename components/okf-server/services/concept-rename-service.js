'use strict';

// services/concept-rename-service.js — the INTERIM wiring shim (MR 4b of the
// hexagonal carry-over, #2711). Pure wiring: it constructs the hexagonal
// service (src/domain/concept-rename over the arangodb concept-rename-store
// adapter) and forwards member access. ZERO policy and zero AQL live here.
// The repository facet and the audit sink arrive as the sibling shims —
// late-bound by construction, no member-name transcription.

const dbService = require('../shared-lib/db-connection-service');
const { logger } = require('../shared-lib/logger');
const { withSpan } = require('../shared-lib/tracing');
const { slugify } = require('../src/domain/repository/slug');
const { workingGraphName } = require('./graph-lifecycle-service');

const { createConceptRename, deriveConceptId } = require('../src/domain/concept-rename/service');
const STATICS = new Set(['deriveConceptId']);
const deriveStatic = (newName) => deriveConceptId(slugify, newName);

let _svc = null;
function build() {
  if (_svc) return _svc;
  const { createConceptRenameStore } = require('../src/adapters/arangodb/concept-rename-store');
  _svc = createConceptRename({
    store: createConceptRenameStore({ getDb: () => dbService.getConnection('default') }),
    repoFacet: require('./repository-service'),
    audit: require('./audit-service'),
    workingGraphName,
    logger,
    withSpan,
    slugify
  });
  return _svc;
}

module.exports = new Proxy(
  {},
  {
    get(_t, prop) {
      if (prop === 'then') return undefined; // thenable-guard: never await the shim itself
      if (STATICS.has(prop)) return deriveStatic;
      const svc = build();
      const v = svc[prop];
      return typeof v === 'function' ? v.bind(svc) : v;
    },
    ownKeys() {
      // build() already carries the re-bound statics — dedupe or any
      // enumeration throws on duplicate trap entries (HIGH-2, MR4b review).
      return [...new Set([...Reflect.ownKeys(build()), ...STATICS])];
    },
    getOwnPropertyDescriptor(_t, prop) {
      if (STATICS.has(prop)) return { enumerable: true, configurable: true, get: () => deriveStatic };
      return Reflect.getOwnPropertyDescriptor(build(), prop);
    }
  }
);
