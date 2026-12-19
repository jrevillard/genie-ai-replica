'use strict';
// The ingest store adapter: the truncate classification (a missing
// collection is expected on a fresh repo; ANY other fault propagates),
// the sweep/purge binds and projections. The real arangojs aql tag is
// injected so String(aql) renders the composed statements.
const { createIngestStore } = require('../../src/adapters/arangodb/ingest-store');
const { aql } = require('arangojs/aql');

function fakeDb() {
  const calls = { truncate: [], query: [] };
  const db = {
    calls,
    collection(name) {
      return {
        truncate: async () => {
          calls.truncate.push(name);
        },
        async document() {
          return { _key: 'k' };
        }
      };
    },
    async query(q) {
      calls.query.push({ aql: String(q.query), binds: q.bindVars || {} });
      return { all: async () => [] };
    }
  };
  return db;
}

describe('truncateGraphCollections — the absence-vs-fault classification', () => {
  test('a missing collection (1203) is tolerated and the OTHER collections still truncate', async () => {
    const db = fakeDb();
    db.collection = (name) => {
      if (name === 'g1_LINKS_TO') {
        return {
          truncate: async () => {
            throw { errorNum: 1203, message: 'collection not found' };
          }
        };
      }
      return {
        truncate: async () => {
          db.calls.truncate.push(name);
        }
      };
    };
    const store = createIngestStore({ getDb: async () => db, aql });
    await store.truncateGraphCollections(['g1']);
    expect(db.calls.truncate).toEqual(['g1_SOURCE', 'g1_ENTITY', 'g1_HAS_SOURCE']); // LINKS_TO skipped, rest ran
  });

  test('a REAL fault is rethrown, never swallowed', async () => {
    const db = fakeDb();
    db.collection = () => ({
      truncate: async () => {
        throw new Error('connection refused');
      }
    });
    const store = createIngestStore({ getDb: async () => db, aql });
    await expect(store.truncateGraphCollections(['g1'])).rejects.toThrow('connection refused');
  });

  test('a coded non-1203 fault is rethrown too', async () => {
    const db = fakeDb();
    db.collection = () => ({
      truncate: async () => {
        throw { errorNum: 1213, message: 'write throttle' };
      }
    });
    const store = createIngestStore({ getDb: async () => db, aql });
    await expect(store.truncateGraphCollections(['g1'])).rejects.toMatchObject({ errorNum: 1213 });
  });

  test('the four suffixes per graph, all graphs covered', async () => {
    const db = fakeDb();
    const store = createIngestStore({ getDb: async () => db, aql });
    await store.truncateGraphCollections(['OKF_a_v1', 'OKF_b_v2']);
    expect(db.calls.truncate).toEqual([
      'OKF_a_v1_SOURCE',
      'OKF_a_v1_ENTITY',
      'OKF_a_v1_HAS_SOURCE',
      'OKF_a_v1_LINKS_TO',
      'OKF_b_v2_SOURCE',
      'OKF_b_v2_ENTITY',
      'OKF_b_v2_HAS_SOURCE',
      'OKF_b_v2_LINKS_TO'
    ]);
  });
});

describe('the sweep/purge query contracts', () => {
  test('sweepReverseLinks binds repo and concept and strips only the matching links', async () => {
    const db = fakeDb();
    const store = createIngestStore({ getDb: async () => db, aql });
    const n = await store.sweepReverseLinks('repo-1', 'c7');
    expect(n).toBe(0);
    const [{ aql: text, binds }] = db.calls.query;
    const values = Object.values(binds);
    expect(values).toContain('repo-1');
    expect(values).toContain('c7');
    expect(text).toContain('to_concept_id !=');
    expect(text).toContain('RETURN m._key');
  });

  test('purgeConceptLogRows removes only when no OTHER repo shares the concept', async () => {
    const db = fakeDb();
    const store = createIngestStore({ getDb: async () => db, aql });
    await store.purgeConceptLogRows('repo-1', 'c7');
    const [{ aql: text, binds }] = db.calls.query;
    const values = Object.values(binds);
    expect(values).toContain('repo-1');
    expect(values).toContain('c7');
    expect(text).toContain('FILTER shared == 0');
    expect(text).toContain('REMOVE log IN');
  });

  test('removeRepoConceptRows removes the repo rows through the bound filter', async () => {
    const db = fakeDb();
    const store = createIngestStore({ getDb: async () => db, aql });
    await store.removeRepoConceptRows('repo-9');
    const [{ aql: text, binds }] = db.calls.query;
    const values = Object.values(binds);
    expect(values).toContain('repo-9');
    expect(text).toMatch(/FILTER m\.repo_id == @/); // the repo filter is bound
    expect(text).toContain('REMOVE');
  });
});
