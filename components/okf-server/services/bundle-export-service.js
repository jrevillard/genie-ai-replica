'use strict';

// services/bundle-export-service.js — the INTERIM wiring shim (MR 4a of the
// hexagonal carry-over, #2711). Pure wiring: it constructs the hexagonal
// service (src/domain/bundle-export over the arangodb bundle-rows adapter)
// and forwards member access. ZERO policy and zero HTTP live here. The
// version-manifest link is wired LATE-BOUND (the version service carries
// load cycles — the historical lazy require preserved).

const AdmZip = require('adm-zip');
const { stringify } = require('../src/adapters/frontmatter/safe-frontmatter');
const dbService = require('../shared-lib/db-connection-service');
const { logger } = require('../shared-lib/logger');
const { withSpan } = require('../shared-lib/tracing');
<<<<<<< HEAD
const config = require('../config');
=======
const config = require('../src/host/config');
>>>>>>> origin/main
const { versionedGraphName } = require('./graph-lifecycle-service');
const { slugFor } = require('../src/domain/repository/slug');

const { ExportError } = require('../src/domain/bundle-export/service');
const STATICS = new Set(['ExportError']);

let _svc = null;
function build() {
  if (_svc) return _svc;
  const { createBundleExport } = require('../src/domain/bundle-export/service');
  const { createBundleRows } = require('../src/adapters/arangodb/bundle-rows');
  const { authedAxios } = require('./service-token');
  _svc = createBundleExport({
    rows: createBundleRows({ getDb: () => dbService.getConnection('default') }),
    authedAxios,
    config,
    logger,
    withSpan,
    zipFactory: () => new AdmZip(),
    stringify,
    versionedGraphName,
    slugFor,
    linkBundle: (...args) => require('./version-service').linkBundleToVersion(...args)
  });
  return _svc;
}

module.exports = new Proxy(
  {},
  {
    get(_t, prop) {
      if (prop === 'then') return undefined; // thenable-guard: never await the shim itself
      if (STATICS.has(prop)) return ExportError;
      const svc = build();
      const v = svc[prop];
      return typeof v === 'function' ? v.bind(svc) : v;
    },
    ownKeys() {
      return [...Reflect.ownKeys(build()), ...STATICS];
    },
    getOwnPropertyDescriptor(_t, prop) {
      if (STATICS.has(prop)) return { enumerable: true, configurable: true, get: () => ExportError };
      return Reflect.getOwnPropertyDescriptor(build(), prop);
    }
  }
);
