'use strict';

// services/keycloak-access-service.js — the INTERIM wiring shim (MR 3d of
// the hexagonal carry-over, #2711). Pure wiring: it constructs the
// hexagonal facility (src/domain/keycloak-access over the http
// keycloak-admin adapter) and forwards member access. ZERO policy and zero
// HTTP live here — the implementation is ONE (under src/). The
// REQUIRE-TIME const capture is preserved: the four env consts are read at
// module load exactly like the legacy module read them (one suite stages
// env only around the require). fetch is wired LATE-BOUND (the suite's
// global fetch mocks keep working after the shim loads).

// The DEEP shared-lib spelling (Docker-resolved; the barrel would drag
// shared/lib's whole world — validator, geoip-lite — which okf-server does
// not ship). See components/CLAUDE.md § deep imports.
const { createClientCredentialsMinter } = require('../shared-lib/client-credentials');
const { logger } = require('../shared-lib/logger');

// The require-time capture contract — the legacy module's load-time consts.
const KEYCLOAK_URL = process.env.KEYCLOAK_URL;
const KEYCLOAK_REALM = process.env.KEYCLOAK_REALM;
const CLIENT_ID = process.env.KC_OKF_ACCESS_CLIENT_ID || 'genie-proxy-client';
const CLIENT_SECRET = process.env.KC_OKF_ACCESS_CLIENT_SECRET || '';

let _svc = null;
function build() {
  if (_svc) return _svc;
  const { createKeycloakAccess } = require('../src/domain/keycloak-access/service');
  const { createKeycloakAdmin } = require('../src/adapters/http/keycloak-admin');
  const consts = {
    keycloakUrl: KEYCLOAK_URL,
    keycloakRealm: KEYCLOAK_REALM,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET
  };
  _svc = createKeycloakAccess({
    admin: createKeycloakAdmin({
      fetchImpl: (...args) => fetch(...args),
      createMinter: createClientCredentialsMinter,
      logger,
      consts
    }),
    logger,
    consts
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
