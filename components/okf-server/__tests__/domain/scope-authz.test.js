// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Seam tests for the scope-authority factory (src/domain/access/scope-authz.js).
// The #2124 grammar/derivation semantics are covered through the shim by the
// authz-resolver, scope-wildcard-level and access-control suites; these pin
// the two contracts the FACTORY introduces: the garbage-mode warn-once memo is
// per-instance closure state, and the env is injected LIVE (a constructed
// instance tracks later flips of the injected object — the per-call read the
// shim relies on) — plus the full export surface the shim mirrors.

const { createScopeAuthz } = require('../../src/domain/access/scope-authz');

describe('scope-authz factory', () => {
  it('exposes the full authority surface the callers destructure', () => {
    const authz = createScopeAuthz({ logger: { warn: jest.fn() }, env: {} });
    expect(Object.keys(authz).sort()).toEqual(
      [
        'LEVELS',
        'LEVEL_SATISFIES',
        'baseWithinMode',
        'currentScopeMode',
        'deriveReadAuthz',
        'deriveScopeAuthz',
        'hasAnyScopeEntry',
        'parseOkfScope'
      ].sort()
    );
  });

  it('warns once per DISTINCT garbage mode value, not once ever', () => {
    const logger = { warn: jest.fn() };
    const env = { OKF_SCOPE_MODE: 'bogus' };
    const authz = createScopeAuthz({ logger, env });
    authz.currentScopeMode();
    authz.currentScopeMode();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    env.OKF_SCOPE_MODE = 'other-bogus';
    authz.currentScopeMode();
    expect(logger.warn).toHaveBeenCalledTimes(2);
    env.OKF_SCOPE_MODE = 'bogus'; // a repeated OLD value warns again — the memo holds one value
    authz.currentScopeMode();
    expect(logger.warn).toHaveBeenCalledTimes(3);
    // PER-INSTANCE memo: a second factory with the same garbage value warns
    // again — the memo is closure state, not module-global (the legacy memo
    // was module-global; hoisting it back is the regression this catches).
    const secondLogger = { warn: jest.fn() };
    const second = createScopeAuthz({ logger: secondLogger, env: { OKF_SCOPE_MODE: 'bogus' } });
    second.currentScopeMode();
    expect(secondLogger.warn).toHaveBeenCalledTimes(1);
  });

  it('injects the env LIVE — a constructed instance follows later flips', () => {
    const logger = { warn: jest.fn() };
    const env = { OKF_SCOPE_MODE: 'closed' };
    const authz = createScopeAuthz({ logger, env });
    expect(authz.currentScopeMode()).toBe('closed');
    env.OKF_SCOPE_MODE = 'open';
    expect(authz.currentScopeMode()).toBe('open');
  });
  undefined;
});
