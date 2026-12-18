'use strict';

/**
 * 2026-12-12-service-users.js (#2457): the per-service users' provisioning.
 *
 * Pins the CONTRACT the deployment depends on:
 *   - the wanted set comes from the manifest alone (no database needed);
 *   - the agent holds nothing outside its own store - no row for it here;
 *   - an owner missing its password fails before any write;
 *   - an owner with DDL gets database-level rw for the DDL, then the
 *     manifest's serving grants, and the sweep clears what nobody wants;
 *   - a second run on the same state changes nothing (idempotent).
 */

const entry = require('../../scripts/provision/2026-12-12-service-users.js');
const MANIFEST = require('../../scripts/provision/manifest.json');

class FakeSystemDb {
  constructor({ grants = {} } = {}) {
    this.calls = [];
    this.users = [];
    this.grants = JSON.parse(JSON.stringify(grants));
  }

  // The DDL modules' surface (ensureIndex is recorded, never applied).
  collection(name) {
    return {
      ensureIndex: async (def) => this.calls.push(`ensureIndex:${name}:${def.name}`),
      indexes: async () => [],
      exists: async () => true,
      create: async () => this.calls.push(`create:${name}`)
    };
  }

  // The DDL one-shots' AQL (the #2898 legacy stamp — recorded, never applied).
  async query(_aql, bind) {
    this.calls.push(`query:okf_async_jobs:${bind.expires_at}`);
  }

  async listUsers() {
    return this.users.map((user) => ({ user }));
  }

  async createUser(user) {
    this.calls.push(`createUser:${user}`);
    this.users.push(user);
  }

  async updateUser(user) {
    this.calls.push(`updateUser:${user}`);
  }

  async setUserAccessLevel(user, { database, collection, grant }) {
    this.calls.push(`grant:${user}:${database}:${collection || '*'}:${grant}`);
    this.grants[user] = this.grants[user] || {};
    this.grants[user][database] = this.grants[user][database] || { permission: 'none', collections: {} };
    if (collection) this.grants[user][database].collections[collection] = grant;
    else this.grants[user][database].permission = grant;
  }

  async clearUserAccessLevel(user, { database, collection }) {
    this.calls.push(`clear:${user}:${database}:${collection || '*'}`);
    const row = (this.grants[user] || {})[database];
    if (!row) return;
    if (collection) delete row.collections[collection];
    else row.permission = 'none';
  }

  async getUserDatabases(user) {
    const out = {};
    for (const [database, row] of Object.entries(this.grants[user] || {})) {
      out[database] = { permission: row.permission || 'none' };
      if (Object.keys(row.collections || {}).length) out[database].collections = { ...row.collections };
    }
    return out;
  }
}

const ENV = {
  ARANGO_DB: 'genie-ai',
  BACKEND_ARANGO_PASSWORD: 'b',
  DOCUMENT_REPOSITORY_ARANGO_PASSWORD: 'd',
  DATAPREP_ARANGO_PASSWORD: 'p',
  RETRIEVAL_SERVICE_ARANGO_PASSWORD: 'r',
  OKF_SERVER_ARANGO_PASSWORD: 'o'
};

function withEnv(env, fn) {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) if (key in ENV) delete process.env[key];
  Object.assign(process.env, env);
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const key of Object.keys(ENV)) delete process.env[key];
      Object.assign(process.env, saved);
    });
}

describe('the per-service ArangoDB users (#2457)', () => {
  test('wants one database row per owner, and no corpus row for the agent', () => {
    const rows = entry.wantedGrants(MANIFEST, 'genie-ai');
    for (const [user, owner] of Object.entries(MANIFEST.users)) {
      const dbRows = rows.filter((row) => row.user === user && row.collection === null);
      expect(dbRows).toHaveLength(1);
      expect(dbRows[0].database).toBe('genie-ai');
      expect(dbRows[0].grant).toBe(owner.databaseGrant || 'ro');
    }
    expect(rows.some((row) => row.user === 'agent-service')).toBe(false);
  });

  test('every owner names a password env and a lowercase user', () => {
    for (const [user, owner] of Object.entries(MANIFEST.users)) {
      expect(owner.passwordEnv).toMatch(/_ARANGO_PASSWORD$/);
      expect(user).toBe(user.toLowerCase());
    }
  });

  test('the read-only owners never get a write grant', () => {
    const rows = entry.wantedGrants(MANIFEST, 'genie-ai');
    for (const user of ['retrieval-service']) {
      expect(rows.filter((row) => row.user === user && row.grant === 'rw')).toEqual([]);
    }
  });

  test('fails fast on a missing password before any write', async () => {
    const db = new FakeSystemDb();
    await expect(withEnv({ ARANGO_DB: 'genie-ai' }, () => entry.up(db))).rejects.toThrow(
      /BACKEND_ARANGO_PASSWORD \(backend\)/
    );
    expect(db.calls).toEqual([]);
  });

  test('one run names EVERY missing key — an upgraded .env discovers them all at once (#2930)', async () => {
    const db = new FakeSystemDb();
    await expect(withEnv({ ARANGO_DB: 'genie-ai' }, () => entry.up(db))).rejects.toThrow(
      /BACKEND_ARANGO_PASSWORD \(backend\).*DOCUMENT_REPOSITORY_ARANGO_PASSWORD.*DATAPREP_ARANGO_PASSWORD.*RETRIEVAL_SERVICE_ARANGO_PASSWORD.*OKF_SERVER_ARANGO_PASSWORD/s
    );
    expect(db.calls).toEqual([]);
  });

  test('grants, then sweeps a stale foreign grant, and is idempotent', async () => {
    const db = new FakeSystemDb({
      grants: {
        backend: {
          'genie-ai': { permission: 'rw', collections: {} },
          'some-old-db': { permission: 'ro', collections: {} }
        }
      }
    });
    await withEnv(ENV, () => entry.up(db));
    expect(db.calls).toContain('clear:backend:some-old-db:*');
    // The serving grants are the manifest's, not the old database-level rw.
    expect(db.calls).toContain('grant:backend:genie-ai:*:ro');
    expect(db.calls).toContain('grant:backend:genie-ai:users:rw');

    const callsBefore = db.calls.length;
    await withEnv(ENV, () => entry.up(db));
    const second = db.calls.slice(callsBefore);
    expect(second.filter((call) => call.startsWith('clear:'))).toEqual([]);
  });

  test('an owner with DDL holds database-level rw while the DDL runs, then narrows', async () => {
    const db = new FakeSystemDb();
    const order = [];
    const setGrant = db.setUserAccessLevel.bind(db);
    db.setUserAccessLevel = async (user, options) => {
      order.push(`grant:${user}:${options.collection || '*'}:${options.grant}`);
      return setGrant(user, options);
    };
    await withEnv(ENV, () => entry.up(db));
    const backendRows = order.filter((row) => row.startsWith('grant:backend:'));
    expect(backendRows[0]).toBe('grant:backend:*:rw');
    expect(backendRows).toContain('grant:backend:*:ro');
    expect(backendRows.indexOf('grant:backend:*:rw')).toBeLessThan(backendRows.indexOf('grant:backend:*:ro'));
  });

  test('the DDL runs on the corpus connection the caller supplies, never on _system', async () => {
    // The CLI opens a corpus-scoped connection for the DDL (run-migrations.js's
    // shape): the indexes belong to CORPUS collections.
    const db = new FakeSystemDb();
    // The corpus connection answers the DDL's index ensures; the test only
    // records WHICH connection each module received.
    const corpusDb = { marker: 'corpus', collection: () => ({ ensureIndex: async () => ({}) }) };
    const seen = [];
    const okfDdl = require('../../scripts/provision/ddl/okf-server');
    const original = okfDdl.up;
    okfDdl.up = async (connection, database) => seen.push({ connection, database });
    try {
      await withEnv(ENV, () => entry.up(db, { corpusDb }));
    } finally {
      okfDdl.up = original;
    }
    expect(seen).toHaveLength(1);
    expect(seen[0].connection).toBe(corpusDb);
  });
});
