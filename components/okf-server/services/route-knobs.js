'use strict';

// Lazy Proxy shim at the LEGACY path (leaf wave L12, #2711) — the route
// knobs' DOMAIN factory lives in src/domain/route-knobs.js; the full
// design commentary follows, verbatim from the pre-move module.
//
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// route-knobs — the ONE loader for the routing knobs the Lab and the
// retriever share (#2061 phase 1b).
//
// These knobs used to be captured at MODULE LOAD in three places:
//   - services/head-test-service.js (ROUTE_* constants)
//   - services/head-suite-service.js (the GATE_* aliases — a second copy of
//     three of them)
//   - genie-ai-overlay/retriever/config.py (the PRODUCTION authority)
//
// A retune plus a single-service restart therefore left the Lab and
// production on different thresholds — both green, neither honest — and the
// effective values never reached the run record, so a stored run could not
// say which thresholds produced it.
//
// This module reads the environment PER RUN. A retune takes effect on the
// next run without a restart, and the resolved values are what the run
// record carries.
//
// THE PYTHON SIDE IS THE AUTHORITY. The defaults below mirror
// genie-ai-overlay/retriever/config.py:171-223 exactly; the parity is
// enforced by the config-validator suite (tests/config-validator), which
// fails loud when the two drift apart. Change one, change both.
//
// EVERY route knob the retriever defines is modelled here, not only the
// numeric thresholds: ROUTE_ENABLED, ROUTE_HEADS_SUPERSEDE and
// ROUTE_HEAD_WEIGHT change the routing OUTCOME, so a Lab that ignored
// them would report a gated verdict for a deployment that does not gate.
// routeParity() says when the Lab's verdict does not stand for production.
//
// Doctrine (24 prior slices): lazy then-guard, write-through MUTABLE
// STATIC_VALUES (the three parity tables + the pure parse helpers, read
// from the domain module — one source of truth), ownKeys dedupe, gOPD
// VALUE descriptors, NO bind in the get trap — and ONE composed instance
// per process (the warn-once registry lives in that instance's
// closure). The deps inject at first touch: the logger (shared-lib) and
// process.env PASSED LIVE (the legacy module read the same live object
// per call).

const domain = require('../src/domain/route-knobs');
const STATIC_VALUES = {
  ROUTE_KNOB_DEFAULTS: domain.ROUTE_KNOB_DEFAULTS,
  ROUTE_KNOB_ENV: domain.ROUTE_KNOB_ENV,
  ROUTE_KNOB_TYPES: domain.ROUTE_KNOB_TYPES,
  floatEnv: domain.floatEnv,
  intEnv: domain.intEnv
};
let cached = null;
const promote = (name) =>
  function () {
    const { svc } = build();
    return svc[name].apply(svc, arguments);
  };

function build() {
  if (cached) return cached;
  const { logger } = require('../shared-lib/logger');
  const { createRouteKnobs } = require('../src/domain/route-knobs');
  const svc = createRouteKnobs({ logger, env: process.env });
  Object.assign(STATIC_VALUES, {
    routeKnobs: promote('routeKnobs'),
    routeParity: promote('routeParity')
  });
  cached = { svc };
  return cached;
}

const proxy = new Proxy(
  {},
  {
    get(target, prop) {
      if (prop === 'util.inspect.custom' || prop === '__esModule') return undefined;
      build();
      if (prop in STATIC_VALUES) return STATIC_VALUES[prop];
      const { svc } = cached;
      if (prop in svc) return svc[prop];
      return undefined;
    },
    set(target, prop, value) {
      // write-through: jest.spyOn / manual rewrites land in STATIC_VALUES so
      // later reads see them.
      build();
      STATIC_VALUES[prop] = value;
      return true;
    },
    has(target, prop) {
      build();
      if (prop in STATIC_VALUES) return true;
      return prop in cached.svc;
    },
    ownKeys() {
      build();
      return [...new Set([...Reflect.ownKeys(STATIC_VALUES), ...Reflect.ownKeys(cached.svc)])];
    },
    getOwnPropertyDescriptor(target, prop) {
      build();
      if (prop in STATIC_VALUES) {
        return { value: STATIC_VALUES[prop], writable: true, enumerable: true, configurable: true };
      }
      if (cached && prop in cached.svc) {
        return { value: cached.svc[prop], writable: true, enumerable: true, configurable: true };
      }
      return undefined;
    }
  }
);
module.exports = proxy;
