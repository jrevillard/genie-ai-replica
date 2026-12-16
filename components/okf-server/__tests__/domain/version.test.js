'use strict';

// The version-mint domain seam tests (MR 4i of the hexagonal carry-over,
// #2711). Only factory-introduced contracts live here: the adapter's
// unique-violation classification (the self-heal key), the strict manifest
// absence (the P4 structural rule), the guarded manifest-update verdict,
// the ledger aggregation policy over port rows, and the ONE VersionError
// identity. The behavioural suite (version-service.test.js) drives the real
// hexagon at the legacy path and stays untouched.

const { createVersionService } = require('../../src/domain/version/service');
const { createVersionStore } = require('../../src/adapters/arangodb/version-store');
const mod = require('../../src/domain/version/service');

function fakeLogger() {
  return { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
}
const withSpan = async (name, fn) => fn({ setAttribute: jest.fn() });

const FULL_STORE = {
  fetchRepoDoc: async () => null,
  fetchCurrentFingerprintRows: async () => [],
  fetchManifest: async () => null,
  hasPendingBundles: async () => [],
  snapshotConcepts: async () => [],
  collectLedgerRows: async () => [],
  saveManifest: async () => {},
  bumpRepoCounter: async () => {},
  listManifests: async () => [],
  updateManifest: async () => ({ absent: false })
};
const DEPS = () => ({
  store: FULL_STORE,
  logger: fakeLogger(),
  withSpan,
  audit: { writeAudit: jest.fn().mockResolvedValue(null) },
  conceptMeta: { writeManifest: jest.fn().mockResolvedValue(null) },
  backingFiles: { markIngested: jest.fn().mockResolvedValue({ marked: [] }) },
  recordOp: () => {},
  nowIso: () => '2026-12-16T00:00:00.000Z',
  fingerprintOf: (concepts) => 'fp:2:test-' + (concepts || []).length
});

describe('version hexagon seams (MR4i)', () => {
  test('adapter: saveManifest classifies the unique violation as STORE_CONFLICT, rethrows the rest', async () => {
    const uniqueDb = {
      collection: () => ({
        save: async () => {
          const e = new Error('unique constraint violated');
          e.errorNum = 1210;
          e.code = 409;
          throw e;
        }
      })
    };
    const store = createVersionStore({ getDb: async () => uniqueDb });
    await expect(store.saveManifest({ _key: 'r_1' })).rejects.toMatchObject({ code: 'STORE_CONFLICT' });

    const faultDb = {
      collection: () => ({
        save: async () => {
          throw Object.assign(new Error('arango gateway 503'), { errorNum: 503 });
        }
      })
    };
    const store2 = createVersionStore({ getDb: async () => faultDb });
    await expect(store2.saveManifest({ _key: 'r_1' })).rejects.toThrow('arango gateway 503');
  });

  test('adapter: fetchManifest reads absence as null, rethrows a real fault (the P4 structural rule)', async () => {
    const absentDb = {
      collection: () => ({
        document: async () => {
          const e = new Error('document not found');
          e.errorNum = 1202;
          throw e;
        }
      })
    };
    const store = createVersionStore({ getDb: async () => absentDb });
    await expect(store.fetchManifest('r_1')).resolves.toBeNull();

    // A status-shaped 404 with NO errorNum is also absence (the fallback arm).
    const statusDb = {
      collection: () => ({
        document: async () => {
          const e = new Error('not found');
          e.statusCode = 404;
          throw e;
        }
      })
    };
    const store3 = createVersionStore({ getDb: async () => statusDb });
    await expect(store3.fetchManifest('r_1')).resolves.toBeNull();

    const faultDb = {
      collection: () => ({
        document: async () => {
          throw Object.assign(new Error('collection or view not found'), { errorNum: 1203 });
        }
      })
    };
    const store2 = createVersionStore({ getDb: async () => faultDb });
    await expect(store2.fetchManifest('r_1')).rejects.toThrow('collection or view not found');
  });

  test('adapter: updateManifest reads absence as {absent:true}, rethrows a fault', async () => {
    const absentDb = {
      collection: () => ({
        update: async () => {
          const e = new Error('document not found');
          e.errorNum = 1202;
          throw e;
        }
      })
    };
    const store = createVersionStore({ getDb: async () => absentDb });
    await expect(store.updateManifest('r_1', { ingest_status: 'completed' })).resolves.toEqual({ absent: true });

    const faultDb = {
      collection: () => ({
        update: async () => {
          throw new Error('connection reset');
        }
      })
    };
    const store2 = createVersionStore({ getDb: async () => faultDb });
    await expect(store2.updateManifest('r_1', {})).rejects.toThrow('connection reset');
  });

  test('factory: refuses a store missing a port op (assertPort at construction)', () => {
    const oneMember = { fetchRepoDoc: async () => null };
    expect(() => createVersionService(Object.assign(DEPS(), { store: oneMember }))).toThrow();
    expect(() => createVersionService(DEPS())).not.toThrow();
  });

  test('domain: ONE VersionError identity — the factory throws the class the module exports', async () => {
    const svc = createVersionService(DEPS());
    const err = await svc.getVersion('r', 9).catch((e) => e);
    expect(err).toBeInstanceOf(mod.VersionError);
    expect(err).toMatchObject({ code: 'VERSION_NOT_FOUND', status: 404 });
  });

  test('domain: the ledger aggregates port rows — since-cutoff client-side, truncation, the flag', async () => {
    const long = 'x'.repeat(200);
    const rows = [
      {
        concept_id: 'a',
        action: 'redact',
        type: 'PERSON',
        where: 'body',
        before: long,
        after: 'R',
        at: '2026-12-01T00:00:00.000Z',
        actor: 's'
      },
      {
        concept_id: 'a',
        action: 'accept',
        type: 'EMAIL',
        where: 'body',
        before: 'm',
        after: null,
        at: '2026-11-01T00:00:00.000Z',
        actor: 's'
      },
      {
        concept_id: 'b',
        action: 'redact',
        type: 'PHONE',
        where: 'body',
        before: '1',
        after: '2',
        at: '2026-12-02T00:00:00.000Z',
        actor: 's'
      }
    ];
    const repo = {
      repo_id: 'r',
      version: 1,
      pii_scan_status: 'complete',
      version_minted_at: '2026-11-15T00:00:00.000Z'
    };
    const saved = { manifest: null };
    const store2 = Object.assign({}, FULL_STORE, {
      fetchRepoDoc: async () => repo,
      snapshotConcepts: async () => [{ concept_id: 'a', title: 'A', content_hash: 'h', index_status: 'indexed' }],
      collectLedgerRows: async () => rows,
      saveManifest: async (m) => {
        saved.manifest = m;
      },
      bumpRepoCounter: async () => {},
      hasPendingBundles: async () => []
    });
    const svc2 = createVersionService(Object.assign(DEPS(), { store: store2 }));
    await svc2.mintVersion('r', { trigger: 'manual' });
    const mods = saved.manifest.pii_modifications;
    expect(mods.total_delta).toBe(2); // 12-01 + 12-02; the 11-01 row predates since
    expect(mods.total_all_time).toBe(3);
    expect(mods.recent[0].before).toHaveLength(120); // LEDGER_TEXT_CAP
    expect(mods.truncated).toBe(false);
  });
});
