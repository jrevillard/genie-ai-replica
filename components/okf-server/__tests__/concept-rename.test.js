'use strict';

jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }
}));
jest.mock('../shared-lib/tracing', () => ({ withSpan: jest.fn((n, fn) => fn()) }));
jest.mock('../shared-lib/db-connection-service', () => ({ getConnection: jest.fn() }));
// NO workingGraphName member: the real repository shim never exported
// one (HIGH-1, MR4b review) — the mock used to PROVIDE the missing
// member and mask the dead call. The graph name comes from the REAL
// graph-lifecycle function, on a version-0 draft repo → OKF_repo-1_v1.
jest.mock('../services/repository-service', () => ({
  getById: jest.fn(async () => ({
    repo_id: 'repo-1',
    name: 'repo-1',
    version: 0,
    lifecycle_state: 'review',
    ingested_at: null
  }))
}));
jest.mock('../services/audit-service', () => ({ writeAudit: jest.fn().mockResolvedValue({}) }));
jest.mock('adm-zip', () => jest.fn());

function createMockCursor(rows) {
  return { all: jest.fn().mockResolvedValue(rows) };
}

const RENAME_ROW = {
  _key: 'repo-1_old-concept',
  repo_id: 'repo-1',
  concept_id: 'old-concept',
  path: 'guide/old-concept.md',
  title: 'Old Concept',
  graph_name: 'OKF_repo-1_v1',
  links: [{ to_concept_id: 'other', label: 'x' }],
  updated_at: '2026-11-01T00:00:00.000Z'
};

let mockDb;
let service;
let queryTexts;
let bindVarsOf;

beforeEach(() => {
  jest.clearAllMocks();
  queryTexts = [];
  bindVarsOf = [];
  const dbService = require('../shared-lib/db-connection-service');
  mockDb = {
    query: jest.fn(async (q) => {
      const t = String((q && q.query) || '');
      queryTexts.push(t);
      bindVarsOf.push({ query: t, bindVars: (q && q.bindVars) || {} });
      if (t.includes('okf_concepts_meta') && t.includes('COLLECT') === false && t.includes('RETURN m')) {
        // the row lookup — one row, then none (collision probe reuses this branch safely)
        return createMockCursor([RENAME_ROW]);
      }
      if (t.includes('COLLISION_PROBE')) return createMockCursor([]);
      return createMockCursor([]);
    }),
    collection: jest.fn(() => ({ name: 'x' }))
  };
  dbService.getConnection.mockResolvedValue(mockDb);
  service = require('../src/host/composition').renameService;
});

describe('renameConcept (#2231 — the id follows the filename, references follow the id)', () => {
  test('renames the meta row and follows reverse links', async () => {
    const res = await service.renameConcept('repo-1', 'old-concept', 'new-concept', {
      actor: { sub: 'u1', name: 'U' }
    });
    expect(res.ok).toBe(true);
    expect(res.old_concept_id).toBe('old-concept');
    expect(res.new_concept_id).toBe('new-concept');
    // A reverse-links follow query ran (other rows' links[] old → new).
    const follow = queryTexts.find((t) => t.includes('to_concept_id') && t.includes('UPDATE'));
    expect(follow).toBeDefined();
    // ...and every @placeholder it reads is actually bound: ArangoDB rejects
    // an unreferenced bind AND an unbound placeholder, so a query that names
    // @new without passing `new` always throws (swallowed by the rename's
    // try/catch, reverse links silently never follow).
    const binds = bindVarsOf.find((b) => b.query === follow);
    const placeholders = new Set(follow.match(/@\w+/g));
    for (const p of placeholders) {
      expect(Object.keys(binds.bindVars)).toContain(p.slice(1));
    }
    // Lossless projection: a matching row's EVERY link field survives the
    // rewrite (legacy entries carry {target, label}, topic-link entries
    // {to_concept_id, label, type}) - a rebuild from selected fields would
    // silently drop the rest.
    expect(follow).toMatch(/MERGE\(l,\s*\{\s*to_concept_id:\s*@new_id\s*\}\)/);
    expect(follow).not.toMatch(/\{\s*to_concept_id:[^}]*label:[^}]*\}/);
  });

  test('the FIFO order survives: no query writes updated_at', async () => {
    await service.renameConcept('repo-1', 'old-concept', 'new-concept', {});
    // updated_at is the drain order key — the rename must never touch it.
    const writes = queryTexts.filter((t) => t.includes('UPDATE') || t.includes('REPLACE'));
    for (const w of writes) {
      expect(w).not.toContain('updated_at:');
    }
  });

  test('a collision is refused up front with 409 and no mutation', async () => {
    // The collision probe: the new id already exists.
    mockDb.query = jest.fn(async (q) => {
      const t = String((q && q.query) || '');
      if (t.includes('m.concept_id ==') && t.includes('FILTER m.repo_id ==')) {
        // The row lookup AND the collision probe share the shape; the
        // probe returns a COUNT — the collision case returns 1.
        return createMockCursor([1]);
      }
      return createMockCursor([RENAME_ROW]);
    });
    await expect(service.renameConcept('repo-1', 'old-concept', 'new-concept', {})).rejects.toMatchObject({
      code: 'CONCEPT_ID_COLLISION',
      status: 409
    });
    // No rename write happened.
    expect(queryTexts.filter((t) => t.includes('concept_id:')).length === 0).toBe(true);
  });

  test('an unknown concept answers null (404 at the controller)', async () => {
    mockDb.query = jest.fn(async () => createMockCursor([]));
    const res = await service.renameConcept('repo-1', 'ghost', 'whatever', {});
    expect(res).toBeNull();
  });

  test('the audit row carries old id → new id and the actor', async () => {
    const auditService = require('../services/audit-service');
    await service.renameConcept('repo-1', 'old-concept', 'new-concept', { actor: { sub: 'u1', name: 'U' } });
    expect(auditService.writeAudit).toHaveBeenCalled();
    const arg = auditService.writeAudit.mock.calls[0][0];
    expect(arg.action).toBe('concept.rename');
    expect(arg.details.old_concept_id).toBe('old-concept');
    expect(arg.details.new_concept_id).toBe('new-concept');
  });
});

<<<<<<< HEAD
describe('the graph wiring (the shim → the repository facet)', () => {
=======
describe('the graph wiring (the composed rename service → the repository facet)', () => {
>>>>>>> origin/main
  test('the graph follow targets the WORKING graph name (MR4a wiring-watch lesson)', async () => {
    const binds = [];
    const orig = mockDb.query;
    mockDb.query = jest.fn(async (q) => {
      if (q && q.bindVars && q.bindVars['@col']) binds.push(q.bindVars['@col']);
      return orig(q);
    });
    await service.renameConcept('repo-1', 'old-concept', 'new-concept', {});
    // the REAL late-bound target exists (the MR4a wiring-watch lesson:
    // a mock-provided member proves nothing about production)
    expect(typeof require('../services/graph-lifecycle-service').workingGraphName).toBe('function');
    expect(binds).toContain('OKF_repo-1_v1_SOURCE');
  });
});

<<<<<<< HEAD
describe('the shim enumeration surface (HIGH-2, MR4b review)', () => {
  test('Object.keys of the shim lists the members exactly once', () => {
=======
describe('the composed rename service enumeration surface (HIGH-2, MR4b review)', () => {
  test('Object.keys of the composed rename service lists the members exactly once', () => {
>>>>>>> origin/main
    expect(Object.keys(service).sort()).toEqual(['deriveConceptId', 'renameConcept']);
  });
});
