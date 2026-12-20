// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// #2481 — the detached Studio jobs survive a second replica: the job DOC in
// ArangoDB is the cross-replica truth, the owner lease keeps a dead
// replica's 'running' doc from running forever.
const { createJobRegistry, LEASE_FRESH_MS, LEASE_HEARTBEAT_MS } = require('../src/host/jobs/job-registry');

function fakeDb() {
  const dbState = { outage: false, saveFails: false };
  const handles = {};
  const stores = {};
  return {
    collection(name) {
      stores[name] = stores[name] || {};
      if (handles[name]) return handles[name];
      const store = () => (stores[name] = stores[name] || {});
      handles[name] = {
        save: jest.fn(async (doc, opts) => {
          if (dbState.saveFails) throw new Error('write unavailable');
          const s = store();
          const prev = s[doc._key] || {};
          s[doc._key] = opts && opts.overwriteMode === 'update' ? { ...prev, ...doc } : { ...doc };
          return { ...s[doc._key] };
        }),
        document: jest.fn(async (k) => {
          if (dbState.outage) {
            const e = new Error('connect ECONNREFUSED');
            e.code = 'ECONNREFUSED';
            throw e;
          }
          const s = stores[name];
          if (!s || !s[k]) {
            const e = new Error('not found');
            e.code = 404;
            e.errorNum = 1202;
            throw e;
          }
          return { ...s[k] };
        })
      };
      return handles[name];
    },
    query: jest.fn(async (aql, vars) => {
      // the LEASE RENEWAL: the predicate is READ FROM THE QUERY, like the real
      // engine reads it (a mock that renews unconditionally would pass even
      // with the ownership filter removed from the AQL). The TTL stamp is
      // applied only when the payload names it: a renewal that stops
      // carrying it fails the re-stamp test (#2832).
      const owned = aql.includes('d.owner.instance == @instance');
      const stampsExpiry = aql.includes('expires_at: @expires_at');
      for (const s of Object.values(stores)) {
        const d = s[vars.key];
        if (d && (!owned || (d.owner && d.owner.instance === vars.instance))) {
          d.owner = { instance: vars.instance, at: vars.at };
          if (stampsExpiry) d.expires_at = vars.expires_at;
        }
      }
      return { all: async () => [] };
    }),
    _stores: stores,
    _state: dbState
  };
}

const flushMirror = () => new Promise((r) => setTimeout(r, 5));

describe('#2481 — the doc-backed job registry', () => {
  test('a poll from a SECOND replica (a fresh registry, empty Map) reads the job the first one started', async () => {
    const db = fakeDb();
    const replicaA = createJobRegistry({ prefix: 'sg', db });
    const replicaB = createJobRegistry({ prefix: 'sg', db });
    const job = replicaA.create({ repo_id: 'r1' });
    job.suggested = { topic: ['t'] };
    job.status = 'done';
    await replicaA.settle(job, { immediate: true });
    // B never saw A's Map
    const polled = await replicaB.get(job.job_id);
    expect(polled).not.toBeNull();
    expect(polled.status).toBe('done');
    expect(polled.suggested).toEqual({ topic: ['t'] });
    expect(polled.repo_id).toBe('r1');
    // the store plumbing is not part of the payload
    expect(polled._key).toBeUndefined();
    expect(polled.owner).toBeUndefined();
  });

  test("a 'running' doc whose owner lease is STALE reads as failed, not running forever", async () => {
    const db = fakeDb();
    const replicaA = createJobRegistry({ prefix: 'bp', db });
    const replicaB = createJobRegistry({ prefix: 'bp', db });
    const job = replicaA.create({ repo_id: 'r1' });
    await flushMirror();
    // A died: its lease stops refreshing and is now older than the window
    const doc = db._stores.okf_async_jobs[job.job_id];
    doc.owner = { instance: 'dead-replica:1', at: new Date(Date.now() - LEASE_FRESH_MS - 1000).toISOString() };
    const polled = await replicaB.get(job.job_id);
    expect(polled.status).toBe('failed');
    expect(polled.error).toBe('the replica that ran this job is gone');
  });

  test("a 'running' doc whose owner lease is FRESH reads as running", async () => {
    const db = fakeDb();
    const replicaA = createJobRegistry({ prefix: 'dd', db });
    const replicaB = createJobRegistry({ prefix: 'dd', db });
    const job = replicaA.create({ repo_id: 'r1' });
    await flushMirror();
    const polled = await replicaB.get(job.job_id);
    expect(polled.status).toBe('running');
  });

  test('without a db handle the registry keeps the in-memory behavior', async () => {
    const local = createJobRegistry({ prefix: 'sg' });
    const job = local.create({ repo_id: 'r1' });
    expect(await local.get(job.job_id)).toMatchObject({ job_id: job.job_id, status: 'running' });
    expect(await local.get('sg-nope')).toBeNull();
  });

  test('a running doc with NO owner reads as failed (a pre-lease doc, or a replica that died before its first renewal)', async () => {
    const db = fakeDb();
    const replicaA = createJobRegistry({ prefix: 'bp', db });
    const replicaB = createJobRegistry({ prefix: 'bp', db });
    const job = replicaA.create({ repo_id: 'r1' });
    await flushMirror();
    delete db._stores.okf_async_jobs[job.job_id].owner;
    const polled = await replicaB.get(job.job_id);
    expect(polled.status).toBe('failed');
    expect(polled.error).toBe('the replica that ran this job is gone');
  });

  test('a db outage on the read does NOT answer "job absent": the local Map answers instead', async () => {
    const db = fakeDb();
    const replicaA = createJobRegistry({ prefix: 'bp', db });
    const job = replicaA.create({ repo_id: 'r1' });
    await flushMirror();
    db._state.outage = true;
    const polled = await replicaA.get(job.job_id);
    expect(polled).not.toBeNull();
    expect(polled.job_id).toBe(job.job_id);
    // ...and an id this replica never ran is NOT answered null: during an
    // outage the store cannot say what exists, so the registry says the
    // store is down (#2787).
    await expect(replicaA.get('bp-unknown')).rejects.toMatchObject({ code: 'JOB_STORE_UNAVAILABLE' });
  });

  test('a store outage on a NON-OWNER replica is distinguishable from a genuine miss (#2787)', async () => {
    const db = fakeDb();
    const replicaA = createJobRegistry({ prefix: 'dd', db });
    const replicaB = createJobRegistry({ prefix: 'dd', db });
    const job = replicaA.create({ repo_id: 'r1' });
    await flushMirror();
    // A genuine miss while the store answers: absent.
    expect(await replicaB.get('dd-unknown')).toBeNull();
    db._state.outage = true;
    // The outage is NOT an empty answer: the replica cannot tell what exists.
    await expect(replicaB.get(job.job_id)).rejects.toMatchObject({ code: 'JOB_STORE_UNAVAILABLE' });
    await expect(replicaB.get('dd-unknown')).rejects.toMatchObject({ code: 'JOB_STORE_UNAVAILABLE' });
    // The caller-facing message is fixed: the driver's own text (host, port)
    // stays out of the body the error handler echoes.
    await expect(replicaB.get('dd-unknown')).rejects.toMatchObject({
      message: 'the job store is unreachable'
    });
  });

  test('a bare 404 without an errorNum is a fault at this call site, not "job absent" (#2787)', async () => {
    const db = fakeDb();
    const realCollection = db.collection.bind(db);
    db.collection = (name) => {
      const real = realCollection(name);
      return {
        ...real,
        document: async () => {
          // a gateway/proxy 404: no errorNum, just the status
          const e = new Error('404 Page Not Found');
          e.code = 404;
          throw e;
        }
      };
    };
    const registry = createJobRegistry({ prefix: 'dd', db });
    // Only the driver's own absence (errorNum 1202/1204) means the job is gone.
    await expect(registry.get('dd-unknown')).rejects.toMatchObject({ code: 'JOB_STORE_UNAVAILABLE' });
  });

  test('a rejecting db resolver on the FLOATING writes is contained (create and the debounce)', async () => {
    const seen = [];
    const onUnhandled = (reason) => seen.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      let fails = false;
      const db = fakeDb();
      const registry = createJobRegistry({
        prefix: 'bp',
        db: async () => {
          if (fails) throw new Error('connect ECONNREFUSED');
          return db;
        }
      });
      const job = registry.create({ repo_id: 'r1' });
      fails = true; // the database goes away before the progress mirror
      job.processed = 3;
      registry.settle(job);
      await flushMirror();
      await Promise.resolve();
      expect(seen).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('a rejecting SAVE on the floating writes is contained too (create and the debounce)', async () => {
    const seen = [];
    const onUnhandled = (reason) => seen.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const db = fakeDb();
      const realCollection = db.collection.bind(db);
      let fails = false;
      db.collection = (name) => {
        const real = realCollection(name);
        return {
          ...real,
          save: (...a) => (fails ? Promise.reject(new Error('write unavailable')) : real.save(...a))
        };
      };
      const registry = createJobRegistry({ prefix: 'bp', db });
      const job = registry.create({ repo_id: 'r1' });
      fails = true;
      job.processed = 3;
      registry.settle(job);
      await flushMirror();
      await Promise.resolve();
      expect(seen).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('a failed TERMINAL mirror is retried on the next beats instead of stranding a running doc', async () => {
    jest.useFakeTimers();
    try {
      const db = fakeDb();
      let fails = false;
      const registry = createJobRegistry({
        prefix: 'bp',
        db: async () => {
          if (fails) throw new Error('connect ECONNREFUSED');
          return db;
        }
      });
      const job = registry.create({ repo_id: 'r1' });
      await jest.advanceTimersByTimeAsync(0); // the create mirror
      fails = true;
      job.status = 'done';
      // The terminal write fails inside the outage; it must not reject outward.
      await expect(registry.settle(job, { immediate: true })).resolves.toBe(false);
      expect(db._stores.okf_async_jobs[job.job_id].status).toBe('running');
      fails = false; // the database answers again
      await jest.advanceTimersByTimeAsync(10000); // one beat: the retry lands
      expect(db._stores.okf_async_jobs[job.job_id].status).toBe('done');
    } finally {
      jest.useRealTimers();
    }
  });

  test('the heartbeat survives an outage longer than one beat: the terminal retry still lands', async () => {
    jest.useFakeTimers();
    try {
      const db = fakeDb();
      let fails = false;
      const registry = createJobRegistry({
        prefix: 'bp',
        db: async () => {
          if (fails) throw new Error('connect ECONNREFUSED');
          return db;
        }
      });
      const job = registry.create({ repo_id: 'r1' });
      await jest.advanceTimersByTimeAsync(0); // the create mirror
      fails = true;
      job.status = 'done';
      await registry.settle(job, { immediate: true });
      // Four more failing beats: a heartbeat that disarms when the Map has no
      // running job would stop retrying here and never write the terminal doc.
      for (let i = 0; i < 4; i++) await jest.advanceTimersByTimeAsync(10000);
      fails = false;
      await jest.advanceTimersByTimeAsync(10000);
      expect(db._stores.okf_async_jobs[job.job_id].status).toBe('done');
    } finally {
      jest.useRealTimers();
    }
  });

  test('a slow CREATE write landing after the terminal one cannot revert it (writes are sequenced)', async () => {
    const db = fakeDb();
    const realCollection = db.collection.bind(db);
    let release;
    const gate = new Promise((r) => {
      release = r;
    });
    let first = true;
    db.collection = (name) => {
      const real = realCollection(name);
      return {
        ...real,
        save: async (...a) => {
          if (first) {
            first = false;
            await gate; // the create write is slow (cold pool)
            // ...and its SNAPSHOT was taken before the park: the doc it carries
            // still says running, whatever the live object says now.
            return real.save({ ...a[0], status: 'running' }, a[1]);
          }
          return real.save(...a);
        }
      };
    };
    const registry = createJobRegistry({ prefix: 'bp', db });
    const job = registry.create({ repo_id: 'r1' }); // its write parks
    job.status = 'done';
    const terminal = registry.settle(job, { immediate: true });
    await flushMirror();
    release(); // the stale create snapshot resolves
    await terminal; // the terminal write lands
    await flushMirror();
    expect(db._stores.okf_async_jobs[job.job_id].status).toBe('done');
  });

  test('a lost CREATE mirror write is retried on the next beats (#2789)', async () => {
    jest.useFakeTimers();
    try {
      const db = fakeDb();
      db._state.saveFails = true; // the store is down from the start: the create write is lost
      const registry = createJobRegistry({ prefix: 'dd', db });
      const job = registry.create({ repo_id: 'r1' });
      await jest.advanceTimersByTimeAsync(0);
      expect(db._stores.okf_async_jobs || {}).toEqual({});
      db._state.saveFails = false; // the store answers again
      await jest.advanceTimersByTimeAsync(LEASE_HEARTBEAT_MS); // one beat: the create retries
      expect(db._stores.okf_async_jobs[job.job_id]).toMatchObject({ status: 'running', repo_id: 'r1' });
    } finally {
      jest.useRealTimers();
    }
  });

  test('a lost CREATE mirror keeps retrying past the lease window: no doc means no lease to go stale (#2789)', async () => {
    jest.useFakeTimers();
    try {
      const db = fakeDb();
      db._state.saveFails = true;
      const registry = createJobRegistry({ prefix: 'dd', db });
      const job = registry.create({ repo_id: 'r1' });
      await jest.advanceTimersByTimeAsync(0);
      // Longer than the terminal bound: a create has no stale-lease verdict
      // to fall back on, so the retry must still be armed.
      await jest.advanceTimersByTimeAsync(3 * LEASE_FRESH_MS);
      db._state.saveFails = false;
      await jest.advanceTimersByTimeAsync(LEASE_HEARTBEAT_MS);
      expect(db._stores.okf_async_jobs[job.job_id]).toMatchObject({ status: 'running' });
    } finally {
      jest.useRealTimers();
    }
  });

  test('the terminal settle replaces the create retry with its bounded one: the heartbeat disarms once it is spent (#2789)', async () => {
    jest.useFakeTimers();
    try {
      const db = fakeDb();
      db._state.saveFails = true;
      const registry = createJobRegistry({ prefix: 'dd', db });
      const collection = db.collection('okf_async_jobs');
      const job = registry.create({ repo_id: 'r1' }); // its create write fails: the UNBOUNDED retry arms
      await jest.advanceTimersByTimeAsync(0);
      db._state.saveFails = false;
      await jest.advanceTimersByTimeAsync(LEASE_HEARTBEAT_MS); // one beat: the create retry lands
      job.status = 'done';
      db._state.saveFails = true; // the store goes down again: the terminal write fails
      const before = collection.save.mock.calls.length;
      await registry.settle(job, { immediate: true });
      const bound = Math.ceil(LEASE_FRESH_MS / LEASE_HEARTBEAT_MS);
      await jest.advanceTimersByTimeAsync((bound + 1) * LEASE_HEARTBEAT_MS);
      // Exact, not a lower bound: one save is the settle write itself, then
      // one per retry beat. A create retry left unbounded here would keep the
      // heartbeat armed for the process lifetime — the disarm is what proves
      // the Infinity entry was REPLACED by the terminal bound.
      expect(collection.save.mock.calls.length - before).toBe(bound + 1);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a create retry landing after the heartbeat went dark re-arms it (global-review finding)', async () => {
    jest.useFakeTimers();
    try {
      const db = fakeDb();
      const realCollection = db.collection.bind(db);
      let release;
      const gate = new Promise((r) => {
        release = r;
      });
      let first = true;
      db.collection = (name) => {
        const real = realCollection(name);
        return {
          ...real,
          save: async (...a) => {
            if (first) {
              first = false;
              await gate; // the create write stalls past the beats below
              throw new Error('write unavailable');
            }
            return real.save(...a);
          }
        };
      };
      const registry = createJobRegistry({ prefix: 'dd', db });
      const job = registry.create({ repo_id: 'r1' });
      job.status = 'done'; // the worker finished; the settle has not been issued yet
      // The stalled create holds nothing in unmirrored yet and nothing runs:
      // an idle beat disarms the heartbeat.
      await jest.advanceTimersByTimeAsync(LEASE_HEARTBEAT_MS);
      expect(jest.getTimerCount()).toBe(0);
      release();
      await jest.advanceTimersByTimeAsync(0); // the write rejects: Infinity arms
      // The retry must not sit dark: the create re-arms the heartbeat.
      expect(jest.getTimerCount()).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });

  test('the lease of a finished-but-unmirrored job keeps renewing: the stale verdict never fires over a succeeded job (#2789)', async () => {
    jest.useFakeTimers();
    try {
      const db = fakeDb();
      const registry = createJobRegistry({ prefix: 'bp', db });
      const job = registry.create({ repo_id: 'r1' });
      await jest.advanceTimersByTimeAsync(0); // the create mirror lands
      db._state.saveFails = true; // the store goes down: the terminal write fails
      job.status = 'done';
      await registry.settle(job, { immediate: true });
      await jest.advanceTimersByTimeAsync(0); // the settle's own renewLeases runs: not a beat
      const renewed = [];
      const realQuery = db.query;
      db.query = jest.fn((aql, vars) => {
        renewed.push(vars.key);
        return realQuery(aql, vars);
      });
      for (let i = 0; i < 3; i++) await jest.advanceTimersByTimeAsync(LEASE_HEARTBEAT_MS);
      // A job whose doc still says running must keep its lease fresh while its
      // terminal mirror is owed, or a poll reads it failed before the retry ends.
      expect(renewed).toContain(job.job_id);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a SUCCESSFUL terminal settle clears a create-armed retry: no eternal beat (global-review finding)', async () => {
    jest.useFakeTimers();
    try {
      const db = fakeDb();
      db._state.saveFails = true;
      const registry = createJobRegistry({ prefix: 'dd', db });
      const job = registry.create({ repo_id: 'r1' });
      await jest.advanceTimersByTimeAsync(0); // the create write fails: Infinity arms
      db._state.saveFails = false;
      job.status = 'done';
      await registry.settle(job, { immediate: true }); // the terminal write SUCCEEDS
      db._state.saveFails = true; // ...and the store goes down again
      const bound = Math.ceil(LEASE_FRESH_MS / LEASE_HEARTBEAT_MS);
      await jest.advanceTimersByTimeAsync((bound + 2) * LEASE_HEARTBEAT_MS);
      // The doc is terminal and the settle landed: nothing is owed, so the
      // heartbeat must disarm. A surviving Infinity entry would beat forever.
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a beat in flight during the settle cannot resurrect the retry (fix-review)', async () => {
    jest.useFakeTimers();
    try {
      const db = fakeDb();
      db._state.saveFails = true;
      const registry = createJobRegistry({ prefix: 'dd', db });
      const job = registry.create({ repo_id: 'r1' });
      await jest.advanceTimersByTimeAsync(0); // the create write fails: Infinity arms
      db._state.saveFails = false;
      // Park the NEXT save (the terminal write): it lands for real, then waits,
      // so the settle's continuation and a beat's retry overlap.
      const realCollection = db.collection.bind(db);
      let release;
      const gate = new Promise((r) => {
        release = r;
      });
      let parked = false;
      db.collection = (name) => {
        const real = realCollection(name);
        return {
          ...real,
          save: async (...a) => {
            const result = await real.save(...a);
            if (!parked) {
              parked = true;
              await gate;
            }
            return result;
          }
        };
      };
      job.status = 'done';
      const terminal = registry.settle(job, { immediate: true }); // its write parks
      // The beat reads Infinity while the settle is parked and queues its retry.
      await jest.advanceTimersByTimeAsync(LEASE_HEARTBEAT_MS);
      db._state.saveFails = true; // ...and that queued retry will fail
      release();
      await terminal;
      await jest.advanceTimersByTimeAsync(0); // the beat's retry runs and fails
      const real = realCollection('okf_async_jobs');
      // A new running job re-arms the heartbeat; the settled job must never be
      // written again (a stale beat resurrecting its retry would do exactly that).
      registry.create({ repo_id: 'r2' });
      const calls = real.save.mock.calls.length;
      await jest.advanceTimersByTimeAsync(3 * LEASE_HEARTBEAT_MS);
      const after = real.save.mock.calls.slice(calls).filter(([doc]) => doc._key === job.job_id);
      expect(after).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a rejecting db RESOLVER on the read is an outage too, not "job absent" (#2787)', async () => {
    let fails = false;
    const db = fakeDb();
    const replica = createJobRegistry({
      prefix: 'dd',
      db: async () => {
        if (fails) throw new Error('connect ECONNREFUSED');
        return db;
      }
    });
    expect(await replica.get('dd-unknown')).toBeNull(); // no outage, no entry: a genuine miss
    fails = true; // the resolver is what rejects during an Arango outage
    await expect(replica.get('dd-unknown')).rejects.toMatchObject({ code: 'JOB_STORE_UNAVAILABLE', status: 503 });
  });

  test('a pruned job leaves no orphan retry: the heartbeat disarms (FIX-REVIEW finding)', async () => {
    jest.useFakeTimers();
    try {
      const db = fakeDb();
      db._state.saveFails = true;
      const registry = createJobRegistry({ prefix: 'dd', cap: 1, db });
      const job = registry.create({ repo_id: 'r1' }); // its create write fails, arms the retry
      await jest.advanceTimersByTimeAsync(0);
      // The cap prunes the finished job out of the Map while its retry is armed.
      job.status = 'done';
      const second = registry.create({ repo_id: 'r2' });
      // ...and the second job reaches its terminal state, so nothing running
      // is left to keep the heartbeat armed.
      db._state.saveFails = false;
      second.status = 'done';
      await registry.settle(second, { immediate: true });
      await jest.advanceTimersByTimeAsync(3 * LEASE_FRESH_MS);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a db failure inside the heartbeat is contained: no unhandled rejection, the process survives', async () => {
    jest.useFakeTimers();
    const seen = [];
    const onUnhandled = (reason) => seen.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const db = fakeDb();
      let fails = false;
      const registry = createJobRegistry({
        prefix: 'bp',
        db: async () => {
          if (fails) throw new Error('connect ECONNREFUSED');
          return db;
        }
      });
      registry.create({ repo_id: 'r1' });
      await jest.advanceTimersByTimeAsync(0);
      fails = true; // the database goes away under the running job
      await jest.advanceTimersByTimeAsync(10000);
      // flush microtasks: an unhandled rejection is reported on the next turn
      await Promise.resolve();
      expect(seen).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      jest.useRealTimers();
    }
  });

  test('the heartbeat renewal is CONDITIONAL on the owner (ADR-017 D7): a doc held by another instance is not stamped', async () => {
    jest.useFakeTimers();
    try {
      const db = fakeDb();
      const replicaA = createJobRegistry({ prefix: 'bp', db });
      const job = replicaA.create({ repo_id: 'r1' });
      await jest.advanceTimersByTimeAsync(0); // the create mirror
      const own = db._stores.okf_async_jobs[job.job_id].owner.instance;
      // One beat: the owner's lease timestamp moves.
      const before = db._stores.okf_async_jobs[job.job_id].owner.at;
      await jest.advanceTimersByTimeAsync(10000);
      expect(db._stores.okf_async_jobs[job.job_id].owner.at).not.toBe(before);
      // The doc is now held by ANOTHER instance (a takeover): A's beat must
      // match nothing and leave the foreign lease intact.
      db._stores.okf_async_jobs[job.job_id].owner = { instance: 'other:9', at: '2020-01-01T00:00:00.000Z' };
      await jest.advanceTimersByTimeAsync(10000);
      expect(db._stores.okf_async_jobs[job.job_id].owner).toEqual({
        instance: 'other:9',
        at: '2020-01-01T00:00:00.000Z'
      });
      expect(own).not.toBe('other:9');
    } finally {
      jest.useRealTimers();
    }
  });
});

// #2832 — the doc-backed registry wrote one doc per job and nothing ever
// deleted them: terminal docs accumulated forever, and a dead replica's
// 'running' doc stayed behind to confuse the stale-lease reads. Every
// mirror write now stamps a numeric expiry (a unix-seconds `expires_at` the
// TTL index reads): a live job's beats keep moving it, a dead one's doc
// ages out.
describe('#2832 — job docs expire', () => {
  test('every mirror write stamps a numeric expires_at the TTL index reads', async () => {
    const db = fakeDb();
    const reg = createJobRegistry({ prefix: 'dd', db });
    const job = reg.create({ repo_id: 'r1' });
    await flushMirror();
    const store = db._stores.okf_async_jobs;
    const running = store[job.job_id];
    expect(typeof running.expires_at).toBe('number');
    expect(running.expires_at).toBeGreaterThan(Date.now() / 1000);

    job.status = 'done';
    await reg.settle(job, { immediate: true });
    const terminal = store[job.job_id];
    expect(terminal.status).toBe('done');
    expect(typeof terminal.expires_at).toBe('number');
    expect(terminal.expires_at).toBeGreaterThan(Date.now() / 1000);
  });

  test('the expired half is a schema fact on both sides of the migrate tier', () => {
    const path = require('path');
    const { INDEXES } = require('../src/host/db/collections');
    const ddl = require(path.join(__dirname, '../../gov-chat-backend/scripts/provision/ddl/okf-server'));
    const ttl = INDEXES.okf_async_jobs;
    expect(ttl).toEqual([{ type: 'ttl', fields: ['expires_at'], expireAfter: 0, sparse: true }]);
    // The transcription guard: the migrate tier carries the same definition.
    expect(ddl.INDEXES.okf_async_jobs).toEqual(ttl);
  });
});

describe('#2832 — the expiry edges (review 1)', () => {
  test('the poll snapshot carries no expires_at (internal bookkeeping)', async () => {
    const db = fakeDb();
    const replicaA = createJobRegistry({ prefix: 'dd', db });
    const replicaB = createJobRegistry({ prefix: 'dd', db });
    const job = replicaA.create({ repo_id: 'r1' });
    await flushMirror();
    const polled = await replicaB.get(job.job_id);
    expect(polled.status).toBe('running');
    expect(polled.expires_at).toBeUndefined();
  });

  test('the lease renewal re-stamps expires_at (a silent job does not expire mid-run)', async () => {
    // The heartbeat beat is what a running job has when its worker reports
    // no progress: the renewal payload must carry the stamp, or a job
    // silent for JOB_DOC_TTL_SECONDS expires under the TTL index while a
    // peer answers 404 for a LIVE job.
    jest.useFakeTimers();
    try {
      const db = fakeDb();
      const reg = createJobRegistry({ prefix: 'sg', db });
      const job = reg.create({ repo_id: 'r1' });
      await jest.advanceTimersByTimeAsync(5);
      const before = db._stores.okf_async_jobs[job.job_id].expires_at;
      expect(typeof before).toBe('number');
      await jest.advanceTimersByTimeAsync(LEASE_HEARTBEAT_MS + 5); // one beat
      const after = db._stores.okf_async_jobs[job.job_id].expires_at;
      // Strictly moved: the renewal's payload wrote a fresh stamp.
      expect(after).toBeGreaterThan(before);
    } finally {
      jest.useRealTimers();
    }
  });
});
