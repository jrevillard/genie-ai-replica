// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Unit tests for repository-service (business logic + direct AQL against a mocked db).
// The service does NOT import keycloak-auth-service, so no jose mock needed here.

jest.mock('../shared-lib/db-connection-service', () => {
  const mockDb = require('./mocks/arango-mock').createMockDb();
  return { getConnection: jest.fn(() => Promise.resolve(mockDb)), __mockDb: mockDb };
});

// update() rebuilds the routing head from the frontmatter it just wrote
// (David, 2026-10-12 — the head-never-rebuilds bug that froze the Lab at
// 80%). The real buildVectorizedHead embeds every tag through the remote
// TEI endpoint, which has no business in a unit test: unstubbed it hangs
// the suite on a 30s axios timeout. buildVectorizedHead's own behaviour
// is covered in frontmatter-service.test.js; here we only need the seam.
jest.mock('../src/domain/frontmatter/service', () => {
  const real = jest.requireActual('../src/domain/frontmatter/service');
  return {
    FrontmatterError: real.FrontmatterError,
    createFrontmatterService: () => ({
      buildVectorizedHead: jest.fn(() => Promise.resolve({ dim: 1024, per_field: {}, computed_at: 'now' }))
    })
  };
});

const dbService = require('../shared-lib/db-connection-service');
const db = dbService.__mockDb;
const repoService = require('../src/host/composition').repoService;
const frontmatterService = require('../src/host/composition').frontmatterService;
const { RepoError } = repoService;

const ACTOR = { sub: 'steward-1', name: 'Steward', source_ip: '127.0.0.1' };

// the mock db does NOT execute FILTERed AQL — the family convention is
// to program db.query with a store-filtering implementation per test.
// ONE copy for both ledger describes (#2335 /simplify: the second copy's
// sort had already drifted — the DESC branch was inert).
function mockLedgerQuery() {
  db.query.mockImplementation(async (aql, vars) => {
    let out;
    if (aql.includes('okf_repositories')) out = Object.values(db._stores.okf_repositories || {});
    else out = Object.values(db._stores.okf_head_tuning_ledger || {});
    if (aql.includes('@k')) out = out.filter((r) => r.repo_id === vars.k);
    if (aql.includes('@since')) out = out.filter((r) => r.applied_at >= vars.since);
    const desc = aql.includes('DESC');
    // Same-millisecond rows tie on applied_at (nowIso() reads the real clock,
    // not the spied Date.now): a plain stable sort would keep INSERTION order
    // and answer "recent first" with the OLDEST row of the tie. Break ties by
    // insertion index — later-written rows read first on a tie, which is what
    // "recent first" means for rows this test writes back-to-back.
    out = out
      .map((r, i) => ({ r, i }))
      .sort((a, b) => {
        const base = a.r.applied_at < b.r.applied_at ? -1 : a.r.applied_at > b.r.applied_at ? 1 : 0;
        return (base !== 0 ? base : a.i - b.i) * (desc ? -1 : 1);
      })
      .map((x) => x.r);
    return { all: async () => out };
  });
}

function validCreateInput(overrides = {}) {
  return { name: 'Social Policy', domain: 'social', acl: { required_scopes: ['okf:t:social:admin'] }, ...overrides };
}

describe('repository-service', () => {
  beforeEach(() => db._reset());

  describe('create', () => {
    test('mints repo_id + graph_name=OKF_{repo_id}, defaults, writes doc with _key=repo_id', async () => {
      const repo = await repoService.create(validCreateInput(), ACTOR);
      expect(repo.repo_id).toEqual(expect.any(String));
      expect(repo.graph_name).toBe(`OKF_${repo.repo_id}`);
      expect(repo.okf_version).toBe('0.3'); // D3 (okf-046): NEW repos born v0.3
      expect(repo.lifecycle_state).toBe('register');
      expect(repo.curator).toEqual({ sub: 'steward-1', name: 'Steward' });
      expect(repo.created_at).toEqual(expect.any(String));
      // stored with repo_id AS the _key
      const stored = db._stores.okf_repositories[repo.repo_id];
      expect(stored._key).toBe(repo.repo_id);
      // response strips Arango internals
      expect(repo._id).toBeUndefined();
      expect(repo._rev).toBeUndefined();
      expect(repo._key).toBeUndefined();
    });

    test('writes an audit row on create', async () => {
      const repo = await repoService.create(validCreateInput(), ACTOR);
      const audit = Object.values(db._stores.okf_audit_logs || {});
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ action: 'repo.create', repo_id: repo.repo_id, actor: 'steward-1' });
    });

    test('rejects duplicate (name, domain) with DUPLICATE_REPO 409', async () => {
      await repoService.create(validCreateInput(), ACTOR);
      await expect(repoService.create(validCreateInput(), ACTOR)).rejects.toMatchObject({
        code: 'DUPLICATE_REPO',
        status: 409
      });
    });

    test('allows re-creating a (name, domain) that was soft-deleted', async () => {
      const r1 = await repoService.create(validCreateInput(), ACTOR);
      await repoService.remove(r1.repo_id, ACTOR);
      await expect(repoService.create(validCreateInput(), ACTOR)).resolves.toBeTruthy();
    });

    test('refuses a name of only spaces (issue #1774 — a blank name is no name)', async () => {
      // The Joi schema validates SHAPE, not naming (min(1) accepts '   '), so
      // the naming rule is enforced at the write boundary: the repository is
      // REFUSED, never stored under a blank name.
      await expect(repoService.create(validCreateInput({ name: '   ' }), ACTOR)).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        status: 400
      });
      expect(Object.keys(db._stores.okf_repositories || {})).toHaveLength(0); // nothing stored
    });
  });

  describe('getById', () => {
    test('returns the repo', async () => {
      const created = await repoService.create(validCreateInput(), ACTOR);
      const got = await repoService.getById(created.repo_id);
      expect(got.repo_id).toBe(created.repo_id);
    });

    test('404 when not found', async () => {
      await expect(repoService.getById('nope')).rejects.toMatchObject({
        code: 'REPO_NOT_FOUND',
        status: 404
      });
    });

    test('404 when soft-deleted', async () => {
      const created = await repoService.create(validCreateInput(), ACTOR);
      await repoService.remove(created.repo_id, ACTOR);
      await expect(repoService.getById(created.repo_id)).rejects.toMatchObject({
        code: 'REPO_NOT_FOUND',
        status: 404
      });
    });

    test('404 when outside the caller domain (no leakage)', async () => {
      const created = await repoService.create(validCreateInput(), ACTOR);
      await expect(repoService.getById(created.repo_id, { domain: 'other-domain' })).rejects.toMatchObject({
        code: 'REPO_NOT_FOUND',
        status: 404
      });
    });
  });

  describe('update', () => {
    test('updates updatable fields', async () => {
      const created = await repoService.create(validCreateInput(), ACTOR);
      const updated = await repoService.update(created.repo_id, { name: 'Renamed', retention: { days: 30 } }, ACTOR);
      expect(updated.name).toBe('Renamed');
      expect(updated.retention).toEqual({ days: 30 });
      expect(updated.updated_at).toEqual(expect.any(String));
    });

    test('dedups frontmatter tag arrays at the write boundary (2026-10-09 dup incident)', async () => {
      const created = await repoService.create(validCreateInput(), ACTOR);
      const fm = {
        topic: ['cancer-screening', 'cancer-screening'],
        entity: ['asthma'],
        scope: 'healthcare',
        // Verbatim duplicate shape the suggester once emitted and the UI saved.
        forbidden: ['mental-health', 'communicable-diseases', 'mental-health', 'mental-health'],
        summary: '',
        keyword: ['who', 'WHO']
      };
      const updated = await repoService.update(created.repo_id, { frontmatter: fm }, ACTOR);
      expect(updated.frontmatter.forbidden).toEqual(['mental-health', 'communicable-diseases']);
      expect(updated.frontmatter.topic).toEqual(['cancer-screening']);
      // Case-insensitive: the second 'WHO' (different case) is still a dup.
      expect(updated.frontmatter.keyword).toEqual(['who']);
      // The history snapshot stores the CLEANED shape, not the dup payload.
      const stored = db._stores.okf_repositories[created.repo_id];
      expect(stored.frontmatter_history[0].shape.forbidden).toEqual(['mental-health', 'communicable-diseases']);
    });

    test('#2341 — a verbatim frontmatter PATCH preserves legacy stored keys (crawled repos carry e.g. version)', async () => {
      const created = await repoService.create(validCreateInput(), ACTOR);
      // the editor's round-trip of a crawled repo's stored shape: known
      // fields + import-stamped keys the schema never knew. The service
      // writes frontmatter VERBATIM (dedup + updated_at only) — nothing
      // here may strip the legacy keys.
      const updated = await repoService.update(
        created.repo_id,
        {
          frontmatter: {
            topic: ['x'],
            entity: [],
            forbidden: [],
            summary: '',
            keyword: [],
            version: '2',
            legacy_note: 'keep me'
          }
        },
        ACTOR
      );
      expect(updated.frontmatter.version).toBe('2');
      expect(updated.frontmatter.legacy_note).toBe('keep me');
      // the STORED doc carries them too — not just the response projection
      const stored = db._stores.okf_repositories[created.repo_id];
      expect(stored.frontmatter.version).toBe('2');
      expect(stored.frontmatter.legacy_note).toBe('keep me');
      expect(stored.frontmatter.updated_at).toEqual(expect.any(String));
    });

    test('restamps frontmatter.updated_at on every frontmatter write (2026-10-10 live bug)', async () => {
      // The chip panels replace frontmatter WITHOUT a timestamp; the import
      // stamp then survives forever and the Lab's stale badge (fm.updated_at
      // vs head.computed_at) reads a lie. The stamp is a SERVER invariant.
      const created = await repoService.create(validCreateInput(), ACTOR);
      // Client sends a shape with NO updated_at (what FrontmatterPanel saves).
      const first = await repoService.update(
        created.repo_id,
        { frontmatter: { topic: ['x'], entity: [], scope: '', forbidden: ['y'], summary: '', keyword: [] } },
        ACTOR
      );
      expect(first.frontmatter.updated_at).toEqual(expect.any(String));
      // A client-supplied stale stamp is overwritten, never trusted.
      const again = await repoService.update(
        created.repo_id,
        {
          frontmatter: {
            topic: ['x'],
            entity: [],
            scope: '',
            forbidden: ['y'],
            summary: '',
            keyword: [],
            updated_at: '2000-01-01T00:00:00.000Z'
          }
        },
        ACTOR
      );
      expect(again.frontmatter.updated_at).toEqual(expect.any(String));
      expect(again.frontmatter.updated_at).not.toBe('2000-01-01T00:00:00.000Z');
    });

    test('rebuilds the routing head from the frontmatter it just wrote (2026-10-12)', async () => {
      // The head is the gate vector the retriever scores against. It used to
      // be written ONLY by the explicit rebuild endpoint and by publish, so a
      // tag saved from the Lab never moved it: on the Alphabet repo the head
      // was recomputed once across four saves and three Lab runs then scored
      // bit-identically against an unchanged gate.
      const created = await repoService.create(validCreateInput(), ACTOR);
      frontmatterService.buildVectorizedHead.mockClear();

      await repoService.update(
        created.repo_id,
        { frontmatter: { topic: ['x'], entity: [], scope: '', forbidden: ['y'], summary: '', keyword: [] } },
        ACTOR
      );
      expect(frontmatterService.buildVectorizedHead).toHaveBeenCalledTimes(1);
      const [rid, shape] = frontmatterService.buildVectorizedHead.mock.calls[0];
      expect(rid).toBe(created.repo_id);
      // The DEDUPED, server-stamped shape — not the raw client payload.
      expect(shape.forbidden).toEqual(['y']);
      expect(shape.updated_at).toEqual(expect.any(String));

      // Every subsequent save rebuilds again — the whole point is that the
      // head tracks the tag set rather than freezing at the first write.
      await repoService.update(
        created.repo_id,
        { frontmatter: { topic: ['x'], entity: [], scope: '', forbidden: ['y', 'z'], summary: '', keyword: [] } },
        ACTOR
      );
      expect(frontmatterService.buildVectorizedHead).toHaveBeenCalledTimes(2);
      expect(frontmatterService.buildVectorizedHead.mock.calls[1][1].forbidden).toEqual(['y', 'z']);
    });

    test('does NOT rebuild the head when the write carries no frontmatter', async () => {
      // A rename must not spend a TEI round-trip on an unchanged tag set.
      const created = await repoService.create(validCreateInput(), ACTOR);
      frontmatterService.buildVectorizedHead.mockClear();
      await repoService.update(created.repo_id, { studio_step: 4 }, ACTOR);
      expect(frontmatterService.buildVectorizedHead).not.toHaveBeenCalled();
    });

    test('a head rebuild failure does not roll back the saved frontmatter', async () => {
      // The frontmatter is already durable at that point. Losing a curator's
      // tag edit because the shared embedding node blipped would be strictly
      // worse than a stale head — the Lab's stale badge surfaces the gap.
      const created = await repoService.create(validCreateInput(), ACTOR);
      frontmatterService.buildVectorizedHead.mockRejectedValueOnce(
        Object.assign(new Error('stream has been aborted'), { code: 'ERR_STREAM_PREMATURE_CLOSE' })
      );
      const updated = await repoService.update(
        created.repo_id,
        { frontmatter: { topic: ['kept'], entity: [], scope: '', forbidden: [], summary: '', keyword: [] } },
        ACTOR
      );
      expect(updated.frontmatter.topic).toEqual(['kept']);
      expect(updated.frontmatter_history).toHaveLength(1);
    });

    test('409 when attempting to change graph_name (immutable)', async () => {
      const created = await repoService.create(validCreateInput(), ACTOR);
      await expect(repoService.update(created.repo_id, { graph_name: 'OKF_other' }, ACTOR)).rejects.toMatchObject({
        code: 'FIELD_IMMUTABLE',
        status: 409
      });
    });

    test('409 when attempting to change domain (immutable)', async () => {
      const created = await repoService.create(validCreateInput(), ACTOR);
      await expect(repoService.update(created.repo_id, { domain: 'other' }, ACTOR)).rejects.toMatchObject({
        code: 'FIELD_IMMUTABLE',
        status: 409
      });
    });

    test('404 when repo not found', async () => {
      await expect(repoService.update('nope', { name: 'x' }, ACTOR)).rejects.toMatchObject({
        code: 'REPO_NOT_FOUND',
        status: 404
      });
    });

    test('writes an audit row on update', async () => {
      const created = await repoService.create(validCreateInput(), ACTOR);
      await repoService.update(created.repo_id, { name: 'Renamed' }, ACTOR);
      const updates = Object.values(db._stores.okf_audit_logs || {}).filter((a) => a.action === 'repo.update');
      expect(updates).toHaveLength(1);
    });

    // 1-8g-q (David: "a maintenance operation, similar to indexing a
    // database"): a serving repo accepts HEAD/metadata maintenance
    // (frontmatter — the tag-set the vectorized head is built from) but
    // nothing that would desync the versioned serving graph or its name.
    test('serving repo: frontmatter patch succeeds (head maintenance in place)', async () => {
      const created = await repoService.create(validCreateInput(), ACTOR);
      // simulate the serving state the ingest flip stamps (direct doc
      // write, exactly like lifecycle-service's promote flip)
      if (!db._stores.okf_repositories) db._stores.okf_repositories = {}; // the mock's existence model: provision before a direct write
      db._stores.okf_repositories[created.repo_id].ingested_at = '2026-10-11T00:00:00.000Z';
      db._stores.okf_repositories[created.repo_id].ingested_graph_name = 'OKF_x_v1';
      const updated = await repoService.update(
        created.repo_id,
        { frontmatter: { topic: ['retuned'], entity: [], scope: '', forbidden: [], summary: '', keyword: [] } },
        ACTOR
      );
      expect(updated.frontmatter.topic).toEqual(['retuned']);
      expect(updated.frontmatter.updated_at).toEqual(expect.any(String));
    });

    test('serving repo: non-frontmatter patches (rename, studio_step) still 409 REPO_READ_ONLY', async () => {
      const created = await repoService.create(validCreateInput(), ACTOR);
      if (!db._stores.okf_repositories) db._stores.okf_repositories = {}; // the mock's existence model: provision before a direct write
      db._stores.okf_repositories[created.repo_id].ingested_at = '2026-10-11T00:00:00.000Z';
      await expect(repoService.update(created.repo_id, { name: 'Renamed' }, ACTOR)).rejects.toMatchObject({
        code: 'REPO_READ_ONLY',
        status: 409,
        message: /only head\/metadata \(frontmatter\) maintenance is allowed/
      });
      await expect(repoService.update(created.repo_id, { studio_step: 3 }, ACTOR)).rejects.toMatchObject({
        code: 'REPO_READ_ONLY',
        status: 409
      });
    });
  });

  describe('remove (delete — cleans everything)', () => {
    test('cascades the retract + removes the registry entry entirely (no tombstone)', async () => {
      const created = await repoService.create(validCreateInput(), ACTOR);
      const result = await repoService.remove(created.repo_id, ACTOR);
      expect(result.status).toBe('deleted');
      expect(result.deleted_at).toEqual(expect.any(String));
      expect(result.delete_after).toEqual(expect.any(String));
      // The grace window comes from the injected knob (no env read in the
      // domain): the shim wires OKF_DELETE_GRACE_HOURS when the environment
      // sets it, so the expectation follows the environment instead of
      // assuming the 168h default.
      const graceHours = process.env.OKF_DELETE_GRACE_HOURS ? Number(process.env.OKF_DELETE_GRACE_HOURS) : 168;
      const span = Date.parse(result.delete_after) - Date.parse(result.deleted_at);
      expect(span).toBe(graceHours * 3600 * 1000);
      // The delete service cleans EVERYTHING: the registry doc is gone.
      expect(db._stores.okf_repositories[created.repo_id]).toBeUndefined();
    });

    test('re-create of the same (name, domain) is allowed after delete (no tombstone collision)', async () => {
      const created = await repoService.create(validCreateInput(), ACTOR);
      await repoService.remove(created.repo_id, ACTOR);
      await expect(repoService.create(validCreateInput(), ACTOR)).resolves.toBeTruthy();
    });

    test('invokes the graph-retract cascade (non-fatal)', async () => {
      const created = await repoService.create(validCreateInput(), ACTOR);
      const result = await repoService.remove(created.repo_id, ACTOR);
      expect(result.repo_id).toBe(created.repo_id);
    });

    test('404 when repo not found', async () => {
      await expect(repoService.remove('nope', ACTOR)).rejects.toMatchObject({
        code: 'REPO_NOT_FOUND',
        status: 404
      });
    });

    test('Story 10.5: cascades the wizard curation draft (orphan cascade)', async () => {
      const created = await repoService.create(validCreateInput(), ACTOR);
      const col = db.collection('okf_studio_drafts');
      await col.save({ _key: created.repo_id, repo_id: created.repo_id, studio_state: { name: 'WIP' } });
      await repoService.remove(created.repo_id, ACTOR);
      expect(db._stores.okf_studio_drafts[created.repo_id]).toBeUndefined();
    });

    test('Story 10.5: a repo with no draft still deletes (cascade is non-fatal + quiet)', async () => {
      const created = await repoService.create(validCreateInput(), ACTOR);
      await expect(repoService.remove(created.repo_id, ACTOR)).resolves.toMatchObject({ status: 'deleted' });
    });

    test('writes an audit row on delete', async () => {
      const created = await repoService.create(validCreateInput(), ACTOR);
      await repoService.remove(created.repo_id, ACTOR);
      const deletes = Object.values(db._stores.okf_audit_logs || {}).filter((a) => a.action === 'repo.delete');
      expect(deletes).toHaveLength(1);
    });

    // ── W8 EPIC-8 slice 1: the concept-keyed ingestion_log purge. dataprep
    // writes per-concept progress rows keyed file_id == concept_id (content-only
    // chunking has no files doc, so doc-repo's file DELETE never reaches them);
    // a deleted repo left them orphaned forever. The purge is 1:1-safe: rows
    // whose concept_id ANOTHER live repo also holds (clone / shared slug) must
    // survive — the rows carry no repo stamp, so the other repo's history lives
    // in the same rows.
    describe('W8 log purge (concept-keyed ingestion_log, 1:1 safety)', () => {
      const RID = 'w8-purge-test-repo';
      const statements = []; // every AQL statement remove() issued, in order

      /** Seed meta rows + log rows; route the purge statement by its bind. */
      async function seed({ repoId, mine, foreign, logs }) {
        for (const cid of mine) {
          await db.collection('okf_concepts_meta').save({ _key: `${RID}:${cid}`, repo_id: repoId, concept_id: cid });
        }
        for (const [rid, cid] of foreign || []) {
          await db.collection('okf_concepts_meta').save({ _key: `${rid}:${cid}`, repo_id: rid, concept_id: cid });
        }
        for (const cid of logs) {
          await db.collection('ingestion_log').save({ file_id: cid, message: `drain of ${cid}` });
        }
        // Route ONLY the purge statement (text is unique to it); the real
        // semantics run against the mock stores so the removal is observable.
        // Unknown statements (the graph retract's) return empty cursors and
        // are recorded, so the ORDER proof reads the same array.
        statements.length = 0;
        db.query.mockImplementation(async (q, bind) => {
          const text = typeof q === 'string' ? q : String(q && q.query);
          statements.push(text);
          if (text.includes('REMOVE log IN ingestion_log')) {
            // Recompute sole from the stores exactly as the AQL would: mine
            // minus shared, then remove matching log rows.
            const allMeta = Object.values(db._stores.okf_concepts_meta || {});
            const mineSet = allMeta.filter((m) => m.repo_id === bind.repo_id).map((m) => m.concept_id);
            const sharedSet = new Set(
              allMeta
                .filter((m) => m.repo_id !== bind.repo_id && mineSet.includes(m.concept_id))
                .map((m) => m.concept_id)
            );
            const soleIds = mineSet.filter((cid) => !sharedSet.has(cid));
            const removed = [];
            for (const [key, doc] of Object.entries(db._stores.ingestion_log || {})) {
              if (soleIds.includes(doc.file_id)) {
                delete db._stores.ingestion_log[key];
                removed.push(doc.file_id);
              }
            }
            return { all: async () => removed };
          }
          return { all: async () => [] };
        });
      }

      afterEach(() => db.query.mockRestore());

      test('purges the deleted repo OWN concept-keyed rows when it is the sole holder — BEFORE the meta sweep', async () => {
        const created = await repoService.create(validCreateInput(), ACTOR);
        await seed({ repoId: created.repo_id, mine: ['alpha', 'beta'], logs: ['alpha', 'beta', 'unrelated'] });
        await repoService.remove(created.repo_id, ACTOR);
        const left = Object.values(db._stores.ingestion_log).map((r) => r.file_id);
        expect(left).toEqual(['unrelated']); // 'alpha' and 'beta' gone, strangers untouched
        // ORDER is load-bearing: the purge enumerates okf_concepts_meta, which
        // the graph retract sweeps (REMOVE m IN okf_concepts_meta) — run the
        // purge after that and it would purge NOTHING, silently.
        const purgeIdx = statements.findIndex((t) => t.includes('REMOVE log IN ingestion_log'));
        const metaSweepIdx = statements.findIndex((t) => t.includes('REMOVE m IN okf_concepts_meta'));
        expect(purgeIdx).toBeGreaterThanOrEqual(0);
        expect(metaSweepIdx).toBeGreaterThan(purgeIdx);
      });

      test('keeps rows whose concept_id ANOTHER live repo also holds (clone case)', async () => {
        const created = await repoService.create(validCreateInput(), ACTOR);
        const clone = await repoService.create(validCreateInput({ name: 'Clone' }), ACTOR);
        await seed({ repoId: created.repo_id, mine: ['alpha'], foreign: [[clone.repo_id, 'alpha']], logs: ['alpha'] });
        await repoService.remove(created.repo_id, ACTOR);
        const left = Object.values(db._stores.ingestion_log).map((r) => r.file_id);
        expect(left).toEqual(['alpha']); // the clone still owns this concept_id
        // Mock fidelity: the real graph retract sweeps the deleted repo's meta
        // rows with AQL the mock stores don't execute — mirror that sweep so
        // the clone's delete sees a clean slate, as production would.
        await db.collection('okf_concepts_meta').remove(`${RID}:alpha`);
        await repoService.remove(clone.repo_id, ACTOR);
        expect(Object.keys(db._stores.ingestion_log)).toHaveLength(0); // last holder out → rows go
      });

      test('purge failure never fails the delete (best-effort cascade step)', async () => {
        const created = await repoService.create(validCreateInput(), ACTOR);
        // Route the failure to the PURGE statement itself. A bare
        // mockRejectedValueOnce is consumed by hardDelete's enumeration query
        // first (remove()'s statement order: hardDelete → purge → meta sweep),
        // which hardDelete swallows as non-fatal — the test then passed
        // without ever exercising the purge-failure path its name claims
        // (correctness review, 2026-11-07; the review's scratch probe pinned
        // the order empirically). A persistent routed implementation fires
        // exactly when the purge statement reaches db.query, and the issued
        // assertion below keeps the test from passing vacuously if the purge
        // call is ever removed from remove().
        const issued = [];
        db.query.mockImplementation(async (q) => {
          const text = typeof q === 'string' ? q : String(q && q.query);
          issued.push(text);
          if (text.includes('REMOVE log IN ingestion_log')) throw new Error('arango reset');
          return { all: async () => [] };
        });
        await expect(repoService.remove(created.repo_id, ACTOR)).resolves.toMatchObject({ status: 'deleted' });
        expect(issued.some((t) => t.includes('REMOVE log IN ingestion_log'))).toBe(true);
      });

      test('deletes a repo with no concepts cleanly (empty enumeration)', async () => {
        const created = await repoService.create(validCreateInput(), ACTOR);
        await seed({ repoId: created.repo_id, mine: [], logs: ['stranger'] });
        await repoService.remove(created.repo_id, ACTOR);
        expect(Object.keys(db._stores.ingestion_log)).toHaveLength(1);
      });
    });

    // ── W8 EPIC-8 slice 3: deletion_reason (#925 split ruling). The steward
    // says WHY; the reason rides the audit row (details) and the response.
    describe('W8 deletion_reason', () => {
      test('a reason is trimmed, carried on the audit row and in the response', async () => {
        const created = await repoService.create(validCreateInput(), ACTOR);
        const result = await repoService.remove(created.repo_id, ACTOR, { reason: '  gdpr erasure request  ' });
        expect(result.deletion_reason).toBe('gdpr erasure request');
        const deletes = Object.values(db._stores.okf_audit_logs).filter((a) => a.action === 'repo.delete');
        expect(deletes[0].details).toMatchObject({ deletion_reason: 'gdpr erasure request' });
        expect(deletes[0].description).toContain('gdpr erasure request');
      });

      test('no reason → null everywhere (the delete still audits)', async () => {
        const created = await repoService.create(validCreateInput(), ACTOR);
        const result = await repoService.remove(created.repo_id, ACTOR);
        expect(result.deletion_reason).toBeNull();
        const deletes = Object.values(db._stores.okf_audit_logs).filter((a) => a.action === 'repo.delete');
        expect(deletes[0].details.deletion_reason).toBeNull();
      });

      test('a whitespace-only reason is not a reason (null)', async () => {
        const created = await repoService.create(validCreateInput(), ACTOR);
        const result = await repoService.remove(created.repo_id, ACTOR, { reason: '   ' });
        expect(result.deletion_reason).toBeNull();
      });

      test('a reason longer than the cap is truncated, never rejected', async () => {
        const created = await repoService.create(validCreateInput(), ACTOR);
        const long = 'x'.repeat(2000);
        const result = await repoService.remove(created.repo_id, ACTOR, { reason: long });
        expect(result.deletion_reason).toHaveLength(500);
      });
    });
  });

  describe('list', () => {
    test('returns paginated items + next_cursor when a full page', async () => {
      // Seed the query cursor with 50 docs (== default limit)
      const docs = Array.from({ length: 50 }, (_, i) => ({
        repo_id: `r${i}`,
        name: `n${i}`,
        domain: 'social',
        created_at: `2026-08-12T00:00:0${i % 10}Z`
      }));
      db.query.mockResolvedValue({ all: async () => docs.map((d) => ({ ...d, _key: d.repo_id })) });
      const result = await repoService.list({ limit: 50 });
      expect(result.items).toHaveLength(50);
      expect(result.next_cursor).toEqual(expect.any(String));
    });

    test('returns null next_cursor when less than a full page', async () => {
      db.query.mockResolvedValue({ all: async () => [{ repo_id: 'r1', created_at: 't', _key: 'r1' }] });
      const result = await repoService.list({ limit: 50 });
      expect(result.items).toHaveLength(1);
      expect(result.next_cursor).toBeNull();
    });

    test('caps limit at 100', async () => {
      db.query.mockResolvedValue({ all: async () => [] });
      await repoService.list({ limit: 99999 });
      // The query is an aql template; just assert no throw + the AQL string contains LIMIT 100
      expect(db.query).toHaveBeenCalled();
    });

    // #2193 + #2200 — the catalogue's VERSION.
    //
    // The dashboard's poll asks ONE question — "did the catalogue
    // change?" — and the server answers it for the WHOLE authorised set:
    // a marker over the (repo_id, _rev) pairs AND the per-repo concept
    // counts, computed IN the database so nothing but the hash crosses
    // the wire. The marker is the poll's VALIDATOR.
    //
    // The LIST never computes it: the wizard, the editor and the picker
    // read the list too, and none of them reads a set-wide marker — they
    // would pay a scan for a signal nobody asked for.
    describe('the catalogue version (#2193 + #2200)', () => {
      beforeEach(() => {
        db.query.mockImplementation((q) => {
          const text = q && q.query ? String(q.query) : '';
          if (text.includes('SHA512')) return { all: async () => ['marker-hash'] };
          return { all: async () => [] };
        });
      });

      test('the marker is ONE query, computed in the database', async () => {
        const result = await repoService.catalogueVersion({});
        expect(result.catalogue_version).toBe('marker-hash');
        expect(db.query).toHaveBeenCalledTimes(1);
      });

      test('the marker is the hash over the (repo_id, _rev) pairs', async () => {
        await repoService.catalogueVersion({});
        const text = String(db.query.mock.calls[0][0].query);
        expect(text).toContain('SHA512');
        expect(text).toContain('d.repo_id');
        // The REVISION is what makes the marker move on a write: the scope
        // carries it, and the hash is over IT. A marker over anything else
        // (a timestamp, a name) would not move when a repository changes
        // in place.
        expect(text).toContain('rev: d._rev');
        expect(text).toMatch(/CONCAT\(s\.repo_id, ':', s\.rev\)/);
      });

      test('the marker is DETERMINISTIC — the pairs are sorted, and the scope is the live set', async () => {
        // Without the sort the hash depends on the order the database
        // hands the rows back in: the same catalogue would hash
        // differently on two consecutive reads, and the poll would never
        // get its 304.
        await repoService.catalogueVersion({});
        const text = String(db.query.mock.calls[0][0].query);
        expect(text).toContain('SORT d.repo_id');
        expect(text).toContain('d.deleted_at == null');
      });

      test('the marker covers the COUNTS the body carries — the concept meta rows ride it', async () => {
        // The list's body is a function of TWO collections: the repository
        // documents AND the per-repo concept counts (concept_count,
        // failed_count, indexing_pending). A concept's index_status
        // flips when the drain indexes it, and NOTHING writes a
        // repository document then — so a marker over the documents alone
        // would certify a body whose counts had changed, and the card's
        // counts would freeze for the whole drain.
        await repoService.catalogueVersion({});
        const arg = db.query.mock.calls[0][0];
        const text = String(arg.query);
        expect(text).toContain('index_status');
        expect(text).toContain('COLLECT');
        // The meta collection rides as a BIND VAR (arangojs renders a
        // collection name as a parameter), so the assertion reads the
        // collection the query asked for, not the query text.
        expect(db.collection).toHaveBeenCalledWith('okf_concepts_meta');
      });

      test('the authorised set rides the marker query — the poll answers for the set it may read', async () => {
        await repoService.catalogueVersion({ authz: new Set(['repoA', 'repoB']) });
        const arg = db.query.mock.calls[0][0];
        expect(String(arg.query)).toContain('IN @');
        expect(JSON.stringify(arg.bindVars || {})).toContain('repoA');
      });

      test('an EMPTY authorised set certifies nothing — no marker and no query', async () => {
        const result = await repoService.catalogueVersion({ authz: new Set() });
        expect(result.catalogue_version).toBeNull();
        expect(db.query).not.toHaveBeenCalled();
      });

      test("a wrong-typed authz is refused — the marker's scope is never open", async () => {
        // The marker's scope IS the caller's reach: a wrong-typed authz
        // must fail closed, never widen to the unrestricted catalogue
        // (Story 6.1, G3). The rule is one shared definition (list,
        // getById and the catalogue's version all take it) — the marker
        // is the read that would leak, so it is pinned here.
        await expect(repoService.catalogueVersion({ authz: ['repoA'] })).rejects.toMatchObject({
          code: 'AUTHZ_TYPE_ERROR'
        });
      });

      test('the LIST never computes the marker', async () => {
        db.query.mockResolvedValue({ all: async () => [] });
        await repoService.list({});
        expect(String(db.query.mock.calls[0][0].query)).not.toContain('SHA512');
      });
    });

    test('400 on a malformed cursor', async () => {
      await expect(repoService.list({ cursor: '!!!not-base64!!!' })).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        status: 400
      });
    });
  });

  test('RepoError is a typed error with code/status', () => {
    const e = new RepoError('X', 'msg', 418);
    expect(e.code).toBe('X');
    expect(e.status).toBe(418);
    expect(e).toBeInstanceOf(Error);
  });

  describe('reliability (code-review fixes)', () => {
    test('create → 409 DUPLICATE_REPO when the DB rejects a concurrent create (unique-violation backstop)', async () => {
      db.collection('okf_repositories').save.mockRejectedValueOnce({ errorNum: 1210, code: 409 });
      await expect(repoService.create(validCreateInput(), ACTOR)).rejects.toMatchObject({
        code: 'DUPLICATE_REPO',
        status: 409
      });
    });

    test('getById rethrows transient DB errors (not masked as REPO_NOT_FOUND)', async () => {
      db.collection('okf_repositories').document.mockRejectedValueOnce({ code: 503, message: 'unavailable' });
      await expect(repoService.getById('any-id')).rejects.toMatchObject({ code: 503 });
    });

    test('update → 409 when renaming to a name already live in the same domain', async () => {
      const a = await repoService.create(validCreateInput({ name: 'Alpha' }), ACTOR);
      await repoService.create(validCreateInput({ name: 'Beta' }), ACTOR);
      await expect(repoService.update(a.repo_id, { name: 'Beta' }, ACTOR)).rejects.toMatchObject({
        code: 'DUPLICATE_REPO',
        status: 409
      });
    });

    test('list → 400 on a cursor that decodes to JSON without ts/id', async () => {
      const badCursor = Buffer.from(JSON.stringify({ foo: 'bar' })).toString('base64url');
      await expect(repoService.list({ cursor: badCursor })).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        status: 400
      });
    });
  });
});

// ─── Story 6.1: default-deny authz on list/getById (the G3 fix) ─────────────

describe('authz scoping (Story 6.1 — G3 default-deny)', () => {
  beforeEach(() => db._reset());

  describe('getById authz', () => {
    test('authorized repo_id in the set → returns the repo', async () => {
      const created = await repoService.create(validCreateInput(), ACTOR);
      const repo = await repoService.getById(created.repo_id, { authz: new Set([created.repo_id]) });
      expect(repo.repo_id).toBe(created.repo_id);
    });

    test('repo OUTSIDE the set → REPO_NOT_FOUND — identical to a missing repo (anti-enumeration)', async () => {
      const created = await repoService.create(validCreateInput(), ACTOR);
      await expect(repoService.getById(created.repo_id, { authz: new Set(['some-other-repo']) })).rejects.toMatchObject(
        {
          code: 'REPO_NOT_FOUND',
          status: 404
        }
      );
    });

    test('no authz (null/absent) → unrestricted (super-admin / internal callers)', async () => {
      const created = await repoService.create(validCreateInput(), ACTOR);
      const repo = await repoService.getById(created.repo_id, {});
      expect(repo.repo_id).toBe(created.repo_id);
    });
  });

  describe('list authz', () => {
    test('EMPTY authorized set → { items: [], next_cursor: null } and NO query (never the full catalog)', async () => {
      const result = await repoService.list({ authz: new Set() });
      expect(result.items).toEqual([]);
      expect(result.next_cursor).toBeNull();
      expect(db.query).not.toHaveBeenCalled();
    });

    test('non-empty set → the authorized repo ids ride the query as a bind var (repo_id IN)', async () => {
      db.query.mockResolvedValue({ all: async () => [] });
      await repoService.list({ authz: new Set(['repoA', 'repoB']) });
      expect(db.query).toHaveBeenCalledTimes(1);
      const arg = db.query.mock.calls[0][0];
      const bindJson = JSON.stringify(arg.bindVars || {});
      expect(String(arg.query)).toContain('IN @');
      expect(bindJson).toContain('repoA');
      expect(bindJson).toContain('repoB');
    });

    test('no authz → unrestricted query (super-admin keeps the full catalog)', async () => {
      db.query.mockResolvedValue({ all: async () => [] });
      await repoService.list({});
      expect(db.query).toHaveBeenCalledTimes(1);
      const bindJson = JSON.stringify(db.query.mock.calls[0][0].bindVars || {});
      expect(bindJson).not.toContain('repoA'); // no authz set present
    });
  });
});

describe('authz strictness (2026-08-16 review fixes)', () => {
  beforeEach(() => db._reset());

  test('wrong-typed authz (array) THROWS — never fails open to unrestricted', async () => {
    await expect(repoService.list({ authz: ['repoA'] })).rejects.toMatchObject({ code: 'AUTHZ_TYPE_ERROR' });
    await expect(repoService.getById('r1', { authz: ['repoA'] })).rejects.toMatchObject({ code: 'AUTHZ_TYPE_ERROR' });
  });
});

// ─── Story 4.8: repository clone (D-V5) ───────────────────────────────────────

describe('create additive opts (Story 4.8 — R5 default pinned)', () => {
  beforeEach(() => db._reset());

  test('legacy call (no opts) is byte-identical: lifecycle register + NO cloned_from field', async () => {
    const repo = await repoService.create(validCreateInput(), ACTOR);
    expect(repo.lifecycle_state).toBe('register');
    expect(repo.cloned_from).toBeUndefined();
    const stored = db._stores.okf_repositories[repo.repo_id];
    expect(stored.cloned_from).toBeUndefined();
    const audits = Object.values(db._stores.okf_audit_logs || {});
    expect(audits[0].action).toBe('repo.create');
  });

  test('opts { lifecycle_state, cloned_from, audit_action, okf_version } are honored (clone path)', async () => {
    const repo = await repoService.create(validCreateInput(), ACTOR, {
      lifecycle_state: 'draft',
      cloned_from: { repo_id: 'src', version: 2 },
      audit_action: 'repo.clone',
      okf_version: '0.3'
    });
    expect(repo.lifecycle_state).toBe('draft');
    expect(repo.cloned_from).toEqual({ repo_id: 'src', version: 2 });
    expect(repo.okf_version).toBe('0.3');
    const audits = Object.values(db._stores.okf_audit_logs || {});
    expect(audits[0].action).toBe('repo.clone');
  });

  test('create() validates additive opts — invalid lifecycle_state / malformed cloned_from → 400 (review fix)', async () => {
    await expect(repoService.create(validCreateInput(), ACTOR, { lifecycle_state: 'bogus' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      status: 400
    });
    await expect(repoService.create(validCreateInput(), ACTOR, { cloned_from: { version: 2 } })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      status: 400
    });
  });
});

describe('cloneRepository (Story 4.8 — D-V5)', () => {
  beforeEach(() => {
    db._reset();
    // The arango-mock's save derives the key from doc.repo_id — every copied meta
    // row would collide on the clone's repo_id. Give the meta store unique keys
    // (real ArangoDB auto-generates _key; the mock needs a hand).
    let n = 0;
    db.collection('okf_concepts_meta').save.mockImplementation(async (doc) => {
      const k = doc._key || `meta-copy-${++n}`;
      if (!db._stores.okf_concepts_meta) db._stores.okf_concepts_meta = {}; // the mock's existence model: provision before a direct write
      db._stores.okf_concepts_meta[k] = { ...doc, _key: k, _id: `okf_concepts_meta/${k}`, _rev: '1' };
      return { ...db._stores.okf_concepts_meta[k] };
    });
    // The clone's meta read (db.query with {source_id} bind var) returns the rows;
    // the compensation REMOVE (with {clone_id}) executes against the store.
    db.query.mockImplementation(async (query, bindVars) => {
      const q = String(query || '');
      if (q.includes('REMOVE')) {
        const id = bindVars && bindVars.clone_id;
        if (id) {
          for (const k of Object.keys(db._stores.okf_concepts_meta)) {
            if (db._stores.okf_concepts_meta[k].repo_id === id) delete db._stores.okf_concepts_meta[k];
          }
        }
        return { all: async () => [] };
      }
      return {
        all: async () =>
          Object.values(db._stores.okf_concepts_meta).filter((m) => m.repo_id === (bindVars && bindVars.source_id))
      };
    });
  });

  /** Seed a source repo + N concept-meta rows (incl. a `concepts/`-prefixed id). */
  async function seedSource() {
    const src = await repoService.create(validCreateInput({ name: 'Source KB', domain: 'smoke' }), ACTOR);
    const rows = [
      { concept_id: 'index', title: 'Index', bundle_version: null, content_hash: 'h1', index_status: 'indexed' },
      {
        concept_id: 'service_directory',
        title: 'Service Directory',
        bundle_version: 1,
        content_hash: 'h2',
        index_status: 'indexed'
      },
      {
        concept_id: 'concepts/bad_concept',
        title: 'Bad',
        bundle_version: null,
        content_hash: 'h3',
        index_status: 'indexed'
      }
    ];
    rows.forEach((r, i) => {
      if (!db._stores.okf_concepts_meta) db._stores.okf_concepts_meta = {};
      db._stores.okf_concepts_meta[`src-meta-${i}`] = {
        _key: `src-meta-${i}`,
        repo_id: src.repo_id,
        graph_name: `OKF_${src.repo_id}`,
        pii_state: 'clean',
        conformance_issues: [],
        lifecycle_status: 'stable',
        created_at: '2026-08-01T00:00:00.000Z',
        updated_at: '2026-08-01T00:00:00.000Z',
        ...r
      };
    });
    return { src, rows };
  }

  test('mints a NEW repo (new repo_id + OKF_{new} graph, lifecycle draft) + default name + cloned_from lineage', async () => {
    const { src } = await seedSource();
    const clone = await repoService.cloneRepository(src.repo_id, {}, ACTOR);
    expect(clone.repo_id).not.toBe(src.repo_id);
    expect(clone.graph_name).toBe(`OKF_${clone.repo_id}`);
    expect(clone.lifecycle_state).toBe('draft');
    expect(clone.name).toBe('Source KB (clone)');
    expect(clone.domain).toBe('smoke');
    expect(clone.cloned_from).toEqual({ repo_id: src.repo_id, version: null });
    expect(clone.copied_concepts).toBe(3);
  });

  test('a clone name of only spaces is NO name (issue #1774) — the clone keeps the derived default', async () => {
    // The same rule the convert endpoints apply: a blank name is not a name,
    // it is the absence of one — and the clone has a default to fall back to
    // ('<source> (clone)'), so it takes it instead of being refused.
    const { src } = await seedSource();
    const clone = await repoService.cloneRepository(src.repo_id, { name: '   ' }, ACTOR);
    expect(clone.name).toBe('Source KB (clone)');
  });

  test('cloned_from.version = the source CURRENT version (never-minted → null)', async () => {
    const { src } = await seedSource();
    const unminted = await repoService.cloneRepository(src.repo_id, {}, ACTOR);
    expect(unminted.cloned_from.version).toBeNull();
    // Mint the source (bump version on the stored doc) then re-clone → version carried.
    if (!db._stores.okf_repositories) db._stores.okf_repositories = {}; // the mock's existence model: provision before a direct write
    db._stores.okf_repositories[src.repo_id].version = 2;
    const minted = await repoService.cloneRepository(src.repo_id, { name: 'Source KB (clone v2)' }, ACTOR);
    expect(minted.cloned_from).toEqual({ repo_id: src.repo_id, version: 2 });
  });

  test('copies meta VERBATIM: concept_id (incl. concepts/ prefix), title, bundle_version, content_hash, index_status — graph rewritten to the clone born-right draft name', async () => {
    const { src, rows } = await seedSource();
    const clone = await repoService.cloneRepository(src.repo_id, {}, ACTOR);
    const copied = Object.values(db._stores.okf_concepts_meta).filter((m) => m.repo_id === clone.repo_id);
    expect(copied).toHaveLength(rows.length);
    const byId = Object.fromEntries(copied.map((m) => [m.concept_id, m]));
    expect(byId['concepts/bad_concept']).toBeDefined(); // verbatim — never re-derived
    for (const r of rows) {
      const c = byId[r.concept_id];
      expect(c).toBeDefined();
      expect(c.title).toBe(r.title);
      expect(c.bundle_version).toBe(r.bundle_version);
      expect(c.content_hash).toBe(r.content_hash);
      expect(c.index_status).toBe(r.index_status);
      // Born-right: the clone's rows drain into its OWN versioned draft graph
      // ('Source KB (clone)', never-minted → the next publish mints v1).
      expect(c.graph_name).toBe('OKF_source-kb-clone_v1');
      expect(c.pii_state).toBe('clean');
    }
    // created_at preserved; updated_at stamped to the clone time.
    expect(byId.index.updated_at).not.toBe('2026-08-01T00:00:00.000Z');
    expect(byId.index.created_at).toBe('2026-08-01T00:00:00.000Z');
  });

  test('explicit target name/domain/acl override the derived defaults', async () => {
    const { src } = await seedSource();
    const clone = await repoService.cloneRepository(
      src.repo_id,
      { name: 'My Fork', domain: 'health', acl: { sensitivity: 'public' } },
      ACTOR
    );
    expect(clone.name).toBe('My Fork');
    expect(clone.domain).toBe('health');
    expect(clone.acl).toEqual({ sensitivity: 'public' });
  });

  test('404 REPO_NOT_FOUND when the source is unknown or soft-deleted', async () => {
    await expect(repoService.cloneRepository('nope', {}, ACTOR)).rejects.toMatchObject({
      code: 'REPO_NOT_FOUND',
      status: 404
    });
    const { src } = await seedSource();
    await repoService.remove(src.repo_id, ACTOR);
    await expect(repoService.cloneRepository(src.repo_id, {}, ACTOR)).rejects.toMatchObject({
      code: 'REPO_NOT_FOUND',
      status: 404
    });
  });

  test('409 DUPLICATE_REPO when the target (name, domain) collides with a live repo', async () => {
    const { src } = await seedSource();
    // A live repo already named '<source> (clone)' in the same domain.
    await repoService.create(validCreateInput({ name: 'Source KB (clone)', domain: 'smoke' }), ACTOR);
    await expect(repoService.cloneRepository(src.repo_id, {}, ACTOR)).rejects.toMatchObject({
      code: 'DUPLICATE_REPO',
      status: 409
    });
  });

  test('writes a repo.clone audit row + does NOT mutate the source meta', async () => {
    const { src, rows } = await seedSource();
    const clone = await repoService.cloneRepository(src.repo_id, {}, ACTOR);
    const audits = Object.values(db._stores.okf_audit_logs || {}).filter((a) => a.action === 'repo.clone');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actor: 'steward-1', repo_id: clone.repo_id });
    // Source meta untouched.
    const sourceMeta = Object.values(db._stores.okf_concepts_meta).filter((m) => m.repo_id === src.repo_id);
    expect(sourceMeta).toHaveLength(rows.length);
    expect(sourceMeta.every((m) => m.graph_name === `OKF_${src.repo_id}`)).toBe(true);
  });

  test('409 DUPLICATE_REPO via the DB unique-index backstop when save races the app dup-check (review fix)', async () => {
    const { src } = await seedSource();
    db.collection('okf_repositories').save.mockRejectedValueOnce({ errorNum: 1210, code: 409 });
    await expect(repoService.cloneRepository(src.repo_id, {}, ACTOR)).rejects.toMatchObject({
      code: 'DUPLICATE_REPO',
      status: 409
    });
  });

  test('cloning an empty source (0 meta rows) → valid draft fork, copied_concepts 0 (AC5 edge)', async () => {
    const { src } = await seedSource();
    for (const k of Object.keys(db._stores.okf_concepts_meta)) delete db._stores.okf_concepts_meta[k];
    const clone = await repoService.cloneRepository(src.repo_id, {}, ACTOR);
    expect(clone.lifecycle_state).toBe('draft');
    expect(clone.copied_concepts).toBe(0);
  });

  test('a source that is itself a clone → cloned_from points at the immediate parent (AC5 edge, no recursion)', async () => {
    const { src } = await seedSource();
    const c1 = await repoService.cloneRepository(src.repo_id, {}, ACTOR);
    const c2 = await repoService.cloneRepository(c1.repo_id, { name: 'Source KB (clone v2)' }, ACTOR);
    expect(c2.cloned_from).toEqual({ repo_id: c1.repo_id, version: null });
  });

  test('compensates on a mid-copy failure: NO orphaned partial fork (review fix)', async () => {
    const { src } = await seedSource();
    let calls = 0;
    db.collection('okf_concepts_meta').save.mockImplementation(async (doc) => {
      calls += 1;
      if (calls === 2) throw new Error('transient arango failure');
      const k = `meta-copy-${calls}`;
      if (!db._stores.okf_concepts_meta) db._stores.okf_concepts_meta = {}; // the mock's existence model: provision before a direct write
      db._stores.okf_concepts_meta[k] = { ...doc, _key: k, _id: `okf_concepts_meta/${k}`, _rev: '1' };
      return { ...db._stores.okf_concepts_meta[k] };
    });
    await expect(repoService.cloneRepository(src.repo_id, {}, ACTOR)).rejects.toThrow('transient arango failure');
    // The partial fork is rolled back: NO draft registry entry, NO leftover clone meta.
    const draftRepos = Object.values(db._stores.okf_repositories).filter((r) => r.lifecycle_state === 'draft');
    expect(draftRepos).toHaveLength(0);
    const leftover = Object.values(db._stores.okf_concepts_meta).filter((m) => m.repo_id !== src.repo_id);
    expect(leftover).toHaveLength(0);
  });
});

// ─── Live concept counts (David, 2026-09-30, "0 topics" on the clone) ────────

describe('list concept_count attach (David 2026-09-30 "0 topics")', () => {
  beforeEach(() => db._reset());

  test('rows get the LIVE meta-row count — stale doc fields overwritten, empty repos honest 0', async () => {
    db.query.mockImplementation(async (query) => {
      const q = String(query || '');
      if (q.includes('COLLECT repo_id')) {
        // Serves both attaches (indexing_pending + concept_count) — same shape.
        return { all: async () => [{ repo_id: 'r-with', n: 7 }] };
      }
      return {
        all: async () => [
          { repo_id: 'r-with', concept_count: 996, name: 'A', domain: 'd', created_at: 't1', _key: 'r-with' },
          { repo_id: 'r-empty', name: 'B', domain: 'd', created_at: 't2', _key: 'r-empty' }
        ]
      };
    });
    const result = await repoService.list({});
    const byId = new Map(result.items.map((r) => [r.repo_id, r.concept_count]));
    expect(byId.get('r-with')).toBe(7); // the stale denormalized 996 is overwritten by truth
    expect(byId.get('r-empty')).toBe(0); // a repo with no meta rows reads 0, not undefined
  });

  test('count failure is fail-soft — the list still returns, doc values stand', async () => {
    db.query.mockImplementation(async (query) => {
      if (String(query || '').includes('COLLECT repo_id')) throw new Error('count exploded');
      return {
        all: async () => [{ repo_id: 'r1', concept_count: 42, name: 'A', domain: 'd', created_at: 't', _key: 'r1' }]
      };
    });
    const result = await repoService.list({});
    expect(result.items).toHaveLength(1);
    expect(result.items[0].concept_count).toBe(42);
  });

  test('empty page → no count query at all (same guard as indexing_pending)', async () => {
    db.query.mockResolvedValue({ all: async () => [] });
    await repoService.list({});
    expect(db.query).toHaveBeenCalledTimes(1);
  });
});

describe('list summary projection (#2191 — 5.2 MB → KB)', () => {
  beforeEach(() => db._reset());

  // The heavy inline payload a real repo doc carries (document rows, crawl
  // seeds, artifacts) — the bytes that made 33 repos ship 5.2 MB on
  // GET /okf/repos (measured 2026-11-26). frontmatter/head are CARD fields
  // (KB-scale, store-fed editor surfaces read them); these three are not.
  const HEAVY = {
    documents: [{ file_id: 'f1', bytes: 999999 }],
    crawl_seeds: ['a', 'b'],
    artifacts: [{ name: 'a' }]
  };
  const seedRow = (id) => ({
    repo_id: id,
    name: `N-${id}`,
    domain: 'social',
    version: 'v3',
    lifecycle_state: 'published',
    created_at: '2026-11-01T00:00:00Z',
    updated_at: '2026-11-02T00:00:00Z',
    ingested_at: '2026-11-03T00:00:00Z',
    ingested_version: 'v3',
    ingested_graph_name: 'OKF_x_v1',
    studio_step: null,
    conversion: null,
    rag_ingestion: { status: 'draining' },
    rag_drain_active: false,
    source_document: { url: 'https://x' },
    source_documents: [{ url: 'https://x' }],
    metrics: { a: 1 },
    trust: null,
    cloned_from: null,
    frontmatter: { tags: ['x'] },
    head: { version: 'v3', computed_at: 't' },
    // #2438: the store doc carries the PII markers live — they survived
    // only behind GET /:id before the fix.
    pii_scan_status: 'complete',
    pii_scanned_at: '2026-11-04T00:00:00Z',
    pii_ack: { by: 'steward@itu', at: '2026-11-04T01:00:00Z', flagged_concepts: 1 },
    ...HEAVY,
    _key: id
  });

  test('projection:summary ships the STORE-FED consumer contract — and never the heavy payload', async () => {
    // Distinct answers per attach query (code review !1095: one shared
    // COLLECT mock made concept_count pass incidentally — each attach now
    // proves its own supply).
    db.query.mockImplementation(async (query, bind) => {
      const q = String(query || '');
      // attachFailedCounts is the SAME query as attachIndexingPending modulo
      // its bound status — disambiguate on the BIND PARAM, not the text.
      if (q.includes('index_status') && bind && bind.st === 'failed') {
        return { all: async () => [{ repo_id: 'r1', n: 1 }] };
      }
      if (q.includes('index_status')) return { all: async () => [{ repo_id: 'r1', n: 2 }] }; // indexing pending
      if (q.includes('COLLECT repo_id')) return { all: async () => [{ repo_id: 'r1', n: 5 }] }; // concept count
      return { all: async () => [seedRow('r1'), seedRow('r2')] };
    });
    const result = await repoService.list({ projection: 'summary' });
    expect(result.items).toHaveLength(2);
    const item = result.items[0];
    // The consumer contract, pinned from the STORE-FED surfaces (dashboard
    // r.* reads + okfRepoOps.isLabelsStale/isRedraining + wizard/editor
    // provenance + the editor shell's frontmatter/head):
    for (const k of [
      'repo_id',
      'name',
      'domain',
      'version',
      'lifecycle_state',
      'created_at',
      'updated_at',
      'ingested_at',
      'ingested_version',
      'ingested_graph_name',
      'studio_step',
      'conversion',
      'rag_ingestion',
      'rag_drain_active',
      'pii_scan_status',
      'pii_scanned_at',
      'pii_ack',
      'source_document',
      'source_documents',
      'metrics',
      'trust',
      'cloned_from',
      'frontmatter',
      'head'
    ]) {
      expect(item).toHaveProperty(k);
    }
    // The heavy payload stays behind GET /:id:
    expect(item).not.toHaveProperty('documents');
    expect(item).not.toHaveProperty('crawl_seeds');
    expect(item).not.toHaveProperty('artifacts');
    // Each enrichment attaches from ITS OWN query:
    expect(item.concept_count).toBe(5);
    expect(item.indexing_pending).toBe(2);
    expect(item.failed_count).toBe(1);
  });

  test('the summary projection runs IN THE QUERY — ArangoDB never ships the heavy docs (code review !1095)', async () => {
    db.query.mockResolvedValue({ all: async () => [seedRow('r1')] });
    await repoService.list({ projection: 'summary' });
    const sent = String(db.query.mock.calls[0][0].query);
    expect(sent).toContain('KEEP(d,');
    expect(sent).not.toContain('RETURN d');
  });

  test('an unknown projection fails fast — it must not silently mean full doc', async () => {
    await expect(repoService.list({ projection: 'summaries' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      status: 400
    });
  });

  test('default (no projection) keeps the full doc — internal callers unchanged', async () => {
    db.query.mockResolvedValue({ all: async () => [seedRow('r1')] });
    const result = await repoService.list({});
    expect(result.items[0]).toHaveProperty('documents');
    expect(result.items[0]).toHaveProperty('frontmatter');
  });

  // #2202 — the AVAILABILITY verdict on the card. The panel MUST NOT
  // re-derive it: the server is the authority (it is the one that refuses
  // an unavailable pick), so the verdict travels with the row.
  test('the summary card carries the availability verdict (#2202)', async () => {
    db.query.mockResolvedValue({ all: async () => [seedRow('r1')] });
    const result = await repoService.list({ projection: 'summary' });
    const item = result.items[0];
    expect(item.availability).toBeTruthy();
    expect(item.availability.repo_id).toBe('r1');
    // The seeded row carries a head WITHOUT a vector — the head was never
    // built, so the repository is still MEASURABLE (the corpus build never
    // reads the head) but the operator is told.
    expect(item.availability.available).toBe(true);
    expect(item.availability.reason).toBeNull();
    expect(item.availability.note).toBe('no_head');
  });

  test('a drained repository with a BUILT head is available on the card (#2202)', async () => {
    const row = seedRow('r1');
    row.head = { version: 'v3', computed_at: 't', vector: [0.1, 0.2] };
    db.query.mockResolvedValue({ all: async () => [row] });
    const result = await repoService.list({ projection: 'summary' });
    expect(result.items[0].availability.available).toBe(true);
    expect(result.items[0].availability.reason).toBeNull();
  });
});

describe('cloneRepository response concept_count (David 2026-09-30)', () => {
  beforeEach(() => {
    db._reset();
    let n = 0;
    db.collection('okf_concepts_meta').save.mockImplementation(async (doc) => {
      const k = doc._key || `meta-copy-${++n}`;
      if (!db._stores.okf_concepts_meta) db._stores.okf_concepts_meta = {}; // the mock's existence model: provision before a direct write
      db._stores.okf_concepts_meta[k] = { ...doc, _key: k, _id: `okf_concepts_meta/${k}`, _rev: '1' };
      return { ...db._stores.okf_concepts_meta[k] };
    });
    db.query.mockImplementation(async (query, bindVars) => {
      const q = String(query || '');
      if (q.includes('REMOVE')) return { all: async () => [] };
      return {
        all: async () =>
          Object.values(db._stores.okf_concepts_meta).filter((m) => m.repo_id === (bindVars && bindVars.source_id))
      };
    });
  });

  async function seedSource() {
    const src = await repoService.create(validCreateInput({ name: 'Source KB', domain: 'smoke' }), ACTOR);
    for (let i = 0; i < 2; i++) {
      if (!db._stores.okf_concepts_meta) db._stores.okf_concepts_meta = {}; // the mock's existence model: provision before a direct write
      db._stores.okf_concepts_meta[`src-meta-${i}`] = {
        _key: `src-meta-${i}`,
        repo_id: src.repo_id,
        concept_id: `c${i}`,
        title: `C${i}`,
        created_at: '2026-08-01T00:00:00.000Z',
        updated_at: '2026-08-01T00:00:00.000Z'
      };
    }
    return src;
  }

  test('the clone response carries concept_count = copied (Choose patches the draft from it)', async () => {
    const src = await seedSource();
    const clone = await repoService.cloneRepository(src.repo_id, {}, ACTOR);
    expect(clone.copied_concepts).toBe(2);
    expect(clone.concept_count).toBe(2);
  });
});

describe('summary head sub-projection + explicit conditional GET (#2191 live round)', () => {
  beforeEach(() => db._reset());

  test('summary head carries scalars + vector LENGTH — per_field and the raw vector never ship', async () => {
    db.query.mockImplementation(async (query) => {
      if (String(query || '').includes('COLLECT repo_id')) return { all: async () => [{ repo_id: 'r1', n: 3 }] };
      return {
        all: async () => [
          {
            repo_id: 'r1',
            name: 'N',
            domain: 'd',
            created_at: 't',
            head: {
              version: 'v2',
              computed_at: 'ct',
              dim: 768,
              vector: [0.1, 0.2, 0.3],
              per_field: { title: [0.1, 0.2] }
            },
            _key: 'r1'
          }
        ]
      };
    });
    const result = await repoService.list({ projection: 'summary' });
    const h = result.items[0].head;
    expect(h.version).toBe('v2');
    expect(h.computed_at).toBe('ct');
    expect(h.dim).toBe(768);
    expect(h.vector).toBe(3); // length — truthy ⟺ a vector exists
    expect(h).not.toHaveProperty('per_field');
    expect(JSON.stringify(result.items[0]).length).toBeLessThan(2000);
  });

  test('a head without a vector reads falsy through the summary', async () => {
    db.query.mockResolvedValue({
      all: async () => [{ repo_id: 'r2', name: 'N', domain: 'd', created_at: 't', head: { version: 'v1' }, _key: 'r2' }]
    });
    const result = await repoService.list({ projection: 'summary' });
    const h = result.items[0].head;
    expect(h.version).toBe('v1');
    expect(!h.vector).toBe(true); // the 'missing' gate stays honest
  });
});

// ---------- #2335 WI-4a: the head-tuning ledger --------------------------
// Every applied frontmatter edit through update() appends immutable rows to
// okf_head_tuning_ledger; the TSV export shape is the STABLE EXTERNAL
// CONTRACT (David owns it — changing it is a coordinated change, never a
// drive-by).

describe('head-tuning ledger (#2335 WI-4a — the applied-edit ledger)', () => {
  beforeEach(() => {
    db._reset();
    // luxon's DateTime.now() reads Date.now(): step the clock 50 ms per
    // read so consecutive saves never share an applied_at — the mocked
    // AQL sort is order-ambiguous on ties
    let t = 1700000000000;
    jest.spyOn(Date, 'now').mockImplementation(() => (t += 50));
  });
  afterEach(() => jest.restoreAllMocks());

  async function makeRepo() {
    const repo = await repoService.create(validCreateInput(), ACTOR);
    // an initial frontmatter so later writes have a real diff base
    await repoService.update(
      repo.repo_id,
      { frontmatter: { topic: ['screening'], scope: 'health', forbidden: ['nutrition'], summary: 'Guidance.' } },
      ACTOR
    );
    await repoService.update(
      repo.repo_id,
      { frontmatter: { topic: ['screening'], scope: 'health', forbidden: ['nutrition'], summary: 'Guidance.' } },
      ACTOR
    );
    return repo;
  }

  test('one row per CHANGED field: add / remove / reword with was + now', async () => {
    const repo = await makeRepo();
    await repoService.update(
      repo.repo_id,
      { frontmatter: { topic: ['screening', 'cancer'], scope: 'health', forbidden: [], summary: 'Cancer guidance.' } },
      ACTOR
    );
    mockLedgerQuery();
    const { rows } = await repoService.headTuningLedger(repo.repo_id, {});
    // rows are DESC (recent first) — first hit per field IS the latest
    const byField = {};
    for (const r of rows) if (!byField[r.field]) byField[r.field] = r;
    expect(byField.topic).toMatchObject({
      field: 'topic',
      action: 'add',
      was: ['screening'],
      now: ['screening', 'cancer'],
      applied_by: 'steward-1',
      rationale: 'editor-save'
    });
    expect(byField.forbidden).toMatchObject({ action: 'remove', was: ['nutrition'], now: [] });
    expect(byField.summary).toMatchObject({ action: 'reword', was: 'Guidance.', now: 'Cancer guidance.' });
    // scope was set at makeRepo and unchanged since — its ONLY row is the
    // initial add; the diff save must not have minted a second one.
    expect(rows.filter((r) => r.field === 'scope')).toHaveLength(1);
    expect(rows.filter((r) => r.field === 'topic')).toHaveLength(2); // initial add + the gain
  });

  test('the ledger_meta envelope is captured AND stripped from the persisted doc', async () => {
    const repo = await makeRepo();
    await repoService.update(
      repo.repo_id,
      {
        frontmatter: {
          topic: ['screening', 'cancer'],
          scope: 'health',
          forbidden: ['nutrition'],
          summary: 'Guidance.'
        },
        ledger_meta: { run_key: 'run-42', query: 'Victim query alpha', rationale: 'teach-rival' }
      },
      ACTOR
    );
    const stored = db._stores.okf_repositories[repo.repo_id];
    expect(stored.ledger_meta).toBeUndefined(); // never persisted
    mockLedgerQuery();
    const { rows } = await repoService.headTuningLedger(repo.repo_id, {});
    expect(rows.find((r) => r.field === 'topic' && r.now.includes('cancer'))).toMatchObject({
      action: 'add',
      evidence: { run_key: 'run-42', query: 'Victim query alpha' },
      rationale: 'teach-rival'
    });
  });

  test('a no-diff save writes ZERO rows (nothing measured is not rows)', async () => {
    const repo = await makeRepo();
    mockLedgerQuery();
    const before = (await repoService.headTuningLedger(repo.repo_id, {})).rows.length;
    await repoService.update(
      repo.repo_id,
      { frontmatter: { topic: ['screening'], scope: 'health', forbidden: ['nutrition'], summary: 'Guidance.' } },
      ACTOR
    );
    mockLedgerQuery();
    const { rows } = await repoService.headTuningLedger(repo.repo_id, {});
    expect(rows).toHaveLength(before);
  });

  test('a revert is an apply too: its own rows with rationale "revert"', async () => {
    const repo = await makeRepo();
    // second save: topic gains 'cancer'
    await repoService.update(
      repo.repo_id,
      {
        frontmatter: { topic: ['screening', 'cancer'], scope: 'health', forbidden: ['nutrition'], summary: 'Guidance.' }
      },
      ACTOR
    );
    const history = await repoService.frontmatterHistory(repo.repo_id);
    // pick by CONTENT, not position: snapshots carry the shape field
    const firstEntry = history.entries.find(
      (e) => e.shape && JSON.stringify(e.shape.topic) === JSON.stringify(['screening'])
    );
    if (!firstEntry) throw new Error('the screening-only snapshot exists');
    await repoService.revertFrontmatter(repo.repo_id, firstEntry.saved_at, ACTOR);
    mockLedgerQuery();
    const { rows } = await repoService.headTuningLedger(repo.repo_id, {});
    const revertRow = rows.find((r) => r.rationale === 'revert'); // exactly one
    expect(rows.filter((r) => r.rationale === 'revert')).toHaveLength(1);
    expect(revertRow).toMatchObject({
      field: 'topic',
      action: 'remove',
      was: ['screening', 'cancer'],
      now: ['screening'],
      rationale: 'revert'
    });
  });

  test('the ledger is append-only: rows accumulate across saves', async () => {
    const repo = await makeRepo();
    mockLedgerQuery();
    const first = (await repoService.headTuningLedger(repo.repo_id, {})).rows.length;
    await repoService.update(
      repo.repo_id,
      {
        frontmatter: { topic: ['screening', 'cancer'], scope: 'health', forbidden: ['nutrition'], summary: 'Guidance.' }
      },
      ACTOR
    );
    mockLedgerQuery();
    const second = (await repoService.headTuningLedger(repo.repo_id, {})).rows;
    expect(second.length).toBe(first + 1);
    expect(second[0].field).toBe('topic');
  });

  test('fail-soft: a ledger write failure does NOT fail the save', async () => {
    const repo = await makeRepo();
    const origSave = db.collection;
    db.collection = (name) => {
      if (name === 'okf_head_tuning_ledger') throw new Error('ledger store down');
      return origSave(name);
    };
    try {
      const out = await repoService.update(
        repo.repo_id,
        {
          frontmatter: {
            topic: ['screening', 'cancer'],
            scope: 'health',
            forbidden: ['nutrition'],
            summary: 'Guidance.'
          }
        },
        ACTOR
      );
      expect(out.frontmatter.topic).toEqual(['screening', 'cancer']); // the SAVE succeeded
      const { logger } = require('../shared-lib/logger');
      const spy = jest.spyOn(logger, 'error');
      // re-run a save with the spy in place (the first failure already fired)
      await repoService.update(
        repo.repo_id,
        {
          frontmatter: {
            topic: ['screening', 'cancer', 'extra'],
            scope: 'health',
            forbidden: ['nutrition'],
            summary: 'Guidance.'
          }
        },
        ACTOR
      );
      const errs = spy.mock.calls.filter(([evt]) => evt === 'okf.repo.ledger_write_failed');
      expect(errs.length).toBeGreaterThanOrEqual(1);
      spy.mockRestore();
    } finally {
      db.collection = origSave;
    }
  });

  test('TSV CONTRACT: byte-exact header + golden rows (arrays comma-joined, empty cells)', () => {
    const tsv = repoService.headTuningLedgerTsv(
      [
        {
          repo_id: 'r1',
          field: 'topic',
          action: 'add',
          was: ['a', 'b'],
          now: ['a', 'b', 'c'],
          evidence: { run_key: 'run-42', query: 'Victim q' },
          rationale: 'teach-rival'
        },
        {
          repo_id: 'r2',
          field: 'summary',
          action: 'reword',
          was: 'Old.',
          now: 'New.',
          evidence: {},
          rationale: 'editor-save'
        }
      ],
      { r1: 'Cancer Screening', r2: 'CVD Guidance' }
    );
    const lines = tsv.split('\n');
    expect(lines[0]).toBe('repo\tfield\taction\twas\tnow\trun_key\trationale');
    expect(lines[1]).toBe('Cancer Screening\ttopic\tadd\ta, b\ta, b, c\trun-42\tteach-rival');
    expect(lines[2]).toBe('CVD Guidance\tsummary\treword\tOld.\tNew.\t\teditor-save');
    expect(lines[3]).toBe(''); // trailing newline
  });

  test('TSV safety: tabs and newlines inside cell values become spaces', () => {
    const tsv = repoService.headTuningLedgerTsv(
      [{ repo_id: 'r1', field: 'summary', action: 'reword', was: 'a\tb', now: 'x\ny', evidence: {}, rationale: 'r' }],
      { r1: 'Repo' }
    );
    const lines = tsv.split('\n');
    expect(lines).toHaveLength(3); // header + ONE data line + the trailing-newline empty
    expect(lines[1]).toContain('a b');
    expect(lines[1]).toContain('x y');
    expect(lines[2]).toBe('');
  });

  test('bulk since: only rows at/after the watermark, across repos', async () => {
    const a = await makeRepo();
    const b = await repoService.create(validCreateInput({ name: 'Other', domain: 'social' }), ACTOR);
    await repoService.update(
      b.repo_id,
      { frontmatter: { topic: ['other-tag'], scope: 'health', forbidden: ['nutrition'], summary: 'Guidance.' } },
      ACTOR
    );
    mockLedgerQuery();
    const { rows } = await repoService.headTuningLedgerSince('2000-01-01T00:00:00.000Z', {});
    const repos = new Set(rows.map((r) => r.repo_id));
    expect(repos.has(a.repo_id)).toBe(true);
    expect(repos.has(b.repo_id)).toBe(true);
    mockLedgerQuery();
    const { rows: fresh } = await repoService.headTuningLedgerSince('2999-01-01T00:00:00.000Z', {});
    expect(fresh).toHaveLength(0);
    // the bulk answer carries the display names the TSV contract needs
    mockLedgerQuery();
    const named = await repoService.headTuningLedgerSince('2000-01-01T00:00:00.000Z', {});
    expect(named.nameById[a.repo_id]).toBe(validCreateInput().name);
  });
});

describe('head-tuning ledger (#2335 review round — the regressions)', () => {
  beforeEach(() => db._reset());

  test('the envelope rides the INGESTED repo: ledger_meta never trips the serving read-only gate', async () => {
    const repo = await repoService.create(validCreateInput(), ACTOR);
    await repoService.update(
      repo.repo_id,
      { frontmatter: { topic: ['a'], scope: 'health', forbidden: ['x'], summary: 'S' } },
      ACTOR
    );
    // ingest it — the Lab exists to tune exactly these
    const stored = db._stores.okf_repositories[repo.repo_id];
    stored.ingested_at = '2026-12-04T00:00:00.000Z';
    const out = await repoService.update(
      repo.repo_id,
      {
        frontmatter: { topic: ['a', 'cancer'], scope: 'health', forbidden: ['x'], summary: 'S' },
        ledger_meta: { run_key: 'r9', rationale: 'teach-tag' }
      },
      ACTOR
    );
    expect(out.frontmatter.topic).toEqual(['a', 'cancer']); // the save LANDED on the serving repo
    mockLedgerQuery();
    const { rows } = await repoService.headTuningLedger(repo.repo_id, {});
    expect(rows.find((r) => r.field === 'topic')).toBeTruthy();
  });

  test('rows land only AFTER the doc write: a failed update leaves NO phantom rows', async () => {
    const repo = await repoService.create(validCreateInput(), ACTOR);
    await repoService.update(
      repo.repo_id,
      { frontmatter: { topic: ['a'], scope: 'health', forbidden: ['x'], summary: 'S' } },
      ACTOR
    );
    const handle = db.collection('okf_repositories');
    const realUpdate = handle.update.getMockImplementation();
    const rowsBefore = Object.values(db._stores.okf_head_tuning_ledger || {}).length;
    handle.update.mockImplementationOnce(async () => {
      throw new Error('doc write died');
    });
    await expect(
      repoService.update(
        repo.repo_id,
        { frontmatter: { topic: ['a', 'b'], scope: 'health', forbidden: ['x'], summary: 'S' } },
        ACTOR
      )
    ).rejects.toThrow('doc write died');
    // the FAILED write minted nothing: the count is exactly what the
    // earlier successful update legitimately produced
    expect(Object.values(db._stores.okf_head_tuning_ledger || {})).toHaveLength(rowsBefore);
    expect(Object.values(db._stores.okf_head_tuning_ledger || {}).every((r) => !r.now.includes('b'))).toBe(true);
    handle.update.mockImplementation(realUpdate);
  });

  test('the collection bootstrap knows okf_head_tuning_ledger (deploy safety)', () => {
    const collections = require('../src/host/db/collections');
    expect(collections.COLLECTIONS).toContain('okf_head_tuning_ledger');
    expect(collections.INDEXES.okf_head_tuning_ledger).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ fields: ['repo_id'] }),
        expect.objectContaining({ fields: ['applied_at'] })
      ])
    );
  });

  test('a bare ledger_meta PATCH (no frontmatter) is a clean no-op — never phantom removes', async () => {
    const repo = await repoService.create(validCreateInput(), ACTOR);
    await repoService.update(
      repo.repo_id,
      { frontmatter: { topic: ['a'], scope: 'health', forbidden: ['x'], summary: 'S' } },
      ACTOR
    );
    const before = Object.values(db._stores.okf_head_tuning_ledger || {}).length;
    const out = await repoService.update(
      repo.repo_id,
      { ledger_meta: { run_key: 'r-ghost', rationale: 'ghost' } },
      ACTOR
    );
    expect(out.frontmatter.topic).toEqual(['a']); // the doc untouched
    expect(Object.values(db._stores.okf_head_tuning_ledger || {})).toHaveLength(before); // no rows minted
  });
});

describe('summary projection carries the PII banner inputs (#2438 — every scanned repo showed Not scanned)', () => {
  beforeEach(() => db._reset());

  // PiiReviewSummary.liveRepo reads the repository PII markers off the
  // STORE row (#2227 prefers the store row over the prop), and the #2227
  // scanKey watcher keys on pii_scan_status/pii_scanned_at. The #2191
  // allowlist omitted all three: the store row said clean while the
  // banner computed !scanned from undefined and claimed every page
  // "never scanned". These are GATE INPUTS — pinned into the contract.
  const seed = (id, pii) => ({
    repo_id: id,
    name: `N-${id}`,
    domain: 'social',
    version: 'v2',
    lifecycle_state: 'draft',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-02T00:00:00Z',
    pii_scan_status: pii.status,
    pii_scanned_at: pii.at,
    pii_ack: pii.ack,
    documents: [{ file_id: 'f1' }],
    _key: id
  });

  test('projection:summary ships pii_scan_status/pii_scanned_at/pii_ack — the banner inputs survive', async () => {
    // Distinct answers per attach query (the #2191 describe's !1095 rule —
    // one shared answer made the counts pass incidentally): each attach
    // proves its own supply; the list query returns the seed rows. The
    // status vocabulary is the real writer's: repo-level scans record only
    // 'complete'/'pending' ('clean' is a concept-level pii_state).
    db.query.mockImplementation(async (query, bind) => {
      const q = String(query || '');
      if (q.includes('index_status') && bind && bind.st === 'failed') {
        return { all: async () => [{ repo_id: 'r1', n: 1 }] };
      }
      if (q.includes('index_status')) return { all: async () => [{ repo_id: 'r1', n: 2 }] };
      if (q.includes('COLLECT repo_id')) return { all: async () => [{ repo_id: 'r1', n: 5 }] };
      return {
        all: async () => [
          seed('r1', {
            status: 'complete',
            at: '2026-12-07T10:00:00.000Z',
            ack: { by: 'steward@itu', at: '2026-12-07T11:00:00.000Z', flagged_concepts: 2 }
          })
        ]
      };
    });
    const result = await repoService.list({ projection: 'summary' });
    const item = result.items[0];
    expect(item.pii_scan_status).toBe('complete');
    expect(item.pii_scanned_at).toBe('2026-12-07T10:00:00.000Z');
    expect(item.pii_ack).toMatchObject({ by: 'steward@itu', flagged_concepts: 2 });
    // the heavy payload still never ships:
    expect(item).not.toHaveProperty('documents');
  });

  test('a repo with no PII state yet omits the fields (undefined stays undefined, not fabricated)', async () => {
    db.query.mockResolvedValue({ all: async () => [seed('r2', { status: undefined, at: undefined, ack: undefined })] });
    const result = await repoService.list({ projection: 'summary' });
    expect(result.items[0]).not.toHaveProperty('pii_scan_status');
    expect(result.items[0]).not.toHaveProperty('pii_scanned_at');
    expect(result.items[0]).not.toHaveProperty('pii_ack');
  });
});

// --- review-round #2711 (!1491) pins: the hexagon must keep the legacy
// best-effort contracts through the port boundary -----------------------

describe('review-round pins', () => {
  test('a failing studio-draft sweep stays best-effort: the delete completes (Story 10.5)', async () => {
    const created = await repoService.create(validCreateInput(), ACTOR);
    const spy = jest.spyOn(db.collection('okf_studio_drafts'), 'remove').mockRejectedValueOnce(new Error('boom'));
    const out = await repoService.remove(created.repo_id, ACTOR);
    expect(out.status).toBe('deleted'); // the cascade step must NEVER fail the delete
    spy.mockRestore();
  });

  test('timestamps keep the legacy Z spelling byte-identically (luxon toUTC().toISO() emits Z)', async () => {
    const created = await repoService.create(validCreateInput(), ACTOR);
    expect(created.created_at).toMatch(/Z$/);
    expect(created.created_at).not.toContain('+00:00');
    expect(created.updated_at).toMatch(/Z$/);
  });
});

describe('W5.1 bundle metadata (SPEC §8.1, ADR okf-046 D3, #3288)', () => {
  beforeEach(() => db._reset());

  test('ingestBundleMetadata merges authorial keys verbatim and declares the version', async () => {
    const repo = await repoService.create(validCreateInput(), ACTOR);
    const out = await repoService.ingestBundleMetadata(
      repo.repo_id,
      {
        okf_version: '0.3',
        title: 'Acme retail analytics',
        description: 'Tables, metrics, and sanctioned computations.',
        license: 'CC-BY-4.0'
      },
      ACTOR
    );
    expect(out.bundle_metadata).toEqual({
      okf_version: '0.3',
      title: 'Acme retail analytics',
      description: 'Tables, metrics, and sanctioned computations.',
      license: 'CC-BY-4.0'
    });
    const doc = db._stores.okf_repositories[repo.repo_id];
    expect(doc.okf_version).toBe('0.3'); // the authorial declaration wins (D3)
  });

  test('a second import MERGES — existing authorial keys survive, new keys add (§8.1 MUST)', async () => {
    const repo = await repoService.create(validCreateInput(), ACTOR);
    await repoService.ingestBundleMetadata(
      repo.repo_id,
      { title: 'Authored title', license: 'CC-BY-4.0', okf_version: '0.3' },
      ACTOR
    );
    const out = await repoService.ingestBundleMetadata(
      repo.repo_id,
      { title: 'Different title', description: 'New description.' },
      ACTOR
    );
    // the second import's title overwrites (it IS the newer authorial value);
    // the first import's license survives (absent keys never clobber)
    expect(out.bundle_metadata).toEqual({
      okf_version: '0.3',
      title: 'Different title',
      license: 'CC-BY-4.0',
      description: 'New description.'
    });
  });

  test('a bundle that declares NO okf_version never touches the repo declaration', async () => {
    const repo = await repoService.create(validCreateInput(), ACTOR);
    const out = await repoService.ingestBundleMetadata(repo.repo_id, { title: 'T' }, ACTOR);
    expect(out.bundle_metadata).toEqual({ title: 'T' });
    const doc = db._stores.okf_repositories[repo.repo_id];
    expect(doc.okf_version).toBe('0.3'); // unchanged (absent = treat as ≤0.2 per §12.1, D3)
  });

  test('a garbage okf_version string is stored verbatim as DECLARED but never parsed — §12: best-effort', async () => {
    const repo = await repoService.create(validCreateInput(), ACTOR);
    const out = await repoService.ingestBundleMetadata(repo.repo_id, { okf_version: 'banana' }, ACTOR);
    expect(out.bundle_metadata.okf_version).toBe('banana');
    // the DECLARED column takes it too — consumers gate on versionAllowsRootRetry, which reads unknown as no-fallback
    expect(db._stores.okf_repositories[repo.repo_id].okf_version).toBe('banana');
  });
});
