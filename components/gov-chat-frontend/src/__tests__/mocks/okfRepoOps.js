'use strict';

// The REAL module, captured once — jest.requireActual bypasses the mock
// registry, so this stays the true namespace even when the helper is
// required from inside a jest.mock factory.
const actual = jest.requireActual('@/services/okfRepoOps');

/**
 * Shared factory for module-wide `jest.mock('@/services/okfRepoOps', ...)`
 * mocks (#2354). ONE owner for the two rules that used to live as comments
 * copied across the suites:
 *
 * 1. The pure predicates (isBuilding / isRedraining / isLabelsStale /
 *    friendlyLifecycleError / translateLifecycleError) come from the REAL
 *    module — a hand mirror drifts from the real repo shapes and the UI
 *    under test stops reacting to real payloads (the drift class #1523
 *    fixed in editor's mock).
 * 2. `default` LAST: the actual's namespace carries its own `default` key
 *    (the bundle at the bottom of okfRepoOps.js), so spreading `impl` after
 *    `default: impl` would silently put the REAL module back as `.default`.
 *
 * Usage — call INSIDE the jest.mock factory body (the factory resolves the
 * `@/` alias at execution time); overrides must be hoisted `mock*` vars:
 *
 *   const mockLifecycle = jest.fn().mockResolvedValue({ ok: true });
 *   jest.mock('@/services/okfRepoOps', () =>
 *     require('@/__tests__/mocks/okfRepoOps').mockOkfRepoOps({
 *       lifecycle: mockLifecycle
 *     }));
 *
 * Only the I/O exports the mounted stack actually reaches belong in
 * `overrides`. A suite that genuinely pins a mirrored predicate pins it as
 * an explicit override (e.g. `isLabelsStale: mockIsLabelsStale`).
 *
 * @param {object} [overrides] - exports overriding the real ones.
 * @returns {object} the mock namespace: named exports + `.default` = itself.
 */
function mockOkfRepoOps(overrides = {}) {
  if (overrides && overrides.default !== undefined) {
    // `.default` is ALWAYS impl itself (rule 2) — a caller trying to stub
    // the bundle wholesale is a bug this factory refuses loudly instead of
    // silently dropping the key.
    throw new Error('mockOkfRepoOps: override NAMED exports; .default is the namespace itself');
  }
  const impl = { ...actual, ...overrides };
  delete impl.default; // the namespace's own bundle — impl IS the default now
  // default LAST — see rule 2 above: a trailing `...impl` would put the
  // REAL module (the actual's own `default` key) back as `.default`.
  return { __esModule: true, ...impl, default: impl };
}

module.exports = { mockOkfRepoOps };
