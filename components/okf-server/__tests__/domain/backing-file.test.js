'use strict';

// The backing-file domain seam tests (MR 4g of the hexagonal carry-over,
// #2711). Only factory-introduced contracts live here: the port assertion,
// the adapter's strict absence classification, the fail-closed sentinel the
// domain owns over a throwing store, the union/kind-upgrade rules and the
// guarded stamp-clear routing. The behavioural suites are the through-shim
// ones (backing-file-service.test.js, backing-file-mark-ingested.test.js) —
// they drive the real hexagon at the legacy path and stay untouched.

const { createBackingFileService } = require('../../src/domain/backing-file/service');
const { createBackingFileStore } = require('../../src/adapters/arangodb/backing-file-store');

function fakeLogger() {
  return { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
}
const withSpan = async (name, fn) => fn({ setAttribute: jest.fn() });

const FULL_STORE = {
  listFilesByRepoId: async () => [],
  listFilesByOkfRepoId: async () => [],
  fetchRepoDoc: async () => null,
  findFileById: async () => [],
  otherLiveRepo: async () => null,
  clearOkfRepoStamp: async () => 0
};

describe('backing-file hexagon seams (MR4g)', () => {
  test('adapter: fetchRepoDoc returns null on an arango absence, throws on a real fault', async () => {
    const absentDb = {
      collection: () => ({
        document: async () => {
          const e = new Error('no match');
          e.errorNum = 1204;
          throw e;
        }
      })
    };
    const store = createBackingFileStore({ getDb: async () => absentDb });
    await expect(store.fetchRepoDoc('r1')).resolves.toBeNull();

    const faultDb = {
      collection: () => ({
        document: async () => {
          const e = new Error('collection not accessible');
          e.errorNum = 1203;
          throw e;
        }
      })
    };
    const store2 = createBackingFileStore({ getDb: async () => faultDb });
    await expect(store2.fetchRepoDoc('r1')).rejects.toThrow('collection not accessible');
  });

  test('factory: refuses a store missing a port op (assertPort at construction)', () => {
    const oneMember = { listFilesByRepoId: async () => [] };
    expect(() =>
      createBackingFileService({ store: oneMember, logger: fakeLogger(), withSpan, authedAxios: {}, config: {} })
    ).toThrow();
    // The full surface builds.
    expect(() =>
      createBackingFileService({ store: FULL_STORE, logger: fakeLogger(), withSpan, authedAxios: {}, config: {} })
    ).not.toThrow();
  });

  test('domain: otherLiveRepoUsingFile fails CLOSED on a store error (sentinel + logger.error)', async () => {
    const logger = fakeLogger();
    const store = Object.assign({}, FULL_STORE, {
      otherLiveRepo: async () => {
        throw new Error('arango connection reset');
      }
    });
    const svc = createBackingFileService({ store, logger, withSpan, authedAxios: {}, config: {} });
    await expect(svc.otherLiveRepoUsingFile('r1', 'f1')).resolves.toBe('__CHECK_FAILED__');
    expect(logger.error).toHaveBeenCalledWith(
      'Backing file: live-repo reference check FAILED — refusing to delete',
      expect.objectContaining({ repo_id: 'r1', file_id: 'f1' })
    );
  });

  test('domain: listBackingFiles unions both stamps; the mirror upgrades kind to source', async () => {
    const store = Object.assign({}, FULL_STORE, {
      listFilesByRepoId: async () => [
        { file_id: 'b1', file_name: 'b.zip', is_bundle: true, dataprep: { status: 'Ingested' } }
      ],
      listFilesByOkfRepoId: async () => [
        { file_id: 's1', file_name: 'd.md', is_bundle: false, dataprep: { status: 'Pending' } }
      ],
      fetchRepoDoc: async () => ({ source_documents: [{ file_id: 'b1' }] })
    });
    const svc = createBackingFileService({ store, logger: fakeLogger(), withSpan, authedAxios: {}, config: {} });
    const out = await svc.listBackingFiles('r1');
    // b1 matched the repo_id filter AND the mirror — the mirror is the
    // authoritative proof, so the kind upgrades from 'bundle' to 'source'.
    const b1 = out.find((f) => f.file_id === 'b1');
    expect(b1).toMatchObject({ kind: 'source', is_bundle: true, status: 'Ingested' });
    expect(out.find((f) => f.file_id === 's1')).toMatchObject({ kind: 'source' });
    expect(out).toHaveLength(2);
  });

  test('domain: a SKIPPED file (another live repo backs it) routes through the guarded clear op', async () => {
    const logger = fakeLogger();
    const cleared = [];
    const store = Object.assign({}, FULL_STORE, {
      listFilesByOkfRepoId: async () => [
        { file_id: 'shared', file_name: 's.zip', is_bundle: false, dataprep: { status: 'Ingested' } }
      ],
      otherLiveRepo: async (_repoId, fileId) => (fileId === 'shared' ? 'other-repo-2' : null),
      clearOkfRepoStamp: async (repoId, fileId) => {
        cleared.push([repoId, fileId]);
        return 1;
      }
    });
    const svc = createBackingFileService({ store, logger, withSpan, authedAxios: {}, config: {} });
    const out = await svc.hardDelete('r1');
    expect(out.skipped).toEqual(['shared']);
    expect(out.deleted).toEqual([]);
    expect(cleared).toEqual([['r1', 'shared']]);
    // The skip is a warn naming the repo that kept the file.
    expect(logger.warn).toHaveBeenCalledWith(
      'Backing file SKIPPED — another live repository still uses it',
      expect.objectContaining({ repo_id: 'r1', file_id: 'shared', kept_for_repo: 'other-repo-2' })
    );
  });
});
