// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// #2202 — the availability verdict every surface agrees on.
//
// These pins are the CONTRACT of the availability service: the panel
// renders this verdict and the server refuses on it, so a change here
// changes what the operator is told AND what the server accepts.

'use strict';

const availability = require('../services/ragas-availability-service');

const { REASONS, assess, assessAll, unavailable, refusalFor } = availability;

/** A drained repository with a built head — the available case. */
function readyRepo(over = {}) {
  return {
    repo_id: 'r-1',
    name: 'Ready',
    lifecycle_state: 'publish',
    ingested_at: '2026-11-01T00:00:00.000Z',
    ingested_version: 1,
    ingested_graph_name: 'OKF_ready_v1',
    head: { vector: [0.1, 0.2], computed_at: '2026-11-01T00:00:00.000Z' },
    ...over
  };
}

describe('ragas-availability-service (#2202)', () => {
  describe('assess — the reasons', () => {
    it('a drained repository with a built head is AVAILABLE', () => {
      const verdict = assess(readyRepo());
      expect(verdict.available).toBe(true);
      expect(verdict.reason).toBeNull();
      expect(verdict.repo_id).toBe('r-1');
      expect(verdict.name).toBe('Ready');
    });

    it('a repository that was never drained is not_ingested', () => {
      const verdict = assess({ repo_id: 'r-2', name: 'Fresh', head: { vector: [1] } });
      expect(verdict.available).toBe(false);
      expect(verdict.reason).toBe(REASONS.NOT_INGESTED);
    });

    it('a drained repository with NO head is no_head', () => {
      const verdict = assess(readyRepo({ head: undefined }));
      expect(verdict.available).toBe(false);
      expect(verdict.reason).toBe(REASONS.NO_HEAD);
    });

    it('a head whose vector is EMPTY is no_head (the stamp alone is not a head)', () => {
      const verdict = assess(readyRepo({ head: { vector: [], computed_at: '2026-11-01T00:00:00.000Z' } }));
      expect(verdict.available).toBe(false);
      expect(verdict.reason).toBe(REASONS.NO_HEAD);
    });

    it('a head whose vector is the PROJECTION LENGTH counts as built (#2191 shape)', () => {
      const verdict = assess(readyRepo({ head: { vector: 768 } }));
      expect(verdict.available).toBe(true);
    });

    it('a repository outside the bound context carrier is not_in_carrier', () => {
      const verdict = assess(readyRepo(), { carrier: { repo_ids: ['r-other'] } });
      expect(verdict.available).toBe(false);
      expect(verdict.reason).toBe(REASONS.NOT_IN_CARRIER);
    });

    it('the carrier gate wins over the repository own state (the most specific answer)', () => {
      const verdict = assess({ repo_id: 'r-2', name: 'Fresh' }, { carrier: { repo_ids: ['r-other'] } });
      expect(verdict.reason).toBe(REASONS.NOT_IN_CARRIER);
    });

    it('a SERVING repository is a NOTE, never a block', () => {
      // A serving repo is read only (409 REPO_READ_ONLY — "retract it to
      // change"), but measuring the LIVE corpus is what a benchmark of the
      // live system is for: the operator is told, not stopped.
      const verdict = assess(readyRepo());
      expect(verdict.available).toBe(true);
      expect(verdict.note).toBe(REASONS.SERVING);
    });

    it('a drained repository that is NOT serving carries no note', () => {
      const verdict = assess(readyRepo({ lifecycle_state: 'retracted', ingested_graph_name: undefined }));
      expect(verdict.available).toBe(true);
      expect(verdict.note).toBeNull();
    });
  });

  describe('assessAll / unavailable', () => {
    it('assesses every repository in the list', () => {
      const verdicts = assessAll([readyRepo(), { repo_id: 'r-2', name: 'Fresh' }]);
      expect(verdicts.map((v) => v.available)).toEqual([true, false]);
    });

    it('unavailable picks out the blocked ones', () => {
      const verdicts = assessAll([readyRepo(), { repo_id: 'r-2', name: 'Fresh' }]);
      expect(unavailable(verdicts).map((v) => v.repo_id)).toEqual(['r-2']);
    });
  });

  describe('refusalFor', () => {
    it('refuses with a 409 and the RAGAS_REPO_UNAVAILABLE code', () => {
      const verdicts = assessAll([readyRepo(), { repo_id: 'r-2', name: 'Fresh' }]);
      const err = refusalFor(verdicts);
      expect(err).toBeTruthy();
      expect(err.code).toBe('RAGAS_REPO_UNAVAILABLE');
      expect(err.status).toBe(409);
    });

    it('the refusal NAMES the repository and its reason', () => {
      const verdicts = assessAll([readyRepo(), { repo_id: 'r-2', name: 'Fresh' }]);
      const err = refusalFor(verdicts);
      expect(err.message).toContain('"Fresh"');
      expect(err.message).toContain('r-2');
      expect(err.message).toContain(REASONS.NOT_INGESTED);
      expect(err.details.unavailable.map((v) => v.repo_id)).toEqual(['r-2']);
    });

    it('does NOT refuse when every pick is available', () => {
      expect(refusalFor(assessAll([readyRepo()]))).toBeNull();
    });

    it('does NOT refuse a serving pick (a note is not a block)', () => {
      expect(refusalFor(assessAll([readyRepo()]))).toBeNull();
    });
  });
});
