'use strict';
// The topic-link store adapter's own statements (#2901 review): the
// run-state/lease AQL lives here now, so its invariants are pinned here -
// the two-slot DOCUMENT bind (a live probe caught a draft binding the repo id
// to both slots: no error, the run state never landed), the date-function
// vocabulary (DATE_PARSE is NOT in ArangoDB 3.12.4 and every start threw),
// and the declared-bind set.
const {
  createTopicLinkStore,
  CONCEPTS_AQL,
  RUN_STATE_AQL,
  RUN_STATE_READ_AQL,
  LEASE_READ_AQL,
  LEASE_TAKE_AQL,
  LEASE_REFRESH_AQL,
  LEASE_RELEASE_AQL,
  REPOS_COLLECTION
} = require('../../src/adapters/arangodb/topic-link-store');
const { PORT_MEMBERS } = require('../../src/ports/topic-link-store');

const ALL_AQL = {
  RUN_STATE_AQL,
  RUN_STATE_READ_AQL,
  LEASE_READ_AQL,
  LEASE_TAKE_AQL,
  LEASE_REFRESH_AQL,
  LEASE_RELEASE_AQL
};

test('loadConcepts projects every field the domain tokenizes and excerpts', () => {
  // the domain reads summary/labels for tokens and body||summary for the
  // excerpt - a projection that drops them silently empties the link map.
  for (const f of ['concept_id', 'title', 'summary', 'labels', 'tags', 'links', 'is_index', 'body']) {
    expect(CONCEPTS_AQL).toContain(`${f}: m.${f}`);
  }
  expect(CONCEPTS_AQL).not.toContain('frontmatter');
});

test('every statement exists (the pin is not vacuous)', () => {
  for (const [name, aql] of Object.entries(ALL_AQL)) {
    expect(typeof aql).toBe('string');
    expect(aql.length).toBeGreaterThan(0);
    expect(name && aql).toBeTruthy();
  }
  expect(REPOS_COLLECTION).toBe('okf_repositories');
});

test('DOCUMENT() binds a collection identifier and a key, never the same value twice', () => {
  for (const aql of Object.values(ALL_AQL)) {
    const args = aql
      .match(/DOCUMENT\(([^)]*)\)/)[1]
      .split(',')
      .map((s) => s.trim());
    expect(args).toHaveLength(2);
    expect(args[0]).toMatch(/^@\w+$/);
    expect(args[1]).toMatch(/^@\w+$/);
    expect(args[0]).not.toBe(args[1]);
  }
});

test('the lease statements use only the date functions the DEPLOYED database has', () => {
  // DATE_PARSE is NOT in ArangoDB 3.12.4 ("usage of unknown function") - it
  // made every start that reached the lease throw. DATE_TIMESTAMP + DATE_NOW
  // are the vocabulary lifecycle-service already uses.
  const KNOWN = ['DATE_NOW', 'DATE_TIMESTAMP'];
  let seen = 0;
  for (const aql of [LEASE_TAKE_AQL, LEASE_REFRESH_AQL, LEASE_RELEASE_AQL]) {
    for (const m of aql.matchAll(/DATE_[A-Z_]+/g)) {
      seen += 1;
      expect(KNOWN).toContain(m[0]);
    }
  }
  expect(seen).toBeGreaterThan(0); // the check saw a date function to judge
});

test('each operation supplies exactly the binds its statement reads', async () => {
  // driven, not hard-coded: each op runs against a fake db and its bindVars
  // keys must equal the statement's placeholders (ArangoDB rejects both a
  // missing bind and an unused one).
  const calls = [];
  const getDb = async () => ({
    query: async (q, binds) => {
      calls.push({ aql: String(q), binds: binds || {} });
      return { all: async () => [{ heartbeat: null }] };
    }
  });
  const store = createTopicLinkStore({ getDb });
  const ops = [
    () => store.patchRunState('r1', {}),
    () => store.readRunState('r1'),
    () => store.readLease('r1'),
    () => store.takeLease({ repo_id: 'r1', instance: 'i', hb: {}, fresh_ms: 1 }),
    () => store.refreshLease({ repo_id: 'r1', instance: 'i', hb: {} }),
    () => store.releaseLease({ repo_id: 'r1', instance: 'i' })
  ];
  for (const op of ops) await op();
  expect(calls).toHaveLength(ops.length);
  for (const { aql, binds } of calls) {
    const placeholders = new Set([...aql.matchAll(/@(\w+)/g)].map((m) => m[1]));
    expect(new Set(Object.keys(binds))).toEqual(placeholders);
  }
});

test('the adapter exposes exactly the port, and lease writes report whether a row matched', async () => {
  const rows = [];
  const getDb = async () => ({ query: async () => ({ all: async () => rows }) });
  const store = createTopicLinkStore({ getDb });
  for (const op of PORT_MEMBERS) expect(typeof store[op]).toBe('function');
  expect(await store.takeLease({ repo_id: 'r1', instance: 'i', hb: {}, fresh_ms: 1 })).toBe(false);
  rows.push({ _key: 'r1' });
  expect(await store.takeLease({ repo_id: 'r1', instance: 'i', hb: {}, fresh_ms: 1 })).toBe(true);
});
