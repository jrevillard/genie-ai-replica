'use strict';

/**
 * 000-provision-agent-store.js (ADR-017 D2, slice 5): the migrate-tier
 * migration that provisions the agent run store.
 *
 * The suite drives the migration over a fake _system database that
 * records every user/database/grant call, and pins the CONTRACT the
 * deployment depends on:
 *
 *   - the wanted grant set: database read (no schema rights) on the store,
 *     collection rw on the agent's collections, database read on the
 *     corpus (the interim grant slice 11 revokes);
 *   - the sweep: a stale grant (including a _system one, the
 *     whole-server leak) is CLEARED, and a second run changes nothing
 *     (idempotency);
 *   - the fail-fast: a missing AGENT_ARANGO_PASSWORD throws before any
 *     write.
 */

const migration = require('../../scripts/run-store/000-provision-agent-store.js');

const fs = require('fs');
const os = require('os');
const path = require('path');

const MANIFEST = require('../../scripts/run-store/manifest.json');

class FakeCollection {
  constructor(name, state) {
    this.name = name;
    this.state = state;
  }

  async exists() {
    return this.state.collections.has(this.name);
  }

  async indexes() {
    return [...(this.state.indexes.get(this.name) || [])];
  }

  async ensureIndex(index) {
    this.state.calls.push(`ensureIndex:${this.name}:${index.type}`);
    this.state.indexes.get(this.name).push({ type: index.type, fields: index.fields });
    return { id: `idx-${index.type}` };
  }
}

class FakeDatabase {
  constructor(state) {
    this.state = state;
  }

  collection(name) {
    return new FakeCollection(name, this.state);
  }

  async createCollection(name) {
    this.state.calls.push(`createCollection:${name}`);
    this.state.collections.add(name);
    if (!this.state.indexes.has(name)) this.state.indexes.set(name, []);
    return this.collection(name);
  }
}

class FakeSystemDb extends FakeDatabase {
  constructor({ databases = ['_system', 'genie-ai'], users = [], grants = {} } = {}) {
    const state = { collections: new Set(), indexes: new Map(), calls: [] };
    super(state);
    this.databases = [...databases];
    this.users = [...users];
    this.grants = JSON.parse(JSON.stringify(grants));
  }

  get calls() {
    return this.state.calls;
  }

  database(name) {
    this.calls.push(`database:${name}`);
    return new FakeDatabase(this.state);
  }

  async listDatabases() {
    this.calls.push('listDatabases');
    return this.databases;
  }

  async createDatabase(name) {
    this.calls.push(`createDatabase:${name}`);
    this.databases.push(name);
  }

  async listUsers() {
    this.calls.push('listUsers');
    return this.users.map((user) => ({ user }));
  }

  async createUser(user, password) {
    this.calls.push(`createUser:${user}:${password}`);
    this.users.push(user);
  }

  async updateUser(user, options) {
    this.calls.push(`updateUser:${user}:${options.passwd}`);
  }

  async setUserAccessLevel(user, { database, collection, grant }) {
    this.calls.push(`grant:${database}:${collection || '*'}:${grant}`);
    this.grants[database] = this.grants[database] || { permission: 'none', collections: {} };
    if (collection) {
      this.grants[database].collections[collection] = grant;
    } else {
      this.grants[database].permission = grant;
    }
  }

  async clearUserAccessLevel(user, { database, collection }) {
    this.calls.push(`clear:${database}:${collection || '*'}`);
    const entry = this.grants[database];
    if (!entry) return;
    if (collection) {
      delete entry.collections[collection];
    } else {
      entry.permission = 'none';
    }
  }

  async getUserDatabases() {
    // The real API answers EVERY database of the server, permission
    // 'none' where the user holds nothing: a fake that omitted those
    // entries hid the sweep issuing a clear per database per run.
    const out = {};
    for (const [database, entry] of Object.entries(this.grants)) {
      out[database] = { permission: entry.permission || 'none' };
      if (Object.keys(entry.collections || {}).length) {
        out[database].collections = { ...entry.collections };
      }
    }
    return out;
  }
}

const ENV = { ARANGO_DB: 'genie-ai', AGENT_ARANGO_PASSWORD: 's3cret' };

function withEnv(env, fn) {
  // Every key of the union is isolated: a key the caller OMITS must be
  // ABSENT for the run (a developer shell exporting AGENT_ARANGO_PASSWORD
  // would otherwise leak into the missing-password case), and a key it
  // sets is restored afterwards.
  const keys = new Set([...Object.keys(env), 'AGENT_ARANGO_PASSWORD', 'ARANGO_DB']);
  const saved = {};
  for (const key of keys) {
    saved[key] = process.env[key];
    if (key in env) process.env[key] = env[key];
    else delete process.env[key];
  }
  return Promise.resolve(fn()).finally(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
}

describe('run-store migration (ADR-017 D2)', () => {
  test('provisions the store and grants the two-step credential', async () => {
    const db = new FakeSystemDb();
    await withEnv(ENV, () => migration.up(db));
    expect(db.calls).toContain(`createDatabase:${MANIFEST.database}`);
    expect(db.calls).toContain(`createUser:${MANIFEST.user}:s3cret`);
    // The store: database read (no schema rights) + collection rw.
    expect(db.calls).toContain(`grant:${MANIFEST.database}:*:ro`);
    for (const collection of MANIFEST.agentCollections) {
      expect(db.calls).toContain(`grant:${MANIFEST.database}:${collection}:rw`);
    }
    // The corpus interim grant is REVOKED (ADR-017 D19, the corpus split):
    // the agent's credential holds nothing outside its own store.
    expect(db.calls.filter((call) => call === 'grant:genie-ai:*:ro')).toEqual([]);
    expect(db.grants['genie-ai']).toBeUndefined();
    // Never a grant on _system (it would hand over the whole server).
    expect(db.calls.filter((call) => call.startsWith('grant:_system'))).toEqual([]);
    // Never database-level rw anywhere (schema rights belong to migrations).
    expect(db.calls.filter((call) => call.endsWith(':rw') && call.split(':')[2] === '*')).toEqual([]);
  });

  test('sweeps a stale grant, including a _system one, and is idempotent', async () => {
    const db = new FakeSystemDb({
      users: [MANIFEST.user],
      grants: {
        _system: { permission: 'rw', collections: {} },
        'some-old-db': { permission: 'rw', collections: { legacy: 'rw' } },
        'genie-ai': { permission: 'ro', collections: {} }
      }
    });
    await withEnv(ENV, () => migration.up(db));
    expect(db.calls).toContain('clear:_system:*');
    expect(db.calls).toContain('clear:some-old-db:*');
    expect(db.calls).toContain('clear:some-old-db:legacy');
    // The corrective half of the revocation: a corpus grant an older
    // deployment left is cleared by the sweep.
    expect(db.calls).toContain('clear:genie-ai:*');
    const grantsAfterFirst = JSON.parse(JSON.stringify(db.grants));

    // Idempotency is proven on the STATE the first run left behind (not a
    // fresh fake): a sweep that cleared and re-created the wanted grants
    // every run, or lost one on the second pass, is visible here.
    const callsBefore = db.calls.length;
    await withEnv(ENV, () => migration.up(db));
    const secondRun = db.calls.slice(callsBefore);
    expect(secondRun.filter((call) => call.startsWith('clear:'))).toEqual([]);
    expect(db.grants).toEqual(grantsAfterFirst);
  });

  test('refreshes an existing user and never creates it twice', async () => {
    const db = new FakeSystemDb({ users: [MANIFEST.user] });
    await withEnv(ENV, () => migration.up(db));
    expect(db.calls).toContain(`updateUser:${MANIFEST.user}:s3cret`);
    expect(db.calls.filter((call) => call.startsWith('createUser:'))).toEqual([]);
  });

  test('fails fast on a missing password before any write', async () => {
    const db = new FakeSystemDb();
    await expect(withEnv({ ARANGO_DB: 'genie-ai' }, () => migration.up(db))).rejects.toThrow(
      /AGENT_ARANGO_PASSWORD is required/
    );
    expect(db.calls).toEqual([]);
  });

  test('fails loudly on a manifest without memoryCollections', async () => {
    // A copy missing the key would silently skip ALL index creation - the
    // drift the manifest's comment says must fail the boot loudly.
    const db = new FakeSystemDb();
    const broken = JSON.parse(JSON.stringify(MANIFEST));
    delete broken.memoryCollections;
    jest.spyOn(fs, 'readFileSync').mockReturnValue(JSON.stringify(broken));
    await expect(withEnv(ENV, () => migration.up(db))).rejects.toThrow(/memoryCollections/);
    jest.restoreAllMocks();
  });

  test('fails loudly on a manifest without ttlCollections', async () => {
    // The same drift rule for the pause records' erasure list (#2408): a
    // copy missing it would silently skip the pause collection's ttl
    // index, and expired pause records would never retire.
    const db = new FakeSystemDb();
    const broken = JSON.parse(JSON.stringify(MANIFEST));
    delete broken.ttlCollections;
    jest.spyOn(fs, 'readFileSync').mockReturnValue(JSON.stringify(broken));
    await expect(withEnv(ENV, () => migration.up(db))).rejects.toThrow(/ttlCollections/);
    jest.restoreAllMocks();
  });

  test("creates the agent's collections and the indexes the store demands", async () => {
    // The agent never creates schema (ADR-017 D2): it DEMANDS the
    // collection, a ttl index on expires_at and a persistent index on
    // (scope.user_id, created_at) at assembly. This migration is the only
    // writer of that schema.
    const db = new FakeSystemDb();
    await withEnv(ENV, () => migration.up(db));
    for (const collection of MANIFEST.agentCollections) {
      expect(db.calls).toContain(`createCollection:${collection}`);
    }
    // The pause store's collection is provisioned (#2408, ADR-017 D3): the
    // paused segment's continuation at rest.
    expect(MANIFEST.agentCollections).toContain('agentPauses');
    // The MEMORY collections carry the two indexes the memory store
    // demands at assembly (a ttl on expires_at, a persistent on
    // (scope.user_id, created_at)).
    for (const collection of MANIFEST.memoryCollections) {
      expect(db.calls).toContain(`ensureIndex:${collection}:ttl`);
      expect(db.calls).toContain(`ensureIndex:${collection}:persistent`);
    }
    // The TTL collections (the pause records, #2408) carry the ttl index
    // that IS their erasure (ADR-018 T9): the server retires every record
    // past expires_at — the pause lifetime plus the bounded grace.
    for (const collection of MANIFEST.ttlCollections) {
      expect(db.calls).toContain(`ensureIndex:${collection}:ttl`);
    }
    // The ADMISSION LANE's collection (#2406, ADR-017 D7) carries NO
    // index: claims are _key conditional writes, and a ttl index would
    // delete expired claim docs behind the TTL monitor's timing — the
    // lazy reclaim is the claim's own conditional write instead,
    // deterministic. The schema the store demands is created here and
    // nowhere else.
    const indexed = [...MANIFEST.memoryCollections, ...MANIFEST.ttlCollections];
    for (const collection of MANIFEST.agentCollections.filter((c) => !indexed.includes(c))) {
      expect(db.calls.filter((call) => call.startsWith(`ensureIndex:${collection}:`))).toEqual([]);
    }
    // Idempotent: a second run on the SAME state (the schema now exists)
    // creates nothing again.
    const callsBefore = db.calls.length;
    await withEnv(ENV, () => migration.up(db));
    const newCalls = db.calls.slice(callsBefore);
    expect(newCalls.filter((call) => call.startsWith('createCollection:'))).toEqual([]);
    expect(newCalls.filter((call) => call.startsWith('ensureIndex:'))).toEqual([]);
  });

  test('the module is a CLI entrypoint, not only a library', () => {
    // Both deployment surfaces invoke the FILE with `node` (the compose
    // one-shot's entrypoint, the chart Job's command): a module that only
    // exports up() exits 0 doing nothing, the store is never created, and
    // the hook looks green. The guard is `require.main === module`, so the
    // suite's require() stays inert while the executed file provisions.
    const source = fs.readFileSync(
      path.join(__dirname, '../../scripts/run-store/000-provision-agent-store.js'),
      'utf8'
    );
    expect(source).toMatch(/require\.main === module/);
    expect(source).toMatch(/module\.exports\.up\(/);
  });

  test('executed without the migrations password, the entrypoint refuses by name', () => {
    // The behavioral pin: the file RUN as a program (the way both
    // deployment surfaces invoke it) fails fast, naming the variable -
    // not the library-only exit 0 the global review found.
    // Hermetic: the entrypoint loads a repo-root .env (dotenv, four levels
    // up), so the spawn runs a COPY of the script laid out under a temp
    // root with no .env - a developer's own .env cannot leak in.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'run-store-'));
    try {
      const scriptsDir = path.join(root, 'components/gov-chat-backend/scripts');
      fs.mkdirSync(path.join(scriptsDir, 'run-store'), { recursive: true });
      fs.cpSync(path.join(__dirname, '../../scripts/run-store'), path.join(scriptsDir, 'run-store'), {
        recursive: true
      });
      for (const target of ['components/gov-chat-backend', 'components', ''])
        fs.symlinkSync(path.join(__dirname, '../../node_modules'), path.join(root, target, 'node_modules'));
      const { spawnSync } = require('child_process');
      const env = { ...process.env };
      delete env.ARANGO_PASSWORD;
      delete env.AGENT_ARANGO_PASSWORD;
      const result = spawnSync('node', [path.join(scriptsDir, 'run-store/000-provision-agent-store.js')], {
        cwd: root,
        env,
        timeout: 60000,
        encoding: 'utf8'
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/ARANGO_PASSWORD is required/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
