// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Graph lifecycle (David, 2026-08-30): the serving graph is PHYSICALLY named
// `OKF_<name-slug>_v<N>` while ingested — promote at ingest; the demote arm
// has no production caller today (retract tears the graph down). Pins the
// rename/idempotency/conflict contract.

jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }
}));
jest.mock('../shared-lib/tracing', () => ({
  withSpan: jest.fn(async (name, fn) => fn({ setAttribute: jest.fn() }))
}));
jest.mock('../shared-lib/metrics', () => ({
  getMeter: () => ({ createCounter: () => ({ add: jest.fn() }) })
}));
jest.mock('../shared-lib/db-connection-service', () => {
  const mockDb = require('./mocks/arango-mock').createMockDb();
  return { getConnection: jest.fn(() => Promise.resolve(mockDb)), __mockDb: mockDb };
});
jest.mock('../services/audit-service', () => ({ writeAudit: jest.fn().mockResolvedValue(null) }));

const mockDb = require('../shared-lib/db-connection-service').__mockDb;
const { writeAudit } = require('../services/audit-service');
const { logger } = require('../shared-lib/logger');
const {
  promoteGraph,
  demoteGraph,
  renameForRepoNameChange,
  versionedGraphName,
  workingGraphName,
  GraphLifecycleError
} = require('../services/graph-lifecycle-service');

const RID = '11111111-2222-4333-8444-555555555555';
const WORKING = 'OKF_' + RID;
const SUFFIXES = ['_SOURCE', '_ENTITY', '_HAS_SOURCE', '_LINKS_TO'];

function repoDoc(overrides) {
  return Object.assign(
    {
      repo_id: RID,
      name: 'Kenya Government Services',
      version: 2,
      graph_name: WORKING,
      ingested_graph_name: null
    },
    overrides || {}
  );
}

/** Seed the member collections (the mock models the server: a collection
 * EXISTS from its creation — empty or not, #2616). */
function seedGraph(graph) {
  for (const s of SUFFIXES) {
    mockDb.collection(graph + s).save({ _key: 'x1' });
  }
}

describe('graph-lifecycle-service (versioned serving graph)', () => {
  beforeEach(() => {
    mockDb._reset();
    writeAudit.mockClear();
    logger.info.mockClear();
  });

  test('versionedGraphName: slug + version, OKF_ prefix', () => {
    expect(versionedGraphName(repoDoc())).toBe('OKF_kenya-government-services_v2');
  });

  test('workingGraphName: the graph is BORN named for the version being built', () => {
    // Fresh repo (never minted): the first concept ingest creates v1 — never
    // OKF_{repo_id} (David, 2026-08-31: created with the correct convention).
    expect(workingGraphName({ name: 'Kenya Government Services', version: 0 })).toBe(
      'OKF_kenya-government-services_v1'
    );
    // Editing states build the NEXT version (the one the next publish mints).
    for (const state of ['draft', 'register', 'review', 'approve', 'retracted']) {
      expect(workingGraphName({ name: 'Kenya Gov', version: 2, lifecycle_state: state })).toBe('OKF_kenya-gov_v3');
    }
    // Published (pending ingest) and serving content IS the current version.
    expect(workingGraphName({ name: 'Kenya Gov', version: 2, lifecycle_state: 'publish' })).toBe('OKF_kenya-gov_v2');
    expect(workingGraphName({ name: 'Kenya Gov', version: 2, lifecycle_state: 'publish', ingested_at: 'x' })).toBe(
      'OKF_kenya-gov_v2'
    );
  });

  test('promoteGraph renames the open DRAFT graph (v{n+1}) to the serving name (v{n})', async () => {
    // Retracted repo re-ingesting without edits: content is v2, and the
    // non-serving working name is the v3 draft (born right at drain).
    const DRAFT = 'OKF_kenya-government-services_v3';
    seedGraph(DRAFT);
    const out = await promoteGraph(repoDoc({ lifecycle_state: 'retracted' }));
    expect(out).toBe('OKF_kenya-government-services_v2');
    for (const s of SUFFIXES) {
      expect(mockDb._stores['OKF_kenya-government-services_v2' + s]).toBeDefined();
      expect(mockDb._stores[DRAFT + s]).toBeUndefined();
    }
    // The audit row is what the Studio history view renders — the fold
    // concentrates the three audit copies into one option table, so pin the
    // action and the transition it describes.
    expect(writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'repo.graph_promote',
        from: DRAFT,
        to: 'OKF_kenya-government-services_v2'
      })
    );
  });

  test('promoteGraph NO-OPs when the working graph is already the serving name (born right)', async () => {
    const SERVING = 'OKF_kenya-government-services_v2';
    seedGraph(SERVING); // the published/ingest-pending graph, born right
    const doc = repoDoc({ lifecycle_state: 'publish' });
    const out = await promoteGraph(doc);
    expect(out).toBe(SERVING);
    expect(mockDb._stores[SERVING + '_SOURCE'].x1).toBeDefined(); // untouched
  });

  test('promoteGraph follows the DRAIN authority after a version skew (live-caught 2026-09-01)', async () => {
    // A failed publish consumed version 1 (the mint persisted before the
    // bundle export failed) — the retry minted v2, so the serving target is
    // v2 while the concepts DRAINED into v1. The registry cannot derive v1;
    // the meta rows name it. Promote must move THAT graph.
    const DRAINED = 'OKF_drain-probe_v1';
    seedGraph(DRAINED);
    // The first db.query in promoteGraph is the drain-authority read.
    mockDb.query.mockResolvedValueOnce({ all: async () => [DRAINED] });
    const doc = repoDoc({
      name: 'Drain Probe',
      version: 2,
      lifecycle_state: 'publish',
      ingested_graph_name: null
    });
    const out = await promoteGraph(doc);
    expect(out).toBe('OKF_drain-probe_v2');
    expect(mockDb._stores['OKF_drain-probe_v2_SOURCE'].x1).toBeDefined(); // the DATA moved
    expect(mockDb._stores[DRAINED + '_SOURCE']).toBeUndefined();
  });

  test('the DRAIN authority wins over the legacy OKF_{repo_id} anchor when BOTH exist', async () => {
    // The fold hoisted the legacy pre-convention anchor into ONE shared line
    // (appended after the caller's candidates). It must stay LAST: resolution
    // takes the FIRST candidate whose collections exist, so an anchor in front
    // would let a legacy graph win over the drain authority — the live-caught
    // 2026-09-01 skew.
    const DRAINED = 'OKF_drain-probe_v1';
    seedGraph(DRAINED);
    // The legacy anchor graph (OKF_{repo_id}), carrying its own document so the
    // two are told apart.
    for (const s of SUFFIXES) mockDb.collection(WORKING + s).save({ _key: 'legacy1' });
    mockDb.query.mockResolvedValueOnce({ all: async () => [DRAINED] }); // the drain-authority read
    const doc = repoDoc({
      name: 'Drain Probe',
      version: 2,
      lifecycle_state: 'publish',
      ingested_graph_name: null
    });
    const out = await promoteGraph(doc);
    expect(out).toBe('OKF_drain-probe_v2');
    expect(mockDb._stores['OKF_drain-probe_v2_SOURCE'].x1).toBeDefined(); // the DRAINED data moved
    expect(mockDb._stores['OKF_drain-probe_v2_SOURCE'].legacy1).toBeUndefined();
    expect(mockDb._stores[WORKING + '_SOURCE'].legacy1).toBeDefined(); // the legacy graph untouched
  });

  test('the legacy OKF_{repo_id} anchor is the FALLBACK when no drain or born-right name exists', async () => {
    // A pre-born-right repo's data lives ONLY under OKF_{repo_id}: no meta
    // rows, no born-right name. The anchor candidate is what finds it — delete
    // the candidate and the rename silently moves nothing while the registry
    // already names the new graph.
    seedGraph(WORKING);
    mockDb.query.mockResolvedValueOnce({ all: async () => [] }); // drain-authority read: no rows
    const out = await promoteGraph(repoDoc({ lifecycle_state: 'publish', ingested_graph_name: null }));
    expect(out).toBe('OKF_kenya-government-services_v2');
    // Assert the collection first: this case is the anti-mutation gate for the
    // anchor candidate, so its failure must NAME the collection that was not
    // created — not die on a TypeError while reading `.x1`.
    expect(mockDb._stores['OKF_kenya-government-services_v2_SOURCE']).toBeDefined();
    expect(mockDb._stores['OKF_kenya-government-services_v2_SOURCE'].x1).toBeDefined(); // the legacy DATA moved
    expect(mockDb._stores[WORKING + '_SOURCE']).toBeUndefined();
  });

  test('promoteGraph with NO graph content creates NO definition (born at ingest — David 2026-09-09)', async () => {
    // No seeding: the member collections were never CREATED — the mock
    // models the server, where a collection exists from its creation (empty
    // or not, #2616), so an absent collection is absent. Nothing moves,
    // nothing is created: the graph is born at drain time (dataprep
    // ensure-graph), never before.
    const out = await promoteGraph(repoDoc({ lifecycle_state: 'retracted' }));
    expect(out).toBe('OKF_kenya-government-services_v2');
    expect(mockDb.createGraph).not.toHaveBeenCalled();
  });

  test('an EMPTY created graph still gets a definition — the content test asks about EXISTENCE (#2664)', async () => {
    // The member collections were CREATED but hold no document: dataprep's
    // ensure-graph creates them at the FIRST kick, and the drain can fail
    // right after. The production content test asks whether the collections
    // EXIST, so it answers "the repo has content" — and the definition is
    // recreated for a graph with zero documents. That is the bare shell the
    // "born at ingest" comment forbids; tracked as #2664. This pins the
    // behaviour AS IT STANDS: when #2664 is fixed this assertion turns RED
    // (createGraph no longer called) and must be INVERTED, not deleted.
    const DRAFT = 'OKF_kenya-government-services_v3';
    for (const s of SUFFIXES) mockDb.createCollection(DRAFT + s);
    const out = await promoteGraph(repoDoc({ lifecycle_state: 'retracted' }));
    expect(out).toBe('OKF_kenya-government-services_v2');
    expect(mockDb.createGraph).toHaveBeenCalled();
  });

  test('promoteGraph tolerates the edge rewrite hitting MISSING collections (1203 — the settle wedge, 2026-11-03)', async () => {
    // A never-ingested repo (every concept failed before dataprep created
    // anything): the endpoint rewrite queries edge collections that DO NOT
    // exist, and ArangoDB raises 1203 'collection or view not found' — the
    // COLLECTION-level absence, a different errorNum than the document-level
    // isArangoNotFound covers. Missing that spelling threw every settle of a
    // fully-failed first drain: the drain flag stuck true, re-ingest 409'd on
    // the same flag, the repo bricked for recovery. The rewrite must treat
    // collection absence as the fresh-graph case its continue was written
    // for. (The test above passes vacuously against this shape — the mock's
    // query never raised the error production raises; this one pins it.)
    // Reject ONLY the edge-rewrite queries (FOR e IN ...) — the other queries
    // in the flow target okf_concepts_meta, which always exists.
    const missing1203 = Object.assign(
      new Error('collection or view not found: name: OKF_kenya-government-services_v2_HAS_SOURCE'),
      { errorNum: 1203 }
    );
    mockDb.query.mockImplementation((q) => {
      const text = typeof q === 'string' ? q : q && q.query ? String(q.query) : '';
      if (text.includes('FOR e IN')) return Promise.reject(missing1203);
      return Promise.resolve({ all: async () => [] });
    });
    const out = await promoteGraph(repoDoc({ lifecycle_state: 'publish' }));
    expect(out).toBe('OKF_kenya-government-services_v2'); // the settle can complete

    // A genuine fault (not absence) on the rewrite still propagates.
    mockDb.query.mockImplementation((q) => {
      const text = typeof q === 'string' ? q : q && q.query ? String(q.query) : '';
      if (text.includes('FOR e IN')) {
        return Promise.reject(Object.assign(new Error('arango gateway 503'), { errorNum: 503 }));
      }
      return Promise.resolve({ all: async () => [] });
    });
    const err = await promoteGraph(repoDoc({ lifecycle_state: 'publish' })).catch((e) => e);
    expect(err.errorNum).toBe(503);
  });

  test('GRAPH_NAME_CONFLICT: a foreign graph owns the target name → 409, stores untouched', async () => {
    const DRAFT = 'OKF_kenya-government-services_v3';
    seedGraph(DRAFT);
    // A DIFFERENT repo that happens to carry the same name+version → same
    // serving name — the collision the guard exists for.
    seedGraph('OKF_kenya-government-services_v2');
    const doc = repoDoc({ lifecycle_state: 'retracted', ingested_graph_name: null });
    const err = await promoteGraph(doc).catch((e) => e);
    expect(err).toBeInstanceOf(GraphLifecycleError);
    expect(err.code).toBe('GRAPH_NAME_CONFLICT');
    expect(mockDb._stores['OKF_kenya-government-services_v2_SOURCE'].x1).toBeDefined(); // foreign data untouched
    expect(mockDb._stores[DRAFT + '_SOURCE']).toBeDefined(); // own data unmoved
  });

  test('promoteGraph issues the canonical endpoint rewrite for both edge collections', async () => {
    const DRAFT = 'OKF_kenya-government-services_v3';
    seedGraph(DRAFT);
    await promoteGraph(repoDoc({ lifecycle_state: 'retracted' }));
    const rewrites = mockDb.query.mock.calls.filter((c) => String(c[0]).includes('PARSE_IDENTIFIER'));
    expect(rewrites.length).toBe(2); // _HAS_SOURCE + _LINKS_TO
    expect(rewrites[0][0]).toContain('CONCAT(@toFrom');
    // The endpoints are written canonically from the fixed edge shapes —
    // HAS_SOURCE: ENTITY->SOURCE, LINKS_TO: ENTITY->ENTITY.
    expect(rewrites[0][1]).toMatchObject({
      from: DRAFT,
      legacy: WORKING,
      toFrom: 'OKF_kenya-government-services_v2_ENTITY',
      toTo: 'OKF_kenya-government-services_v2_SOURCE'
    });
    expect(rewrites[1][1]).toMatchObject({
      toFrom: 'OKF_kenya-government-services_v2_ENTITY',
      toTo: 'OKF_kenya-government-services_v2_ENTITY'
    });
  });

  test('demoteGraph renames the serving graph to the OPEN DRAFT (v{n+1})', async () => {
    const TARGET = 'OKF_kenya-government-services_v2';
    const DRAFT = 'OKF_kenya-government-services_v3';
    seedGraph(TARGET);
    const out = await demoteGraph(repoDoc({ ingested_graph_name: TARGET }));
    expect(out).toBe(DRAFT);
    for (const s of SUFFIXES) {
      expect(mockDb._stores[DRAFT + s]).toBeDefined();
      expect(mockDb._stores[TARGET + s]).toBeUndefined();
    }
    expect(writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'repo.graph_demote', from: TARGET, to: DRAFT })
    );
  });

  test('demoteGraph heals a partial prior demote (leftover draft targets are drop-safe)', async () => {
    const TARGET = 'OKF_kenya-government-services_v2';
    const DRAFT = 'OKF_kenya-government-services_v3';
    seedGraph(TARGET);
    seedGraph(DRAFT); // leftover from a crashed demote — the draft name is repo-private
    const out = await demoteGraph(repoDoc({ ingested_graph_name: TARGET }));
    expect(out).toBe(DRAFT);
    // The leftover draft collection was replaced by the serving data.
    expect(mockDb._stores[DRAFT + '_SOURCE'].x1).toBeDefined();
    expect(mockDb._stores[TARGET + '_SOURCE']).toBeUndefined();
  });

  test('renameForRepoNameChange moves the graph to the NEW slug (David, 2026-09-02)', async () => {
    const OLD = 'OKF_kenya-government-services_v3';
    const NEW = 'OKF_ke-services_v3';
    seedGraph(OLD);
    // The first db.query in the rename is the drain-authority read — the meta
    // rows still name the OLD slug (the registry is already updated).
    mockDb.query.mockResolvedValueOnce({ all: async () => [OLD] });
    const repo = repoDoc({ name: 'KE Services', version: 2, lifecycle_state: 'approve' });
    const out = await renameForRepoNameChange(repo, 'Kenya Government Services');
    expect(out).toBe(NEW);
    for (const s of SUFFIXES) {
      expect(mockDb._stores[NEW + s]).toBeDefined(); // the DATA moved
      expect(mockDb._stores[OLD + s]).toBeUndefined();
    }
    expect(writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'repo.graph_rename', from: OLD, to: NEW })
    );
  });

  test('renameForRepoNameChange NO-OPs when the slug is unchanged (case-only edit)', async () => {
    const G = 'OKF_kenya-government-services_v3';
    seedGraph(G);
    const repo = repoDoc({ name: 'Kenya Government SERVICES', version: 2, lifecycle_state: 'approve' });
    const auditCalls = writeAudit.mock.calls.length;
    const logCalls = logger.info.mock.calls.length;
    const out = await renameForRepoNameChange(repo, 'Kenya Government Services');
    expect(out).toBe(G);
    expect(mockDb._stores[G + '_SOURCE'].x1).toBeDefined(); // untouched
    // The no-op writes NOTHING: no audit row (the Studio history view renders
    // them) and no log line. This is what the noOpWhenSame knob decides.
    expect(writeAudit).toHaveBeenCalledTimes(auditCalls);
    expect(logger.info).toHaveBeenCalledTimes(logCalls);
  });

  test('renameForRepoNameChange refuses a target slug owned by another repo (fail closed)', async () => {
    // The repo's OWN graph was never ingested (no source graph), and
    // "KE-Services" normalizes to the same slug as "KE Services" — a distinct
    // repo already lives at that graph name.
    seedGraph('OKF_ke-services_v3');
    const repo = repoDoc({ name: 'KE Services', version: 2, lifecycle_state: 'approve' });
    const err = await renameForRepoNameChange(repo, 'Kenya Government Services').catch((e) => e);
    expect(err).toBeInstanceOf(GraphLifecycleError);
    expect(err.code).toBe('GRAPH_NAME_CONFLICT');
    expect(mockDb._stores['OKF_ke-services_v3_SOURCE'].x1).toBeDefined(); // foreign data untouched
  });
});

describe('BORN AT INGEST (David 2026-09-09): no empty graph shells', () => {
  test('renameForRepoNameChange of a never-ingested repo spawns NO shell definition', async () => {
    // No seedGraph: the repo has no graph content (never ingested). The
    // rename is pure metadata — no collections move, no definition is created.
    mockDb.query.mockResolvedValueOnce({ all: async () => [] }); // drain-authority read
    const repo = repoDoc({ name: 'Fresh Wiki Crawl', version: 1, lifecycle_state: 'draft' });
    const out = await renameForRepoNameChange(repo, 'Wiki Crawl');
    expect(out).toMatch(/^OKF_fresh-wiki-crawl_v\d+$/);
    expect(mockDb.createGraph).not.toHaveBeenCalled();
  });

  test('renameForRepoNameChange of a RETRACTED repo (graph dropped) also spawns NO shell', async () => {
    mockDb.query.mockResolvedValueOnce({ all: async () => [] });
    const repo = repoDoc({ name: 'Retracted Wiki', version: 2, lifecycle_state: 'retracted' });
    const out = await renameForRepoNameChange(repo, 'Wiki');
    expect(out).toMatch(/^OKF_retracted-wiki_v\d+$/);
    expect(mockDb.createGraph).not.toHaveBeenCalled();
  });
});
