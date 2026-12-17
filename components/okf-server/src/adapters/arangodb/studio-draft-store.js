'use strict';

// The ArangoDB adapter for the studio-draft store port (MR 4studio, #2711).
// { getDb, logger } injected; per-op connections; the ensure-first
// self-heal (the MR4mc review lesson: every op ensures its collection, a
// fresh venue needs no boot registration); the list/create round-trip
// memoised once per process. The bootstrap + sweep queries carry the
// legacy text VERBATIM.

const { PORT_MEMBERS, DRAFTS_COLLECTION: COLLECTION } = require('../../ports/studio-draft-store');
const { assertPort } = require('../../domain/port-check');
const { isDuplicateCollection } = require('./absence');

function createStudioDraftStore({ getDb, logger }) {
  let ensured = false;
  const ensureOn = async (db) => {
    if (ensured) return;
    logger.info('okf.studio_draft.ensure_collection', { name: COLLECTION });
    const existing = new Set((await db.listCollections()).map((c) => c.name));
    if (!existing.has(COLLECTION)) {
      let created = true;
      try {
        await db.createCollection(COLLECTION);
      } catch (err) {
        // 1207 = duplicate collection: a concurrent first request created it
        // first, which is fine - the collection is there either way. Any
        // other failure is real and propagates.
        if (!isDuplicateCollection(err)) throw err;
        created = false;
      }
      if (created) logger.info('okf.studio_draft.collection_created', { name: COLLECTION });
    }
    const col = db.collection(COLLECTION);
    const idx = (await col.indexes()).map((i) => i.fields.join(','));
    if (!idx.includes('updated_at')) {
      await col.ensureIndex({ type: 'persistent', fields: ['updated_at'] });
      logger.info('okf.studio_draft.index_ensured', { name: COLLECTION, fields: ['updated_at'] });
    }
    ensured = true;
  };
  const store = {
    ensureCollection: ensureOn,
    getDraftDoc: async (repo_id) => {
      const db = await getDb();
      await ensureOn(db);
      return await db.collection(COLLECTION).document(repo_id);
    },
    insertDraft: async (doc) => {
      const db = await getDb();
      await ensureOn(db);
      // the arangojs write RESULTS ride the op (the domain segs consume
      // the saved/updated newDoc exactly as the legacy did)
      return await db.collection(COLLECTION).save(doc);
    },
    updateDraft: async (repo_id, patch) => {
      const db = await getDb();
      await ensureOn(db);
      return await db.collection(COLLECTION).update(repo_id, patch);
    },
    removeDraft: async (key) => {
      const db = await getDb();
      await ensureOn(db);
      return await db.collection(COLLECTION).remove(key);
    },
    listAgedKeys: async (cutoff) => {
      const db = await getDb();
      await ensureOn(db);
      const cursor = await db.query('FOR d IN okf_studio_drafts FILTER d.updated_at < @cutoff RETURN d._key', {
        cutoff
      });
      return await cursor.all();
    },
    listOrphanKeys: async () => {
      const db = await getDb();
      await ensureOn(db);
      const cursor = await db.query(
        'FOR d IN okf_studio_drafts ' +
          'LET live = (FOR r IN okf_repositories FILTER r.deleted_at == null RETURN r._key) ' +
          'FILTER !(d._key IN live) RETURN d._key'
      );
      return await cursor.all();
    }
  };
  assertPort(store, 'studio-draft-store', PORT_MEMBERS);
  return store;
}

module.exports = { createStudioDraftStore };
