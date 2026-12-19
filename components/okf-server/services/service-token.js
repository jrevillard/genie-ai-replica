'use strict';

// services/service-token.js — the INTERIM wiring shim (MR 3c of the
// hexagonal carry-over, #2711). Pure wiring: it constructs the hexagonal
// client (src/domain/service-token over the http token-transport adapter)
// and forwards member access. ZERO policy and zero HTTP live here — the
// implementation is ONE (under src/). The construction is LAZY (first
// member access), and the factory's effects are wired here: the LIVE
// process.env, the call-time config resolver, axios (injected so neither
// the domain nor the adapter imports a package), the https agent factory,
// the shared-lib client-credentials minter factory and the shared-lib
// logger.
//
// The DEEP shared-lib spelling (Docker-resolved; the barrel would drag
// shared/lib's whole world — validator, geoip-lite — which okf-server does
// not ship). See components/CLAUDE.md § deep imports.

const axios = require('axios');
const https = require('https');

let _svc = null;
function build() {
  if (_svc) return _svc;
  const { createServiceTokenClient } = require('../src/domain/service-token/client');
  const { createTokenTransport } = require('../src/adapters/http/token-transport');
  const { createClientCredentialsMinter } = require('../shared-lib/client-credentials');
  const { logger } = require('../shared-lib/logger');
  _svc = createServiceTokenClient({
    env: process.env,
<<<<<<< HEAD
    config: () => require('../config'),
=======
    config: () => require('../src/host/config'),
>>>>>>> origin/main
    logger,
    createMinter: createClientCredentialsMinter,
    transport: createTokenTransport({
      axiosImpl: axios,
      env: process.env,
      httpsAgentFactory: (opts) => new https.Agent(opts)
    })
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
