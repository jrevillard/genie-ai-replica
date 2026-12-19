'use strict';

// The ArangoDB adapter for the model-config store port (MR 4mc, #2711).
// { getDb, isArangoNotFound, logger } injected; per-op connections; the
// collection + unique-name index memo once per process. Every op ensures
// first — the legacy self-heal (a fresh venue's ops create their own
// collection; the evaluation-context-store doctrine), so the boot list in
// db/collections.js stays out of this.

const { PORT_MEMBERS } = require('../../ports/model-config-store');
const { assertPort } = require('../../domain/port-check');
const { isDuplicateCollection } = require('./absence');

const COLLECTION = 'okf_model_configs';

function createModelConfigStore({ getDb, isArangoNotFound, logger }) {
  const ensureCollection = (() => {
    let ensured = false;
    return async () => {
      if (ensured) return true;
      const db = await getDb();
      const existing = new Set((await db.listCollections()).map((c) => c.name));
      if (!existing.has(COLLECTION)) {
        let created = true;
        try {
          await db.createCollection(COLLECTION);
        } catch (e) {
          // 1207 = duplicate collection (the same rule the other ensure-first
          // twins use). The message regex is a last resort for a WRAPPED error
          // that carries no numeric code at all - a coded error never matches
          // it by wording (a 1205 'conflict: collection locked' is a fault).
          const code = e && (e.errorNum != null ? e.errorNum : e.code);
          const coded = code != null && Number.isFinite(Number(code));
          if (coded ? !isDuplicateCollection(e) : !/conflict|duplicate|exists/i.test(String(e && e.message))) throw e;
          if (!coded)
            logger.warn('model_config.create_unclassified', { message: String(e && e.message).slice(0, 200) });
          created = false;
        }
        if (created) logger.info('model_config.collection_created', { name: COLLECTION });
      }
      const col = db.collection(COLLECTION);
      const idx = (await col.indexes()).map((i) => i.fields.join(','));
      // Unique name — the rename/copy collision checks are advisory; the
      // index is the enforcement.
      if (!idx.includes('name')) await col.ensureIndex({ type: 'persistent', fields: ['name'], unique: true });
      ensured = true;
      return true;
    };
  })();
  const store = {
    ensureCollection,
    listConfigs: async () => {
      await ensureCollection();
      return await (
        await (await getDb()).query('FOR c IN ' + COLLECTION + ' SORT c.active DESC, c.name ASC RETURN c')
      ).all();
    },
    nameTaken: async (name) => {
      await ensureCollection();
      return await (
        await (await getDb()).query('FOR c IN ' + COLLECTION + ' FILTER c.name == @n RETURN c._key', { n: name })
      ).all();
    },
    saveConfig: async (doc) => {
      await ensureCollection();
      await (await getDb()).collection(COLLECTION).save(doc);
    },
    getConfigDoc: async (key) => {
      await ensureCollection();
      try {
        return await (await getDb()).collection(COLLECTION).document(key);
      } catch (e) {
        if (isArangoNotFound(e)) return null;
        throw e;
      }
    },
    updateConfigDoc: async (key, patch) => {
      await ensureCollection();
      await (await getDb()).collection(COLLECTION).update(key, patch);
    },
    removeConfig: async (key) => {
      await ensureCollection();
      await (await getDb()).collection(COLLECTION).remove(key);
    },
    deactivateAll: async () => {
      await ensureCollection();
      await (
        await getDb()
      ).query('FOR c IN ' + COLLECTION + ' FILTER c.active == true UPDATE c WITH { active: false } IN ' + COLLECTION);
    },
    getActiveConfig: async () => {
      await ensureCollection();
      const rows = await (
        await (await getDb()).query('FOR c IN ' + COLLECTION + ' FILTER c.active == true LIMIT 1 RETURN c')
      ).all();
      return rows[0] || null;
    }
  };
  assertPort(store, 'model-config-store', PORT_MEMBERS);
  return store;
}

module.exports = { createModelConfigStore };
