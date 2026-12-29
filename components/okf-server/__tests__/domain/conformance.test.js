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
      utcNow: () => 1767000000000, // the W2.3 instant twin of the fixed today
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
  // W2.2 (#3288): the prefix gate retired — the actor hard code is the
  // renamed MALFORMED_ACTOR (integrity only); the vocabulary residual warns.
  expect(domain.HARD_ERROR_CODES).toEqual(new Set(['MISSING_TYPE', 'MALFORMED_ACTOR']));
  expect(domain.STATUS_VALUES).toBeUndefined(); // injected, never imported (C1)
  // W3.2 (#3288): the typeless classification rides the FACTORY INSTANCE too —
  // composition injects the product, not the module (the live-smoke round:
  // a module-only export TypeError'd the whole 4c block into rejects).
  expect(createConformanceService(makeDeps()).isTypelessOnlyHardError).toBe(domain.isTypelessOnlyHardError);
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
  test('legacy prefix forms STILL pass (agent/, agent:, human:, process:)', () => {
    const out = svc.validateConcept({
      frontmatter: { type: 'doc' },
      generated: { by: 'agent/x' },
      verified: [{ by: 'agent:y' }, { by: 'human:alice' }, { by: 'process:p' }]
    });
    expect(out.issues.filter((i) => i.code.startsWith('MALFORMED'))).toHaveLength(0);
    expect(out.hardErrors).toHaveLength(0);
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

  // W2.2 actor tolerance (ADR okf-046 D5, #3288, SPEC v0.3 §7): hard error
  // ONLY for non-string/empty actors (integrity); any scheme:id (": present)
  // or id/version ("/" present) form accepted; the vocabulary residual warns
  // MALFORMED_ACTOR (the renamed code — BAD_ACTOR_PREFIX is retired).
  test('every accepted actor form passes: the legacy prefixes + scheme:id + the spec id/version form', () => {
    for (const by of [
      'agent/llm',
      'agent:okf-producer',
      'human:alice',
      'process:batch',
      'team:data-team',
      'reference_agent/gemini-2.5-pro'
    ]) {
      const out = svc.validateConcept({ frontmatter: { type: 'doc' }, generated: { by } });
      expect(out.issues).toHaveLength(0);
    }
  });
  test('a bare actor (no ":" no "/") warns MALFORMED_ACTOR — the vocabulary residual, NOT a blocker', () => {
    const out = svc.validateConcept({
      frontmatter: { type: 'doc' },
      generated: { by: 'someone' },
      verified: [{ by: 'nope' }]
    });
    const bad = out.issues.filter((i) => i.code === 'MALFORMED_ACTOR');
    expect(bad).toHaveLength(2);
    expect(bad.every((i) => i.severity === 'warning')).toBe(true);
    expect(out.hardErrors).toHaveLength(0);
    expect(bad[0].field_path).toBe('frontmatter.generated.by');
    expect(bad[1].field_path).toBe('frontmatter.verified[0].by');
    expect(bad[0].message).toContain(':'); // the remedy names the accepted forms
    expect(out.issues.some((i) => i.code === 'BAD_ACTOR_PREFIX')).toBe(false); // the retired code
  });
  test('an EMPTY actor is an integrity HARD error (MALFORMED_ACTOR, severity error)', () => {
    const out = svc.validateConcept({ frontmatter: { type: 'doc' }, generated: { by: '' } });
    const bad = out.issues.filter((i) => i.code === 'MALFORMED_ACTOR');
    expect(bad).toHaveLength(1);
    expect(bad[0].severity).toBe('error');
    expect(out.hardErrors).toHaveLength(1);
  });
  test('a NON-STRING actor is an integrity HARD error', () => {
    const out = svc.validateConcept({ frontmatter: { type: 'doc' }, verified: [{ by: 42 }] });
    const bad = out.issues.filter((i) => i.code === 'MALFORMED_ACTOR');
    expect(bad).toHaveLength(1);
    expect(bad[0].severity).toBe('error');
    expect(bad[0].field_path).toBe('frontmatter.verified[0].by');
    expect(out.hardErrors).toHaveLength(1);
  });
  test('an ABSENT actor is still unchecked (absence both ways)', () => {
    const out = svc.validateConcept({
      frontmatter: { type: 'doc' },
      generated: { at: '2026-06-01T00:00:00Z' },
      verified: [{}]
    });
    expect(out.issues).toHaveLength(0);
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
    const utcNow = jest.fn(() => 1767000000000);
    const svc = createConformanceService(makeDeps({ store, utcToday, utcNow }));
    const out = await svc.getRepoMetrics('r1');
    expect(out).toMatchObject({ concept_count: 7, pii_hit_count: 3 });
    expect(store.repoMetrics).toHaveBeenCalledWith('r1', '2026-12-17', 1767000000000);
    expect(utcToday).toHaveBeenCalled();
    expect(utcNow).toHaveBeenCalled();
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
  test('getDebtByRepos rides the port with the injected today and now', async () => {
    const store = Object.assign({}, ...PORT_OPS.map((op) => ({ [op]: jest.fn(async () => []) })));
    store.debtByRepos = jest.fn(async () => [{ repo_id: 'a', concept_count: 3 }]);
    const svc = createConformanceService(
      makeDeps({ store, utcToday: () => '2026-12-17', utcNow: () => 1767000000000 })
    );
    const out = await svc.getDebtByRepos(['a', 'b']);
    expect(out).toEqual([{ repo_id: 'a', concept_count: 3 }]);
    expect(store.debtByRepos).toHaveBeenCalledWith(['a', 'b'], '2026-12-17', 1767000000000);
  });
});

describe('the arangodb adapter', () => {
  // The nested-aql mock: STALE_EXPR is an aql FRAGMENT interpolated into
  // both queries (arangojs splices a nested fragment's strings + binds at
  // the interpolation point; the mock keeps them nested), so the render
  // helper walks the nesting the way the real driver does.
  const renderMock = (q) => {
    let text = '';
    const vals = [];
    q.strings.forEach((part, i) => {
      text += part;
      const v = q.vals[i];
      if (v && typeof v === 'object' && Array.isArray(v.strings)) {
        const sub = renderMock(v);
        text += sub.text;
        vals.push(...sub.vals);
      } else if (v !== undefined) vals.push(v);
    });
    return { text, vals };
  };
  test('asserts the port and answers the awaited-cursor shape', async () => {
    const cursor = { all: async () => [{ concept_count: 5, has_reserved_index: false }] };
    const query = jest.fn(async () => cursor);
    const getDb = async () => ({
      collection: () => ({}),
      query
    });
    const store = createConformanceStore({ getDb, aql: (strings, ...vals) => ({ strings, vals }) });
    for (const op of PORT_OPS) expect(typeof store[op]).toBe('function');
    expect(await store.repoMetrics('r1', '2026-12-17', 1767000000000)).toEqual([
      { concept_count: 5, has_reserved_index: false }
    ]);
    expect(await store.debtByRepos(['a'], '2026-12-17', 1767000000000)).toEqual([
      { concept_count: 5, has_reserved_index: false }
    ]);
    // the repo filter + the injected clocks ride the rendered binds (now =
    // the ms instant, today = the UTC date — W2.3's twin-bound staleness)
    const rendered = query.mock.calls[0][0];
    const metrics = renderMock(rendered);
    expect(metrics.vals).toContain('r1');
    expect(metrics.vals).toContain(1767000000000);
    expect(metrics.vals).toContain('2026-12-17');
    expect(metrics.text).toContain('COLLECT AGGREGATE');
    expect(metrics.text).toContain('FILTER d.repo_id ==');
    expect(metrics.text).toContain('stale_after_instant'); // the W2.3 instant branch
    // the guarded legacy branch: HAS() (column ABSENT = legacy; explicit
    // null = W2.3 never-fresh) + the 10-char date prefix + lexical compare
    // — full-ISO legacy rows keep counting (the review's #1 fix)
    expect(metrics.text).toContain('HAS(d,'); // the legacy/W2.3 column-shape guard
    expect(metrics.text).toContain('SUBSTRING(d.stale_after, 0, 10)');
    expect(metrics.text).toContain('=~');
    expect(metrics.vals).toContain('^\\d{4}-\\d{2}-\\d{2}$'); // the bound prefix pattern
    const debt = query.mock.calls[1][0];
    expect(debt.vals[0]).toEqual(['a']);
    const debtRendered = renderMock(debt);
    expect(debtRendered.vals).toContain(1767000000000);
    expect(debtRendered.text).toContain('COLLECT repo = d.repo_id');
    expect(debtRendered.text).toContain('stale_after_instant');
    expect(debtRendered.text).toContain('SUBSTRING(d.stale_after, 0, 10)');
  });

  test('a LEGACY 2-arg call (today only) still renders a bound now — derived at UTC midnight of today', async () => {
    // The CI failure this pins: arangojs DROPS an undefined interpolation
    // from the query text, so an unbound `now` used to leave `<= ) ||` —
    // invalid AQL. A 2-arg caller must keep working.
    const cursor = { all: async () => [] };
    const query = jest.fn(async () => cursor);
    const getDb = async () => ({ collection: () => ({}), query });
    const store = createConformanceStore({ getDb, aql: (strings, ...vals) => ({ strings, vals }) });
    await store.repoMetrics('r1', '2026-06-01');
    await store.debtByRepos(['a'], '2026-06-01');
    for (const call of query.mock.calls) {
      const { vals } = renderMock(call[0]);
      expect(vals).toContain(Date.parse('2026-06-01T00:00:00Z')); // the derived instant, bound
      expect(vals.every((v) => v !== undefined)).toBe(true); // no dropped bind → valid text
    }
  });
});

describe('validateConcept W2.3 timestamp forms (ADR okf-046, #3276)', () => {
  const svc = createConformanceService(makeDeps());
  const codes = (out) => out.issues.map((i) => i.code);

  test('stale_after date-time-with-offset is a VALID spec form — no warning (v0.2 date-only also silent)', () => {
    expect(
      codes(svc.validateConcept({ frontmatter: { type: 'doc' }, stale_after: '2026-12-29T10:30:00+07:00' }))
    ).toEqual([]);
    expect(codes(svc.validateConcept({ frontmatter: { type: 'doc' }, stale_after: '2027-03-01' }))).toEqual([]);
  });

  test('stale_after offset-less date-time: the NEW STALE_AFTER_NO_OFFSET warning (not UNPARSEABLE)', () => {
    const out = svc.validateConcept({ frontmatter: { type: 'doc' }, stale_after: '2026-12-29T10:30:00' });
    expect(codes(out)).toContain('STALE_AFTER_NO_OFFSET');
    expect(codes(out)).not.toContain('UNPARSEABLE_STALE_AFTER');
    const w = out.issues.find((i) => i.code === 'STALE_AFTER_NO_OFFSET');
    expect(w.severity).toBe('warning');
    expect(w.field_path).toBe('frontmatter.stale_after');
  });

  test('stale_after garbage keeps the UNPARSEABLE_STALE_AFTER code (unchanged vocabulary)', () => {
    const out = svc.validateConcept({ frontmatter: { type: 'doc' }, stale_after: 'next week' });
    expect(codes(out)).toContain('UNPARSEABLE_STALE_AFTER');
    expect(codes(out)).not.toContain('STALE_AFTER_NO_OFFSET');
  });

  test('generated.at offset-less: GENERATED_AT_NO_OFFSET warning; verified[].at offset-less: VERIFIED_AT_NO_OFFSET', () => {
    const out = svc.validateConcept({
      frontmatter: { type: 'doc' },
      generated: { by: 'agent/x', at: '2026-12-29T10:30:00' },
      verified: [{ by: 'human:a', at: '2026-12-29 08:00:00' }]
    });
    expect(codes(out)).toContain('GENERATED_AT_NO_OFFSET');
    expect(codes(out)).toContain('VERIFIED_AT_NO_OFFSET');
    expect(out.issues.find((i) => i.code === 'GENERATED_AT_NO_OFFSET').field_path).toBe('frontmatter.generated.at');
    expect(out.issues.find((i) => i.code === 'VERIFIED_AT_NO_OFFSET').field_path).toBe('frontmatter.verified[0].at');
  });

  test('string timestamps that parse to nothing warn UNPARSEABLE_*_AT; non-strings stay silent (legacy tolerance)', () => {
    const out = svc.validateConcept({
      frontmatter: { type: 'doc' },
      generated: { by: 'agent/x', at: 'whenever' },
      verified: [{ by: 'human:a', at: 1735455000000 }]
    });
    expect(codes(out)).toContain('UNPARSEABLE_GENERATED_AT');
    expect(codes(out)).not.toContain('UNPARSEABLE_VERIFIED_AT'); // a number is legacy data, never warned
  });

  test('valid offset forms on generated/verified stay silent (v0.2 regression)', () => {
    const out = svc.validateConcept({
      frontmatter: { type: 'doc' },
      generated: { by: 'agent/x', at: '2026-06-01T00:00:00Z' },
      verified: [{ by: 'human:a', at: '2026-06-02' }]
    });
    expect(codes(out)).toEqual([]);
  });
});

describe('validateConcept review fixes (round 1)', () => {
  test('an empty-string stale_after keeps its historical UNPARSEABLE_STALE_AFTER warning', () => {
    const svc = createConformanceService(makeDeps());
    const out = svc.validateConcept({ frontmatter: { type: 'doc' }, stale_after: '' });
    expect(out.issues.map((i) => i.code)).toContain('UNPARSEABLE_STALE_AFTER');
  });
});
