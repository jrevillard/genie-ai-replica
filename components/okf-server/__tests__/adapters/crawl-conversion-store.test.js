'use strict';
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

const TERMINAL = ['failed', 'served', 'cancelled'];

// the real clauses' vocabulary (lib/run-lease's), stubbed to text
function clauseStub() {
  return {
    instance: 'inst-1',
    at: '2026-12-19T00:00:00Z',
    staleBefore: '2026-12-18T00:00:00Z',
    aql: (col, field) =>
      `FILTER r.conversion.${field} == null OR r.conversion.${field}.instance != @instance ` +
      'OR r.conversion.' +
      field +
      '.heartbeat < @staleBefore'
  };
}

describe('adapters/arangodb crawl-conversion-store', () => {
  function make() {
    const db = createMockDb();
    const { issued } = captureQueries(db);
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
    const claim = clauseStub();
    const leaseBinds = { instance: 'inst-1', staleBefore: '2026-12-18T00:00:00Z' };
    await store.sweepInterrupted(TERMINAL, {
      leaseClauses: [claim.aql('okf_repositories', 'lease')],
      bindVars: leaseBinds
    });
    await store.sweepInterrupted(TERMINAL, { leaseClauses: [], failure: { error: 'boom' } });
    expect(issued).toHaveLength(2);
    expect(issued[0].bindVars.terminal).toEqual(TERMINAL);
    expect(issued[0].bindVars.instance).toBe('inst-1'); // the caller's lease binds merged in
    expect(issued[1].bindVars.failure).toEqual({ error: 'boom' });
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
    const db2 = createMockDb();
    const cap2 = captureQueries(db2, [[1]]);
    const store2 = createCrawlConversionStore({ getDb: async () => db2 });
    const replaceMode = await store2.closeConversionOwned('r1', 't0', { status: 'served' }, true);
    expect(replaceMode).toBe(true);
    expect(cap2.issued[0].bindVars).toMatchObject({ mergeObjects: false });
  });

  test('the lease ops bind the claim/release/renew vocabulary over the clause text', async () => {
    const { issued, store } = make();
    const claim = clauseStub();
    const release = {
      instance: 'inst-1',
      aql: (col, field) => `FILTER r.repo_id == @repo_id AND r.conversion.${field}.instance == @instance`
    };
    const renew = clauseStub();
    await store.leaseClaim('r1', 'lease', claim);
    await store.leaseRelease('r1', 'lease', release);
    await store.leaseRenew(['r1', 'r2'], 'lease', renew);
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
      expect(unboundValuePlaceholders(q.text, q.bindVars)).toEqual([]);
    }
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
});
