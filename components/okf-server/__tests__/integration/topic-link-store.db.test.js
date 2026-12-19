'use strict';
// The topic-link store's run-state/lease statements against a REAL ArangoDB -
// exactly what the fake db cannot see: the driver's bind rules (an unbound or
// unused placeholder is rejected by the SERVER), the two-slot DOCUMENT bind,
// and the lease's conditional writes. Skips itself without ARANGO_TEST_URL;
// the CI job refuses a run where everything skipped.
const { HOOK_TIMEOUT_MS, openArango } = require('./helpers/arango');
const { createTopicLinkStore } = require('../../src/adapters/arangodb/topic-link-store');

const DB_NAME = 'okf_hex_integration';
const REPOS = 'okf_repositories';
const REPO = 'repo-integration-1';

const TEST_URL = process.env.ARANGO_TEST_URL;
const describeWithDatabase = TEST_URL ? describe : describe.skip;

jest.setTimeout(HOOK_TIMEOUT_MS);

let venue;
let store;
let db;

describeWithDatabase('topic-link store against a real ArangoDB', () => {
  beforeAll(async () => {
    venue = await openArango(DB_NAME);
    if (venue.skip) return;
    db = venue.db;
    // ensure-first: every test must stand alone (jest -t runs one at a time)
    const existing = new Set((await db.listCollections()).map((c) => c.name));
    if (!existing.has(REPOS)) await db.createCollection(REPOS);
    store = createTopicLinkStore({ getDb: async () => db });
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    if (venue && !venue.skip) await venue.close();
  }, HOOK_TIMEOUT_MS);

  test(
    'every statement executes on the real engine (binds, not just text)',
    async () => {
      const repos = db.collection(REPOS);
      // _key === repo_id for this collection (the adapter's DOCUMENT contract)
      await repos.save({ _key: REPO, name: 'integration', topic_links: null });

      await store.patchRunState(REPO, { cursor: { batches: [] } });
      await expect(store.readRunState(REPO)).resolves.toMatchObject({ topic_links: { cursor: { batches: [] } } });
      await expect(store.readLease(REPO)).resolves.toBeNull();

      const hb = { at: new Date().toISOString(), instance: 'inst-a' };
      await expect(store.takeLease({ repo_id: REPO, instance: 'inst-a', hb, fresh_ms: 60000 })).resolves.toBe(true);
      // a second instance cannot take a live lease...
      await expect(
        store.takeLease({ repo_id: REPO, instance: 'inst-b', hb: { at: hb.at, instance: 'inst-b' }, fresh_ms: 60000 })
      ).resolves.toBe(false);
      // ...the owner refreshes it...
      await expect(store.refreshLease({ repo_id: REPO, instance: 'inst-a', hb })).resolves.toBe(true);
      // ...and a non-owner cannot
      await expect(store.refreshLease({ repo_id: REPO, instance: 'inst-b', hb })).resolves.toBe(false);
      await store.releaseLease({ repo_id: REPO, instance: 'inst-a' });
      await expect(store.readLease(REPO)).resolves.toBeNull();
      // after the release another instance takes it
      await expect(
        store.takeLease({ repo_id: REPO, instance: 'inst-b', hb: { at: hb.at, instance: 'inst-b' }, fresh_ms: 60000 })
      ).resolves.toBe(true);
    },
    HOOK_TIMEOUT_MS
  );

  test(
    'an absent repository answers null, never a driver error',
    async () => {
      // The adapter answers the row or null; the domain service normalizes
      // null to { topic_links: null, heartbeat: null }.
      await expect(store.readRunState('no-such-repo')).resolves.toBeNull();
      await expect(store.readLease('no-such-repo')).resolves.toBeNull();
    },
    HOOK_TIMEOUT_MS
  );
});
