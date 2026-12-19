'use strict';
// The studio-draft and crawl-conversion stores against a REAL ArangoDB - the
// ensure-first index, the aged/orphan sweeps' AQL, the MERGE-not-replace
// conversion patch and the restart sweep. Skips itself without
// ARANGO_TEST_URL; the CI job refuses a run where everything skipped.
const { HOOK_TIMEOUT_MS, openArango } = require('./helpers/arango');
const { createStudioDraftStore } = require('../../src/adapters/arangodb/studio-draft-store');
const { createCrawlConversionStore } = require('../../src/adapters/arangodb/crawl-conversion-store');

const DB_NAME = 'okf_hex_integration_draft_conv';
const REPOS = 'okf_repositories';
const DRAFTS = 'okf_studio_drafts';

const TEST_URL = process.env.ARANGO_TEST_URL;
const describeWithDatabase = TEST_URL ? describe : describe.skip;

jest.setTimeout(HOOK_TIMEOUT_MS);

let venue;
let drafts;
let conv;
let db;

describeWithDatabase('studio-draft and crawl-conversion stores against a real ArangoDB', () => {
  beforeAll(async () => {
    venue = await openArango(DB_NAME);
    if (venue.skip) return;
    db = venue.db;
    const existing = new Set((await db.listCollections()).map((c) => c.name));
    if (!existing.has(REPOS)) await db.createCollection(REPOS);
    drafts = createStudioDraftStore({ getDb: async () => db, logger: { info: () => {}, warn: () => {} } });
    conv = createCrawlConversionStore({ getDb: async () => db });
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    if (venue && !venue.skip) await venue.close();
  }, HOOK_TIMEOUT_MS);

  test('the draft store self-heals its collection and index, then round-trips', async () => {
    await drafts.getDraftDoc('nope').catch(() => {}); // the first op self-heals
    const idx = (await db.collection(DRAFTS).indexes()).filter((i) => i.type === 'persistent');
    expect(idx.some((i) => (i.fields || []).join(',') === 'updated_at')).toBe(true);

    await drafts.insertDraft({ _key: 'd1', body: 'x', updated_at: '2026-01-01' });
    await expect(drafts.getDraftDoc('d1')).resolves.toMatchObject({ body: 'x' });
    await drafts.updateDraft('d1', { body: 'y' });
    await expect(drafts.getDraftDoc('d1')).resolves.toMatchObject({ body: 'y' });
    await drafts.removeDraft('d1');
    await expect(drafts.getDraftDoc('d1')).rejects.toMatchObject({ errorNum: 1202 });
  });

  test('the aged and orphan sweeps read the real joins', async () => {
    const repos = db.collection(REPOS);
    await repos.save({ _key: 'live-repo', name: 'L' });
    await repos.save({ _key: 'gone-repo', name: 'G', deleted_at: 'x' });
    await drafts.insertDraft({ _key: 'live-repo', updated_at: '2026-01-01' });
    await drafts.insertDraft({ _key: 'gone-repo', updated_at: '2026-05-01' });
    await drafts.insertDraft({ _key: 'orphan', updated_at: '2026-05-01' });

    const aged = await drafts.listAgedKeys('2026-03-01');
    expect(aged.sort()).toEqual(['live-repo']);
    const orphans = await drafts.listOrphanKeys();
    expect(orphans.sort()).toEqual(['gone-repo', 'orphan']);
  });

  test('patchConversionRecord MERGES and never replaces; an absent repo is a no-op', async () => {
    const repos = db.collection(REPOS);
    await repos.save({ _key: 'cr1', name: 'C', conversion: { status: 'running', keep: 'k' } });
    await conv.patchConversionRecord('cr1', { stage: 'fetch' });
    await expect(repos.document('cr1')).resolves.toMatchObject({
      conversion: { status: 'running', keep: 'k', stage: 'fetch' }
    });
    // absent repo: no throw, no write
    await expect(conv.patchConversionRecord('no-such', { stage: 'x' })).resolves.toBeUndefined();
  });

  test('stampSourceRow writes the provenance block and updated_at', async () => {
    const repos = db.collection(REPOS);
    await conv.stampSourceRow('cr1', {
      file_id: 'f1',
      file_name: 'n.html',
      size_bytes: 1,
      file_type: 'text/html',
      uploaded_date: 'u',
      url: 'https://x',
      crawl_job_id: 'j',
      generated_at: 'g'
    });
    const doc = await repos.document('cr1');
    expect(doc.source_document).toMatchObject({ kind: 'crawl', file_id: 'f1', generated_at: 'g' });
    expect(doc.updated_at).toBe('g');
  });

  test('sweepInterrupted fails every non-terminal conversion and keeps terminal ones', async () => {
    const repos = db.collection(REPOS);
    await repos.save({ _key: 's-run', conversion: { status: 'running' } });
    await repos.save({ _key: 's-done', conversion: { status: 'done' } });
    await repos.save({ _key: 's-failed', conversion: { status: 'failed', error: 'old' } });
    await repos.save({ _key: 's-none' });
    await conv.sweepInterrupted(['done', 'failed']);
    const run = await repos.document('s-run');
    expect(run.conversion).toMatchObject({
      status: 'failed',
      stage: 'failed',
      code: 'CONVERSION_FAILED',
      summary: null
    });
    await expect(repos.document('s-done')).resolves.toMatchObject({ conversion: { status: 'done' } });
    await expect(repos.document('s-failed')).resolves.toMatchObject({ conversion: { error: 'old' } });
    await expect(repos.document('s-none')).resolves.toMatchObject({});
    expect((await repos.document('s-none')).conversion).toBeUndefined();

    await expect(conv.fetchRepoDoc('s-run')).resolves.toBeDefined();
    await expect(conv.fetchRepoDoc('missing')).resolves.toBeNull();
  });

  test('stampSourceRow: the repo_id ARGUMENT wins over a caller field', async () => {
    const repos = db.collection(REPOS);
    await repos.save({ _key: 'cr2' });
    await conv.stampSourceRow('cr2', {
      repo_id: 'someone-else',
      file_id: 'f2',
      file_name: 'n',
      size_bytes: 1,
      file_type: 't',
      uploaded_date: 'u',
      url: 'https://x',
      crawl_job_id: null,
      generated_at: 'g'
    });
    // the DOCUMENT lookup reads @repo_id: the argument, not the field
    const doc = await repos.document('cr2');
    expect(doc.source_document.file_id).toBe('f2');
  });
});
