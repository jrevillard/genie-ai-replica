// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// #2338 WI-7 — the shared row fixtures for the six-class failure tests:
// ONE set of builders (the /simplify round retired the hand-rolled
// duplicates that had already drifted between the unit suite and the
// service suite). REPO is the under-test id the steal predicate compares.

const REPO = 'me';

// row builders — the minimal evidence fields the classifier reads
const lostSteal = (over = {}) => ({
  query: over.query || 'a stolen query',
  kind: 'positive',
  under_test_wins_head: false,
  head_claimed: true,
  winner: over.winner || 'rival-1',
  winner_name: over.winner_name || 'Rival One',
  margin: -0.2,
  ...over
});
const lostVeto = (over = {}) => ({
  query: over.query || 'a vetoed query',
  kind: 'positive',
  under_test_wins_head: false,
  head_claimed: false,
  tag_veto: 'law',
  max_tag: 'law',
  forbidden_cosine: 0.58,
  ...over
});
const lostMargin = (over = {}) => ({
  query: over.query || 'a margin query',
  kind: 'positive',
  under_test_wins_head: false,
  head_claimed: false,
  head_margin: 0.01,
  margin: 0.02,
  head_rank: 2,
  ...over
});
const claimedNeg = (over = {}) => ({
  query: over.query || 'a claimed negative',
  kind: 'negative',
  cls: 'confusable',
  expected_repo: over.expected_repo || 'Sibling',
  head_claimed: true,
  winner: REPO,
  intended_carrier: 'in',
  ...over
});
const claimedAbstention = (over = {}) => ({
  query: over.query || 'an abstention the head claimed',
  kind: 'negative',
  cls: 'abstention',
  expected_repo: null,
  head_claimed: true,
  intended_carrier: 'out',
  ...over
});

module.exports = { REPO, lostSteal, lostVeto, lostMargin, claimedNeg, claimedAbstention };
