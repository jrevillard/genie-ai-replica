'use strict';

// services/doc-repo-client.js — the INTERIM wiring shim (MR 4a of the
// hexagonal carry-over, #2711). Pure wiring: it constructs the hexagonal
// client (src/adapters/doc-repo/client) with the service-token hexagon's
// authedAxios (MR3c) and forwards member access. ZERO policy and zero HTTP
// live here.
<<<<<<< HEAD

const config = require('../config');

=======

const config = require('../src/host/config');

>>>>>>> origin/main
let _svc = null;
function build() {
  if (_svc) return _svc;
  const { createDocRepoClient } = require('../src/adapters/doc-repo/client');
  const { authedAxios } = require('./service-token');
  _svc = createDocRepoClient({ authedAxios, config });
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
