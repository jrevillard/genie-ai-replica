'use strict';

// services/crawl-conversion-service.js — the INTERIM wiring shim (MR 4j of
// the hexagonal carry-over, #2711). ZERO policy lives here: the conversion
// pipeline, the lease/renewal chain (#2482, #2633) and the terminal-state
// vocabulary are the domain (src/domain/crawl-conversion), and the
// conversion runtime (the in-process registry, the FIFO semaphore, the
// once-per-process sweep latch) is the composition's ONE instance.
//
// ONE INSTANCE PER PROCESS (review finding, #3072): this shim resolves
// through the composition barrel instead of building a second runtime, so
// the zip-run registry, the conversion semaphore and the sweep latch are
// shared between the API path and every shim-side consumer (the lifecycle
// shim's lazy crawlConversion thunk included). The Proxy is transparent
// over that instance; jest.spyOn installs through the write-through
// set/defineProperty traps onto the LIVE composed object (the MR4c
// semantics — a bound wrapper would lose the mock identity).

let _svc = null;
/** The composed conversion service (ONE per process). */
function svc() {
  if (!_svc) _svc = require('../src/host/composition').crawlConversionService;
  return _svc;
}

module.exports = new Proxy(
  {},
  {
    get(_t, prop) {
      if (prop === 'then') return undefined; // thenable-guard: never await the shim itself
      // NO bind: this-free closures; a bound wrapper loses jest-mock
      // identity (mock/mockRestore are own properties of the mock — a
      // bound copy strips them, the MR4c lesson).
      return svc()[prop];
    },
    set(_t, prop, value) {
      // write-through: jest.spyOn and manual rewrites land on the composed
      // instance so later reads (and its own internals) see them.
      svc()[prop] = value;
      return true;
    },
    has(_t, prop) {
      return prop in svc();
    },
    ownKeys() {
      return Reflect.ownKeys(svc());
    },
    getOwnPropertyDescriptor(_t, prop) {
      const desc = Reflect.getOwnPropertyDescriptor(svc(), prop);
      if (desc) desc.configurable = true; // jest.spyOn redefines through this trap
      return desc;
    },
    defineProperty(_t, prop, desc) {
      // jest.spyOn installs THROUGH this trap onto the composed instance —
      // without it the spy lands on the proxy target and neither the mock
      // nor its restore is visible to the real callers (the MR4c lesson).
      return Reflect.defineProperty(svc(), prop, desc);
    }
  }
);
