'use strict';

// The conformance domain seam tests (MR 4conf, #2711). Factory-introduced
// contracts: the 2-op port assertion, the injected vocabulary/today/clock
// boundaries, the pure validation rules (severity via HARD_ERROR_CODES),
// the safe-issues default on persist, and the adapter's awaited-cursor +
// empty-repo fallback shapes. The behavioural suite drives the shim.

const { createConformanceService } = require('../../src/domain/conformance/service');
const domain = require('../../src/domain/conformance/service');
const { createConformanceStore } = require('../../src/adapters/arangodb/conformance-store');

const PORT_OPS = ['repoMetrics', 'debtByRepos'];

function fakeLogger() {
  return { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
}
const withSpan = async (name, fn) => fn({ setAttribute: jest.fn() });

function makeDeps(over) {
  return Object.assign(
    {
      store: Object.assign({}, ...PORT_OPS.map((op) => ({ [op]: jest.fn(async () => []) }))),
      conceptMeta: () => ({ upsertConceptMeta: jest.fn(async () => null), ensureTreeIndex: jest.fn(async () => true) }),
      statusValues: ['draft', 'stable', 'deprecated'],
      utcToday: () => '2026-12-17',
      recordOp: jest.fn(),
      withSpan,
      logger: fakeLogger()
    },
    over
  );
}

test('the factory asserts the full store port', () => {
  const deps = makeDeps();
  delete deps.store.debtByRepos;
  expect(() => createConformanceService(deps)).toThrow(/debtByRepos/);
});

test('the module exports the pure surface', () => {
  expect(domain.HARD_ERROR_CODES).toEqual(new Set(['MISSING_TYPE', 'BAD_ACTOR_PREFIX']));
  expect(domain.STATUS_VALUES).toBeUndefined(); // injected, never imported (C1)
});

describe('validateConcept (pure, no DB)', () => {
  const svc = createConformanceService(makeDeps());
  test('MISSING_TYPE is a HARD error that blocks ingestion', () => {
    const out = svc.validateConcept({ frontmatter: {} });
    expect(out.hardErrors).toHaveLength(1);
    expect(out.issues[0]).toMatchObject({ code: 'MISSING_TYPE', severity: 'error', field_path: 'frontmatter.type' });
    expect(out.valid).toBe(false);
  });
  test('an out-of-enum status is an ADVISORY warning riding the injected vocabulary', () => {
    const out = svc.validateConcept({ frontmatter: { type: 'doc' }, status: 'active' });
    expect(out.hardErrors).toHaveLength(0);
    expect(out.issues[0]).toMatchObject({ code: 'INVALID_STATUS_ENUM', severity: 'warning' });
    expect(out.issues[0].message).toContain('draft, stable, deprecated');
    expect(out.valid).toBe(false); // a warning still counts against valid
  });
  test('BAD_ACTOR_PREFIX fires on generated.by and every verified[].by', () => {
    const out = svc.validateConcept({
      frontmatter: { type: 'doc' },
      generated: { by: 'someone' },
      verified: [{ by: 'agent/x' }, { by: 'nope' }]
    });
    const bad = out.issues.filter((i) => i.code === 'BAD_ACTOR_PREFIX');
    expect(bad).toHaveLength(2);
    expect(bad.every((i) => i.severity === 'error'));
    expect(out.hardErrors).toHaveLength(2);
  });
  test('UNPARSEABLE_STALE_AFTER warns on a non-YYYY-MM-DD value', () => {
    const out = svc.validateConcept({ frontmatter: { type: 'doc' }, stale_after: 'next week' });
    expect(out.issues[0]).toMatchObject({ code: 'UNPARSEABLE_STALE_AFTER', severity: 'warning' });
  });
  test('SOURCE_MISSING_RESOURCE warns per bad source entry', () => {
    const out = svc.validateConcept({
      frontmatter: { type: 'doc' },
      sources: [{ resource: 'ok' }, { resource: '' }, {}]
    });
    const bad = out.issues.filter((i) => i.code === 'SOURCE_MISSING_RESOURCE');
    expect(bad).toHaveLength(2);
    expect(bad[0].field_path).toBe('frontmatter.sources[1].resource');
  });
  test('a clean concept validates with zero issues; null input never throws', () => {
    const out = svc.validateConcept({ frontmatter: { type: 'doc' }, status: 'stable' });
    expect(out).toEqual({ issues: [], hardErrors: [], valid: true });
    expect(svc.validateConcept(null).issues).toHaveLength(1); // null = an empty concept: MISSING_TYPE
  });
});

describe('persistConformanceIssues', () => {
  test('rides the concept-meta thunk with the safe-issues default', async () => {
    const conceptMeta = () => ({ upsertConceptMeta: jest.fn(async () => null) });
    const cm = conceptMeta();
    const svc = createConformanceService(makeDeps({ conceptMeta: () => cm }));
    await svc.persistConformanceIssues('r1', 'c1', undefined); // the G9 guard
    expect(cm.upsertConceptMeta).toHaveBeenCalledWith(
      'r1',
      { concept_id: 'c1', repo_id: 'r1' },
      { patch: { conformance_issues: [] } }
    );
  });
});

describe('the metric aggregations', () => {
  test('getRepoMetrics rides the port with the injected today', async () => {
    const store = Object.assign({}, ...PORT_OPS.map((op) => ({ [op]: jest.fn(async () => []) })));
    store.repoMetrics = jest.fn(async () => [
      {
        concept_count: 7,
        conformance_issue_count: 2,
        stale_concept_count: 1,
        has_reserved_index: true,
        pii_hit_count: 3
      }
    ]);
    const utcToday = jest.fn(() => '2026-12-17');
    const svc = createConformanceService(makeDeps({ store, utcToday }));
    const out = await svc.getRepoMetrics('r1');
    expect(out).toMatchObject({ concept_count: 7, pii_hit_count: 3 });
    expect(store.repoMetrics).toHaveBeenCalledWith('r1', '2026-12-17');
    expect(utcToday).toHaveBeenCalled();
  });
  test('an empty answer falls back to the zero shape', async () => {
    const svc = createConformanceService(makeDeps());
    const out = await svc.getRepoMetrics('r1');
    expect(out).toEqual({
      concept_count: 0,
      conformance_issue_count: 0,
      stale_concept_count: 0,
      has_reserved_index: false,
      pii_hit_count: 0
    });
  });
  test('getDebtByRepos: empty input short-circuits WITHOUT touching the store', async () => {
    const store = Object.assign({}, ...PORT_OPS.map((op) => ({ [op]: jest.fn(async () => []) })));
    const svc = createConformanceService(makeDeps({ store }));
    expect(await svc.getDebtByRepos([])).toEqual([]);
    expect(store.debtByRepos).not.toHaveBeenCalled();
    expect(await svc.getDebtByRepos('not-an-array')).toEqual([]);
  });
  test('getDebtByRepos rides the port with the injected today', async () => {
    const store = Object.assign({}, ...PORT_OPS.map((op) => ({ [op]: jest.fn(async () => []) })));
    store.debtByRepos = jest.fn(async () => [{ repo_id: 'a', concept_count: 3 }]);
    const svc = createConformanceService(makeDeps({ store, utcToday: () => '2026-12-17' }));
    const out = await svc.getDebtByRepos(['a', 'b']);
    expect(out).toEqual([{ repo_id: 'a', concept_count: 3 }]);
    expect(store.debtByRepos).toHaveBeenCalledWith(['a', 'b'], '2026-12-17');
  });
});

describe('the arangodb adapter', () => {
  test('asserts the port and answers the awaited-cursor shape', async () => {
    const cursor = { all: async () => [{ concept_count: 5, has_reserved_index: false }] };
    const query = jest.fn(async () => cursor);
    const getDb = async () => ({
      collection: () => ({}),
      query
    });
    const store = createConformanceStore({ getDb, aql: (strings, ...vals) => ({ strings, vals }) });
    for (const op of PORT_OPS) expect(typeof store[op]).toBe('function');
    expect(await store.repoMetrics('r1', '2026-12-17')).toEqual([{ concept_count: 5, has_reserved_index: false }]);
    expect(await store.debtByRepos(['a'], '2026-12-17')).toEqual([{ concept_count: 5, has_reserved_index: false }]);
    // the repo filter + the injected today ride the rendered binds; the
    // aggregation shape is IN the template strings
    const rendered = query.mock.calls[0][0];
    expect(rendered.vals[1]).toBe('r1');
    expect(rendered.vals[2]).toBe('2026-12-17');
    expect(rendered.strings.join('')).toContain('COLLECT AGGREGATE');
    expect(rendered.strings.join('')).toContain('FILTER d.repo_id ==');
    const debt = query.mock.calls[1][0];
    expect(debt.vals[0]).toEqual(['a']);
    expect(debt.strings.join('')).toContain('COLLECT repo = d.repo_id');
  });
});
