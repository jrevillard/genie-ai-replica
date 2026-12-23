// components/shared/lib/__tests__/db-connection-service.test.js
'use strict';

describe('db-connection-service periodic intervals — unhandled rejection guard', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('catches and logs when the interval callback promise rejects', async () => {
    const errSpy = jest.fn();

    jest.isolateModules(() => {
      jest.doMock('../tracing-background', () => ({
        withBackgroundSpan: () => Promise.reject(new Error('boom'))
      }));
      jest.doMock('../logger', () => ({
        logger: {
          error: errSpy,
          info: jest.fn(),
          warn: jest.fn(),
          debug: jest.fn()
        },
        reconfigureLogger: jest.fn()
      }));

      // Requiring the module triggers the singleton's constructor, which calls
      // _startConnectionCleanup() and schedules a setInterval at
      // HEALTH_CHECK_INTERVAL (10 minutes by default). No extra setup needed
      // — the cleanup interval is already armed and one tick is enough to
      // exercise the rejection path.
      require('../db-connection-service');
    });

    // Advance fake timers past one interval tick to fire the cleanup callback.
    jest.advanceTimersByTime(600001);
    // Flush microtasks so the .catch() handler (post-fix) runs.
    await Promise.resolve();
    await Promise.resolve();

    expect(errSpy).toHaveBeenCalledWith(
      expect.stringMatching(/cleanup/i),
      expect.objectContaining({ error: expect.any(String) })
    );
  });
});

describe('connection cleanup timer', () => {
  it('does not keep the Node event loop alive', () => {
    // Background housekeeping must never be what holds the process open.
    // The SIGTERM handler that calls process.exit lives in tracing.js
    // behind ENABLE_OBSERVABILITY !== '1', and the DEFAULT is off — so
    // without unref() this interval was the only thing keeping the loop
    // alive, and every container was SIGKILLed at stop_grace_period
    // instead of exiting, losing the shutdown logs that would explain
    // why.
    //
    // Asserted through the setInterval handle rather than a stored
    // reference: the singleton is Object.freeze'd, so holding the handle
    // on the instance would need a mutable wrapper that exists only for
    // the test.
    const realSetInterval = global.setInterval;
    const created = [];
    global.setInterval = (fn, ms) => {
      const handle = realSetInterval(fn, ms);
      created.push(handle);
      return handle;
    };
    try {
      jest.isolateModules(() => {
        require('../db-connection-service');
      });
    } finally {
      global.setInterval = realSetInterval;
    }

    const cleanupTimer = created[created.length - 1];
    expect(cleanupTimer).toBeTruthy();
    expect(cleanupTimer.hasRef()).toBe(false);
    clearInterval(cleanupTimer);
  });
});

describe('!1072 — a document miss is an expected outcome, not an error', () => {
  // Measured shapes (arangojs 10.1.2 + ArangoDB, verified against the live
  // driver rather than assumed):
  //   collection.document('MISSING') -> errorNum 1202, code 404
  //   collection('nope').document()   -> errorNum 1203, code 404
  // Both carry code 404; only errorNum separates them.
  const docMiss = Object.assign(new Error('document not found'), {
    errorNum: 1202,
    code: 404,
    name: 'ArangoError'
  });
  const collectionMiss = Object.assign(new Error('collection or view not found: nope'), {
    errorNum: 1203,
    code: 404,
    name: 'ArangoError'
  });
  // firstExample throws ArangoError 'no match' with errorNum 1204. That method
  // was REMOVED in arangojs 10, so this shape cannot be reproduced from the
  // local driver — it is pinned by okf-server/__tests__/concept-meta-service.test.js
  // instead, and is asserted here so both layers agree.
  const noMatch = Object.assign(new Error('no match'), { errorNum: 1204, name: 'ArangoError' });
  // ...and the same message with NO errorNum, which some driver paths produce.
  const bareNoMatch = new Error('no match');

  // Loaded ONCE. Each isolateModules() re-require rewrites the same
  // transform-cache entry, and on Windows those renames collide (EBUSY) — with
  // one require per test this file was flaky for reasons that have nothing to
  // do with what it asserts. One instance is also all these tests need:
  // _executeWithRetry is stateless apart from the connection map.
  let svc = null;
  let errorSpy = null;
  let warnSpy = null;

  beforeAll(() => {
    errorSpy = jest.fn();
    warnSpy = jest.fn();
    jest.isolateModules(() => {
      jest.doMock('../logger', () => ({
        logger: { error: errorSpy, warn: warnSpy, debug: jest.fn(), info: jest.fn() },
        reconfigureLogger: jest.fn()
      }));
      svc = require('../db-connection-service');
    });
    // The singleton is frozen, but the Map it holds is not — this is what a
    // registered connection looks like to _executeWithRetry.
    svc._connections.set('default', { db: {}, lastActivity: 0 });
  });

  beforeEach(() => {
    errorSpy.mockClear();
    warnSpy.mockClear();
  });

  const thrower = (err) => async () => {
    throw err;
  };

  it('1202 document miss emits NO error and NO warn', async () => {
    // The re-throw is asserted separately below; here we only care that the
    // LOG SEVERITY dropped, so swallow the expected rejection.
    await svc._executeWithRetry('default', thrower(docMiss), 'collection.document').catch(() => {});
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('1202 document miss is STILL RE-THROWN — callers depend on it', async () => {
    // The critical half. 18 call sites do
    //   if (!isArangoNotFound(err)) throw err
    //   if (isArangoNotFound(err)) return null
    // to tell "absent" from "failed". Swallowing the throw here would turn
    // every one of those into a silent "no row" — an outage rendered as an
    // empty result. The issue as filed proposed NOT re-throwing; that would
    // have been a regression, and this test is what pins the difference.
    await expect(svc._executeWithRetry('default', thrower(docMiss), 'collection.document')).rejects.toBe(docMiss);
  });

  it("firstExample's 'no match' emits NO error and is still re-thrown", async () => {
    await expect(svc._executeWithRetry('default', thrower(noMatch), 'collection.firstExample')).rejects.toBe(noMatch);
    expect(errorSpy).not.toHaveBeenCalled();
    // The same message without an errorNum is treated the same way.
    await expect(svc._executeWithRetry('default', thrower(bareNoMatch), 'collection.firstExample')).rejects.toBe(
      bareNoMatch
    );
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("the ArangoDB 3.12 firstExample miss (errorNum 404 + 'no match') emits NO error and is still re-thrown", async () => {
    // LIVE-REPRODUCED on the local build (Quran Core import, 2026-11-02): the
    // 3.12 server answers a simple-API miss with errorNum 404 / 'no match' —
    // the 3.11 server answered 1204. Expected-absence must cover the shape or
    // every miss logs at warn/error and buries real faults again.
    const serverMiss = Object.assign(new Error('no match'), {
      errorNum: 404,
      code: 404,
      name: 'ArangoError'
    });
    await expect(svc._executeWithRetry('default', thrower(serverMiss), 'collection.firstExample')).rejects.toBe(
      serverMiss
    );
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('a bare errorNum 404 WITHOUT the no-match message stays a real fault — warn + error severity kept', async () => {
    // The masking guard: 404 alone is what route/collection faults echo; only
    // the server's own 'no match' errorMessage upgrades it to expected absence.
    const routeFault = Object.assign(new Error('unknown path'), {
      errorNum: 404,
      code: 404,
      name: 'ArangoError'
    });
    await expect(svc._executeWithRetry('default', thrower(routeFault), 'collection.firstExample')).rejects.toBe(
      routeFault
    );
    expect(warnSpy).toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
  });

  it('1203 collection-not-found STILL logs at error — it is a real fault', async () => {
    // The one that looks like the others (both carry code 404) and is not. A
    // missing collection is a configuration/infrastructure fault and must stay
    // visible; classifying it as "absent" is what masks outages.
    await expect(svc._executeWithRetry('default', thrower(collectionMiss), 'collection.document')).rejects.toBe(
      collectionMiss
    );
    expect(errorSpy).toHaveBeenCalled();
    expect(String(errorSpy.mock.calls[0][0])).toMatch(/Non-connection error/);
  });

  it('a genuine fault still logs at error', async () => {
    const boom = Object.assign(new Error('lock timeout'), { errorNum: 1200 });
    await expect(svc._executeWithRetry('default', thrower(boom), 'collection.save')).rejects.toBe(boom);
    expect(errorSpy).toHaveBeenCalled();
  });

  it('isExpectedAbsence separates absent from fault, and ignores loose message matches', () => {
    // DW-433/#1163: the canonical predicate is shared/lib/arango-absence.js —
    // asserted directly (the dbService seam export is gone), so this matrix
    // and the consumer classifiers that delegate to the canonical cannot
    // silently part ways.
    const isExpectedAbsence = require('../arango-absence').isExpectedAbsence;
    expect(isExpectedAbsence(docMiss)).toBe(true); // 1202
    expect(isExpectedAbsence(noMatch)).toBe(true); // 1204
    expect(isExpectedAbsence(Object.assign(new Error('no match'), { errorNum: 404, code: 404 }))).toBe(true); // the 3.12 simple-API miss
    expect(
      isExpectedAbsence(Object.assign(new Error('collection or view not found'), { errorNum: 404, code: 404 }))
    ).toBe(false); // 404 WITHOUT the message stays a fault
    expect(isExpectedAbsence(bareNoMatch)).toBe(true); // no errorNum, exact message
    expect(isExpectedAbsence(collectionMiss)).toBe(false); // 1203 — a real fault
    // The deliberate divergence from okf-server's isArangoNotFound: with no
    // errorNum, a bare 404 status is NOT absence here — only the exact
    // 'no match' message qualifies.
    expect(isExpectedAbsence(Object.assign(new Error('nope'), { code: 404 }))).toBe(false);
    expect(isExpectedAbsence(Object.assign(new Error('nope'), { statusCode: 404 }))).toBe(false);
    // A loose /not found/i would swallow these — the reason the predicate is narrow.
    expect(isExpectedAbsence(new Error('route not found'))).toBe(false);
    expect(isExpectedAbsence(new Error('gateway returned not found'))).toBe(false);
    expect(isExpectedAbsence(null)).toBe(false);
  });

  it('hasNotFoundStatus matches exactly the bare HTTP-404 shapes the composites share', () => {
    // The one literal both no-errorNum composites consume (okf-server
    // isArangoNotFound, doc-repo isDocumentNotFound) — pinned at the owner so
    // a driver-shape change here cannot silently flip a consumer.
    const { hasNotFoundStatus } = require('../arango-absence');
    expect(hasNotFoundStatus(Object.assign(new Error('x'), { code: 404 }))).toBe(true);
    expect(hasNotFoundStatus(Object.assign(new Error('x'), { statusCode: 404 }))).toBe(true);
    expect(hasNotFoundStatus(Object.assign(new Error('x'), { code: 500 }))).toBe(false);
    expect(hasNotFoundStatus(Object.assign(new Error('x'), { statusCode: 500 }))).toBe(false);
    expect(hasNotFoundStatus(new Error('plain'))).toBe(false);
    expect(hasNotFoundStatus(null)).toBe(false);
  });
});

describe('#3139 — the ensure step is scoped-user-safe (target probe, capability-gated create)', () => {
  // The service reads env at construction and arms housekeeping timers —
  // the same isolateModules + fake-timers harness the rest of this file uses.
  const CONFIG = {
    url: 'http://arango-test:8529',
    auth: { username: 'svc-user', password: 'pw' },
    databaseName: 'genie-ai'
  };

  class MockDatabase {
    constructor(config = {}) {
      this.dbName = config.databaseName || '_system';
      MockDatabase.instances.push(this);
      this.calls = { login: 0, exists: 0, listDatabases: 0, createDatabase: 0, close: 0, query: 0 };
    }
    async login() {
      this.calls.login++;
    }
    async exists() {
      this.calls.exists++;
      if (MockDatabase.behavior.existsThrows) throw MockDatabase.behavior.existsThrows;
      return MockDatabase.behavior.existsByDbName ? !!MockDatabase.behavior.existsByDbName[this.dbName] : true;
    }
    async listDatabases() {
      this.calls.listDatabases++;
      if (MockDatabase.behavior.listDatabasesThrows) {
        throw Object.assign(new Error('No read access to database.'), { errorNum: 1230, code: 403 });
      }
      return MockDatabase.behavior.databaseList || ['_system'];
    }
    async createDatabase(name) {
      this.calls.createDatabase++;
      MockDatabase.behavior.created.push(name);
    }
    close() {
      this.calls.close++;
    }
    async query() {
      this.calls.query++;
      return { next: async () => 1 };
    }
    async listCollections() {
      return [];
    }
  }

  let svc = null;
  const created = [];
  const realSetInterval = global.setInterval;

  beforeAll(() => {
    jest.useFakeTimers();
    global.setInterval = (fn, ms) => {
      const handle = realSetInterval(fn, ms);
      created.push(handle);
      return handle;
    };
  });

  afterAll(() => {
    global.setInterval = realSetInterval;
    jest.useRealTimers();
    for (const h of created) clearInterval(h);
  });

  beforeEach(() => {
    MockDatabase.instances = [];
    MockDatabase.behavior = {
      existsByDbName: null,
      existsThrows: null,
      listDatabasesThrows: false,
      databaseList: null,
      created: []
    };
    jest.isolateModules(() => {
      jest.doMock('arangojs', () => ({ Database: MockDatabase }));
      jest.doMock('async-retry', () => async (fn) => fn());
      jest.doMock('../logger', () => ({
        logger: { error: jest.fn(), warn: jest.fn(), debug: jest.fn(), info: jest.fn() },
        reconfigureLogger: jest.fn()
      }));
      jest.doMock('../tracing-background', () => ({ withBackgroundSpan: () => Promise.resolve() }));
      svc = require('../db-connection-service');
    });
  });

  afterEach(() => {
    svc._healthCheckIntervals.forEach((h) => clearInterval(h));
    svc._healthCheckIntervals.clear();
    svc._connections.clear();
    svc._connectionConfigs.clear();
  });

  it('(1) scoped user + existing database: the probe answers, listDatabases is NEVER called', async () => {
    MockDatabase.behavior.existsByDbName = { 'genie-ai': true };
    MockDatabase.behavior.listDatabasesThrows = true; // would throw if touched
    const db = await svc._createNewConnection('default', CONFIG);
    expect(db).toBeTruthy();
    const systemDb = MockDatabase.instances.find((d) => d.dbName === '_system');
    expect(systemDb).toBeUndefined(); // no _system handle at all when the probe answers
    const target = MockDatabase.instances.filter((d) => d.dbName === 'genie-ai').pop(); // the probe handle is the LAST created
    expect(target.calls.exists).toBeGreaterThanOrEqual(1);
  });

  it('(2) scoped user + missing database: FATAL and actionable — provision, not a masked access failure', async () => {
    MockDatabase.behavior.existsByDbName = { 'genie-ai': false };
    MockDatabase.behavior.listDatabasesThrows = true;
    const rejection = await svc._createNewConnection('default', CONFIG).then(
      () => null,
      (e) => e
    );
    expect(rejection.message).toMatch(/does not exist[\s\S]*provision/i); // the remedy, not a masked 403
    expect(rejection.code).toBe('ENSURE_DB_UNPROVISIONED');
    expect(rejection.cause).toBeTruthy(); // the original capability error chains
    expect(MockDatabase.behavior.created).toEqual([]); // no create attempted without the capability
  });

  it('(3) elevated user + missing database: first-deployment auto-create is preserved', async () => {
    MockDatabase.behavior.existsByDbName = { 'genie-ai': false };
    MockDatabase.behavior.listDatabasesThrows = false; // root passes the capability probe
    const db = await svc._createNewConnection('default', CONFIG);
    expect(db).toBeTruthy();
    expect(MockDatabase.behavior.created).toEqual(['genie-ai']);
  });
  it('(2b) probe throws 403 with the database PRESENT: the wrong-DB/missing-grant arm fires', async () => {
    // Real arangojs 10.1.2 exists() returns false ONLY for errorNum 1228 and
    // re-throws everything else — a 403/1230 on the probe means the target
    // database exists but the user has no grant on it (ARANGO_DB pointed at
    // another service's database, or the provisioner skipped the grant).
    MockDatabase.behavior.existsThrows = Object.assign(new Error('not authorized'), {
      errorNum: 1230,
      code: 403,
      name: 'ArangoError'
    });
    const rejection = await svc._createNewConnection('default', CONFIG).then(
      () => null,
      (e) => e
    );
    expect(rejection.code).toBe('ENSURE_DB_ACCESS_REFUSED');
    expect(rejection.message).toMatch(/grant/i);
    expect(MockDatabase.behavior.created).toEqual([]);
  });

  it('(2c) probe throws a non-403 server fault: re-thrown UNWRAPPED — fail-closed, no masked guessing', async () => {
    const serverFault = Object.assign(new Error('i/o interrupted'), { errorNum: 34, code: 500 });
    MockDatabase.behavior.existsThrows = serverFault;
    await expect(svc._createNewConnection('default', CONFIG)).rejects.toBe(serverFault);
  });
});
