'use strict';

// services/service-token.js — the INTERIM wiring shim (MR 3c of the
// hexagonal carry-over, #2711). Pure wiring: it forwards member access to
// the ONE hexagonal client the composition root builds
// (src/domain/service-token over the http token-transport adapter — the
// token cache is process state, so every consumer shares the instance).
// ZERO policy and zero HTTP live here. The resolution is LAZY (first
// member access) through the composition barrel.

let _svc = null;
function build() {
  if (_svc) return _svc;
  // ONE instance per process (review finding, #3072): the composition root
  // owns the service-token client (its token cache is process state — a
  // second instance duplicate-mints Keycloak client-credentials tokens).
  // This shim resolves through the barrel, so the ingest worker and the
  // routes share the same cache.
  _svc = require('../src/host/composition').serviceToken;
  return _svc;
}

module.exports = new Proxy(
  {},
  {
    get(_t, prop) {
      if (prop === 'then') return undefined; // thenable-guard: never await the shim itself
      // NO bind: this-free closures; a bound wrapper loses jest-mock
      // identity (mock/mockRestore are own properties of the mock — the
      // MR4c lesson, review round #3072).
      return build()[prop];
    },
    set(_t, prop, value) {
      // write-through: jest.spyOn and plain rewrites land on the composed
      // instance so its own internals see them.
      build()[prop] = value;
      return true;
    },
    has(_t, prop) {
      return prop in build();
    },
    ownKeys() {
      return Reflect.ownKeys(build());
    },
    getOwnPropertyDescriptor(_t, prop) {
      const desc = Reflect.getOwnPropertyDescriptor(build(), prop);
      if (desc) desc.configurable = true; // jest.spyOn redefines through this trap
      return desc;
    },
    defineProperty(_t, prop, desc) {
      // jest.spyOn installs THROUGH this trap onto the composed instance
      // (the MR4c semantics — the spy must be visible to the real callers).
      return Reflect.defineProperty(build(), prop, desc);
    }
  }
);
