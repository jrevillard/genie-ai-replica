// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The READ-PATH self-heal (#2554).
//
// A pod that dies mid-run leaves its conversion record non-terminal: the
// Studio's Building card keeps spinning on a conversion that no worker
// owns. The sweep closes such a strand — but on its own tick, and only
// while this process holds no conversion at all, so the card can sit on a
// strand for a whole freshness window (and on a busy pod for as long as
// that conversion runs).
//
// The read path closes it on the read that finds it, under its own rule:
// the record is not terminal, this pod does not hold the repository, the
// record's lease names a holder that STOPPED RENEWING it (the lease is
// present and older than the freshness window), and the lease's LAST
// RENEWAL is not older than the record's own run start. A fresh lease —
// this pod's or a peer's — belongs to a live holder, and so does an
// ABSENT one (a replica's run can be unleased while it runs — #2605): the
// record is left alone in both cases, and the sweep closes the absent
// ones, as it did before.
//
// The heal is SELF-SUFFICIENT: it does not read the documents the caller's
// read returned. The route that carries the dashboard's poll answers 304
// BEFORE the body is produced (the catalogue's marker is the validator),
// and a stranded record changes nothing — so the marker stays fresh, the
// poll answers 304, and a heal that rode the body would never run on the
// poll that matters.
//
// The heal is BOUNDED: the close is a write over the whole collection, so
// a pass that SUCCEEDS runs at most once per freshness window per process
// (a pass that FAILS releases the window, so an unhealthy database is
// retried on the next read rather than waited out).
//
// THE MOCK IS A CONTRACT: it models the EFFECT of the statements it
// recognises, and it REFUSES a statement it does not recognise. The
// LEASE clauses it expects are derived from the VOCABULARY (the
// generation the production uses), never hand-written — so a statement
// that drifts away from `leaseStalePredicate` fails the suite instead of
// passing it. The candidate clauses are pinned by hand: they are the
// records the close may touch, and they are stated in the mock's own
// words.

jest.mock('../shared-lib/db-connection-service', () => {
  const mockDb = require('./mocks/arango-mock').createMockDb();
  return {
    getConnection: jest.fn(() => Promise.resolve(mockDb)),
    getDb: jest.fn(() => Promise.resolve(mockDb)),
    __mockDb: mockDb
  };
});
jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }
}));
jest.mock('../shared-lib/tracing', () => ({
  withSpan: jest.fn((_n, fn) => fn({ setAttribute: jest.fn() }))
}));

const REPOS = 'okf_repositories';

const { requireLeasePredicate, statementUpdate } = require('./mocks/lease-predicate');
const runLease = require('../src/host/http/lib/run-lease');

/** The CANDIDATE clauses the close states: the records it may touch — a
 * conversion record that is NOT finished — and the repositories this
 * process holds, which it never reaps. */
const CANDIDATE_CLAUSES = [
  'r.conversion != null',
  'r.conversion.status != null',
  'r.conversion.status NOT IN @terminal',
  'r._key NOT IN @held'
];

/** The LEASE clause, WHOLE: the vocabulary's own predicate — the lease
 * names a holder and an instant, that instant is older than the cutoff,
 * and the lease's LAST RENEWAL is not older than the record's own run
 * start. An ABSENT lease is not stale — it says nothing about a
 * holder's fate (#2605) — so the close statement must not state the
 * sweep's broader reap rule. */
const LEASE_CLAUSES = `${runLease.leaseStalePredicate('r', 'conversion_liveness')} && r.conversion_liveness.at >= r.conversion.started_at`;

/** The UPDATE the close performs — the sweep's own shape: ONE payload,
 * the failure vocabulary merged into the record. */
const UPDATE_CLAUSE = 'UPDATE r WITH { conversion: MERGE(r.conversion, @failure) }';

/**
 * Record a refusal: the mock does not model a statement it does not
 * recognise, and the production swallows the error the refusal would
 * raise — so the refusal is recorded here and the suite asserts the list
 * is empty (a failing test then names the drift).
 *
 * @param {object} mockDb the shared Arango mock
 * @param {string} message what the mock refuses to model
 */
function refuse(mockDb, message) {
  if (!mockDb.__leaseRefusals) mockDb.__leaseRefusals = [];
  mockDb.__leaseRefusals.push(message);
}

/**
 * The top-level FILTER clauses a statement states, in order, and the
 * conjuncts of each.
 *
 * The CLAUSE check is this suite's OWN — the close's clauses are pinned
 * here, on the production's own vocabulary. The shared mock's helpers
 * still carry the lease-predicate and UPDATE comparisons (their contract
 * the sibling seat is rewriting): the lease comparison reads from the
 * field's FIRST mention to the UPDATE, so it is what catches a clause
 * inserted BEFORE the lease filter — a clause this split alone would
 * drop.
 *
 * @param {string} text the AQL statement
 * @returns {string[][]} the conjuncts of each filter clause
 */
function filterConjuncts(text) {
  const flat = String(text).replace(/\s+/g, ' ');
  const from = flat.indexOf('FILTER ');
  if (from < 0) return [];
  const body = flat.slice(from);
  const end = body.indexOf(' UPDATE ');
  const filters = (end >= 0 ? body.slice(0, end) : body)
    .split(' FILTER ')
    .map((clause) => clause.replace(/^FILTER /, '').trim())
    .filter((clause) => clause.length);
  return filters.map((clause) =>
    clause
      .split('&&')
      .map((conjunct) => conjunct.trim())
      .filter((conjunct) => conjunct.length)
  );
}

/**
 * Refuse a close that no longer writes the collection it models — the
 * repositories. A statement that names another collection either fails in
 * production (an unknown collection) or, worse, closes records in
 * another one; either way the failure is swallowed as non-fatal and the
 * heal is then dead on every read: the strands wait for the sweep and
 * nothing says why.
 *
 * The OPERANDS are pinned, not only the set of names: the collection the
 * close LOOPS OVER and the collection it WRITES must BE the modelled
 * one — a bind, a digit or a subquery in either position is not the
 * collection, and a close that names the right collection somewhere else
 * is not a close over it — and the variable the UPDATE targets must be
 * the LOOP variable.
 *
 * @param {string} text the AQL statement
 * @param {string} collection the collection the close must scan and write
 * @param {string} what what the statement is (the error names it)
 */
function requireCollection(text, collection, what) {
  const parsed = parseStatement(text);
  const problems = [];
  if (parsed.scanOperand !== collection) problems.push(`scans ${describeOperand(parsed.scanOperand)}`);
  if (parsed.writeOperand !== collection) problems.push(`writes ${describeOperand(parsed.writeOperand)}`);
  if (parsed.scanVar && parsed.updateVar && parsed.scanVar !== parsed.updateVar) {
    problems.push(`updates ${parsed.updateVar} but loops over ${parsed.scanVar}`);
  }
  const others = [...new Set(parsed.collections)].filter((name) => name !== collection);
  if (others.length) problems.push(`names ${others.join(', ')}`);
  // The close is a FLAT statement: a nested FOR or UPDATE is a second
  // statement riding along, and the contract models one close.
  if (parsed.nested) problems.push('states a nested FOR or UPDATE');
  if (problems.length) {
    throw new Error(
      `mock: the ${what} no longer writes the collection it models\n` +
        `  modelled: ${collection}\n` +
        `  stated:   ${problems.join('; ')}`
    );
  }
}

/**
 * How an operand reads in an error message.
 *
 * @param {string|null} operand the operand's text
 * @returns {string} the operand, or what it is when it has no name
 */
function describeOperand(operand) {
  if (operand === null || operand === undefined) return 'no collection';
  return operand;
}

/**
 * Parse a statement for the contract: the variable it loops over, the
 * operand of that loop, the operand of the top-level UPDATE's IN, the
 * variable the UPDATE targets, and every collection the statement names.
 *
 * ONE pass, and it consumes what it walks over: a quoted literal (with
 * its escapes), a comment and a parenthesised subquery are read as
 * text, so a name inside a literal or a comment is never read as a
 * collection, and a subquery's own names are read as the statement's.
 *
 * @param {string} text the AQL statement
 * @returns {{scanVar: string|null, scanOperand: string|null, writeOperand: string|null, updateVar: string|null, collections: string[]}} the parsed contract
 */
function parseStatement(text) {
  const src = String(text);
  const out = { scanVar: null, scanOperand: null, writeOperand: null, updateVar: null, collections: [], nested: false };
  let i = 0;
  let depth = 0;
  let pendingFor = false; // a FOR was read: its IN carries the scan operand
  let inUpdate = false; // an UPDATE was read: its IN carries the write operand
  const isWordChar = (ch) => ch !== undefined && /[A-Za-z0-9_]/.test(ch);

  while (i < src.length) {
    const ch = src[i];
    if (ch === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i += 1;
      while (i < src.length) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '(') {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === ')') {
      depth -= 1;
      i += 1;
      continue;
    }
    if (!/[A-Za-z_]/.test(ch)) {
      i += 1;
      continue;
    }
    let word = '';
    while (i < src.length && isWordChar(src[i])) {
      word += src[i];
      i += 1;
    }
    if (word === 'FOR') {
      while (i < src.length && /\s/.test(src[i])) i += 1;
      let variable = '';
      while (i < src.length && isWordChar(src[i])) {
        variable += src[i];
        i += 1;
      }
      // The scan role belongs to the TOP-LEVEL loop: a nested FOR's IN
      // names a collection of the subquery's own, and it must not claim
      // the close's scan.
      pendingFor = depth === 0;
      if (depth === 0 && !out.scanVar) out.scanVar = variable;
      else out.nested = true;
      continue;
    }
    if (word === 'UPDATE') {
      while (i < src.length && /\s/.test(src[i])) i += 1;
      let variable = '';
      while (i < src.length && isWordChar(src[i])) {
        variable += src[i];
        i += 1;
      }
      // The write role, like the scan role, belongs to the top level.
      if (depth === 0) {
        out.updateVar = variable;
        inUpdate = true;
      } else {
        out.nested = true;
      }
      continue;
    }
    if (word !== 'IN' && word !== 'INTO' && word !== 'FROM') continue;
    while (i < src.length && /\s/.test(src[i])) i += 1;
    let operand = null;
    if (src[i] === '(') {
      operand = '(a subquery)';
    } else if (src[i] === '@') {
      // A bind: `@@name` is a COLLECTION bind, `@name` a value bind. Both
      // are read whole, so the message names what it found.
      let bind = '@';
      i += 1;
      if (src[i] === '@') {
        bind += '@';
        i += 1;
      }
      while (i < src.length && isWordChar(src[i])) {
        bind += src[i];
        i += 1;
      }
      operand = bind;
    } else if (/[A-Za-z_]/.test(src[i] || '')) {
      let name = '';
      while (i < src.length && isWordChar(src[i])) {
        name += src[i];
        i += 1;
      }
      operand = name;
      // A NAME after IN/INTO/FROM is a collection: a value test names its
      // values with a bind (`IN @held`) or a literal array, never with an
      // identifier.
      out.collections.push(name);
    } else if (/[0-9]/.test(src[i] || '')) {
      // A digit is an operand (AQL's parallel-thread form), never a
      // collection name.
      let digits = '';
      while (i < src.length && /[0-9]/.test(src[i])) {
        digits += src[i];
        i += 1;
      }
      operand = digits;
    }
    if (pendingFor) {
      out.scanOperand = operand;
      pendingFor = false;
    } else if (inUpdate && word === 'IN' && depth === 0) {
      out.writeOperand = operand;
    }
  }
  return out;
}

/**
 * Refuse a close that no longer states the records it may touch: the
 * candidate clauses (a record that is NOT finished) and the repositories
 * this process holds (which it never reaps). A clause that is dropped,
 * negated or reconnected changes which records the close touches, and a
 * clause that is ADDED closes records it must not.
 *
 * @param {string} text the AQL statement
 * @param {string[]} expected the conjuncts the close must state
 * @param {string} what what the statement is (the error names it)
 */
function requireCandidateClauses(text, expected, what) {
  const stated = filterConjuncts(text)
    .flat()
    .filter((conjunct) => !conjunct.includes('conversion_liveness'));
  const wanted = [...expected].sort();
  const actual = [...stated].sort();
  if (actual.join(' && ') !== wanted.join(' && ')) {
    throw new Error(
      `mock: the ${what} no longer states the candidate clauses it models\n` +
        `  modelled: ${wanted.join(' && ')}\n` +
        `  stated:   ${actual.join(' && ')}`
    );
  }
}

/**
 * Program the mock's query dispatch — the statements are DISPATCHED ON and
 * their effects applied: the mock answers the question the statement asks.
 *
 * @param {object} mockDb the shared Arango mock
 */
function programQuery(mockDb) {
  mockDb.query.mockImplementation(async (aql, bind) => {
    const text = String(aql || '');
    const repos = (mockDb._stores && mockDb._stores[REPOS]) || {};

    // The HEAL: the strand close, over the repositories it may touch. It
    // is dispatched on its own MARKERS — the filter that keeps a live run
    // here from being reaped, and the run guard the sweep does not state.
    // (The two statements share their UPDATE clause byte for byte: the
    // sweep's lease rule is the difference, and a sweep statement that
    // reached this branch would be REFUSED, not modelled. Dispatching on a
    // marker a DRIFTED heal would lose would let the drift fall through to
    // the silent fallback, so both are recognised here and the contract
    // below refuses what they no longer state.)
    if (/NOT IN @held|r\.conversion_liveness\.at >= r\.conversion\.started_at/.test(text)) {
      try {
        requireCollection(text, REPOS, 'read-path close');
        requireCandidateClauses(text, CANDIDATE_CLAUSES, 'read-path close');
        requireLeasePredicate(text, 'conversion_liveness', LEASE_CLAUSES, 'read-path close');
        const update = statementUpdate(text).trim();
        if (!update.startsWith(UPDATE_CLAUSE)) {
          throw new Error(
            `mock: the read-path close no longer writes the payload it models\n` +
              `  modelled: ${UPDATE_CLAUSE}\n` +
              `  stated:   ${update}`
          );
        }
      } catch (err) {
        refuse(mockDb, err.message);
        return { all: async () => [] };
      }
      for (const repo of Object.values(repos)) {
        const conv = repo.conversion;
        if (!conv || !conv.status) continue;
        if ((bind.terminal || []).includes(conv.status)) continue;
        const lease = repo.conversion_liveness;
        // The STALE predicate, in the statement's shape (`!= null`, not a
        // falsy test): the lease names a holder and an instant, and that
        // instant is aged.
        if (!lease || lease.instance == null || lease.at == null) continue;
        if (!(lease.at <= bind.staleBefore)) continue;
        // The lease's last renewal is not older than the record's own
        // run start.
        if (!(lease.at >= conv.started_at)) continue;
        // This pod does not convert it.
        if ((bind.held || []).includes(repo._key)) continue;
        repo.conversion = { ...conv, ...bind.failure };
      }
      return { all: async () => [] };
    }

    // The RENEWAL first: its statement carries the same payload shape as
    // the stamp's (`conversion_liveness: { … }`), so a dispatch that looks
    // for the stamp's shape first would swallow it and never renew a
    // lease.
    if (/_key IN @repos/.test(text)) {
      for (const repoId of bind.repos || []) {
        const repo = repos[repoId];
        if (!repo) continue;
        // The take-over predicate: a FRESH FOREIGN lease is NOT renewed —
        // it belongs to a live peer (the sweep's model, verbatim).
        const lease = repo.conversion_liveness;
        const freshForeign =
          lease && lease.at && lease.instance && lease.instance !== bind.instance && !(lease.at <= bind.staleBefore);
        if (!freshForeign) repo.conversion_liveness = { instance: bind.instance, at: bind.at };
      }
      return { all: async () => [] };
    }

    // The lease statements (the slot's stamp, its release) — modelled, so a
    // test that reserves a conversion sees a lease.
    if (/conversion_liveness: null/.test(text)) {
      const repo = repos[bind.repo_id];
      if (repo && repo.conversion_liveness && repo.conversion_liveness.instance === bind.instance) {
        repo.conversion_liveness = null;
      }
      return { all: async () => [] };
    }
    if (/conversion_liveness: \{/.test(text)) {
      const repo = repos[bind.repo_id];
      if (repo) repo.conversion_liveness = { instance: bind.instance, at: bind.at };
      return { all: async () => [] };
    }

    return { all: async () => [] };
  });
}

/** Build an isolated module world around the server. */
async function withServer() {
  jest.resetModules();
  const dbService = require('../shared-lib/db-connection-service');
  const mockDb = dbService.__mockDb;
  mockDb._reset();
  programQuery(mockDb);
  dbService.getConnection.mockResolvedValue(mockDb);
  dbService.getDb.mockResolvedValue(mockDb);
  const fresh = require('../src/host/composition').crawlConversionService;
  return { fresh, mockDb };
}

/**
 * Seed a repository document with a conversion record and a lease.
 *
 * @param {object} mockDb the shared Arango mock
 * @param {string} repoId
 * @param {object} conversion the conversion record
 * @param {object|null} [lease] the conversion lease (null = no lease)
 */
function seedRepo(mockDb, repoId, conversion, lease = null) {
  const repos = mockDb._stores[REPOS] || (mockDb._stores[REPOS] = {});
  repos[repoId] = { _key: repoId, repo_id: repoId, conversion, conversion_liveness: lease };
  return repos[repoId];
}

/** The run's token — the instant the run started (an ISO stamp, like
 * every run writes). The lease's instant is compared with it, so the two
 * must share the shape. */
function runStartedAt(olderByMs = 20 * 60 * 1000) {
  return new Date(Date.now() - olderByMs).toISOString();
}

/** A lease whose holder stopped renewing it. */
function staleLease(at) {
  return { instance: 'dead-replica-host', at: at || new Date(Date.now() - 10 * 60 * 1000).toISOString() };
}

/** A lease a live holder still renews. */
function freshLease() {
  return { instance: 'other-replica-host', at: new Date().toISOString() };
}

describe('the read-path self-heal (#2554)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.resetModules();
  });

  afterEach(() => {
    // The mock models the EFFECT of the statements it recognises and
    // REFUSES the ones it does not: a refusal is a drift between the
    // production statement and the contract this suite pins.
    const mockDb = require('../shared-lib/db-connection-service').__mockDb;
    expect(mockDb.__leaseRefusals || []).toEqual([]);
  });

  it('closes a conversion record whose holder stopped renewing its lease', async () => {
    const { fresh, mockDb } = await withServer();
    seedRepo(mockDb, 'r1', { status: 'queued', started_at: runStartedAt() }, staleLease());

    await fresh.healStrandedConversions();

    expect(mockDb._stores[REPOS].r1.conversion.status).toBe('failed');
    expect(mockDb._stores[REPOS].r1.conversion.stage).toBe('failed');
    expect(mockDb._stores[REPOS].r1.conversion.code).toBe('CONVERSION_FAILED');
    expect(mockDb._stores[REPOS].r1.conversion.summary).toBeNull();
    expect(mockDb._stores[REPOS].r1.conversion.error).toMatch(/interrupted/);
  });

  it('leaves a conversion a LIVE holder owns alone (a fresh lease, whoever holds it)', async () => {
    const { fresh, mockDb } = await withServer();
    seedRepo(mockDb, 'r1', { status: 'queued', started_at: runStartedAt() }, freshLease());

    await fresh.healStrandedConversions();

    expect(mockDb._stores[REPOS].r1.conversion.status).toBe('queued');
  });

  it('leaves a record whose lease is MISSING alone (a peer replica runs it unleased, #2605)', async () => {
    // The reservation does not travel across replicas: replica B's run on a
    // repository replica A holds is refused its stamp and runs UNLEASED. When
    // A's run ends, its release clears the lease — so the record is
    // non-terminal with NO lease while B is still converting it. A missing
    // lease does not say the holder died: the read path must not close that
    // record (the sweep reaps those, as it did before).
    const { fresh, mockDb } = await withServer();
    seedRepo(mockDb, 'r1', { status: 'adding', started_at: runStartedAt() }, null);

    await fresh.healStrandedConversions();

    expect(mockDb._stores[REPOS].r1.conversion.status).toBe('adding');
  });

  it('leaves a record whose lease was frozen BEFORE its run started alone', async () => {
    // The slot's lease was stamped for an EARLIER period of the slot (its
    // renewal was lost, or its release is queued behind a stuck write) and
    // a new run took the record. The lease is stale, but the run that owns
    // the record did not have it — closing the record would kill a run the
    // lease says nothing about.
    const { fresh, mockDb } = await withServer();
    seedRepo(mockDb, 'r1', { status: 'queued', started_at: runStartedAt(0) }, staleLease('2026-01-01T00:00:00.000Z'));

    await fresh.healStrandedConversions();

    expect(mockDb._stores[REPOS].r1.conversion.status).toBe('queued');
  });

  it("leaves a conversion THIS PROCESS holds alone (the sweep's gate, per record)", async () => {
    // The sweep never reaps while this process converts; the read path
    // applies the same rule to the repository it is asked about.
    const { fresh, mockDb } = await withServer();
    seedRepo(mockDb, 'r1', { status: 'running', started_at: runStartedAt() }, staleLease());
    fresh.reserveConversion('r1');

    await fresh.healStrandedConversions();

    expect(mockDb._stores[REPOS].r1.conversion.status).toBe('running');
  });

  it('a TERMINAL record is never touched', async () => {
    const { fresh, mockDb } = await withServer();
    seedRepo(mockDb, 'r1', { status: 'done', started_at: runStartedAt() }, staleLease());

    await fresh.healStrandedConversions();

    expect(mockDb._stores[REPOS].r1.conversion.status).toBe('done');
  });

  it('the close does not move the repository timestamp (the sweep does not either)', async () => {
    // A read that moved the repository's timestamp would make the card's
    // "updated" line jump to the moment someone looked at it. The mock
    // REFUSES a close that states an updated_at, so this is a contract,
    // not an observation of a mock that never writes one.
    const { fresh, mockDb } = await withServer();
    seedRepo(mockDb, 'r1', { status: 'queued', started_at: runStartedAt() }, staleLease());
    mockDb._stores[REPOS].r1.updated_at = '2026-01-01T00:00:00.000Z';

    await fresh.healStrandedConversions();

    expect(mockDb._stores[REPOS].r1.conversion.status).toBe('failed');
    expect(mockDb._stores[REPOS].r1.updated_at).toBe('2026-01-01T00:00:00.000Z');
  });

  it('the close runs at most once per freshness window (the heal is a whole-collection write)', async () => {
    // The strand is closed by the FIRST pass; the reads that follow inside
    // the window find it already closed. The bound is what keeps a read
    // (a head-suite pass does dozens) from writing the whole collection
    // every time.
    const { fresh, mockDb } = await withServer();
    seedRepo(mockDb, 'r1', { status: 'queued', started_at: runStartedAt() }, staleLease());

    await fresh.healStrandedConversions();
    const passes = mockDb.query.mock.calls.length;
    await fresh.healStrandedConversions();

    expect(mockDb.query.mock.calls.length).toBe(passes);
  });

  it('a failed pass releases the window, so the next read runs a pass again', async () => {
    // The pass is bounded to one per freshness window. A pass that failed —
    // the database unreachable, the write refused — must NOT burn the
    // window: the strand would then wait a whole window for the next
    // attempt, and the sweep is the only other thing that closes it.
    const { fresh, mockDb } = await withServer();
    seedRepo(mockDb, 'r1', { status: 'queued', started_at: runStartedAt() }, staleLease());
    mockDb.query.mockRejectedValueOnce(new Error('the database is unreachable'));

    await fresh.healStrandedConversions();

    const before = mockDb.query.mock.calls.length;
    await fresh.healStrandedConversions();
    expect(mockDb.query.mock.calls.length).toBeGreaterThan(before);
    expect(mockDb._stores[REPOS].r1.conversion.status).toBe('failed');
  });

  it('an unreachable database does not fail the heal, and does not burn the window', async () => {
    const { fresh, mockDb } = await withServer();
    seedRepo(mockDb, 'r1', { status: 'queued', started_at: runStartedAt() }, staleLease());
    const dbService = require('../shared-lib/db-connection-service');
    // The service resolves the connection per call (getConnection), not a
    // cached handle: that is the call that must not fail the read.
    dbService.getConnection.mockRejectedValueOnce(new Error('No connection found for default'));

    await expect(fresh.healStrandedConversions()).resolves.toBeUndefined();

    const before = mockDb.query.mock.calls.length;
    await fresh.healStrandedConversions();
    expect(mockDb.query.mock.calls.length).toBeGreaterThan(before);
    expect(mockDb._stores[REPOS].r1.conversion.status).toBe('failed');
  });

  it('the self-heal cannot fail the read (the GET answers the repository it fetched)', async () => {
    // The heal is a side effect of the read: an error inside it must not
    // turn a GET into a 500 — the repository is already fetched, and the
    // strand is closed by the next read or by the sweep either way.
    jest.resetModules();
    jest.doMock('../src/domain/crawl-conversion/service', () => ({
      createCrawlConversionService: () => ({
        healStrandedConversions: jest.fn(async () => {
          throw new Error('the heal blew up');
        })
      })
    }));
    try {
      const dbService = require('../shared-lib/db-connection-service');
      const mockDb = dbService.__mockDb;
      mockDb._reset();
      programQuery(mockDb);
      dbService.getConnection.mockResolvedValue(mockDb);
      dbService.getDb.mockResolvedValue(mockDb);
      const repoService = require('../src/host/composition').repoService;
      seedRepo(mockDb, 'r1', { status: 'queued', started_at: runStartedAt() }, staleLease());

      const repo = await repoService.getById('r1', { lean: true });

      expect(repo.repo_id).toBe('r1');
      expect(repo.conversion.status).toBe('queued'); // untouched
    } finally {
      jest.dontMock('../src/domain/crawl-conversion/service');
    }
  });

  it('the repository READ closes the strand it finds (the card flips on the read)', async () => {
    // The read path is the one the Studio's Building card polls.
    const { mockDb } = await withServer();
    seedRepo(mockDb, 'r1', { status: 'queued', started_at: runStartedAt() }, staleLease());
    const repoService = require('../src/host/composition').repoService;

    const repo = await repoService.getById('r1', { lean: true });

    expect(repo.conversion.status).toBe('failed');
    expect(repo.conversion.code).toBe('CONVERSION_FAILED');
    expect(mockDb._stores[REPOS].r1.conversion.status).toBe('failed');
    // The lease is internal — it never leaves the server.
    expect(repo.conversion_liveness).toBeUndefined();
  });
});
