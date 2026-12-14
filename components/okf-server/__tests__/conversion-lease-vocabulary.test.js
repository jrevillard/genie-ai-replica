// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The CONVERSION lease in the SHARED vocabulary (#2625).
//
// The conversion lease rides the repository document as a SIBLING of the
// conversion record (`repo.conversion_liveness`), and its statements used
// to be a SECOND family: hand-written AQL in the conversion service, and a
// hand-written strip in the repository service. The vocabulary is now
// PARAMETERISED by the field the lease rides on, so the conversion lease
// states the same predicates and is stripped by the same rule as every
// other lease-bearing surface.
//
// What this file pins:
//  - the carriers are named ONCE (the writer and the reader of a lease
//    cannot drift on the field's name);
//  - the CLAIM states the TAKE-OVER predicate (a slot is claimed, not
//    merely refreshed);
//  - the RENEW states the same predicate over the documents this process
//    holds;
//  - the RELEASE states the OWN-INSTANCE predicate (a finishing run never
//    erases the lease of the replica that took over from it);
//  - the REAP predicate is the sweep's: a lease nobody holds — the AGE
//    decides, not the holder;
//  - the strip is parameterised, and the staleness rule is holder-
//    agnostic (a fresh lease of THIS process still protects the work).

const runLease = require('../lib/run-lease');
const { requireLeasePayload, requireLeasePredicate } = require('./mocks/lease-predicate');

const FIELD = runLease.LEASE_FIELD.CONVERSION;
const COLLECTION = 'okf_repositories';

/** The take-over predicate: a lease this process may CLAIM — absent,
 * incomplete, its own, or stale. */
const TAKEOVER =
  'FILTER doc.conversion_liveness == null || doc.conversion_liveness.at == null || ' +
  'doc.conversion_liveness.instance == null || doc.conversion_liveness.instance == @instance || ' +
  'doc.conversion_liveness.at <= @staleBefore';

/** The same predicate over the documents this process holds. */
const TAKEOVER_HELD =
  'FILTER r.conversion_liveness == null || r.conversion_liveness.at == null || ' +
  'r.conversion_liveness.instance == null || r.conversion_liveness.instance == @instance || ' +
  'r.conversion_liveness.at <= @staleBefore';

/** The own-instance predicate: only THIS process's lease. */
const OWN = 'FILTER doc.conversion_liveness != null && doc.conversion_liveness.instance == @instance';

/** The reap predicate: a lease NOBODY holds — a fresh lease (this
 * process's or a peer's) is left alone. */
const REAP =
  'FILTER r.conversion_liveness == null || r.conversion_liveness.at == null || ' +
  'r.conversion_liveness.instance == null || r.conversion_liveness.at <= @staleBefore';

describe('the conversion lease in the shared vocabulary (#2625)', () => {
  describe('the carriers', () => {
    it('are named ONCE (the writer and the reader of a lease cannot drift)', () => {
      expect(runLease.LEASE_FIELD.RUN).toBe('liveness');
      expect(runLease.LEASE_FIELD.CONVERSION).toBe('conversion_liveness');
    });
  });

  describe('the statements', () => {
    it('the CLAIM addresses the document by its repository id and states the take-over predicate', () => {
      const aql = runLease.leaseClaimAql(COLLECTION, FIELD);
      expect(aql).toContain(`DOCUMENT(${COLLECTION}, @repo_id)`);
      expect(aql).toContain('FILTER doc != null');
      requireLeasePredicate(aql, FIELD, TAKEOVER, 'lease claim');
      requireLeasePayload(aql, FIELD, '{ instance: @instance, at: @at }', 'lease claim');
    });

    it('the RENEW states the same predicate over the documents this process holds', () => {
      const aql = runLease.leaseRenewAql(COLLECTION, FIELD);
      expect(aql).toContain('FILTER r._key IN @repos');
      requireLeasePredicate(aql, FIELD, TAKEOVER_HELD, 'lease renew');
      requireLeasePayload(aql, FIELD, '{ instance: @instance, at: @at }', 'lease renew');
    });

    it('the RELEASE states the own-instance predicate (a finishing run never erases a peer lease)', () => {
      const aql = runLease.leaseDocReleaseAql(COLLECTION, FIELD);
      expect(aql).toContain(`DOCUMENT(${COLLECTION}, @repo_id)`);
      requireLeasePredicate(aql, FIELD, OWN, 'lease release');
      requireLeasePayload(aql, FIELD, 'null', 'lease release');
    });

    it('the STALE predicate names a holder and an instant (an absent lease is NOT stale)', () => {
      // The read path's rule, in the statement's shape. It is NOT the reap
      // predicate: an absent lease says nothing about a holder's fate
      // (#2605 — a replica's run can be unleased while it runs), and the
      // read path must not kill live work.
      const stale = runLease.leaseStalePredicate('r', FIELD);
      expect(stale).not.toEqual(runLease.leaseReapPredicate('r', FIELD));
      requireLeasePredicate(
        `FILTER ${stale}`,
        FIELD,
        'FILTER r.conversion_liveness != null && r.conversion_liveness.instance != null && ' +
          'r.conversion_liveness.at != null && r.conversion_liveness.at <= @staleBefore',
        'lease stale'
      );
    });

    it("the REAP predicate is the sweep's — the AGE decides, not the holder", () => {
      // The sweep leaves a FRESH lease alone, whoever holds it: a container
      // restarted in place keeps its hostname:pid, so the holder's identity
      // says nothing about liveness.
      const reap = runLease.leaseReapPredicate('r', FIELD);
      expect(reap).not.toContain('@instance');
      requireLeasePredicate(`FILTER ${reap}`, FIELD, REAP, 'lease reap');
    });
  });

  describe('the strip', () => {
    it('removes the lease of the field it is given, and leaves the others alone', () => {
      const doc = {
        _key: 'r1',
        liveness: { instance: 'pod-1:42', at: 'now' },
        conversion_liveness: { instance: 'pod-1:42', at: 'now' }
      };
      const stripped = runLease.stripLease(doc, FIELD);
      expect(stripped.conversion_liveness).toBeUndefined();
      expect(stripped.liveness).toBeDefined();
      expect(doc.conversion_liveness).toBeDefined(); // the source is untouched
    });

    it('a document without that lease passes through unchanged', () => {
      const doc = { _key: 'r1', status: 'running' };
      expect(runLease.stripLease(doc, FIELD)).toEqual(doc);
      expect(runLease.stripLease(null, FIELD)).toBeNull();
    });
  });

  describe("the staleness rule (the statement's rule)", () => {
    // The read path's rule is stated by the STATEMENT: the close's AQL
    // carries `leaseStalePredicate`, and the suite that exercises that
    // close derives its expected clauses from this very generator — so a
    // statement that drifts away from the vocabulary fails the suite
    // (the pin lives with the statement, not here).
    it('the predicate names a holder and an instant, and ages the instant', () => {
      const predicate = runLease.leaseStalePredicate('r', 'conversion_liveness');
      expect(predicate).toContain('r.conversion_liveness != null');
      expect(predicate).toContain('r.conversion_liveness.instance != null');
      expect(predicate).toContain('r.conversion_liveness.at != null');
      expect(predicate).toContain('r.conversion_liveness.at <= @staleBefore');
    });

    it('an ABSENT lease is NOT stale — the predicate has no disjunction', () => {
      // A missing lease says nothing about a holder's fate (#2605): the
      // predicate states a CONJUNCTION, so an absent lease matches none of
      // its clauses. A disjunction here would make the read path reap the
      // records the sweep owns.
      const predicate = runLease.leaseStalePredicate('r', 'conversion_liveness');
      expect(predicate).not.toContain('||');
    });

    it('the cutoff is an ISO stamp, comparable as a string', () => {
      const cutoff = runLease.leaseStaleBefore(60000);
      expect(cutoff).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(cutoff < new Date().toISOString()).toBe(true);
    });
  });
});
