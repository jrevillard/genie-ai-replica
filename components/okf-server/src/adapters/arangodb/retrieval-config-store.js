'use strict';

// The arangodb retrieval-config-store adapter (MR 4e of the hexagonal
// carry-over, #2711). Query texts + the call shapes moved VERBATIM from
// services/retrieval-config-service.js; absence and conflict classification
// via the adapter-local twins (./absence.js — the C3 tool-dir rule).

const { assertPort } = require('../../domain/port-check');
<<<<<<< HEAD
const { PORT_MEMBERS } = require('../../ports/retrieval-config-store');
const { isArangoNotFound, isArangoConflict } = require('./absence');
=======
const { isArangoConflict, fetchDocOrNull } = require('./absence');
>>>>>>> origin/main

const COLLECTION = 'okf_system_config';

function createRetrievalConfigStore({ getDb }) {
  const store = {
    async fetchConfigDoc(key) {
      const db = await getDb();
<<<<<<< HEAD
      try {
        return await db.collection(COLLECTION).document(key);
      } catch (err) {
        if (!isArangoNotFound(err)) throw err; // real failure — surface it, never mask as "no row"
        return null;
      }
=======
      // real failure surfaces, never masked as "no row"
      return fetchDocOrNull(db, COLLECTION, key);
>>>>>>> origin/main
    },

    async saveConfigDoc(key, doc) {
      const db = await getDb();
      try {
        return await db.collection(COLLECTION).save({ _key: key, ...doc });
      } catch (err) {
        // The legacy try/catch wrapped BOTH write branches — a concurrent
        // first-ever PUT race (errorNum 1210 riding HTTP 409) must retry,
        // not surface as a 500 (HIGH-1, MR4e review).
        if (isArangoConflict(err)) {
          throw Object.assign(new Error('optimistic-concurrency conflict'), {
            code: 'STORE_CONFLICT',
            cause: err
          });
        }
        throw err;
      }
    },

    async updateConfigDoc(key, next, rev) {
      const db = await getDb();
      try {
        return await db.collection(COLLECTION).update(key, { ...next, _rev: rev }, { ignoreRevs: false });
      } catch (err) {
        if (isArangoConflict(err)) {
          throw Object.assign(new Error('optimistic-concurrency conflict'), {
            code: 'STORE_CONFLICT',
            cause: err
          });
        }
        throw err;
      }
    },

    async fetchServingRows() {
      const db = await getDb();
      return await (
        await db.query(
          'FOR r IN okf_repositories ' +
            "FILTER r.lifecycle_state == 'publish' && r.ingested_at != null && r.deleted_at == null " +
            'SORT r.name ASC ' +
            "RETURN KEEP(r, ['repo_id', 'name', 'domain', 'version', 'lifecycle_state', 'ingested_at', 'acl'])"
        )
      ).all();
    }
  };
<<<<<<< HEAD
  assertPort(store, 'retrieval-config-store', PORT_MEMBERS);
=======
  assertPort(store, 'retrieval-config-store', [
    'fetchConfigDoc',
    'saveConfigDoc',
    'updateConfigDoc',
    'fetchServingRows'
  ]);
>>>>>>> origin/main
  return store;
}

module.exports = { createRetrievalConfigStore };
