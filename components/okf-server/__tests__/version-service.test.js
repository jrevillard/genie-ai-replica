// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Story 2.9.7 T2 — version mint (ADR-031): repo-level monotonic counter +
// immutable okf_versions manifest + okf:v{N} tag. Red-green: FAILS before
// services/version-service.js exists.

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
jest.mock('../src/domain/audit/service', () => ({
  createAuditService: () => ({
    writeAudit: jest.fn().mockResolvedValue(null)
  })
}));
jest.mock('../src/domain/concept-meta/service', () => {
  const real = jest.requireActual('../src/domain/concept-meta/service');
  return {
    DRAIN_CLAIM_RESET: real.DRAIN_CLAIM_RESET,
    createConceptMetaService: () => ({
      writeManifest: jest.fn().mockResolvedValue(null)
    })
  };
});

const mockDb = require('../shared-lib/db-connection-service').__mockDb;
const versionService = require('../src/host/composition').versionService;
const { writeAudit } = require('../src/host/composition').auditService;
const { writeManifest } = require('../src/host/composition').conceptMetaService;
// The stale-Pending reconcile's flip — spied so the tests observe the
// DECISION (flip vs defer) instead of inferring it from the mockDb query
// order. The composition memoizes the service, so this is the same object
// the version service holds as its `backingFiles` dep.
const backingFiles = require('../src/host/composition').backingFileService;

const REPO = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function seedRepo(extra = {}) {
  return mockDb.collection('okf_repositories').save({
    _key: REPO,
    repo_id: REPO,
    name: 'Versioned Repo',
    domain: 'smoke',
    graph_name: `OKF_${REPO}`,
    version: null,
    deleted_at: null,
    pii_scan_status: 'complete', // publish gate pre-requisite (Story 4.8-amend)
    ...extra
  });
}
function seedMeta(concept_id, content_hash) {
  return mockDb.collection('okf_concepts_meta').save({
    _key: `${REPO}_${concept_id}`,
    repo_id: REPO,
    concept_id,
    title: `Title ${concept_id}`,
    content_hash,
    index_status: 'indexed'
  });
}

/** The service queries via db.query (AQL strings) — program the cursor.
 * The mint's FIRST query is the D1 gate (Pending bundle-zip files — legacy
 * single-file repos; re-scoped 2026-09-04: an active drain is a repo-FIELD
 * read, not a query). Auto-prepend [] so every programmed row goes to the
 * snapshot query, and append the modification-ledger query ([] — no
 * remediations recorded). */
function programQuery(rows, ledgerRows = []) {
  mockDb.query.mockResolvedValueOnce({ all: async () => [] }); // gate: no Pending bundle zips
  mockDb.query.mockResolvedValueOnce({ all: async () => rows });
  mockDb.query.mockResolvedValueOnce({ all: async () => ledgerRows });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockDb._reset();
});

describe('versionService.mintVersion (ADR-031: repo-level, monotonic, INSERT-only)', () => {
  test('first mint: null → 1, manifest snapshotted with stored hashes, repo bumped + tagged', async () => {
    seedRepo();
    seedMeta('index', 'hash-index');
    seedMeta('bad_concept', 'hash-bad');
    programQuery([
      { concept_id: 'bad_concept', title: 'Title bad_concept', content_hash: 'hash-bad', index_status: 'indexed' },
      { concept_id: 'index', title: 'Title index', content_hash: 'hash-index', index_status: 'indexed' }
    ]);
    const result = await versionService.mintVersion(
      REPO,
      { trigger: 'crawl', source_ref: 'https://example.gov' },
      { sub: 'steward-1' }
    );
    expect(result).toMatchObject({
      repo_id: REPO,
      bundle_version: 1,
      okf_tag: 'okf:v1',
      concept_count: 2,
      manifest_key: `${REPO}_1`
    });
    // Manifest: immutable shape, hashes READ from meta (never recomputed)
    const manifest = mockDb._stores.okf_versions[`${REPO}_1`];
    expect(manifest).toMatchObject({
      repo_id: REPO,
      bundle_version: 1,
      okf_tag: 'okf:v1',
      trigger: 'crawl',
      source_ref: 'https://example.gov',
      curator: 'steward-1',
      concept_count: 2
    });
    expect(manifest.concepts).toEqual([
      { concept_id: 'bad_concept', title: 'Title bad_concept', content_hash: 'hash-bad', index_status: 'indexed' },
      { concept_id: 'index', title: 'Title index', content_hash: 'hash-index', index_status: 'indexed' }
    ]);
    // Repo doc: version + tag stamped (mint is the SOLE writer)
    const repo = mockDb._stores.okf_repositories[REPO];
    expect(repo.version).toBe(1);
    expect(repo.okf_tag).toBe('okf:v1');
    expect(repo.version_minted_at).toEqual(manifest.minted_at);
    expect(writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'repo.version_mint',
        actor: 'steward-1',
        repo_id: REPO,
        version: 1,
        okf_tag: 'okf:v1'
      })
    );
  });

  test('per-version modification ledger rides the manifest (David, 2026-09-09)', async () => {
    seedRepo();
    programQuery(
      [],
      [
        {
          concept_id: 'alphabet_inc',
          action: 'redact',
          type: 'PERSON',
          where: 'body',
          before: 'John Smith',
          after: 'REDACTED',
          at: '2026-09-09T10:00:00.000Z',
          actor: 'steward-1'
        },
        {
          concept_id: 'alphabet_inc',
          action: 'accept',
          type: 'DATE_TIME',
          where: 'body',
          before: '2009',
          after: null,
          at: '2026-09-09T11:00:00.000Z',
          actor: 'steward-1'
        }
      ]
    );
    await versionService.mintVersion(REPO);
    const mods = mockDb._stores.okf_versions[REPO + '_1'].pii_modifications;
    expect(mods.total_delta).toBe(2);
    expect(mods.by_action).toEqual({ redact: 1, accept: 1 });
    expect(mods.by_concept).toEqual([{ concept_id: 'alphabet_inc', n: 2 }]);
    expect(mods.recent).toHaveLength(2);
    expect(mods.truncated).toBe(false);
  });

  test('subsequent mint: 1 → 2 (re-crawl ⇒ N+1 of the SAME repo — D-V4)', async () => {
    seedRepo({ version: 1, okf_tag: 'okf:v1' });
    programQuery([{ concept_id: 'x', title: 'X', content_hash: 'h', index_status: 'indexed' }]);
    const result = await versionService.mintVersion(REPO, { trigger: 'crawl' });
    expect(result.bundle_version).toBe(2);
    expect(result.okf_tag).toBe('okf:v2');
    expect(mockDb._stores.okf_repositories[REPO].version).toBe(2);
  });

  test('unknown repo → 404 REPO_NOT_FOUND', async () => {
    await expect(versionService.mintVersion('00000000-0000-4000-8000-000000000000')).rejects.toMatchObject({
      code: 'REPO_NOT_FOUND',
      status: 404
    });
  });

  test('soft-deleted repo → 404 (no minting tombstones)', async () => {
    seedRepo({ deleted_at: '2026-08-16T00:00:00Z' });
    await expect(versionService.mintVersion(REPO)).rejects.toMatchObject({ code: 'REPO_NOT_FOUND', status: 404 });
  });

  test('invalid trigger → 400 VALIDATION_ERROR', async () => {
    seedRepo();
    await expect(versionService.mintVersion(REPO, { trigger: 'oops' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      status: 400
    });
  });

  test('concurrent-mint race → self-heals: manifest-first collision reconciles the counter and mints N+2', async () => {
    seedRepo({ version: 4 });
    programQuery([{ concept_id: 'x', title: 'X', content_hash: 'h', index_status: 'indexed' }]);
    programQuery([{ concept_id: 'x', title: 'X', content_hash: 'h', index_status: 'indexed' }]);
    // First save collides; the ledger ALREADY holds manifest 5 (a concurrent
    // winner OR a crashed mint that committed before the counter bump). The
    // mint must reconcile to 5 and mint 6 — never throw raw.
    const versionsHandle = mockDb.collection('okf_versions');
    const realSave = versionsHandle.save.getMockImplementation();
    let collided = false;
    versionsHandle.save.mockImplementation(async (doc) => {
      if (!collided) {
        collided = true;
        await mockDb.collection('okf_versions').save({
          _key: REPO + '_5',
          repo_id: REPO,
          bundle_version: 5,
          okf_tag: 'okf:v5',
          concept_count: 1,
          concepts: []
        });
        const e = new Error('unique constraint violated');
        e.errorNum = 1210;
        e.code = 409;
        throw e;
      }
      return realSave(doc);
    });
    const result = await versionService.mintVersion(REPO);
    expect(result.bundle_version).toBe(6);
    expect(result.okf_tag).toBe('okf:v6');
    expect(mockDb._stores.okf_repositories[REPO].version).toBe(6);
  });
});

describe('versionService.mintVersion — review fixes (2026-08-17)', () => {
  // The stale-Pending reconcile's flip, spied for the D1 tests below (the
  // composition memoizes the service, so this is the dep the mint holds).
  // Default: resolve empty — the real flip enumerates doc-repo, which the
  // unit env does not carry, so the real call fails into the same
  // caught-and-logged shape. The file-level beforeEach already cleared the
  // call counts; this restores the resolve the clear also kept.
  const markIngestedSpy = jest.spyOn(backingFiles, 'markIngested');
  beforeEach(() => markIngestedSpy.mockResolvedValue({ repo_id: REPO, marked: [], skipped: 0, failed: [] }));

  test('D1 (re-scoped, import ≠ RAG): parsed meta rows NEVER block the mint — imports do not drain pre-ingest', async () => {
    seedRepo({ version: 2 });
    // A concept still sitting at index_status='parsed' is the NORMAL pre-ingest
    // state (nothing is chunked until the Ingest transition) — mint proceeds.
    programQuery([{ concept_id: 'pending-one', title: 'P', content_hash: 'h', index_status: 'parsed' }]);
    const result = await versionService.mintVersion(REPO);
    expect(result.bundle_version).toBe(3);
    expect(mockDb._stores.okf_versions[REPO + '_3'].concepts[0].index_status).toBe('parsed');
  });

  test('D1: a Pending zip with nothing in flight is stale — mint proceeds (reconcile is best-effort)', async () => {
    seedRepo({ version: 2 });
    mockDb.query.mockResolvedValueOnce({ all: async () => [1] }); // Pending zip present
    // The stale-zip reconcile runs outside the gate; its doc-repo PATCH is
    // best-effort (no doc-repo in unit tests → caught + logged).
    mockDb.query.mockResolvedValueOnce({
      all: async () => [{ concept_id: 'x', title: 'X', content_hash: 'h', index_status: 'indexed' }]
    });
    mockDb.query.mockResolvedValueOnce({ all: async () => [] }); // modification ledger: none
    const result = await versionService.mintVersion(REPO, { trigger: 'manual' });
    expect(result.bundle_version).toBe(3);
    expect(markIngestedSpy).toHaveBeenCalled();
  });

  // THE IN-FLIGHT SIGNAL IS THE CONVERSION LEASE (issue #1731). The record
  // is MERGE-patched by THREE writers (crawl, documents import, zip import),
  // so no field-presence heuristic can name the live one — a concurrent
  // crawl's start patch erases the zip's `concepts_total` marker, and a
  // dead record keeps a marker alive through the MERGE. The lease
  // (`conversion_liveness`, #2482) is stamped by EVERY writer (the zip path
  // included — its import now holds the shared conversion reservation) and
  // renewed by a heartbeat, so "a live run" is ONE predicate: the record is
  // non-terminal AND its lease names a holder whose stamp is inside the
  // freshness window. The freshness bound is TWO-SIDED: a stamp far in the
  // future (clock skew, a bogus writer) proves no more than a stale one.
  // The decision is taken on a FRESH record read AFTER the Pending probe —
  // the mint's top-of-run snapshot predates the probe, so a run that starts
  // inside that window was invisible to the old snapshot-based check
  // (#1731 defect 2).
  test('D1: a Pending zip of an import IN FLIGHT (fresh lease) is not a stale marker — the mint does not reconcile it', async () => {
    seedRepo({
      version: 2,
      conversion: { status: 'adding', concepts_total: 5, started_at: new Date().toISOString() },
      conversion_liveness: { instance: 'other-replica:1', at: new Date().toISOString() }
    });
    mockDb.query.mockResolvedValueOnce({ all: async () => [1] }); // Pending zip present
    mockDb.query.mockResolvedValueOnce({
      all: async () => [{ concept_id: 'x', title: 'X', content_hash: 'h', index_status: 'indexed' }]
    });
    mockDb.query.mockResolvedValueOnce({ all: async () => [] }); // modification ledger: none
    const result = await versionService.mintVersion(REPO, { trigger: 'manual' });
    expect(result.bundle_version).toBe(3);
    expect(markIngestedSpy).not.toHaveBeenCalled();
  });

  // The mint never holds the conversion lease itself, so an OWN-instance
  // stamp is as live as a foreign one here: it names an import running in
  // THIS process (the in-process reservation is that run's lock, but the
  // mint does not read it — the lease is the one signal it shares with the
  // writers).
  test('D1: an OWN-instance fresh lease defers the reconcile the same way (the mint holds no lease)', async () => {
    seedRepo({
      version: 2,
      conversion: { status: 'adding', concepts_total: 5, started_at: new Date().toISOString() },
      conversion_liveness: { instance: 'this-host:1', at: new Date().toISOString() }
    });
    mockDb.query.mockResolvedValueOnce({ all: async () => [1] }); // Pending zip present
    mockDb.query.mockResolvedValueOnce({
      all: async () => [{ concept_id: 'x', title: 'X', content_hash: 'h', index_status: 'indexed' }]
    });
    mockDb.query.mockResolvedValueOnce({ all: async () => [] }); // modification ledger: none
    const result = await versionService.mintVersion(REPO, { trigger: 'manual' });
    expect(result.bundle_version).toBe(3);
    expect(markIngestedSpy).not.toHaveBeenCalled();
  });

  // Nothing renews a lease whose holder CRASHED, and the strand sweep
  // closes the crashed run's record — until then the STALE lease is the
  // proof the holder is gone, so the reconcile runs (its Pending bundle is
  // exactly the stale marker the reconcile exists for).
  test('D1: a non-terminal record whose lease went STALE is a crashed run — the reconcile runs', async () => {
    seedRepo({
      version: 2,
      conversion: { status: 'adding', concepts_total: 5, started_at: new Date().toISOString() },
      conversion_liveness: {
        instance: 'other-replica:1',
        at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()
      }
    });
    mockDb.query.mockResolvedValueOnce({ all: async () => [1] }); // Pending zip present
    mockDb.query.mockResolvedValueOnce({
      all: async () => [{ concept_id: 'x', title: 'X', content_hash: 'h', index_status: 'indexed' }]
    });
    mockDb.query.mockResolvedValueOnce({ all: async () => [] }); // modification ledger: none
    const result = await versionService.mintVersion(REPO, { trigger: 'manual' });
    expect(result.bundle_version).toBe(3);
    expect(markIngestedSpy).toHaveBeenCalled();
  });

  test('D1: a record with NO lease is not proven alive — the reconcile runs', async () => {
    seedRepo({ version: 2, conversion: { status: 'adding', concepts_total: 5 } });
    mockDb.query.mockResolvedValueOnce({ all: async () => [1] }); // Pending zip present
    mockDb.query.mockResolvedValueOnce({
      all: async () => [{ concept_id: 'x', title: 'X', content_hash: 'h', index_status: 'indexed' }]
    });
    mockDb.query.mockResolvedValueOnce({ all: async () => [] }); // modification ledger: none
    const result = await versionService.mintVersion(REPO, { trigger: 'manual' });
    expect(result.bundle_version).toBe(3);
    expect(markIngestedSpy).toHaveBeenCalled();
  });

  test('D1: an UNPARSABLE lease stamp is not proven alive either — the reconcile runs', async () => {
    // Date.parse(garbage) is NaN; a truthy-NaN slip would silently keep the
    // skip active forever on a corrupted record.
    seedRepo({
      version: 2,
      conversion: { status: 'adding', concepts_total: 5, started_at: 'not-a-date' },
      conversion_liveness: { instance: 'other-replica:1', at: 'not-a-date' }
    });
    mockDb.query.mockResolvedValueOnce({ all: async () => [1] }); // Pending zip present
    mockDb.query.mockResolvedValueOnce({
      all: async () => [{ concept_id: 'x', title: 'X', content_hash: 'h', index_status: 'indexed' }]
    });
    mockDb.query.mockResolvedValueOnce({ all: async () => [] }); // modification ledger: none
    const result = await versionService.mintVersion(REPO, { trigger: 'manual' });
    expect(result.bundle_version).toBe(3);
    expect(markIngestedSpy).toHaveBeenCalled();
  });

  test('D1: a lease stamp far in the FUTURE proves no more than a stale one — the reconcile runs', async () => {
    // The bound is two-sided: a clock-skewed or bogus writer must not be able
    // to hold the reconcile off for the whole skew window.
    seedRepo({
      version: 2,
      conversion: { status: 'adding', concepts_total: 5, started_at: new Date().toISOString() },
      conversion_liveness: {
        instance: 'other-replica:1',
        at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
      }
    });
    mockDb.query.mockResolvedValueOnce({ all: async () => [1] }); // Pending zip present
    mockDb.query.mockResolvedValueOnce({
      all: async () => [{ concept_id: 'x', title: 'X', content_hash: 'h', index_status: 'indexed' }]
    });
    mockDb.query.mockResolvedValueOnce({ all: async () => [] }); // modification ledger: none
    const result = await versionService.mintVersion(REPO, { trigger: 'manual' });
    expect(result.bundle_version).toBe(3);
    expect(markIngestedSpy).toHaveBeenCalled();
  });

  // A TERMINAL record never defers, lease or not: the run closed (or the
  // sweep closed it for a crashed holder), so its Pending bundle is stale
  // by the record's own account. A fresh lease residue beside a terminal
  // record is a leftover, not a holder.
  test('D1: a TERMINAL record with a fresh lease residue does not defer the reconcile', async () => {
    seedRepo({
      version: 2,
      conversion: { status: 'failed', started_at: new Date().toISOString() },
      conversion_liveness: { instance: 'other-replica:1', at: new Date().toISOString() }
    });
    mockDb.query.mockResolvedValueOnce({ all: async () => [1] }); // Pending zip present
    mockDb.query.mockResolvedValueOnce({
      all: async () => [{ concept_id: 'x', title: 'X', content_hash: 'h', index_status: 'indexed' }]
    });
    mockDb.query.mockResolvedValueOnce({ all: async () => [] }); // modification ledger: none
    const result = await versionService.mintVersion(REPO, { trigger: 'manual' });
    expect(result.bundle_version).toBe(3);
    expect(markIngestedSpy).toHaveBeenCalled();
  });

  // The deferral trade-off (documented on #1731): ANY live conversion on the
  // repository defers the reconcile — the lease cannot tell WHICH writer
  // holds it, only that one does. A crawl running on a repo whose record
  // carries its fresh lease therefore also defers a reconcile that the old
  // concepts_total heuristic ran mid-crawl; the bundle is reconciled at the
  // next mint after the conversion closes. Deferral is bounded (a
  // conversion runs minutes) and flipping a LIVE import's bundle — the
  // defect the signal exists to prevent — is not recoverable, so the safe
  // side is the one the rule picks. A record WITHOUT a lease is never
  // proven alive, whichever writer wrote it.
  test.each([
    ['a live CRAWL record (fresh lease)', { status: 'adding', bytes_done: 10, pages_done: 2 }, true],
    [
      'a live crawl record whose lease write never landed',
      { status: 'adding', bytes_done: 10, pages_done: 2 },
      false
    ]
  ])('D1: %s — defers only when its lease proves the holder alive', async (_label, conversion, leased) => {
    seedRepo({
      version: 2,
      conversion,
      ...(leased ? { conversion_liveness: { instance: 'other-replica:1', at: new Date().toISOString() } } : {})
    });
    mockDb.query.mockResolvedValueOnce({ all: async () => [1] }); // Pending zip present
    mockDb.query.mockResolvedValueOnce({
      all: async () => [{ concept_id: 'x', title: 'X', content_hash: 'h', index_status: 'indexed' }]
    });
    mockDb.query.mockResolvedValueOnce({ all: async () => [] }); // modification ledger: none
    const result = await versionService.mintVersion(REPO, { trigger: 'manual' });
    expect(result.bundle_version).toBe(3);
    if (leased) expect(markIngestedSpy).not.toHaveBeenCalled();
    else expect(markIngestedSpy).toHaveBeenCalled();
  });

  // The decision is read from the record AT RECONCILE TIME, not from the
  // mint's top-of-run snapshot (#1731 defect 2): the Pending probe runs
  // FIRST, and only then is the record re-read and judged. A run that
  // started between the snapshot and the probe is therefore SEEN.
  test('D1: the Pending probe runs before the fresh-record decision (a run starting inside the snapshot window is seen)', async () => {
    seedRepo({
      version: 2,
      conversion: { status: 'adding', concepts_total: 5, started_at: new Date().toISOString() },
      conversion_liveness: { instance: 'other-replica:1', at: new Date().toISOString() }
    });
    mockDb.query.mockResolvedValueOnce({ all: async () => [1] }); // Pending zip present — the probe RAN
    mockDb.query.mockResolvedValueOnce({
      all: async () => [{ concept_id: 'x', title: 'X', content_hash: 'h', index_status: 'indexed' }]
    });
    mockDb.query.mockResolvedValueOnce({ all: async () => [] }); // modification ledger: none
    const result = await versionService.mintVersion(REPO, { trigger: 'manual' });
    expect(result.bundle_version).toBe(3);
    expect(mockDb.query.mock.calls[0][0]).toContain("dataprep.status == 'Pending'");
    expect(markIngestedSpy).not.toHaveBeenCalled();
  });

  test('D1: mint proceeds when no Pending files exist', async () => {
    seedRepo({ version: 2 });
    programQuery([{ concept_id: 'x', title: 'X', content_hash: 'h', index_status: 'indexed' }]); // gates [](auto) + snapshot
    const result = await versionService.mintVersion(REPO);
    expect(result.bundle_version).toBe(3);
  });

  test('D1: refuses mint while a RAG drain is ACTIVE (rag_drain_active, armed at ingest) → 409', async () => {
    seedRepo({ version: 2, rag_drain_active: true });
    await expect(versionService.mintVersion(REPO)).rejects.toMatchObject({
      code: 'DRAIN_IN_PROGRESS',
      status: 409
    });
    expect(mockDb._stores.okf_repositories[REPO].version).toBe(2); // no bump
    expect(mockDb.query).not.toHaveBeenCalled(); // a repo-FIELD read, not a query
  });

  test('B+C+E follow-up: mint REFRESHES okf_bundle_manifest with the minted version', async () => {
    seedRepo({ version: 1, cloned_from: { repo_id: 'src', version: 1 } });
    programQuery([{ concept_id: 'x', title: 'X', content_hash: 'h', index_status: 'indexed' }]);
    const result = await versionService.mintVersion(REPO, { trigger: 'publish' });
    expect(result.bundle_version).toBe(2);
    expect(writeManifest).toHaveBeenCalledWith(REPO, 2, { repo_id: 'src', version: 1 });
  });

  test('B+C+E follow-up: a manifest refresh failure does NOT fail the mint (isolated)', async () => {
    seedRepo({ version: 1 });
    writeManifest.mockRejectedValueOnce(new Error('manifest store down'));
    programQuery([{ concept_id: 'x', title: 'X', content_hash: 'h', index_status: 'indexed' }]);
    const result = await versionService.mintVersion(REPO, { trigger: 'publish' });
    expect(result.bundle_version).toBe(2); // mint succeeded despite the refresh failure
    expect(mockDb._stores.okf_repositories[REPO].version).toBe(2);
  });

  test('PUBLISH GATE (re-scoped): a non-indexed concept does NOT block — indexing is an ingest concern', async () => {
    seedRepo({ version: 1 });
    programQuery([
      {
        concept_id: 'not-yet-chunked',
        title: 'Not chunked',
        content_hash: 'h',
        index_status: 'rejected',
        pii_state: 'clean'
      }
    ]);
    const result = await versionService.mintVersion(REPO, { trigger: 'publish' });
    expect(result.bundle_version).toBe(2);
    expect(mockDb._stores.okf_versions[REPO + '_2'].concepts[0].index_status).toBe('rejected');
  });

  test('PUBLISH GATE: conformance WARNINGS are advisory — the mint succeeds', async () => {
    seedRepo({ version: 1 });
    programQuery([
      {
        concept_id: 'warn',
        title: 'Warn',
        content_hash: 'h',
        index_status: 'indexed',
        conformance_issues: [
          { code: 'INVALID_STATUS_ENUM', severity: 'warning' },
          {
            code: 'SOURCE_MISSING_RESOURCE',
            severity: 'warning',
            message: 'Source entry 0 is missing a non-empty "resource" field'
          }
        ],
        pii_state: 'clean'
      }
    ]);
    const result = await versionService.mintVersion(REPO);
    expect(result.bundle_version).toBe(2);
  });

  test('PUBLISH GATE: conformance ERRORS block, naming the issues in clear terms → 409', async () => {
    seedRepo({ version: 1 });
    programQuery([
      {
        concept_id: 'index',
        title: 'Index',
        content_hash: 'h',
        index_status: 'indexed',
        conformance_issues: [
          { code: 'MISSING_TYPE', severity: 'error', message: 'Concept is missing a non-empty "type" field' }
        ],
        pii_state: 'clean'
      }
    ]);
    await expect(versionService.mintVersion(REPO)).rejects.toMatchObject({
      code: 'PUBLISH_GATE_BLOCKED',
      status: 409,
      message: expect.stringContaining('index: MISSING_TYPE — Concept is missing a non-empty "type" field')
    });
  });

  test('PUBLISH GATE: refuses mint when the repo PII scan is incomplete → 409', async () => {
    seedRepo({ version: 1, pii_scan_status: 'pending' });
    await expect(versionService.mintVersion(REPO)).rejects.toMatchObject({
      code: 'PUBLISH_GATE_BLOCKED',
      status: 409
    });
  });

  test('PII GATE (split, 2026-08-30): a pii_state hit refuses with PII_GATE_BLOCKED', async () => {
    seedRepo({ version: 1 });
    programQuery([
      { concept_id: 'ok', title: 'Ok', content_hash: 'h', index_status: 'indexed', pii_state: 'clean' },
      { concept_id: 'flagged', title: 'F', content_hash: 'h2', index_status: 'indexed', pii_state: 'hit' }
    ]);
    await expect(versionService.mintVersion(REPO)).rejects.toMatchObject({
      code: 'PII_GATE_BLOCKED',
      status: 409
    });
  });

  test('PII GATE is ACTIONABLE (David 2026-09-09): names each concept entity types+counts and BOTH remedies', async () => {
    seedRepo({ version: 1 });
    programQuery([
      { concept_id: 'ok', title: 'Ok', content_hash: 'h', index_status: 'indexed', pii_state: 'clean' },
      {
        concept_id: 'alphabet_inc',
        title: 'F',
        content_hash: 'h2',
        index_status: 'indexed',
        pii_state: 'hit',
        pii_hits_summary: { EMAIL_ADDRESS: 2, PHONE_NUMBER: 1 }
      }
    ]);
    const err = await versionService.mintVersion(REPO).catch((e) => e);
    expect(err.code).toBe('PII_GATE_BLOCKED');
    // The WHY, per concept: flagged entity types and counts.
    expect(err.message).toContain('alphabet_inc (EMAIL_ADDRESS×2, PHONE_NUMBER×1)');
    // The HOW: both remediation paths stated.
    expect(err.message).toContain('remove or alter the flagged entity');
    expect(err.message).toContain('re-scans it automatically');
    expect(err.message).toContain('acknowledge and continue');
  });

  test('PII GATE: acknowledgePii waives a reviewed hit and stamps the manifest', async () => {
    seedRepo({ version: 1 });
    programQuery([
      { concept_id: 'ok', title: 'Ok', content_hash: 'h', index_status: 'indexed', pii_state: 'clean' },
      { concept_id: 'flagged', title: 'F', content_hash: 'h2', index_status: 'indexed', pii_state: 'hit' }
    ]);
    programQuery([
      { concept_id: 'ok', title: 'Ok', content_hash: 'h', index_status: 'indexed', pii_state: 'clean' },
      { concept_id: 'flagged', title: 'F', content_hash: 'h2', index_status: 'indexed', pii_state: 'hit' }
    ]);
    const result = await versionService.mintVersion(REPO, { acknowledgePii: true });
    expect(result.bundle_version).toBe(2);
    const manifest = mockDb._stores.okf_versions[REPO + '_2'];
    expect(manifest.pii_acknowledged).toBe(true);
  });

  test('PII GATE: a pii_state ERROR hard-blocks even with acknowledgePii (fail-closed)', async () => {
    seedRepo({ version: 1 });
    programQuery([
      { concept_id: 'broken', title: 'B', content_hash: 'h', index_status: 'indexed', pii_state: 'error' }
    ]);
    await expect(versionService.mintVersion(REPO, { acknowledgePii: true })).rejects.toMatchObject({
      code: 'PII_GATE_BLOCKED',
      status: 409
    });
  });

  test('P3: self-heal after a CRASHED mint — manifest committed but counter never bumped', async () => {
    // repo.version=3, but manifest 4 already exists (crash before the bump).
    seedRepo({ version: 3 });
    programQuery([{ concept_id: 'x', title: 'X', content_hash: 'h', index_status: 'indexed' }]);
    programQuery([{ concept_id: 'x', title: 'X', content_hash: 'h', index_status: 'indexed' }]);
    const versionsHandle = mockDb.collection('okf_versions');
    const realSave = versionsHandle.save.getMockImplementation();
    let collided = false;
    versionsHandle.save.mockImplementation(async (doc) => {
      if (!collided) {
        collided = true;
        await mockDb.collection('okf_versions').save({
          _key: REPO + '_4',
          repo_id: REPO,
          bundle_version: 4,
          okf_tag: 'okf:v4',
          concept_count: 1,
          concepts: []
        });
        const e = new Error('unique constraint violated');
        e.errorNum = 1210;
        e.code = 409;
        throw e;
      }
      return realSave(doc);
    });
    const result = await versionService.mintVersion(REPO);
    expect(result.bundle_version).toBe(5); // healed: 4 existed, mints 5
    expect(mockDb._stores.okf_repositories[REPO].version).toBe(5);
  });

  test('P2: a SECOND unique collision surfaces the designed MINT_RACE 409 (never raw)', async () => {
    seedRepo({ version: 4 });
    programQuery([{ concept_id: 'x', title: 'X', content_hash: 'h', index_status: 'indexed' }]);
    programQuery([{ concept_id: 'x', title: 'X', content_hash: 'h', index_status: 'indexed' }]);
    const versionsHandle = mockDb.collection('okf_versions');
    let call = 0;
    versionsHandle.save.mockImplementation(async () => {
      call += 1;
      if (call <= 2) {
        // collide twice; the self-heal still cannot advance
        const e = new Error('unique constraint violated');
        e.errorNum = 1210;
        e.code = 409;
        throw e;
      }
      throw new Error('should not reach a third save');
    });
    await expect(versionService.mintVersion(REPO)).rejects.toMatchObject({
      code: 'MINT_RACE',
      status: 409
    });
  });

  test('P4: isNotFound is STRUCTURAL — an infrastructure error is NOT masked as 404', async () => {
    // collection-not-found (errorNum 1203) is NOT document-not-found (1204):
    // the getVersion path must surface it, not convert it to VERSION_NOT_FOUND.
    const doc = mockDb.collection('okf_versions').document;
    doc.mockRejectedValueOnce(Object.assign(new Error('collection or view not found'), { errorNum: 1203 }));
    await expect(versionService.getVersion(REPO, 1)).rejects.not.toMatchObject({ code: 'VERSION_NOT_FOUND' });
  });
});

describe('versionService.list/get (4.5 diff/list backing)', () => {
  test('list returns manifests newest-first', async () => {
    seedRepo();
    // listVersions makes a SINGLE query — program it directly (no gate prepend).
    mockDb.query.mockResolvedValueOnce({
      all: async () => [
        { bundle_version: 2, okf_tag: 'okf:v2' },
        { bundle_version: 1, okf_tag: 'okf:v1' }
      ]
    });
    const list = await versionService.listVersions(REPO);
    expect(list.map((v) => v.bundle_version)).toEqual([2, 1]);
  });

  test('get returns the full manifest by deterministic key', async () => {
    seedRepo();
    await mockDb.collection('okf_versions').save({
      _key: `${REPO}_1`,
      repo_id: REPO,
      bundle_version: 1,
      okf_tag: 'okf:v1',
      concepts: [{ concept_id: 'x' }]
    });
    const manifest = await versionService.getVersion(REPO, 1);
    expect(manifest.concepts).toEqual([{ concept_id: 'x' }]);
  });

  test('get unknown version → 404 VERSION_NOT_FOUND', async () => {
    await expect(versionService.getVersion(REPO, 9)).rejects.toMatchObject({ code: 'VERSION_NOT_FOUND', status: 404 });
  });
});

// The PUBLISH_NO_CHANGES guard (added 2026-10-12) shipped with a missing
// `await` on Cursor.all() and broke EVERY publish with
// "TypeError: (concepts || []).map is not a function" — while the whole suite
// stayed green, because lifecycle-service.test.js mocks currentFingerprint
// wholesale and never runs the real one. These tests run the real thing
// against the driver-shaped mock (whose .all() is async, like the real
// driver) so that gap cannot reopen.
//
// #1650 (fp:2): the format is now PREFIXED. Old manifests carry a bare hex
// fingerprint; a bare-hex stored fingerprint never equals an `fp:2:`-prefixed
// live one, so the first publish after this ships mints N+1 exactly once —
// the migration is the prefix mismatch itself, honest because the new format
// certifies MORE than the old one did.
describe('currentFingerprint — the publish idempotency guard (regression)', () => {
  test('awaits Cursor.all() and returns an fp:2-prefixed sha256, not a Promise', async () => {
    mockDb.query.mockResolvedValueOnce({
      all: async () => [
        { concept_id: 'b', content_hash: 'h2' },
        { concept_id: 'a', content_hash: 'h1' }
      ]
    });
    const fp = await versionService.currentFingerprint(REPO);
    expect(typeof fp).toBe('string');
    expect(fp).toMatch(/^fp:2:[0-9a-f]{64}$/);
  });

  test('#1650: the query reads what publish certifies (pii_state, conformance, pii summary)', async () => {
    mockDb.query.mockResolvedValueOnce({ all: async () => [] });
    await versionService.currentFingerprint(REPO);
    const aql = mockDb.query.mock.calls[0][0];
    expect(aql).toContain('content_hash');
    expect(aql).toContain('pii_state');
    expect(aql).toContain('conformance_issues');
    expect(aql).toContain('pii_hits_summary');
  });

  test('order-independent: the same rows in a different order hash identically', async () => {
    const rows = [
      { concept_id: 'a', content_hash: 'h1' },
      { concept_id: 'b', content_hash: 'h2' }
    ];
    mockDb.query.mockResolvedValueOnce({ all: async () => rows.slice() });
    const first = await versionService.currentFingerprint(REPO);
    mockDb.query.mockResolvedValueOnce({ all: async () => rows.slice().reverse() });
    const second = await versionService.currentFingerprint(REPO);
    expect(first).toBe(second);
  });

  test('a moved content_hash changes the fingerprint', async () => {
    mockDb.query.mockResolvedValueOnce({ all: async () => [{ concept_id: 'a', content_hash: 'h1' }] });
    const before = await versionService.currentFingerprint(REPO);
    mockDb.query.mockResolvedValueOnce({ all: async () => [{ concept_id: 'a', content_hash: 'h2' }] });
    const after = await versionService.currentFingerprint(REPO);
    expect(before).not.toBe(after);
  });

  test('an empty repo yields an fp:2 fingerprint, not a throw', async () => {
    mockDb.query.mockResolvedValueOnce({ all: async () => [] });
    await expect(versionService.currentFingerprint(REPO)).resolves.toMatch(/^fp:2:[0-9a-f]{64}$/);
  });
});

// #1650 — the defect this format exists for: v1 hashed only
// {concept_id, content_hash}, so EVERYTHING the publish gates read but the
// body hash cannot see was invisible to the no-op guard. David accepted all
// 50 PII findings on a retracted El Salvador and the guard refused the
// re-entry publish ("nothing has changed") — the only road back to serving.
describe('currentFingerprint — fp:2 certifies what publish certifies (#1650-A)', () => {
  // Each call gets ONE query; the rows are the repo's whole state.
  const fingerprintOf = async (rows) => {
    mockDb.query.mockResolvedValueOnce({ all: async () => rows });
    return versionService.currentFingerprint(REPO);
  };

  test('a pii_state flip changes the fingerprint even though no body moved', async () => {
    const base = { concept_id: 'a', content_hash: 'h1' };
    const before = await fingerprintOf([{ ...base, pii_state: 'hit' }]);
    const after = await fingerprintOf([{ ...base, pii_state: 'clean' }]);
    expect(before).not.toBe(after);
  });

  test('a conformance issue appearing changes it; the SAME issues in another order do not', async () => {
    const base = { concept_id: 'a', content_hash: 'h1', pii_state: 'clean' };
    const before = await fingerprintOf([base]);
    const withIssue = await fingerprintOf([
      { ...base, conformance_issues: [{ code: 'SOURCE_MISSING_RESOURCE', severity: 'warning' }] }
    ]);
    expect(before).not.toBe(withIssue);
    const reordered = await fingerprintOf([
      {
        ...base,
        conformance_issues: [
          { code: 'B_SECOND', severity: 'warning' },
          { code: 'A_FIRST', severity: 'error' }
        ]
      }
    ]);
    const reorderedAgain = await fingerprintOf([
      {
        ...base,
        conformance_issues: [
          { code: 'A_FIRST', severity: 'error' },
          { code: 'B_SECOND', severity: 'warning' }
        ]
      }
    ]);
    expect(reordered).toBe(reorderedAgain);
  });

  test('a severity escalation changes it (a warning resolved to clean is not the same publish)', async () => {
    const base = { concept_id: 'a', content_hash: 'h1', pii_state: 'clean' };
    const warn = await fingerprintOf([base]);
    const escalated = await fingerprintOf([
      { ...base, conformance_issues: [{ code: 'X', severity: 'error' }] },
      { concept_id: 'b', content_hash: 'h2', pii_state: 'clean' }
    ]);
    expect(warn).not.toBe(escalated);
  });

  test('a pii_hits_summary change moves it (findings re-counted after a re-scan)', async () => {
    const base = { concept_id: 'a', content_hash: 'h1', pii_state: 'clean' };
    const before = await fingerprintOf([base]);
    const after = await fingerprintOf([{ ...base, pii_hits_summary: { EMAIL_ADDRESS: 2 } }]);
    expect(before).not.toBe(after);
  });

  // Security-review residual, closed pre-ship: a PARTIAL whole-file accept
  // leaves pii_state 'hit' while SHRINKING the summary — a raw `${obj}`
  // stringification would render every summary "[object Object]" and the
  // publish would still be refused as a no-op. The sorted type:count
  // signature sees the shrink.
  test('a summary SHRINK while pii_state stays hit (partial accept) moves it', async () => {
    const base = { concept_id: 'a', content_hash: 'h1', pii_state: 'hit' };
    const before = await fingerprintOf([{ ...base, pii_hits_summary: { EMAIL_ADDRESS: 3, PHONE_NUMBER: 1 } }]);
    const after = await fingerprintOf([{ ...base, pii_hits_summary: { EMAIL_ADDRESS: 1 } }]);
    expect(before).not.toBe(after);
  });

  test('the summary signature is key-order independent', async () => {
    const base = { concept_id: 'a', content_hash: 'h1', pii_state: 'hit' };
    const one = await fingerprintOf([{ ...base, pii_hits_summary: { A: 1, B: 2 } }]);
    const two = await fingerprintOf([{ ...base, pii_hits_summary: { B: 2, A: 1 } }]);
    expect(one).toBe(two);
  });

  test('accepting the LAST PII hit — the exact El Salvador shape — yields a NEW fingerprint', async () => {
    // Same bodies both times; only pii_state + the (now resolved) summary differ.
    const concept = { concept_id: 'a', content_hash: 'h1' };
    const flagged = await fingerprintOf([{ ...concept, pii_state: 'hit', pii_hits_summary: { EMAIL_ADDRESS: 1 } }]);
    const accepted = await fingerprintOf([{ ...concept, pii_state: 'clean' }]);
    expect(flagged).not.toBe(accepted);
  });
});

describe('mintVersion — the manifest stamps the fp:2 fingerprint (#1650-A)', () => {
  test('content_fingerprint carries the format prefix, so v1 manifests (bare hex) differ by shape', async () => {
    seedRepo();
    programQuery([{ concept_id: 'x', title: 'X', content_hash: 'h', index_status: 'indexed' }]);
    await versionService.mintVersion(REPO);
    expect(mockDb._stores.okf_versions[`${REPO}_1`].content_fingerprint).toMatch(/^fp:2:[0-9a-f]{64}$/);
  });
});

describe('fingerprintOfCurrentVersion — keyed manifests (round 11, !622)', () => {
  // Manifests are keyed `${repo_id}_${bundle_version}` — the old bare
  // `.document(repoId)` lookup NEVER found one, returned null forever, and
  // the publish no-op guard was dead on every deployment (the lifecycle
  // tests mock this function, so only this suite can catch it).
  test('reads the fingerprint from the KEYED manifest of the named version', async () => {
    await mockDb.collection('okf_versions').save({
      _key: 'r-keyed_4',
      repo_id: 'r-keyed',
      bundle_version: 4,
      content_fingerprint: 'fp-of-v4'
    });
    await mockDb.collection('okf_versions').save({
      _key: 'r-keyed_5',
      repo_id: 'r-keyed',
      bundle_version: 5,
      content_fingerprint: 'fp-of-v5'
    });
    await expect(versionService.fingerprintOfCurrentVersion('r-keyed', 4)).resolves.toBe('fp-of-v4');
    await expect(versionService.fingerprintOfCurrentVersion('r-keyed', 5)).resolves.toBe('fp-of-v5');
    // the bare-id shape the old code used is NOT a manifest key
    await expect(versionService.fingerprintOfCurrentVersion('r-keyed')).resolves.toBe(null);
  });

  test('null bundleVersion (never published) and a missing manifest key degrade to null', async () => {
    await expect(versionService.fingerprintOfCurrentVersion('r-never', null)).resolves.toBe(null);
    await expect(versionService.fingerprintOfCurrentVersion('r-never', 1)).resolves.toBe(null);
  });
});

// ─── #2431 — the gate NAMES a stale ack ──────────────────────────────────────
describe('#2431 — the PII gate names an existing-but-stale acknowledgement', () => {
  beforeEach(() => {
    mockDb._reset();
    jest.clearAllMocks();
  });

  async function seedTwoHits() {
    await seedRepo();
    await seedMeta('k1', 'h1');
    await seedMeta('k2', 'h2');
    const col = mockDb.collection('okf_concepts_meta');
    await col.update(REPO + '_k1', { pii_state: 'hit', pii_hits_summary: { EMAIL_ADDRESS: 1 } });
    await col.update(REPO + '_k2', { pii_state: 'hit', pii_hits_summary: { PHONE_NUMBER: 2 } });
    // mintVersion reads its concept rows through a FILTER query the mock
    // refuses — program it from the stores, exactly like the gate tests above.
    mockDb.query.mockImplementation(async (q) => {
      const text = String(typeof q === 'string' ? q : (q && q.query) || '');
      if (text.includes('okf_concepts_meta FILTER')) {
        const rows = Object.values(mockDb._stores.okf_concepts_meta).filter((d) => d.repo_id === REPO);
        return { all: async () => rows };
      }
      return { all: async () => [] };
    });
  }

  test('with a stale piiAck in opts the 409 names it', async () => {
    await seedTwoHits();
    await expect(
      versionService.mintVersion(REPO, {
        trigger: 'manual',
        acknowledgePii: false,
        piiAck: { by: 'steward-9', at: '2026-12-01T00:00:00Z', flagged_concepts: 2 }
      })
    ).rejects.toThrow(/predates the last scan/);
  });

  test('without a piiAck the message stays the review-required wall (no naming)', async () => {
    await seedTwoHits();
    await expect(versionService.mintVersion(REPO, { trigger: 'manual', acknowledgePii: false })).rejects.toThrow(
      /review required/
    );
    await expect(versionService.mintVersion(REPO, { trigger: 'manual', acknowledgePii: false })).rejects.not.toThrow(
      /predates the last scan/
    );
  });
});
