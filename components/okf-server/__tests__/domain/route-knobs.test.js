'use strict';

// Seam suite for the DOMAIN route-knobs factory (leaf wave L12, #2711).
// Requires the real factory directly and injects fakes — no shim, no
// process.env. The parity table is pinned by the config-validator suite;
// this suite pins what is NEW here: the injection surface, the warn-once
// closure state, and the degrade-to-default contract.

const {
  createRouteKnobs,
  ROUTE_KNOB_DEFAULTS,
  ROUTE_KNOB_ENV,
  ROUTE_KNOB_TYPES,
  intEnv,
  floatEnv
} = require('../../src/domain/route-knobs');

function make(env) {
  const calls = { warns: [] };
  const logger = { warn: (...a) => calls.warns.push(a), info: () => {} };
  const svc = createRouteKnobs({ logger, env: env || {} });
  return { svc, calls };
}

describe('route-knobs domain factory (L12)', () => {
  test('pins the parity tables the config-validator compares against', () => {
    expect(ROUTE_KNOB_DEFAULTS.ROUTE_ENABLED).toBe(true);
    expect(ROUTE_KNOB_DEFAULTS.ROUTE_TOP_K).toBe(40);
    expect(ROUTE_KNOB_DEFAULTS.ROUTE_HEAD_WEIGHT).toBe(1.0);
    expect(ROUTE_KNOB_DEFAULTS.ROUTE_HEADS_SUPERSEDE).toBe(true);
    expect(ROUTE_KNOB_TYPES.ROUTE_TOP_K).toBe('int');
    expect(ROUTE_KNOB_TYPES.ROUTE_HEAD_WEIGHT).toBe('float');
    expect(ROUTE_KNOB_TYPES.ROUTE_ENABLED).toBe('boolean');
    expect(ROUTE_KNOB_ENV.ROUTE_TOP_K).toBe('RETRIEVER_ROUTE_TOP_K');
  });

  test('the exported parse helpers degrade to the default on garbage', () => {
    expect(intEnv('12', 5)).toBe(12);
    expect(intEnv('not-a-number', 5)).toBe(5);
    expect(intEnv('', 5)).toBe(5);
    expect(intEnv(undefined, 5)).toBe(5);
    expect(floatEnv('2.5', 1)).toBe(2.5);
    expect(floatEnv('x', 1)).toBe(1);
    expect(floatEnv('  ', 1)).toBe(1);
  });

  test('routeKnobs reads the injected env and warns ONCE per garbled knob', () => {
    const env = {
      RETRIEVER_ROUTE_TOP_K: 'garbage',
      RETRIEVER_ROUTE_ENABLED: 'maybe',
      RETRIEVER_ROUTE_HEAD_WEIGHT: '2.5'
    };
    const { svc, calls } = make(env);
    const knobs = svc.routeKnobs();
    expect(knobs.ROUTE_TOP_K).toBe(40); // garbled int → default
    expect(knobs.ROUTE_ENABLED).toBe(true); // garbled bool → default
    expect(knobs.ROUTE_HEAD_WEIGHT).toBe(2.5); // valid float read
    expect(calls.warns).toHaveLength(2);
    for (const w of calls.warns) expect(w[0]).toBe('route_knob.unparseable');

    // Second resolution in the SAME factory instance: still exactly two
    // warns — the warn-once state lives in the closure, one per process.
    svc.routeKnobs();
    expect(calls.warns).toHaveLength(2);
  });

  test('routeParity states the outcome-changing knobs as codes', () => {
    const { svc } = make();
    expect(svc.routeParity(svc.routeKnobs())).toEqual({
      production_equivalent: true,
      reasons: []
    });
    expect(svc.routeParity({ ...ROUTE_KNOB_DEFAULTS, ROUTE_ENABLED: false }).reasons).toEqual(['routing_disabled']);
    expect(svc.routeParity({ ...ROUTE_KNOB_DEFAULTS, ROUTE_HEADS_SUPERSEDE: false }).reasons).toEqual([
      'heads_not_supersede'
    ]);
    expect(svc.routeParity({ ...ROUTE_KNOB_DEFAULTS, ROUTE_HEAD_WEIGHT: 1.5 }).reasons).toEqual(['head_weight']);
  });
});
