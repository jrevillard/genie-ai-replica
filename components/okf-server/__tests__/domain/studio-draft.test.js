'use strict';

// The studio-draft domain seam tests (MR 4studio of the hexagonal
// carry-over, #2711). Factory-introduced contracts: the 7-op port
// assertion, the injected absence classifier (a transient outage must
// surface, never mask as "no draft yet"), the repositoryGetById pre-gate
// carrying the caller authz, the env knob parsing, the wire/storage
// shapes, the optimistic expected_rev guard, the LWW write branches, the
// sweep aggregation + latch stamp, and the adapter's ensure-first
// self-heal (the MR4mc review lesson: a fresh venue's ops create their
// own collection).

const { createStudioDraftService } = require('../../src/domain/studio-draft/service');
const { createStudioDraftStore } = require('../../src/adapters/arangodb/studio-draft-store');
const { PORT_MEMBERS } = require('../../src/ports/studio-draft-store');

function fakeLogger() {
  return { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
}
const withSpan = async (name, fn) => fn({ setAttribute: jest.fn() });
const ABSENCE = (e) => !!e && e.errorNum === 404;
const notFound = () => Object.assign(new Error('no match'), { errorNum: 404 });

function makeDeps(over) {
  const store = Object.assign({}, ...PORT_MEMBERS.map((op) => ({ [op]: jest.fn(async () => []) })));
  return Object.assign(
    {
      draftStore: store,
      isArangoNotFound: ABSENCE,
      repositoryGetById: jest.fn(async (repo_id) => ({ repo_id })),
      logger: fakeLogger(),
      withSpan,
      env: {},
      stampSweep: jest.fn(),
      onDraftWritten: jest.fn()
    },
    over
  );
}

const wireDraft = (overrides = {}) => ({
  repo_id: 'r1',
  studio_step: 3,
  name: 'Draft',
  domain: 'agriculture',
  source: 'crawl',
  source_file_id: 'f-42',
  concept_count: 12,
  ...overrides
});

describe('the studio-draft domain', () => {
  test('the factory asserts the full store port', () => {
    const deps = makeDeps();
    delete deps.draftStore.removeDraft;
    expect(() => createStudioDraftService(deps)).toThrow(/removeDraft/);
  });

  test('getDraft with no stored draft answers {repo_id, draft: null} — never a 404', async () => {
    const deps = makeDeps();
    deps.draftStore.getDraftDoc.mockRejectedValue(notFound());
    const out = await createStudioDraftService(deps).getDraft('r1', { authz: new Set(['r1']) });
    expect(out).toEqual({ repo_id: 'r1', draft: null });
    expect(deps.logger.info).toHaveBeenCalledWith('okf.studio_draft.get.miss', { repo_id: 'r1' });
  });

  test('a TRANSIENT store error surfaces — absence classification is strict', async () => {
    const deps = makeDeps();
    deps.draftStore.getDraftDoc.mockRejectedValue(new Error('arango down'));
    await expect(createStudioDraftService(deps).getDraft('r1', {})).rejects.toThrow('arango down');
  });

  test('a stored doc wires out FLAT — the open map on top, stamps owned by the service', async () => {
    const deps = makeDeps();
    deps.draftStore.getDraftDoc.mockResolvedValue({
      _key: 'r1',
      _id: 'okf_studio_drafts/r1',
      _rev: '1',
      repo_id: 'r1',
      studio_step: 3,
      studio_state: { name: 'Draft', concept_count: 12 },
      schema_version: 1,
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-02T00:00:00.000Z'
    });
    const out = await createStudioDraftService(deps).getDraft('r1', {});
    expect(out.draft).toMatchObject({ name: 'Draft', concept_count: 12, studio_step: 3, repo_id: 'r1' });
    expect(out.draft._key).toBeUndefined();
    expect(out.draft.schema_version).toBeUndefined();
    expect(out.draft.updated_by).toBeUndefined();
  });

  test('the pre-gate rides repositoryGetById WITH the caller authz; its error propagates', async () => {
    const deps = makeDeps();
    const authz = new Set(['r-other']);
    await createStudioDraftService(deps).getDraft('r1', { authz });
    expect(deps.repositoryGetById).toHaveBeenCalledWith('r1', { authz });

    deps.repositoryGetById.mockRejectedValue(
      Object.assign(new Error('Repository r1 not found'), { code: 'REPO_NOT_FOUND', status: 404 })
    );
    await expect(createStudioDraftService(deps).saveDraft('r1', wireDraft(), {})).rejects.toMatchObject({
      code: 'REPO_NOT_FOUND',
      status: 404
    });
  });

  test('first save INSERTs (_key === repo_id, server stamps, actor sub); created: true', async () => {
    const deps = makeDeps();
    deps.draftStore.getDraftDoc.mockResolvedValue(null);
    deps.draftStore.insertDraft.mockImplementation(async (doc) => doc);
    const out = await createStudioDraftService(deps).saveDraft('r1', wireDraft(), { actor: { sub: 's1' } });
    expect(out.created).toBe(true);
    const doc = deps.draftStore.insertDraft.mock.calls[0][0];
    expect(doc._key).toBe('r1');
    expect(doc.repo_id).toBe('r1');
    expect(doc.schema_version).toBe(1);
    expect(doc.updated_by).toBe('s1');
    expect(doc.studio_state).toMatchObject({ name: 'Draft' });
    expect(doc.studio_state).not.toHaveProperty('studio_step');
    expect(deps.onDraftWritten).toHaveBeenCalledTimes(1);
  });

  test('a re-save UPDATEs (created_at preserved server-side); created: false', async () => {
    const deps = makeDeps();
    deps.draftStore.getDraftDoc.mockResolvedValue({
      _key: 'r1',
      _rev: '7',
      repo_id: 'r1',
      studio_step: 1,
      studio_state: {},
      created_at: '2026-12-01T00:00:00.000Z'
    });
    deps.draftStore.updateDraft.mockImplementation(async (_k, patch) => patch);
    const out = await createStudioDraftService(deps).saveDraft('r1', wireDraft({ studio_step: 2 }), {
      actor: { sub: 's1' }
    });
    expect(out.created).toBe(false);
    expect(deps.draftStore.insertDraft).not.toHaveBeenCalled();
    const patch = deps.draftStore.updateDraft.mock.calls[0][1];
    expect(patch.studio_step).toBe(2);
    expect(patch).not.toHaveProperty('created_at');
    expect(deps.onDraftWritten).toHaveBeenCalledTimes(1);
  });

  test('a stale expected_rev → 409 DRAFT_CONFLICT carrying the CURRENT doc', async () => {
    const deps = makeDeps();
    deps.draftStore.getDraftDoc.mockResolvedValue({
      _key: 'r1',
      _rev: 'real',
      repo_id: 'r1',
      studio_step: 1,
      studio_state: { name: 'current' },
      created_at: 'c',
      updated_at: 'u'
    });
    const err = await createStudioDraftService(deps)
      .saveDraft('r1', wireDraft({ studio_step: 9, expected_rev: 'stale' }), {})
      .catch((e) => e);
    expect(err).toMatchObject({ code: 'DRAFT_CONFLICT', status: 409 });
    expect(err.details.repo_id).toBe('r1');
    expect(err.details.draft.name).toBe('current');
    expect(deps.draftStore.updateDraft).not.toHaveBeenCalled();
    expect(deps.draftStore.insertDraft).not.toHaveBeenCalled();
  });

  test('a MATCHING expected_rev proceeds; expected_rev with nothing stored is ignored', async () => {
    const deps = makeDeps();
    deps.draftStore.getDraftDoc.mockResolvedValue({
      _key: 'r1',
      _rev: 'real',
      repo_id: 'r1',
      studio_step: 1,
      studio_state: {},
      created_at: 'c'
    });
    deps.draftStore.updateDraft.mockImplementation(async (_k, patch) => patch);
    const out = await createStudioDraftService(deps).saveDraft(
      'r1',
      wireDraft({ studio_step: 6, expected_rev: 'real' }),
      {}
    );
    expect(out.created).toBe(false);

    const empty = makeDeps();
    empty.draftStore.getDraftDoc.mockResolvedValue(null);
    empty.draftStore.insertDraft.mockImplementation(async (doc) => doc);
    const put = await createStudioDraftService(empty).saveDraft('r1', wireDraft({ expected_rev: 'whatever' }), {});
    expect(put.created).toBe(true);
  });

  test.each([
    ['a string', 'three', /received string/],
    ['a float', 3.5, /received number/],
    ['out of range', 10, null],
    ['negative', -1, null]
  ])('studio_step %s → 400 VALIDATION_ERROR', async (_label, value, msg) => {
    const deps = makeDeps();
    const err = await createStudioDraftService(deps)
      .saveDraft('r1', wireDraft({ studio_step: value }), {})
      .catch((e) => e);
    expect(err).toMatchObject({ code: 'VALIDATION_ERROR', status: 400 });
    if (msg) expect(err.message).toMatch(msg);
    expect(deps.draftStore.insertDraft).not.toHaveBeenCalled();
  });

  test('studio_step 0 and 9 are the valid bounds; null and absent pass as null', async () => {
    for (const step of [0, 9, null]) {
      const deps = makeDeps();
      deps.draftStore.getDraftDoc.mockResolvedValue(null);
      deps.draftStore.insertDraft.mockImplementation(async (doc) => doc);
      const out = await createStudioDraftService(deps).saveDraft('r1', wireDraft({ studio_step: step }), {});
      expect(out.draft.studio_step).toBe(step);
    }
    const deps = makeDeps();
    deps.draftStore.getDraftDoc.mockResolvedValue(null);
    deps.draftStore.insertDraft.mockImplementation(async (doc) => doc);
    const body = wireDraft();
    delete body.studio_step;
    const out = await createStudioDraftService(deps).saveDraft('r1', body, {});
    expect(out.draft.studio_step).toBeNull();
  });

  test('DRAFT_TOO_LARGE rejects (never truncates) BEFORE any write', async () => {
    const deps = makeDeps({ env: { OKF_STUDIO_DRAFT_MAX_BYTES: '256' } });
    const err = await createStudioDraftService(deps)
      .saveDraft('r1', wireDraft({ blob: 'x'.repeat(512) }), {})
      .catch((e) => e);
    expect(err).toMatchObject({ code: 'DRAFT_TOO_LARGE', status: 400 });
    expect(deps.draftStore.insertDraft).not.toHaveBeenCalled();
    expect(deps.logger.warn).toHaveBeenCalledWith('okf.studio_draft.too_large', expect.any(Object));
  });

  test('a draft exactly at the limit is accepted', async () => {
    const state = { name: 'x', domain: 'y', source: 'crawl', source_file_id: 'f', concept_count: 1 };
    const deps = makeDeps({
      env: { OKF_STUDIO_DRAFT_MAX_BYTES: String(Buffer.byteLength(JSON.stringify(state), 'utf8')) }
    });
    deps.draftStore.getDraftDoc.mockResolvedValue(null);
    deps.draftStore.insertDraft.mockImplementation(async (doc) => doc);
    await expect(
      createStudioDraftService(deps).saveDraft('r1', { ...state, studio_step: 2 }, {})
    ).resolves.toBeTruthy();
  });

  test('clearDraft: a hit deletes, absence answers deleted:false (idempotent)', async () => {
    const hit = makeDeps();
    hit.draftStore.removeDraft.mockResolvedValue({ _key: 'r1' });
    await expect(createStudioDraftService(hit).clearDraft('r1', { actor: { sub: 's1' } })).resolves.toEqual({
      repo_id: 'r1',
      deleted: true
    });
    expect(hit.draftStore.removeDraft).toHaveBeenCalledWith('r1');

    const miss = makeDeps();
    miss.draftStore.removeDraft.mockRejectedValue(notFound());
    await expect(createStudioDraftService(miss).clearDraft('r1', {})).resolves.toEqual({
      repo_id: 'r1',
      deleted: false
    });
    expect(miss.draftStore.removeDraft.mock.calls[0][0]).toBe('r1');
  });

  describe('sweepStaleDrafts — retention', () => {
    test('dedupes the age + orphan passes; removes per key; a per-key failure never aborts', async () => {
      const deps = makeDeps();
      deps.draftStore.listAgedKeys.mockResolvedValue(['r-old', 'r-both']);
      deps.draftStore.listOrphanKeys.mockResolvedValue(['r-ghost', 'r-both']);
      deps.draftStore.removeDraft.mockImplementation(async (key) => {
        if (key === 'r-a' || key === 'r-old') throw new Error('conflict');
        return { _key: key };
      });
      const out = await createStudioDraftService(deps).sweepStaleDrafts();
      expect(out.removed).toBe(2); // r-ghost + r-both; r-old skipped
      expect(out.orphans).toBe(2);
      expect(deps.draftStore.removeDraft).toHaveBeenCalledTimes(3); // deduped: 3 unique keys
      expect(deps.logger.info).toHaveBeenCalledWith('okf.studio_draft.swept', expect.objectContaining({ removed: 2 }));
      expect(deps.stampSweep).toHaveBeenCalledTimes(1);
    });

    test('the cutoff honours OKF_STUDIO_DRAFT_TTL_DAYS', async () => {
      const deps = makeDeps({ env: { OKF_STUDIO_DRAFT_TTL_DAYS: '7' } });
      deps.draftStore.listAgedKeys.mockResolvedValue([]);
      deps.draftStore.listOrphanKeys.mockResolvedValue([]);
      const { cutoff } = await createStudioDraftService(deps).sweepStaleDrafts();
      const ageDays = (Date.now() - Date.parse(cutoff)) / (24 * 60 * 60 * 1000);
      expect(ageDays).toBeCloseTo(7, 1);
      expect(deps.draftStore.listAgedKeys).toHaveBeenCalledWith(cutoff);
    });

    test('the cutoff rides the INJECTED clock, not the wall clock', async () => {
      const fixed = new Date('2026-12-17T12:00:00.000Z');
      const deps = makeDeps({ env: { OKF_STUDIO_DRAFT_TTL_DAYS: '7' }, clock: () => fixed });
      deps.draftStore.listAgedKeys.mockResolvedValue([]);
      deps.draftStore.listOrphanKeys.mockResolvedValue([]);
      const { cutoff } = await createStudioDraftService(deps).sweepStaleDrafts();
      expect(cutoff).toBe(new Date(fixed.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString());
    });

    test('a DB failure is logged and swallowed; the latch still stamps', async () => {
      const deps = makeDeps();
      deps.draftStore.listAgedKeys.mockRejectedValue(new Error('arango down'));
      await expect(createStudioDraftService(deps).sweepStaleDrafts()).resolves.toMatchObject({ removed: 0 });
      expect(deps.logger.error).toHaveBeenCalledWith(
        'okf.studio_draft.sweep_failed',
        expect.objectContaining({ error: 'arango down' })
      );
      expect(deps.stampSweep).toHaveBeenCalledTimes(1);
    });
  });
});

describe('the arangodb studio-draft adapter', () => {
  function fakeDb() {
    const collections = {};
    const col = (name) =>
      (collections[name] ||= {
        document: jest.fn(async (k) => ({ _key: k })),
        update: jest.fn(async () => 1),
        save: jest.fn(async () => 1),
        remove: jest.fn(async () => 1),
        indexes: jest.fn(async () => [{ fields: ['updated_at'] }])
      });
    return {
      collection: (n) => col(n),
      query: jest.fn(async () => ({ all: async () => ['k1'] })),
      listCollections: async () => [{ name: 'okf_studio_drafts' }],
      createCollection: jest.fn(async () => 1)
    };
  }
  const logger = fakeLogger();

  test('the ops ensure their collection on a fresh db (the MR4mc lesson)', async () => {
    const db = fakeDb();
    db.listCollections = async () => [{ name: 'other' }]; // NO okf_studio_drafts yet
    const store = createStudioDraftStore({ getDb: async () => db, logger });
    await store.getDraftDoc('r1').catch(() => null);
    expect(db.createCollection).toHaveBeenCalledWith('okf_studio_drafts');
    expect(db.collection('okf_studio_drafts').indexes).toHaveBeenCalled();
  });

  test('the create race (1207) is tolerated; any other create error propagates', async () => {
    const race = fakeDb();
    race.listCollections = async () => []; // absent -> the create runs
    race.createCollection = jest.fn(async () => {
      throw { errorNum: 1207, message: 'duplicate name' };
    });
    const store = createStudioDraftStore({ getDb: async () => race, logger });
    await expect(store.ensureCollection(race)).resolves.toBeUndefined();

    const broken = fakeDb();
    broken.listCollections = async () => [];
    broken.createCollection = jest.fn(async () => {
      throw { errorNum: 1205, message: 'locked' };
    });
    const store2 = createStudioDraftStore({ getDb: async () => broken, logger });
    await expect(store2.ensureCollection(broken)).rejects.toMatchObject({ errorNum: 1205 });
  });

  test('ensureCollection is memoized; a fresh module graph re-ensures', async () => {
    const db = fakeDb();
    const store = createStudioDraftStore({ getDb: async () => db, logger });
    await store.ensureCollection(db);
    await store.ensureCollection(db);
    expect(db.createCollection).not.toHaveBeenCalled(); // exists already
    expect(db.collection('okf_studio_drafts').indexes).toHaveBeenCalledTimes(1); // memo
  });

  test('getDraftDoc throws the absence shape; the sweep passes carry the legacy strings', async () => {
    const db = fakeDb();
    db.collection('okf_studio_drafts').document.mockRejectedValue(
      Object.assign(new Error('no match'), { errorNum: 404 })
    );
    const store = createStudioDraftStore({ getDb: async () => db, logger });
    await expect(store.getDraftDoc('gone')).rejects.toMatchObject({ errorNum: 404 });

    await store.listAgedKeys('2026-12-01T00:00:00.000Z');
    const aged = db.query.mock.calls[0];
    expect(String(aged[0])).toContain('updated_at < @cutoff');
    expect(aged[1]).toEqual({ cutoff: '2026-12-01T00:00:00.000Z' });
    await store.listOrphanKeys();
    expect(String(db.query.mock.calls[1][0])).toContain('okf_repositories');
    expect(await store.listAgedKeys('x')).toEqual(['k1']);
  });
});
