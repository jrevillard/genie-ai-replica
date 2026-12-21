'use strict';

// ingest-service's real module boundaries: shared-lib subpaths + siblings.
jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }
}));
jest.mock('../shared-lib/tracing', () => ({ withSpan: jest.fn((n, fn) => fn()) }));
jest.mock('../shared-lib/metrics', () => ({
  getMeter: jest.fn(() => ({ createCounter: jest.fn(() => ({ add: jest.fn() })) }))
}));
jest.mock('../shared-lib/db-connection-service', () => ({ getConnection: jest.fn() }));
jest.mock('../src/domain/repository/service', () => ({
  createRepositoryService: () => ({
    getById: jest.fn(),
    workingGraphName: jest.fn(() => 'OKF_repo-1_v1')
  })
}));
jest.mock('../src/domain/concept-meta/service', () => {
  const real = jest.requireActual('../src/domain/concept-meta/service');
  return {
    DRAIN_CLAIM_RESET: real.DRAIN_CLAIM_RESET,
    createConceptMetaService: () => ({
      deleteConceptMeta: jest.fn()
    })
  };
});
jest.mock('../src/domain/audit/service', () => ({
  createAuditService: () => ({ writeAudit: jest.fn().mockResolvedValue({}) })
}));
jest.mock('../src/domain/service-token/client', () => ({
  createServiceTokenClient: () => ({ authedAxios: { post: jest.fn(), get: jest.fn() } })
}));
jest.mock('../src/domain/repository/parser', () => ({ createOkfParser: () => ({}) }));
jest.mock('../src/domain/pii/service', () => ({ createPiiService: () => ({}) }));
jest.mock('../src/domain/conformance/service', () => ({ createConformanceService: () => ({}) }));
jest.mock('../src/domain/repository/type-inference', () => ({}));
jest.mock('../src/domain/repository/slug', () => ({ slugify: (s) => s }));
jest.mock('../src/domain/concept-split/concept-splitter', () => ({ splitConceptBody: jest.fn(), partPath: jest.fn() }));
jest.mock('../src/domain/concept-ceiling/service', () => ({
  createConceptCeiling: () => ({ maxConceptDocChars: 250000, conceptTooLargeError: jest.fn() })
}));
jest.mock('../src/adapters/frontmatter/safe-frontmatter', () => ({ stringify: (x) => JSON.stringify(x) }));
jest.mock('../src/domain/run-pool', () => ({ runPool: {} }));
jest.mock('adm-zip', () => jest.fn());

function createMockCursor(rows) {
  return { all: jest.fn().mockResolvedValue(rows) };
}

const mockMetaDoc = {
  _key: 'repo-1_c-1',
  repo_id: 'repo-1',
  concept_id: 'c-1',
  graph_name: 'OKF_repo-1_v1'
};
let mockRepoRow = { repo_id: 'repo-1', lifecycle_state: 'review', ingested_at: null };

const repositoryService = require('../src/host/composition').repoService;
const conceptMetaService = require('../src/host/composition').conceptMetaService;
const dbService = require('../shared-lib/db-connection-service');
const auditService = require('../src/host/composition').auditService;

let mockDb;
let service;

beforeEach(() => {
  jest.clearAllMocks();
  mockRepoRow = { repo_id: 'repo-1', lifecycle_state: 'review', ingested_at: null };
  repositoryService.getById.mockResolvedValue(mockRepoRow);
  conceptMetaService.deleteConceptMeta.mockResolvedValue(mockMetaDoc);

  mockDb = {
    query: jest.fn(async (q) => {
      const text = q && q.strings ? q.strings.join('|') : String((q && q.query) || '');
      if (text.includes('_SOURCE') && text.includes('doc._id')) return createMockCursor(['OKF_repo-1_v1_SOURCE/x1']);
      if (text.includes('UPDATE') && text.includes('links')) return createMockCursor(['m-2']);
      // The purge: the collection names are binds (the real aql shape), so
      // the distinctive literal is the shared-id guard.
      if (text.includes('LET shared = LENGTH')) return createMockCursor(['c-1']);
      return createMockCursor([]);
    }),
    collection: jest.fn(() => ({ name: 'x' }))
  };
  dbService.getConnection.mockResolvedValue(mockDb);

  service = require('../src/host/composition').ingestService;
});

describe('deleteConcept cascade extension (#2230)', () => {
  test('G1: other concepts links[] entries referencing the deleted concept are swept', async () => {
    const removed = await service.deleteConcept('repo-1', 'c-1', { actor: { sub: 'u1', name: 'U One' } });
    console.log(
      'QUERY CALLS:',
      JSON.stringify(
        mockDb.query.mock.calls.map((c) =>
          c[0].strings ? c[0].strings.join(' ').slice(0, 60) : String(c[0].query || '').slice(0, 60)
        )
      )
    );
    expect(removed).not.toBeNull();
    const sweep = mockDb.query.mock.calls
      .map((c) => c[0])
      .find((q) => {
        // The REAL arangojs aql shape: {query, bindVars} — the query text
        // carries @valueN placeholders, the binds ride bindVars.
        const t = String((q && q.query) || '');
        return t.includes('UPDATE') && t.includes('to_concept_id') && t.includes('links');
      });
    expect(sweep).toBeDefined();
    const all = String(sweep.query);
    expect(all).toContain('m.concept_id != @');
    expect(all).toContain('FILTER l.to_concept_id != @');
    const binds = JSON.stringify(sweep.bindVars || {});
    expect(binds).toContain('repo-1');
    expect(binds).toContain('c-1');
    expect(removed.reverse_link_rows).toBe(1);
  });

  test('G2: the concept ingestion_log rows are purged (file_id == concept_id)', async () => {
    const removed = await service.deleteConcept('repo-1', 'c-1', {});
    expect(removed).not.toBeNull();
    const purge = mockDb.query.mock.calls
      .map((c) => c[0])
      .find((q) => String((q && q.query) || '').includes('LET shared = LENGTH')); // the purge: the collection names are binds in the real aql shape
    expect(purge).toBeDefined();
    expect(String(purge.query)).toContain('log.file_id == @');
    expect(removed.log_rows_purged).toBe(1);
  });

  test('G3: the audit row names the repo lifecycle state at deletion time', async () => {
    await service.deleteConcept('repo-1', 'c-1', { actor: { sub: 'u1', name: 'U One' } });
    expect(auditService.writeAudit).toHaveBeenCalled();
    const arg = auditService.writeAudit.mock.calls[0][0];
    expect(arg.action).toBe('concept.delete');
    expect(arg.repo_lifecycle_state).toBe('review');
  });

  test('G2 guard: a concept_id SHARED with another repo keeps its log rows', async () => {
    // The purge's shared-id guard: another repo carrying the same
    // concept_id means the log rows are not solely ours — the purge must
    // not remove them (the W8 contract, per-concept).
    mockDb.query = jest.fn(async (q) => {
      const t = String((q && q.query) || '');
      if (t.includes('_SOURCE') && t.includes('doc._id')) return createMockCursor([]);
      if (t.includes('LET shared = LENGTH')) return createMockCursor([]); // shared>0 → nothing removed
      return createMockCursor([]);
    });
    const removed = await service.deleteConcept('repo-1', 'c-1', {});
    expect(removed).not.toBeNull();
    expect(removed.log_rows_purged).toBe(0);
  });

  test('G3 tolerance: a registry read failure never fails the audit', async () => {
    repositoryService.getById.mockRejectedValue(new Error('registry down'));
    await service.deleteConcept('repo-1', 'c-1', { actor: { sub: 'u1', name: 'U' } });
    expect(auditService.writeAudit).toHaveBeenCalled();
    const arg = auditService.writeAudit.mock.calls[0][0];
    expect(arg.repo_lifecycle_state).toBeNull();
  });

  test('a meta-miss (unknown concept) cascades nothing', async () => {
    conceptMetaService.deleteConceptMeta.mockResolvedValue(null);
    const removed = await service.deleteConcept('repo-1', 'ghost', {});
    expect(removed).toBeNull();
    expect(mockDb.query).not.toHaveBeenCalled();
  });
});
