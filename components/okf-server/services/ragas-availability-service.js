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
// THE REASONS (the vocabulary the panel shows and the server refuses
// with):
//
//   not_ingested    — the repository was never drained: its concepts are
//                     not in a graph, so there is no corpus to measure.
//                     The generation path already refuses this shape with
//                     NO_CORPUS ("publish and let ingestion drain first").
//   no_head         — drained, but the vectorized head was never built:
//                     the retriever has no gate vector for it, so nothing
//                     it holds can be routed or retrieved.
//   not_in_carrier  — a context is bound and this repository is not in
//                     that context's carrier: the measurement would span
//                     a corpus the context does not name.
//   serving         — the repository is SERVING: its graph is the live,
//                     versioned one and its content is READ ONLY (the
//                     codebase's own rule — a serving repo refuses every
//                     content change with 409 REPO_READ_ONLY, "retract it
//                     to change"). It is NOT a block: measuring the live
//                     corpus is exactly what a benchmark of the live
//                     system is for. It is a NOTE, so the operator can
//                     retract it if they want a stable corpus instead.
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
  NOT_INGESTED: 'not_ingested',
  NO_HEAD: 'no_head',
  NOT_IN_CARRIER: 'not_in_carrier',
  SERVING: 'serving'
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
 * @param {object} repo
 * @returns {boolean}
 */
function isServing(repo) {
  if (!repo) return false;
  if (repo.ingested_graph_name) return true;
  // A drained repo whose lifecycle says 'publish' is serving even when the
  // graph name is not on the card (an older registry row).
  return isIngested(repo) && repo.lifecycle_state === 'publish';
}

/**
 * The verdict for ONE repository.
 *
 * @param {object} repo - the repository card (summary projection or full doc)
 * @param {object} [opts]
 * @param {{repo_ids?: string[]}} [opts.carrier] - the bound context's carrier
 * @returns {{repo_id: string, name: string, available: boolean, reason: string|null, note: string|null}}
 */
function assess(repo, opts = {}) {
  const carrier = opts.carrier || null;
  const repoId = (repo && repo.repo_id) || null;
  const name = (repo && repo.name) || repoId;
  const verdict = { repo_id: repoId, name, available: true, reason: null, note: null };

  // The CARRIER gate first: a repository outside the bound context's
  // carrier is not measurable whatever its own state is, and that is the
  // most specific answer the operator can be given.
  if (carrier && Array.isArray(carrier.repo_ids) && !carrier.repo_ids.includes(repoId)) {
    return { ...verdict, available: false, reason: REASONS.NOT_IN_CARRIER };
  }
  if (!isIngested(repo)) {
    return { ...verdict, available: false, reason: REASONS.NOT_INGESTED };
  }
  if (!hasHead(repo)) {
    return { ...verdict, available: false, reason: REASONS.NO_HEAD };
  }
  // Serving is a NOTE, never a block — see the header.
  if (isServing(repo)) {
    return { ...verdict, note: REASONS.SERVING };
  }
  return verdict;
}

/**
 * The verdicts for a LIST of repositories.
 *
 * @param {Array<object>} repos
 * @param {object} [opts]
 * @returns {Array<{repo_id: string, name: string, available: boolean, reason: string|null, note: string|null}>}
 */
function assessAll(repos, opts = {}) {
  return (repos || []).map((r) => assess(r, opts));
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
 * @param {Array<object>} verdicts - the verdicts of the picked repositories
 * @returns {Error|null}
 */
function refusalFor(verdicts) {
  const blocked = unavailable(verdicts);
  if (!blocked.length) return null;
  const detail = blocked
    .map((v) => `"${v.name || v.repo_id}" (${v.repo_id}) — ${v.reason}`)
    .join('; ');
  const err = new Error(
    `the benchmark cannot measure ${blocked.length} of the selected repositories: ${detail}. ` +
      'A benchmark corpus member must be drained, carry a vectorized head, and — when a ' +
      'context is bound — belong to that context\'s carrier.'
  );
  err.code = 'RAGAS_REPO_UNAVAILABLE';
  err.status = 409;
  err.details = { unavailable: blocked };
  return err;
}

module.exports = {
  REASONS,
  assess,
  assessAll,
  unavailable,
  refusalFor,
  hasHead,
  isIngested,
  isServing
};
