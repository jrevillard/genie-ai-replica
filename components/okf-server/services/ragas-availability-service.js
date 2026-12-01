// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// #2202 — the AVAILABILITY of a repository as a RAGAS corpus member.
//
// Today the picker renders the repos it LIKES and hides the rest: the
// panel's filter drops every repository without a vectorized head, and
// nothing at all says why. The operator sees a shorter list, picks from
// what is left, and the failure — when it comes — surfaces LATER, as a
// pairing skip: a row that could not be scored, counted in the coverage,
// carrying a reason nobody asked for.
//
// This module is the ONE place that answers "can this repository serve as
// a benchmark corpus member right now, and if not, why". The server refuses
// an unavailable pick UP FRONT (409, before any suite or run doc exists —
// the same discipline the pairing gate already follows), and the panel
// renders the SAME verdict on the row.
//
// THE VERDICT (three parts, each with its own honest weight):
//
//   available + reason — the BLOCKING answer. A corpus member must be
//     DRAINED: its concepts must live in a graph, or the corpus build
//     skips it (`if (!total) continue;`) and the suite is silently minted
//     over a smaller corpus than the operator named.
//       not_ingested — the repository was never drained.
//
//   note — an ADVISORY fact about a repository that IS measurable:
//     no_head — drained, but the vectorized head was never built. The
//     head is built BEST-EFFORT at publish and on every frontmatter
//     update (a TEI outage must not block the publish), so a serving
//     repository legitimately has none — and the corpus build never
//     reads it, so this does NOT block a buildable generation. The
//     operator is told, because the RETRIEVER cannot route that
//     repository's content, so its questions cannot be scored.
//
//   serving — a FACT, not advice: the repository's graph is live and its
//     content read only (the codebase's own rule — a serving repo
//     refuses every content change with 409 REPO_READ_ONLY, "retract it
//     to change"). Measuring the live corpus is what a benchmark of the
//     live system is FOR, so it never blocks; the panel puts the advice
//     where it is actionable (the repository under test).
//
// The CONTEXT question — "is this repository in the bound context's
// carrier?" — is NOT answered here: it is not a property of the
// repository. The server answers it with the pairing tiers (a run whose
// subject is outside the carrier is refused 409 UNDER_TEST_OUT_OF_CARRIER)
// and the panel answers it for the picker, where the bound context is
// known (the context surface's carrier).
//
// The panel and the server must never disagree about a repository, so the
// verdict is computed HERE, on the server, and travels on the repository
// card. The frontend renders it; it never re-derives it.

'use strict';

/**
 * The availability reasons. Closed set — the frontend maps each to a
 * localized string, and an unknown reason would render as nothing at all
 * (a silent gap in the very surface that exists to close silent gaps).
 */
const REASONS = {
  NOT_INGESTED: 'not_ingested'
};

/**
 * The ADVISORY notes — facts about a measurable repository that the
 * operator should know. Closed set, same reason.
 */
const NOTES = {
  NO_HEAD: 'no_head'
};

/**
 * Does this repository hold a vectorized head?
 *
 * The head's vector is an ARRAY in the stored document, and its LENGTH in
 * the list projection (#2191 replaces the ~19 KB vector with its length —
 * truthy iff a vector exists). Both shapes are accepted here, because the
 * service reads the raw document and the summary reads the projection.
 *
 * @param {object} repo
 * @returns {boolean}
 */
function hasHead(repo) {
  const head = repo && repo.head;
  if (!head) return false;
  const vector = head.vector;
  if (Array.isArray(vector)) return vector.length > 0;
  if (typeof vector === 'number') return vector > 0;
  // A head with no vector at all is a head that was never built — the
  // computed_at stamp alone does not mean the embedding landed.
  return false;
}

/**
 * Has this repository been drained — i.e. does it hold an ingested
 * version whose concepts live in a graph?
 *
 * @param {object} repo
 * @returns {boolean}
 */
function isIngested(repo) {
  if (!repo) return false;
  return Boolean(repo.ingested_version || repo.ingested_at);
}

/**
 * Is this repository SERVING — its graph promoted to the live, versioned
 * name and its content read only?
 *
 * The codebase's own definition (`repository-controller.js`isServingRepo):
 * drained AND published. The lifecycle service's looser one
 * (`ingested_version != null`) would call a repository serving after it
 * was pulled out of service, which is the opposite of the truth.
 *
 * @param {object} repo
 * @returns {boolean}
 */
function isServing(repo) {
  if (!repo) return false;
  return Boolean(repo.ingested_at) && repo.lifecycle_state === 'publish';
}

/**
 * The verdict for ONE repository.
 *
 * @param {object} repo - the repository card (summary projection or full doc)
 * @returns {{repo_id: string, name: string, available: boolean, reason: string|null, note: string|null, serving: boolean}}
 */
function assess(repo) {
  const repoId = (repo && repo.repo_id) || null;
  const name = (repo && repo.name) || repoId;
  const verdict = {
    repo_id: repoId,
    name,
    available: true,
    reason: null,
    note: null,
    serving: false
  };

  // The BLOCKING answer first: not drained means no corpus to measure.
  if (!isIngested(repo)) {
    return { ...verdict, available: false, reason: REASONS.NOT_INGESTED };
  }
  // The advisory facts about a measurable repository.
  if (!hasHead(repo)) verdict.note = NOTES.NO_HEAD;
  verdict.serving = isServing(repo);
  return verdict;
}

/**
 * The verdicts for a LIST of repositories.
 *
 * @param {Array<object>} repos
 * @returns {Array<object>}
 */
function assessAll(repos) {
  return (repos || []).map((r) => assess(r));
}

/**
 * The unavailable picks among a list of verdicts.
 *
 * @param {Array<object>} verdicts
 * @returns {Array<object>}
 */
function unavailable(verdicts) {
  return (verdicts || []).filter((v) => !v.available);
}

/**
 * The refusal an unavailable pick produces — or null when every pick is
 * available.
 *
 * A 409, in the same family as the pairing gate's refusals: the caller
 * learns UP FRONT that the corpus it asked for cannot be measured, with
 * the repository named and the reason attached, instead of a run that
 * starts, animates, and fails a moment later with the same information.
 *
 * The message names the CODE alongside the repository so a client can
 * render its own localized sentence (the panel owns the reason strings);
 * the details carry the same per-repository reasons.
 *
 * @param {Array<object>} verdicts - the verdicts of the picked repositories
 * @returns {Error|null}
 */
function refusalFor(verdicts) {
  const blocked = unavailable(verdicts);
  if (!blocked.length) return null;
  const detail = blocked.map((v) => `"${v.name || v.repo_id}" (${v.repo_id}) — ${v.reason}`).join('; ');
  const err = new Error(
    `RAGAS_REPO_UNAVAILABLE: ${blocked.length} of the selected repositories cannot be measured — ${detail}. ` +
      'A benchmark corpus member must be drained: publish it and let the ingestion drain finish.'
  );
  err.code = 'RAGAS_REPO_UNAVAILABLE';
  err.status = 409;
  err.details = { unavailable: blocked };
  return err;
}

module.exports = {
  REASONS,
  NOTES,
  assess,
  assessAll,
  unavailable,
  refusalFor,
  hasHead,
  isIngested,
  isServing
};
