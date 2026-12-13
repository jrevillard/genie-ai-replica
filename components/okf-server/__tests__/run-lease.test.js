// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The RUN LEASE (#2482) — the shared vocabulary every surface uses to say
// "another replica still holds this work".
//
// The rule under test: a lease is FRESH when it is younger than the
// freshness window AND it was not taken by this process. A fresh foreign
// lease means "wait"; anything else (absent, stale, ours) means the work
// has no live holder and may be reaped.

const os = require('os');
const runLease = require('../lib/run-lease');
const {
  canonicalClauseSet,
  canonicalPredicate,
  canonicalValue,
  filterClauses,
  payloadValue,
  scannedCollection,
  statementUpdate,
  updatedCollection,
  requireLeasePayload
} = require('./mocks/lease-predicate');

/**
 * The doc-borne lease predicate, WHOLE. These two statements govern the
 * PII rescan, the head-suite runs and the RAGAS runs — the surfaces
 * #2482 is about — so their predicate is a contract, not a detail: a
 * clause that is present but inert (negated), reconnected (|| -> &&) or
 * added would change what they protect, and a needle check is satisfied
 * by all of them.
 */
const DOC_BORNE_PREDICATE = 'FILTER d._key == @key && d.liveness != null && d.liveness.instance == @instance';

describe('the run lease (#2482)', () => {
  afterEach(() => {
    delete process.env.OKF_LEASE_HEARTBEAT_MS;
    delete process.env.OKF_LEASE_FRESH_MS;
  });

  describe('the freshness rule', () => {
    const FRESH_MS = 60000;

    it('a FRESH FOREIGN lease protects the work (another replica holds it)', () => {
      const lease = { instance: 'other-replica-host', at: new Date().toISOString() };
      expect(runLease.isLeaseFresh(lease, FRESH_MS)).toBe(true);
    });

    it('a STALE foreign lease protects nothing (the holder died)', () => {
      const lease = { instance: 'dead-replica-host', at: new Date(Date.now() - 10 * 60 * 1000).toISOString() };
      expect(runLease.isLeaseFresh(lease, FRESH_MS)).toBe(false);
    });

    it('OUR OWN lease is not a cross-process signal (the in-process lock is the authority)', () => {
      const lease = { instance: runLease.LEASE_INSTANCE, at: new Date().toISOString() };
      expect(runLease.isLeaseFresh(lease, FRESH_MS)).toBe(false);
    });

    it('an ABSENT or unreadable lease protects nothing', () => {
      expect(runLease.isLeaseFresh(null, FRESH_MS)).toBe(false);
      expect(runLease.isLeaseFresh(undefined, FRESH_MS)).toBe(false);
      expect(runLease.isLeaseFresh({}, FRESH_MS)).toBe(false);
      expect(runLease.isLeaseFresh({ instance: 'other-replica-host', at: 'not-a-date' }, FRESH_MS)).toBe(false);
    });

    it('the instance names THIS process (host and pid)', () => {
      expect(runLease.LEASE_INSTANCE).toContain(os.hostname());
      expect(runLease.LEASE_INSTANCE).toContain(String(process.pid));
    });

    it('the stamp carries the instance and the instant', () => {
      const stamp = runLease.leaseStamp();
      expect(stamp.instance).toBe(runLease.LEASE_INSTANCE);
      expect(Date.parse(stamp.at)).not.toBeNaN();
    });
  });

  describe('the windows', () => {
    it('the freshness window floors at TWO heartbeats (a lease that expires between two refreshes is no protection)', () => {
      process.env.OKF_LEASE_HEARTBEAT_MS = '10000';
      process.env.OKF_LEASE_FRESH_MS = '15000';
      expect(runLease.leaseFreshMs()).toBe(20000);
    });

    it('the knobs are honoured', () => {
      process.env.OKF_LEASE_HEARTBEAT_MS = '5000';
      process.env.OKF_LEASE_FRESH_MS = '90000';
      expect(runLease.leaseHeartbeatMs()).toBe(5000);
      expect(runLease.leaseFreshMs()).toBe(90000);
    });

    it('the AQL cutoff is an instant in the past', () => {
      const cutoff = runLease.leaseStaleBefore(60000);
      expect(Date.parse(cutoff)).toBeLessThan(Date.now());
      expect(Date.parse(cutoff)).toBeGreaterThan(Date.now() - 120000);
    });
  });

  describe('the lease never leaves the host', () => {
    it('the stripped document carries no lease stamp', () => {
      const doc = { _key: 'r1', status: 'running', liveness: { instance: 'pod-1:42', at: 'now' } };
      const stripped = runLease.stripLease(doc);
      expect(stripped.liveness).toBeUndefined();
      expect(stripped._key).toBe('r1');
      // The source document is untouched.
      expect(doc.liveness).toBeDefined();
    });

    it('a document without a lease passes through unchanged', () => {
      const doc = { _key: 'r1', status: 'running' };
      expect(runLease.stripLease(doc)).toEqual(doc);
      expect(runLease.stripLease(null)).toBeNull();
    });
  });

  describe('the knobs', () => {
    it('a knob that reads as ZERO is not a period (it would collapse the protection)', () => {
      // OKF_LEASE_HEARTBEAT_MS=0 is not "no heartbeat": it would make the
      // holder refresh on every tick of the event loop and collapse the
      // freshness window with it — every peer would read every live lease as
      // stale and reap the live work. A knob that cannot be read as a
      // period falls back to the default.
      process.env.OKF_LEASE_HEARTBEAT_MS = '0';
      process.env.OKF_LEASE_FRESH_MS = '0';
      expect(runLease.leaseHeartbeatMs()).toBe(10000);
      expect(runLease.leaseFreshMs()).toBe(60000);
    });

    it('a literal that HOLDS an operator is ONE clause (the comparison is canonical, not textual)', () => {
      // `d.note == 'a || b'` is one clause: a split that ignores the quotes
      // would canonicalise a clause set the production statement does not
      // state, and the contract check would then pass a different
      // statement than the one in the code.
      expect(canonicalPredicate("FILTER d.note == 'a || b'")).toBe("d.note == 'a || b'");
    });

    it("the freshness window floors at two of the SURFACE's beats, not of another surface's", () => {
      // A surface with a 30s heartbeat and a 40s window keeps a 60s
      // window: two of its own beats. Floored against the ENV heartbeat
      // (10s) the floor would be 20s, the window would be 40s, and the
      // lease would expire BETWEEN two refreshes — the protection this
      // floor exists for, silently a no-op.
      expect(runLease.leaseFreshMs(40000, 30000)).toBe(60000);
    });
  });

  describe('the doc-borne statements', () => {
    it('the refresh carries the own-instance predicate (a finishing run cannot stamp a foreign holder)', () => {
      // The SENTINEL collection: the builder must honour the collection it
      // is given (the PII scans and the RAGAS runs call it with their own),
      // and it must scan and update THE SAME one — a refresh that updated
      // another collection would stamp the lease of a doc nobody holds.
      const aql = runLease.leaseRefreshAql('okf_sentinel');
      expect(scannedCollection(aql)).toBe('okf_sentinel');
      expect(updatedCollection(aql)).toBe('okf_sentinel');
      // The statement's WHOLE filter: the key guard and the lease guards
      // live in ONE clause, so the contract is the filter itself. A guard
      // moved to its own clause states the SAME predicate — the canonical
      // form of a clause set does not care where a conjunct sits — while
      // a guard DROPPED changes it.
      expect(canonicalClauseSet(filterClauses(aql))).toBe(canonicalClauseSet(DOC_BORNE_PREDICATE));
      // The stamp it writes is the lease: a refresh that dropped the
      // instant would leave a lease nobody can age, and a static holder
      // would make every replica read it as its own.
      requireLeasePayload(aql, 'liveness', '{ instance: @instance, at: @at }', 'lease refresh');
    });

    it('the release carries the own-instance predicate (a finishing run cannot erase the lease of the replica that took over)', () => {
      const aql = runLease.leaseReleaseAql('okf_sentinel');
      expect(scannedCollection(aql)).toBe('okf_sentinel');
      expect(updatedCollection(aql)).toBe('okf_sentinel');
      expect(canonicalClauseSet(filterClauses(aql))).toBe(canonicalClauseSet(DOC_BORNE_PREDICATE));
      requireLeasePayload(aql, 'liveness', 'null', 'lease release');
    });

    it('the heartbeat refreshes the lease and releases it on stop', async () => {
      jest.useFakeTimers();
      try {
        const db = { query: jest.fn().mockResolvedValue({ all: async () => [] }) };
        const stop = runLease.startLeaseHeartbeat(db, 'okf_head_test_runs', 'run-1', 1000);
        jest.advanceTimersByTime(1000);
        // Located by the payload's canonical VALUE, not by literal text and
        // not by "is the payload non-null": the release writes
        // `liveness: null` — the STRING "null", which is not null — so a
        // locator that only asks "is it null" is satisfied by the RELEASE
        // too, and a heartbeat that issued the release statement instead of
        // the refresh would pass this test while clearing the lease it was
        // meant to renew. The refresh writes the lease itself.
        const refresh = db.query.mock.calls.find(
          (call) =>
            payloadValue(statementUpdate(String(call[0])), 'liveness') ===
            canonicalValue('{ instance: @instance, at: @at }')
        );
        expect(refresh).toBeDefined();
        // The bind carries the INSTANT the statement stamps: a refresh that
        // dropped `at` leaves a lease nobody can age, the database refuses
        // the query and the error is swallowed — the lease would silently
        // never be renewed, and a peer would reap the live work.
        expect(refresh[1]).toMatchObject({
          key: 'run-1',
          instance: runLease.LEASE_INSTANCE,
          at: expect.any(String)
        });

        stop();
        const release = db.query.mock.calls.find(
          (call) => payloadValue(statementUpdate(String(call[0])), 'liveness') === 'null'
        );
        expect(release).toBeDefined();
        expect(release[1]).toMatchObject({ key: 'run-1', instance: runLease.LEASE_INSTANCE });
      } finally {
        jest.useRealTimers();
      }
    });
  });
});
