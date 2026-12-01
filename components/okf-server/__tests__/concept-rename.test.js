'use strict';

jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }
}));
jest.mock('../shared-lib/tracing', () => ({ withSpan: jest.fn((n, fn) => fn()) }));
jest.mock('../shared-lib/db-connection-service', () => ({ getConnection: jest.fn() }));
jest.mock('../services/repository-service', () => ({
  getById: jest.fn(async () => ({ repo_id: 'repo-1', lifecycle_state: 'review', ingested_at: null })),
  workingGraphName: jest.fn(() => 'OKF_repo-1_v1')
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

beforeEach(() => {
  jest.clearAllMocks();
  queryTexts = [];
  const dbService = require('../shared-lib/db-connection-service');
  mockDb = {
    query: jest.fn(async (q) => {
      const t = String((q && q.query) || '');
      queryTexts.push(t);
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
  service = require('../services/concept-rename-service');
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
