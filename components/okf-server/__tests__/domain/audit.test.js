// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Seam tests for the audit domain factory (src/domain/audit/service.js).
// The storage behaviour (AQL, projections, the clamp ceilings) is covered
// through the shim by __tests__/audit-service.test.js; these pin the
// factory contracts nothing else covers: the BEST-EFFORT write (a store
// failure never fails the caller — David 2026-08-31: audit is non-fatal)
// and the trace_id/clock wiring into the appended row — plus the two clamp
// cells the through-shim suite does not carry (the numeric-float floor and
// the string '99999' cap).

const { createAuditService } = require('../../src/domain/audit/service');

function makeDeps(overrides = {}) {
  const deps = {
    store: {
      append: jest.fn(async (row) => row),
      listByRepo: jest.fn(async () => []),
      listByAction: jest.fn(async () => [])
    },
    logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
    withSpan: jest.fn(async (name, fn) => fn({ setAttribute: jest.fn() })),
    clock: () => new Date('2026-12-14T12:00:00.000Z'),
    readTraceId: () => 'trace-abc'
  };
  return { ...deps, ...overrides };
}

describe('audit domain factory', () => {
  describe('writeAudit — the best-effort contract', () => {
    test('appends the row with ts from the clock and trace_id from the active span', async () => {
      const deps = makeDeps();
      const svc = createAuditService(deps);
      const out = await svc.writeAudit({
        actor: 'steward-1',
        actor_name: 'Steward',
        action: 'repo.publish',
        repo_id: 'r-1',
        version: 2,
        description: 'Published version 2',
        details: { ok: true },
        source_ip: '127.0.0.1'
      });
      expect(out).toEqual({ action: 'repo.publish', repo_id: 'r-1', ts: '2026-12-14T12:00:00.000Z' });
      expect(deps.store.append).toHaveBeenCalledWith(
        expect.objectContaining({
          actor: 'steward-1',
          actor_name: 'Steward',
          action: 'repo.publish',
          repo_id: 'r-1',
          version: 2,
          description: 'Published version 2',
          details: { ok: true },
          ts: '2026-12-14T12:00:00.000Z',
          source_ip: '127.0.0.1',
          trace_id: 'trace-abc'
        })
      );
      expect(deps.logger.info).toHaveBeenCalledWith(
        'OKF audit row written',
        expect.objectContaining({ action: 'repo.publish', repo_id: 'r-1', actor: 'steward-1' })
      );
    });

    test('a store failure resolves NULL and logs — never throws, never fails the caller', async () => {
      const deps = makeDeps({
        store: {
          append: jest.fn(async () => {
            throw new Error('disk on fire');
          }),
          listByRepo: jest.fn(),
          listByAction: jest.fn()
        }
      });
      const svc = createAuditService(deps);
      const out = await svc.writeAudit({ actor: 'a', action: 'repo.publish', repo_id: 'r-1' });
      expect(out).toBeNull();
      expect(deps.logger.error).toHaveBeenCalledWith(
        'OKF audit write failed (non-fatal)',
        expect.objectContaining({ action: 'repo.publish', repo_id: 'r-1', error: 'disk on fire' })
      );
    });

    test('the span carries okf.action and okf.repo_id', async () => {
      const span = { setAttribute: jest.fn() };
      const deps = makeDeps({ withSpan: jest.fn(async (name, fn) => fn(span)) });
      const svc = createAuditService(deps);
      await svc.writeAudit({ actor: 'a', action: 'concept.patch', repo_id: 'r-9' });
      expect(span.setAttribute).toHaveBeenCalledWith('okf.action', 'concept.patch');
      expect(span.setAttribute).toHaveBeenCalledWith('okf.repo_id', 'r-9');
    });

    test('the nullables default (actor_name/concept_id/version/description/details/source_ip null)', async () => {
      const deps = makeDeps();
      const svc = createAuditService(deps);
      await svc.writeAudit({ actor: 'a', action: 'x', repo_id: 'r' });
      expect(deps.store.append).toHaveBeenCalledWith(
        expect.objectContaining({
          actor_name: null,
          concept_id: null,
          version: null,
          description: null,
          details: null,
          source_ip: null
        })
      );
    });
  });

  describe('readers', () => {
    // the clamp ceilings themselves are owned by the through-shim suite
    // (audit-service.test.js); these two cells are the ones it does not
    // carry — the numeric-float floor and the string cap.
    test('listAuditLogsByAction floors a NUMERIC float limit (2.5 → 2)', async () => {
      const deps = makeDeps();
      const svc = createAuditService(deps);
      await svc.listAuditLogsByAction('system.x', { limit: 2.5 });
      expect(deps.store.listByAction).toHaveBeenCalledWith({ action: 'system.x', limit: 2 });
    });

    test('listRepoLogs caps a STRING limit (99999 → 500)', async () => {
      const deps = makeDeps();
      const svc = createAuditService(deps);
      await svc.listRepoLogs('r-1', { limit: '99999' });
      expect(deps.store.listByRepo).toHaveBeenCalledWith({ repoId: 'r-1', limit: 500 });
    });

    test('listRepoLogs spans okf.repo_id; listAuditLogsByAction spans okf.audit.action', async () => {
      const span = { setAttribute: jest.fn() };
      const deps = makeDeps({ withSpan: jest.fn(async (name, fn) => fn(span)) });
      const svc = createAuditService(deps);
      await svc.listRepoLogs('r-1', {});
      expect(span.setAttribute).toHaveBeenCalledWith('okf.repo_id', 'r-1');
      await svc.listAuditLogsByAction('act', {});
      expect(span.setAttribute).toHaveBeenCalledWith('okf.audit.action', 'act');
    });
  });
});
