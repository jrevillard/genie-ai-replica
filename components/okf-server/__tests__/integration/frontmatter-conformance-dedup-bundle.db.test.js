'use strict';
// The frontmatter, conformance, concept-dedup and bundle-rows stores against a
// REAL ArangoDB - the aggregations, the label grouping, the version stamp and
// the KEEP projections the fake db cannot validate. Skips itself without
// ARANGO_TEST_URL; the CI job refuses a run where everything skipped.
const { aql } = require('arangojs');
const { HOOK_TIMEOUT_MS, openArango } = require('./helpers/arango');
const { createFrontmatterStore } = require('../../src/adapters/arangodb/frontmatter-store');
const { createConformanceStore } = require('../../src/adapters/arangodb/conformance-store');
const { createConceptDedupStore } = require('../../src/adapters/arangodb/concept-dedup-store');
const { createBundleRows } = require('../../src/adapters/arangodb/bundle-rows');

const DB_NAME = 'okf_hex_integration_small';
const META = 'okf_concepts_meta';
const REPOS = 'okf_repositories';

const TEST_URL = process.env.ARANGO_TEST_URL;
const describeWithDatabase = TEST_URL ? describe : describe.skip;

jest.setTimeout(HOOK_TIMEOUT_MS);

let venue;
let db;

describeWithDatabase('the small stores against a real ArangoDB', () => {
  beforeAll(async () => {
    venue = await openArango(DB_NAME);
    if (venue.skip) return;
    db = venue.db;
    const existing = new Set((await db.listCollections()).map((c) => c.name));
    for (const name of [META, REPOS, 'fm_retired']) if (!existing.has(name)) await db.createCollection(name);
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    if (venue && !venue.skip) await venue.close();
  }, HOOK_TIMEOUT_MS);

  test('frontmatter: the repo reads and the label sampling', async () => {
    const fm = createFrontmatterStore({ getDb: async () => db });
    const repos = db.collection(REPOS);
    await repos.save({ _key: 'fm1', frontmatter: { a: 1 }, language: 'en' });

    await expect(fm.getRepoById('fm1')).resolves.toEqual([expect.objectContaining({ _key: 'fm1' })]);
    await expect(fm.getRepoById('none')).resolves.toEqual([]);
    await expect(fm.readRepoFrontmatter('fm1')).resolves.toEqual([{ a: 1 }]);
    await fm.updateRepoField('fm1', 'language', 'fr');
    await expect(repos.document('fm1')).resolves.toMatchObject({ language: 'fr' });

    const meta = db.collection(META);
    await meta.save({ _key: 's1', repo_id: 'fm1', concept_id: 'c1', labels: ['Policy'], title: 'T1', extra: 'x' });
    await meta.save({ _key: 's2', repo_id: 'fm1', concept_id: 'c2', labels: ['Policy'], title: 'T2' });
    await meta.save({ _key: 's3', repo_id: 'fm1', concept_id: 'c3', labels: [], title: 'T3' });
    await meta.save({ _key: 's4', repo_id: 'fm1', concept_id: 'c4', title: 'T4' });
    const groups = await fm.sampleConceptsByLabel('fm1', 1);
    const policy = groups.find((g) => g.label === 'Policy');
    expect(policy.total).toBe(2);
    expect(policy.sample).toHaveLength(1);
    expect(policy.sample[0].extra).toBeUndefined();
    const unlabeled = groups.find((g) => g.label === '(unlabeled)');
    expect(unlabeled.total).toBe(2);
    await meta.save({ _key: 's5', repo_id: 'fm1', concept_id: 'c5', title: 'T5', body: 'Concept body text.' });
    await meta.save({ _key: 's6', repo_id: 'fm1', concept_id: 'c6', title: 'T6', body: '' });
    await meta.save({ _key: 's7', repo_id: 'other', concept_id: 'c7', title: 'T7', body: 'Other repo body.' });
    await meta.save({
      _key: 's8',
      repo_id: 'fm1',
      concept_id: 'c8',
      title: 'T8',
      index_status: 'rejected',
      body: 'Rejected concept body.'
    });
    const groupsWithRejected = await fm.sampleConceptsByLabel('fm1', 10);
    const unlabeledAfter = groupsWithRejected.find((g) => g.label === '(unlabeled)');
    expect(unlabeledAfter.total).toBe(4);
    expect(unlabeledAfter.sample.every((row) => row.concept_id !== 'c8')).toBe(true);
    await expect(fm.sampleConceptBodies('fm1', 10)).resolves.toEqual([
      expect.objectContaining({ body: 'Concept body text.', truncated: false, title: 'T5' })
    ]);

    await db.collection('fm_retired').save({ _key: 'r1', repo_id: 'fm1' });
    await db.collection('fm_retired').save({ _key: 'r2', repo_id: 'other' });
    await expect(fm.queryRetiredFrontmatterRows('fm1', 'fm_retired')).resolves.toEqual([
      expect.objectContaining({ _key: 'r1' })
    ]);

    await expect(fm.listCollectionNames()).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: REPOS })])
    );
    await fm.createCollection('fm_new');
    await expect(fm.collectionIndexes('fm_new')).resolves.toEqual(expect.any(Array));
    await fm.ensureIndex('fm_new', { type: 'persistent', fields: ['x'] });
    const idx = await fm.collectionIndexes('fm_new');
    expect(idx.some((i) => (i.fields || []).join(',') === 'x')).toBe(true);
  });

  test('conformance: the aggregate metrics and the per-repo debt', async () => {
    const conf = createConformanceStore({ getDb: async () => db, aql });
    const meta = db.collection(META);
    await meta.save({
      _key: 'q1',
      repo_id: 'cf1',
      concept_id: 'c1',
      conformance_issues: ['a', 'b'],
      stale_after: '2026-01-01',
      pii_findings: { occurrences: [1] }
    });
    await meta.save({
      _key: 'q2',
      repo_id: 'cf1',
      concept_id: 'index',
      conformance_issues: [],
      stale_after: '2027-01-01',
      pii_findings: { occurrences: [1] },
      pii_resolutions: [1]
    });
    await meta.save({ _key: 'q3', repo_id: 'cf2', concept_id: 'c3' });

    const [m] = await conf.repoMetrics('cf1', '2026-06-01');
    expect(m).toEqual({
      concept_count: 2,
      conformance_issue_count: 2,
      stale_concept_count: 1,
      has_reserved_index: true,
      pii_hit_count: 1
    });
    const debt = await conf.debtByRepos(['cf1', 'cf2'], '2026-06-01');
    const cf1 = debt.find((d) => d.repo_id === 'cf1');
    expect(cf1).toMatchObject({
      concept_count: 2,
      conformance_issue_count: 2,
      stale_concept_count: 1,
      pii_hit_count: 1,
      has_reserved_index: true
    });
    const cf2 = debt.find((d) => d.repo_id === 'cf2');
    expect(cf2).toMatchObject({ concept_count: 1, pii_hit_count: 0, has_reserved_index: false });
  });

  test('concept-dedup: the version stamp excludes rejected rows and the page sorts', async () => {
    const dedup = createConceptDedupStore({
      getDb: async () => db,
      eligibleRow: require('../../src/host/http/lib/eligible-row').ELIGIBLE_ROW
    });
    const meta = db.collection(META);
    await meta.save({ _key: 'u1', repo_id: 'dd1', concept_id: 'b', index_status: 'indexed', updated_at: '2026-01-01' });
    await meta.save({ _key: 'u2', repo_id: 'dd1', concept_id: 'a', index_status: 'parsed', updated_at: '2026-02-01' });
    await meta.save({
      _key: 'u3',
      repo_id: 'dd1',
      concept_id: 'z',
      index_status: 'rejected',
      updated_at: '2026-03-01'
    });

    await expect(dedup.repoVersionStamp('dd1')).resolves.toEqual({ count: 2, stamp: '2026-02-01' });
    await expect(dedup.repoVersionStamp('empty')).resolves.toEqual({ count: 0, stamp: null });
    // #2579 keyset: the cursor is the last concept_id of the previous page.
    const page = await dedup.loadDedupPage('dd1', '', 10);
    expect(page.map((r) => r.concept_id)).toEqual(['a', 'b']);
    const second = await dedup.loadDedupPage('dd1', 'a', 10);
    expect(second.map((r) => r.concept_id)).toEqual(['b']);
  });

  test('bundle-rows: sorted, projected concept rows', async () => {
    const bundle = createBundleRows({ getDb: async () => db });
    const meta = db.collection(META);
    await meta.save({
      _key: 'b1',
      repo_id: 'br1',
      concept_id: 'z',
      title: 'Z',
      body: 'bz',
      frontmatter: { a: 1 },
      extra: 'x'
    });
    await meta.save({ _key: 'b2', repo_id: 'br1', concept_id: 'a', title: 'A', body: 'ba' });
    const rows = await bundle.fetchConceptRows('br1');
    expect(rows.map((r) => r.concept_id)).toEqual(['a', 'z']);
    expect(rows[1]).toMatchObject({ title: 'Z', body: 'bz', frontmatter: { a: 1 } });
    expect(rows[1].extra).toBeUndefined();
  });
});
