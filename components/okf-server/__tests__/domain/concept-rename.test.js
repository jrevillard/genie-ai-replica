// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Seam tests for the concept-rename factory (src/domain/concept-rename/service.js).
// The through-shim suite (__tests__/concept-rename.test.js) drives the real
// hexagon with the AQL text shapes; these pin the factory contracts its empty
// cursors cannot reach: the noop short-circuit (zero store calls), the
// validation errors, and the graph re-key ORDER (rewire edges → insert the
// new vertex → remove the old) with the updated-counter aggregation.

const { createConceptRename } = require('../../src/domain/concept-rename/service');

function makeDeps(overrides = {}) {
  const calls = [];
  const store = {
    fetchRow: jest.fn(async () => ({
      _key: 'r-1_old',
      repo_id: 'r-1',
      concept_id: 'old',
      path: 'guide/old.md'
    })),
    countCollisions: jest.fn(async () => 0),
    moveRow: jest.fn(async (...a) => {
      calls.push(['moveRow', a]);
    }),
    followReverseLinks: jest.fn(async () => 2),
    findChunkIds: jest.fn(async () => ['c1', 'c2']),
    moveChunks: jest.fn(async (...a) => {
      calls.push(['moveChunks', a]);
    }),
    findVertex: jest.fn(async () => [{ _key: 'c:old', _id: 'G_v1_ENTITY/c:old', prop: 'keep' }]),
    rewireLinksToEdges: jest.fn(async (...a) => {
      calls.push(['rewireLinksToEdges', a]);
    }),
    insertEntity: jest.fn(async (...a) => {
      calls.push(['insertEntity', a]);
    }),
    removeEntity: jest.fn(async (...a) => {
      calls.push(['removeEntity', a]);
    }),
    followIngestionLog: jest.fn(async () => 3)
  };
  const deps = {
    store,
    repoFacet: {
      getById: jest.fn(async () => ({ repo_id: 'r-1' }))
    },
    workingGraphName: jest.fn(() => 'G_v1'),
    audit: { writeAudit: jest.fn(async () => ({})) },
    logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
    withSpan: jest.fn(async (name, fn) => fn()),
    slugify: (s) =>
      s
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
  };
  return Object.assign({ ...deps, ...overrides }, { _calls: calls, _store: store });
}

describe('concept-rename factory', () => {
  test('noop when the new id equals the old: ok, ZERO store calls', async () => {
    const deps = makeDeps();
    const svc = createConceptRename(deps);
    const out = await svc.renameConcept('r-1', 'old', 'old', {});
    expect(out).toMatchObject({ ok: true, old_concept_id: 'old', new_concept_id: 'old', noop: true });
    expect(deps._store.fetchRow).not.toHaveBeenCalled();
    expect(deps._store.moveRow).not.toHaveBeenCalled();
  });

  test('VALIDATION_ERROR 400: missing args and an un-slugifiable name', async () => {
    const svc = createConceptRename(makeDeps());
    await expect(svc.renameConcept('', 'old', 'new', {})).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      status: 400
    });
    await expect(svc.renameConcept('r-1', 'old', null, {})).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      status: 400
    });
    await expect(svc.renameConcept('r-1', 'old', '///', {})).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      status: 400
    });
  });

  test('the re-key order: moveRow (commit point) → chunks → rewire edges → insert new vertex → remove old', async () => {
    const deps = makeDeps();
    const svc = createConceptRename(deps);
    const out = await svc.renameConcept('r-1', 'old', 'new-id', {});
    expect(deps._calls.map((c) => c[0])).toEqual([
      'moveRow',
      'moveChunks',
      'rewireLinksToEdges',
      'insertEntity',
      'removeEntity'
    ]);
    const inserted = deps._calls.find((c) => c[0] === 'insertEntity')[1][1];
    expect(inserted).toMatchObject({ _key: 'c:new-id', _id: 'G_v1_ENTITY/c:new-id', prop: 'keep' });
    expect(inserted._rev).toBeUndefined();
    expect(out.updated).toMatchObject({ links_rows: 2, chunks: 2, vertex: true, log_rows: 3 });
    expect(out.old_path).toBe('guide/old.md');
    expect(out.new_path).toBe('guide/new-id.md');
  });
});

describe('the non-fatal follow branches (each logs loudly, the rename resolves)', () => {
  test('a failed reverse-links follow: links_rows stays 0, warn names repo + old + new', async () => {
    const deps = makeDeps();
    deps.store.followReverseLinks = jest.fn(async () => {
      throw new Error('links-dead');
    });
    const svc = createConceptRename(deps);
    const out = await svc.renameConcept('r-1', 'old', 'new-id', {});
    expect(out.ok).toBe(true);
    expect(out.updated.links_rows).toBe(0);
    expect(deps.logger.warn).toHaveBeenCalledWith(
      'concept.rename: reverse-links follow failed (idempotent on re-run)',
      {
        repo_id: 'r-1',
        old: 'old',
        new: 'new-id',
        error: 'links-dead'
      }
    );
  });

  test('a failed graph follow after the commit point: the row stays moved, chunks stay 0', async () => {
    const deps = makeDeps();
    deps.store.moveChunks = jest.fn(async () => {
      throw new Error('chunks-dead');
    });
    const svc = createConceptRename(deps);
    const out = await svc.renameConcept('r-1', 'old', 'new-id', {});
    expect(out.ok).toBe(true);
    expect(deps._store.moveRow).toHaveBeenCalled(); // the commit point precedes the best-effort follows
    expect(out.updated.chunks).toBe(0);
    expect(out.updated.vertex).toBe(false);
    expect(deps.logger.warn).toHaveBeenCalledWith('concept.rename: graph follow failed (best-effort)', {
      repo_id: 'r-1',
      old: 'old',
      new: 'new-id',
      error: 'chunks-dead'
    });
  });

  test('a failed ingestion_log follow: log_rows stays 0, the rename still resolves', async () => {
    const deps = makeDeps();
    deps.store.followIngestionLog = jest.fn(async () => {
      throw new Error('log-dead');
    });
    const svc = createConceptRename(deps);
    const out = await svc.renameConcept('r-1', 'old', 'new-id', {});
    expect(out.ok).toBe(true);
    expect(out.updated.log_rows).toBe(0);
    expect(deps.logger.warn).toHaveBeenCalledWith(
      'concept.rename: ingestion_log follow failed (idempotent on re-run)',
      {
        repo_id: 'r-1',
        old: 'old',
        new: 'new-id',
        error: 'log-dead'
      }
    );
  });
});
