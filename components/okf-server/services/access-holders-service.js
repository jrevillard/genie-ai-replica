'use strict';

// services/access-holders-service.js — the INTERIM wiring shim (MR 3e of
// the hexagonal carry-over, #2711). Pure wiring: it constructs the
// hexagonal service (src/domain/access/holders over the keycloak-access
// directory — the MR3d hexagon facility IS the directory port's adapter)
// and forwards member access. ZERO policy and zero HTTP live here.

const { logger } = require('../shared-lib/logger');

let _svc = null;
function build() {
  if (_svc) return _svc;
  const { createAccessHolders } = require('../src/domain/access/holders');
  const directory = require('./keycloak-access-service');
  _svc = createAccessHolders({
    directory: { usersWithAttribute: directory.usersWithAttribute, roleMembers: directory.roleMembers },
    logger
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
