'use strict';
<<<<<<< HEAD
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Direct suite for the crawl-conversion-store adapter (#2899). The
// conversion lifecycle's storage contract: the MERGE patches bind their
// payload whole, the stranded sweep carries the TERMINAL enumeration + the
// caller's lease rule (reaper clause vs aged lease — the #2520/#2523
// lesson), the ownership-scoped close lands only on THIS run's record and
// reports whether a row was written, the lease ops bind the claim's
// vocabulary, and the arm registry round-trips through okf_conversion_arms.
const { createMockDb } = require('../mocks/arango-mock');
const { unboundValuePlaceholders, captureQueries } = require('../helpers/bind-coverage');
const { createCrawlConversionStore } = require('../../src/adapters/arangodb/crawl-conversion-store');
const runLease = require('../../lib/run-lease');

const TERMINAL = ['failed', 'served', 'cancelled'];
const FIELD = runLease.LEASE_FIELD.CONVERSION;

// the REAL clauses (lib/run-lease's) — the same objects production passes
// (src/domain/crawl-conversion/service.js), so the bind pins validate against
// the exact AQL the store sees in production, not a hand-spelled twin
function clauseStub(aqlFn) {
  return {
    instance: 'inst-1',
    at: '2026-12-19T00:00:00Z',
    staleBefore: '2026-12-18T00:00:00Z',
    aql: aqlFn
  };
}

describe('adapters/arangodb crawl-conversion-store', () => {
  function make(replies) {
    const db = createMockDb();
    const { issued } = captureQueries(db, replies);
    const store = createCrawlConversionStore({ getDb: async () => db });
    return { db, issued, store };
  }

  test('the two MERGE patches bind their payload and name the collection', async () => {
    const { issued, store } = make();
    await store.patchConversionRecord('r1', { status: 'converting', stage: 'pages' });
    await store.stampSourceRow('r1', {
      repo_id: 'r1',
      file_id: 'f1',
      file_name: 'site.zip',
      size_bytes: 10,
      file_type: 'zip',
      uploaded_date: 'd',
      url: 'u',
      crawl_job_id: 'j1',
      generated_at: 'g'
    });
    expect(issued).toHaveLength(2);
    expect(issued[0].bindVars).toEqual({ repo_id: 'r1', patch: { status: 'converting', stage: 'pages' } });
    expect(issued[1].bindVars.file_id).toBe('f1');
    for (const q of issued) {
      expect(q.text).toContain('okf_repositories');
      expect(unboundValuePlaceholders(q.text, q.bindVars)).toEqual([]);
    }
  });

  test('sweepInterrupted: the terminal enumeration + the caller lease rule ride every variant', async () => {
    const { issued, store } = make();
    const staleBefore = '2026-12-18T00:00:00Z';
    // FIELD = production's lease field (module scope)
    // the REAPER variant (sweepStrands, service.js:536): the real reap predicate
    // binds only staleBefore
    await store.sweepInterrupted(TERMINAL, {
      leaseClauses: [`FILTER ${runLease.leaseReapPredicate('r', FIELD)}`],
      bindVars: { staleBefore }
    });
    // the HEAL variant (healStrandedConversions, service.js:558): the stale
    // predicate AND the started_at conjunct + the held set
    await store.sweepInterrupted(TERMINAL, {
      leaseClauses: [
        'FILTER r._key NOT IN @held',
        `FILTER ${runLease.leaseStalePredicate('r', FIELD)} && r.${FIELD}.at >= r.conversion.started_at`
      ],
      bindVars: { staleBefore, held: ['r1'] },
      failure: { error: 'boom' }
    });
    expect(issued).toHaveLength(2);
    expect(issued[0].bindVars.terminal).toEqual(TERMINAL);
    expect(issued[0].bindVars.staleBefore).toBe(staleBefore); // the caller's lease binds merged in
    expect(issued[0].bindVars.held).toBeUndefined();
    expect(issued[1].bindVars.failure).toEqual({ error: 'boom' });
    expect(issued[1].bindVars.held).toEqual(['r1']);
    expect(issued[1].text).toContain('@failure'); // the caller's payload, not the canned one
    expect(issued[0].text).not.toContain('@failure');
    for (const q of issued) {
      expect(unboundValuePlaceholders(q.text, q.bindVars)).toEqual([]);
    }
  });

  test('closeConversionOwned: binds run + merge mode; the cursor row count IS the answer', async () => {
    const { issued, store } = make();
    const wrote = await store.closeConversionOwned('r1', '2026-12-19T00:00:00Z', { status: 'failed' }, false);
    expect(wrote).toBe(false); // the cursor answered no rows — nothing landed
    expect(issued[0].bindVars).toMatchObject({ repo_id: 'r1', mergeObjects: true });
    expect(issued[0].text).toContain('@startedAt');
    expect(unboundValuePlaceholders(issued[0].text, issued[0].bindVars)).toEqual([]);
    // a row written (RETURN 1 answered): the ownership close reports true
    const { issued: issued2, store: store2 } = make([[1]]);
    const replaceMode = await store2.closeConversionOwned('r1', 't0', { status: 'served' }, true);
    expect(replaceMode).toBe(true);
    expect(issued2[0].bindVars).toMatchObject({ mergeObjects: false });
  });

  test('the lease ops bind the vocabulary over the REAL run-lease clauses', async () => {
    const { issued, store } = make();
    // the exact clause objects production passes (service.js's queueLeaseWrite)
    const claim = clauseStub(runLease.leaseClaimAql);
    const release = clauseStub(runLease.leaseDocReleaseAql);
    const renew = clauseStub(runLease.leaseRenewAql);
    await store.leaseClaim('r1', FIELD, claim);
    await store.leaseRelease('r1', FIELD, release);
    await store.leaseRenew(['r1', 'r2'], FIELD, renew);
    expect(issued).toHaveLength(3);
    expect(issued[0].bindVars).toEqual({
      repo_id: 'r1',
      instance: 'inst-1',
      at: '2026-12-19T00:00:00Z',
      staleBefore: '2026-12-18T00:00:00Z'
    });
    expect(issued[1].bindVars).toEqual({ repo_id: 'r1', instance: 'inst-1' });
    expect(issued[2].bindVars.repos).toEqual(['r1', 'r2']);
    for (const q of issued) {
      // the real clauses' declared placeholders are exactly what the store binds
      expect(unboundValuePlaceholders(q.text, q.bindVars)).toEqual([]);
    }
    // the claim targets the leased doc by key (the production shape)
    expect(issued[0].text).toContain('@repo_id');
    expect(issued[0].text).toContain('@instance');
    expect(issued[2].text).toContain('@repos');
  });

  test('the arm registry round-trips through okf_conversion_arms; a missing arm removes quietly', async () => {
    const db = createMockDb();
    const armRow = { _key: 'r1:t0', repo_id: 'r1', started_at: 't0' };
    const { issued } = captureQueries(db, [[armRow]]);
    const store = createCrawlConversionStore({ getDb: async () => db });
    const arm = { repo_id: 'r1', started_at: 't0', patch: { status: 'failed' }, replace: false };
    await store.saveArm('r1:t0', arm);
    expect(db._stores['okf_conversion_arms']['r1:t0']).toMatchObject({ repo_id: 'r1', started_at: 't0' });
    expect(db.collection('okf_conversion_arms').save).toHaveBeenCalledWith(expect.objectContaining({ _key: 'r1:t0' }), {
      overwriteMode: 'update'
    });
    await expect(store.readArms()).resolves.toEqual([armRow]);
    expect(issued.at(-1).bindVars['@arms']).toBe('okf_conversion_arms');
    await store.removeArm('r1:t0');
    await expect(store.removeArm('r1:t0')).resolves.toBeUndefined(); // already consumed
    expect(db._stores['okf_conversion_arms']).toEqual({});
  });

  test('fetchRepoDoc resolves the repo doc or null', async () => {
    const { db, store } = make();
    await expect(store.fetchRepoDoc('r9')).resolves.toBeNull();
    await db.collection('okf_repositories').save({ repo_id: 'r9', name: 'N' });
    await expect(store.fetchRepoDoc('r9')).resolves.toMatchObject({ repo_id: 'r9' });
  });
=======
// The crawl-conversion store: the MERGE patch (never a replace), the
// TERMINAL-based boot sweep (enumerate terminal, never active - the
// 2026-10-12 lesson), the source stamp and the repo read.
const { createCrawlConversionStore } = require('../../src/adapters/arangodb/crawl-conversion-store');

const REPO = 'repo-1';

function fakeDb() {
  const calls = [];
  return {
    calls,
    collection: () => ({
      document: async (id) => {
        if (id === 'missing') throw { errorNum: 1202, message: 'document not found' };
        return { _key: id };
      }
    }),
    async query(aql, binds) {
      calls.push({ aql: String(aql), binds: binds || {} });
      return { all: async () => [] };
    }
  };
}

test('patchConversionRecord MERGES into the existing conversion (never replaces it)', async () => {
  const db = fakeDb();
  const store = createCrawlConversionStore({ getDb: async () => db });
  await store.patchConversionRecord(REPO, { status: 'running' });
  const [{ aql, binds }] = db.calls;
  expect(aql).toContain('MERGE(IS_NULL(doc.conversion) ? {} : doc.conversion, @patch)');
  expect(aql).not.toMatch(/conversion:\s*@patch/);
  expect(binds).toEqual({ repo_id: REPO, patch: { status: 'running' } });
});

test('stampSourceRow binds every stamped field and touches updated_at', async () => {
  const db = fakeDb();
  const store = createCrawlConversionStore({ getDb: async () => db });
  const fields = {
    kind: 'crawl',
    file_id: 'f1',
    file_name: 'n.html',
    size_bytes: 10,
    file_type: 'text/html',
    uploaded_date: 'u',
    url: 'https://x',
    crawl_job_id: 'j1',
    generated_at: 'g'
  };
  // a caller field can never redirect the DOCUMENT lookup: the argument wins
  await store.stampSourceRow(REPO, { ...fields, repo_id: 'someone-else' });
  const [{ aql, binds }] = db.calls;
  // kind is the adapter's literal, never a bind: an unused bind is a server
  // error and the domain's stamp is fail-soft
  const { kind, ...read } = fields;
  expect(kind).toBe('crawl');
  expect(binds).toEqual({ ...read, repo_id: REPO });
  expect(binds.kind).toBeUndefined();
  expect(aql).toContain('@repo_id');
  // kind is the adapter's literal ('crawl'), every other stamped field is a bind
  expect(aql).toContain("kind: 'crawl'");
  for (const k of Object.keys(fields).filter((k) => k !== 'kind')) expect(aql).toContain(`@${k}`);
  expect(aql).toContain('updated_at: @generated_at');
});

test('sweepInterrupted excludes the TERMINAL states it is given (never a list of active ones)', async () => {
  const db = fakeDb();
  const store = createCrawlConversionStore({ getDb: async () => db });
  await store.sweepInterrupted(['done', 'failed']);
  const [{ aql, binds }] = db.calls;
  expect(binds).toEqual({ terminal: ['done', 'failed'] });
  expect(aql).toContain('r.conversion.status NOT IN @terminal');
  expect(aql).toContain("status: 'failed'");
  expect(aql).toContain("code: 'CONVERSION_FAILED'");
>>>>>>> origin/main
});
