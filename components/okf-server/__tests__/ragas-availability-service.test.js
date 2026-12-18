// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// #2202 — the availability verdict every surface agrees on.
//
// These pins are the CONTRACT of the availability service: the panel
// renders this verdict and the server refuses on it, so a change here
// changes what the operator is told AND what the server accepts.

'use strict';

const availability = require('../src/domain/ragas/availability-service');

const { REASONS, NOTES, assess, assessAll, unavailable, refusalFor } = availability;

/** A drained repository with a built head — the measurable case. */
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
  describe('assess — the blocking answer', () => {
    it('a drained repository with a built head is AVAILABLE', () => {
      const verdict = assess(readyRepo());
      expect(verdict.available).toBe(true);
      expect(verdict.reason).toBeNull();
      expect(verdict.repo_id).toBe('r-1');
      expect(verdict.name).toBe('Ready');
    });

    it('a repository that was never drained is not_ingested — the BLOCKING reason', () => {
      // The corpus build SKIPS a repository with no chunks, so a pick that
      // was never drained vanishes from the measurement silently.
      const verdict = assess({ repo_id: 'r-2', name: 'Fresh', head: { vector: [1] } });
      expect(verdict.available).toBe(false);
      expect(verdict.reason).toBe(REASONS.NOT_INGESTED);
    });

    it('a drained repository with NO head is AVAILABLE with a no_head note', () => {
      // The head is built BEST-EFFORT at publish (a TEI outage must not
      // block the publish), and the corpus build never reads it — so a
      // headless repository still has a buildable corpus. It is TOLD, not
      // blocked: the retriever cannot route what it cannot head.
      const verdict = assess(readyRepo({ head: undefined }));
      expect(verdict.available).toBe(true);
      expect(verdict.reason).toBeNull();
      expect(verdict.note).toBe(NOTES.NO_HEAD);
    });

    it('a head whose vector is EMPTY is a no_head note (the stamp alone is not a head)', () => {
      const verdict = assess(readyRepo({ head: { vector: [], computed_at: '2026-11-01T00:00:00.000Z' } }));
      expect(verdict.available).toBe(true);
      expect(verdict.note).toBe(NOTES.NO_HEAD);
    });

    it('a head whose vector is the PROJECTION LENGTH counts as built (#2191 shape)', () => {
      const verdict = assess(readyRepo({ head: { vector: 768 } }));
      expect(verdict.available).toBe(true);
      expect(verdict.note).toBeNull();
    });
  });

  describe('assess — the serving fact', () => {
    it('a SERVING repository is AVAILABLE and carries the serving FACT', () => {
      // Measuring the LIVE corpus is what a benchmark of the live system
      // is for: the operator is told, not stopped.
      const verdict = assess(readyRepo());
      expect(verdict.available).toBe(true);
      expect(verdict.serving).toBe(true);
    });

    it('a drained repository that is NOT published is not serving', () => {
      // The codebase's own definition (repository-controller isServingRepo):
      // drained AND published. The looser one would call a repository
      // serving after it was pulled out of service.
      const verdict = assess(readyRepo({ lifecycle_state: 'retracted' }));
      expect(verdict.serving).toBe(false);
    });

    it('a repository that was never drained is not serving', () => {
      const verdict = assess({ repo_id: 'r-2', name: 'Fresh' });
      expect(verdict.serving).toBe(false);
      expect(verdict.available).toBe(false);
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

    it('the message carries the CODE — a client renders its own localized sentence', () => {
      const verdicts = assessAll([{ repo_id: 'r-2', name: 'Fresh' }]);
      expect(refusalFor(verdicts).message).toContain('RAGAS_REPO_UNAVAILABLE');
    });

    it('does NOT refuse when every pick is available', () => {
      expect(refusalFor(assessAll([readyRepo()]))).toBeNull();
    });

    it('does NOT refuse a headless pick (a note is not a block)', () => {
      expect(refusalFor(assessAll([readyRepo({ head: undefined })]))).toBeNull();
    });
  });
});
