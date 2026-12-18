// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Leaf wave L10 (#2711): the pairing ladder lives in the DOMAIN factory
// src/domain/ragas/evaluation-pairing.js (createEvaluationPairing({logger})).
// This is the lazy Proxy shim at the LEGACY path (24th-slice doctrine):
// one composed instance per process, the shared-lib logger injected at
// first touch. The design commentary follows, verbatim.
//
// #2061 phase 3 (E-7) — the PAIRING between a suite and a run.
//
// A suite is minted for a context; a run measures over a carrier. Between
// the two there is exactly one honest question: are these two measurements
// about the same thing?
//
// The answer is a set of tiers, and each tier is a DIFFERENT promise:
//
//   ok          — the suite's context and the run's context are the same,
//                 the pool held, and the carrier did not grow. Comparable.
//   unbound     — the suite was minted before contexts existed. It runs,
//                 but its result is DIAGNOSTIC: it says what it measured,
//                 and it does not pretend to be comparable to a bound run.
//   experiment  — a cross-context run, lifted by a recorded superadmin
//                 decision. It runs, it is recorded, and it is NOT
//                 comparable.
//   blocked     — the pairing cannot be measured AT ALL, and there are
//                 exactly two reasons for that (the party panel, 2026-11-23):
//                   · the repository UNDER TEST is not in the run's carrier
//                     — the subject of the measurement is absent;
//                   · more than half the suite's POOL is gone from the
//                     carrier — the run is a DIFFERENT experiment, not the
//                     same one with holes (the floor: MIN_POOL_COVERAGE).
//
// Inside 'ok' there are two more tiers, which never block on their own:
//
//   skip-with-reason — a ROW's dependency (the rival it cites, the source
//                 repository it was minted from) is not in the run's
//                 carrier. The row cannot be scored, so it is skipped,
//                 counted in the coverage, and carries the reason. It is
//                 never silently dropped: a suite that quietly loses its
//                 hardest negatives is a suite that reports a better pass
//                 rate than it earned.
//
//                 Running such a row would be the worst of both worlds: a
//                 confusable whose rival is ABSENT passes by the rival's
//                 absence, and a benchmark question whose own repository is
//                 absent fails because its passages are not in the served
//                 set. Neither number is about the system.
//
//   flag-only   — the carrier GREW (it holds repositories the suite never
//                 saw) OR SHRANK (the suite's pool no longer holds): the run
//                 measured a different world than the one the suite was
//                 minted for. Grow and shrink are the SAME failure of
//                 comparability, seen from opposite directions — neither
//                 blocks, and both force `comparable: false`.
//
// The comparison KEYS are the two hashes, never the context version: the
// serving set refreshes on the 30s TTL, and a re-built head moves the
// measurement without moving the graph.

'use strict';

const STATIC_VALUES = {
  MIN_POOL_COVERAGE: require('../src/domain/ragas/evaluation-pairing').MIN_POOL_COVERAGE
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
  const { createEvaluationPairing } = require('../src/domain/ragas/evaluation-pairing');
  const svc = createEvaluationPairing({ logger });
  Object.assign(STATIC_VALUES, {
    pair: promote('pair'),
    rowDependencies: promote('rowDependencies')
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
