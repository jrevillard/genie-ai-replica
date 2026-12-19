'use strict';
// The model-config store against a REAL ArangoDB - the ensure-first self-heal
// (collection + unique-name index created by the first op), the unique name
// enforcement the rename/copy checks only advise, the active-first ordering
// and the deactivate sweep. Skips itself without ARANGO_TEST_URL; the CI job
// refuses a run where everything skipped.
const { HOOK_TIMEOUT_MS, openArango } = require('./helpers/arango');
const { createModelConfigStore } = require('../../src/adapters/arangodb/model-config-store');
const { isArangoNotFound } = require('../../src/adapters/arangodb/absence');

const DB_NAME = 'okf_hex_integration_modelcfg';
const COLLECTION = 'okf_model_configs';

const TEST_URL = process.env.ARANGO_TEST_URL;
const describeWithDatabase = TEST_URL ? describe : describe.skip;

jest.setTimeout(HOOK_TIMEOUT_MS);

let venue;
let store;
let db;

describeWithDatabase('model-config store against a real ArangoDB', () => {
  beforeAll(async () => {
    venue = await openArango(DB_NAME);
    if (venue.skip) return;
    db = venue.db;
    // deliberately NOT pre-creating okf_model_configs: the first op must
    // self-heal the collection and the unique-name index
    store = createModelConfigStore({
      getDb: async () => db,
      isArangoNotFound,
      logger: { info: () => {}, warn: () => {} }
    });
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    if (venue && !venue.skip) await venue.close();
  }, HOOK_TIMEOUT_MS);

  test('the first op creates the collection and the unique-name index', async () => {
    await expect(store.getConfigDoc('nope')).resolves.toBeNull();
    const idx = await db.collection(COLLECTION).indexes();
    const nameIdx = idx.filter((i) => i.type === 'persistent' && (i.fields || []).join(',') === 'name');
    expect(nameIdx).toHaveLength(1);
    expect(nameIdx[0].unique).toBe(true);
  });

  test('the unique name is enforced by the engine', async () => {
    await store.saveConfig({ _key: 'm1', name: 'cfg', active: false });
    await expect(store.nameTaken('cfg')).resolves.toEqual(['m1']);
    await expect(store.nameTaken('other')).resolves.toEqual([]);
    await expect(store.saveConfig({ _key: 'm2', name: 'cfg', active: false })).rejects.toMatchObject({
      errorNum: 1210
    });
  });

  test('listConfigs orders active first then by name', async () => {
    await store.saveConfig({ _key: 'm3', name: 'aaa', active: false });
    await store.saveConfig({ _key: 'm4', name: 'zzz', active: true });
    const rows = await store.listConfigs();
    expect(rows.map((r) => r._key)).toEqual(['m4', 'm3', 'm1']);
  });

  test('getActiveConfig, deactivateAll, update and remove', async () => {
    await expect(store.getActiveConfig()).resolves.toMatchObject({ _key: 'm4' });
    await store.deactivateAll();
    await expect(store.getActiveConfig()).resolves.toBeNull();

    await store.updateConfigDoc('m1', { active: true, note: 'n' });
    await expect(store.getConfigDoc('m1')).resolves.toMatchObject({ active: true, note: 'n' });

    await store.removeConfig('m1');
    await expect(store.getConfigDoc('m1')).resolves.toBeNull();
  });
});
