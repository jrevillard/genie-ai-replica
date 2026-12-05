// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// #2338 WI-7 — the six-class failure classifier for Explain Failures.
//
// The problem it answers: every failure used to look like "add more
// forbidden tags". Six failure classes exist and only ONE is tag-fixable.
// The classifier groups each failing run row into exactly one class, with
// the evidence (query, margin, cosine, winner) the per-class action needs.
//
// Classes and their actions (positional to the issue):
//   rival_lexical_echo          -> tags (the ranked pair-advice chips)
//   out_of_family_advertising   -> removals (the removal chips)
//   victim_forbidden_self_sabotage -> reword card (the collision cards)
//   aspirational_frontmatter    -> the boundary pointer (suite-level)
//   carrier_access_leak         -> the "fix access" pointer (NO tag affordances)
//   margin_noise                -> the scope-split pointer
//
// DETERMINISTIC and pure: no DB, no LLM, no clock — the forbidden-collision
// detector's law. The family predicates lostPositive/isSteal are the ONLY
// definitions of "lost" and "stolen" here (the drift law: the cards, the
// four-way accounting and this classifier must agree).
//
// Class precedence (first match wins) — each failing row lands in exactly
// ONE class, and the partition is pinned by tests over a mixed fixture:
//   1. carrier_access_leak        a claimed negative from the EXCLUSION
//                                 pool (cls abstention / intended_carrier
//                                 'out') — the boundary that should fence
//                                 this row leaked into routing. Evidence
//                                 bound, stated honestly: the routing
//                                 winner can never be out-of-carrier
//                                 (ranking covers carrier repos only), so
//                                 the leak is detectable only from the
//                                 exclusion-pool provenance.
//   2. victim_forbidden_self_sabotage  a lost positive with tag_veto. A veto
//                                 on a CLAIMED NEGATIVE is the veto WORKING
//                                 (the detector's own law) — never a class.
//   3. rival_lexical_echo         a lost positive whose rank winner is
//                                 another repository (isSteal).
//   4. out_of_family_advertising  any remaining claimed negative — the head
//                                 advertised an in-carrier family it
//                                 shouldn't (confusable/near-miss claimed).
//   5. aspirational_frontmatter   SUITE-LEVEL, never per-row: the boundary
//                                 population (ctx.boundaryRows) — positives
//                                 whose subject class no carrier repository
//                                 carries. Per-row aspiration is NOT
//                                 honestly derivable at explain time for
//                                 legacy suites (carried_classes is a
//                                 generation-time record); the gate moves
//                                 the rows at mint, the explain surfaces
//                                 the population.
//   6. margin_noise               the residual lost positive — no veto, no
//                                 steal: the gate said no on margins
//                                 (margin-kill or legacy no-winner).
//
// Error rows are NEVER classified: a measurement failure is not a routing
// failure, and counting it here would manufacture a signal that does not
// exist. (They already surface in the run's own error column.)

const { lostPositive, isSteal } = require('./forbidden-collision-detector');

// the canonical class keys, in the issue's order — the FE card order too
const FAILURE_CLASSES = [
  'rival_lexical_echo',
  'out_of_family_advertising',
  'victim_forbidden_self_sabotage',
  'aspirational_frontmatter',
  'carrier_access_leak',
  'margin_noise'
];

// the evidence fields each class's card shows (query is on every row)
const CLASS_EVIDENCE = {
  rival_lexical_echo: ['winner_name', 'margin'],
  out_of_family_advertising: ['expected_repo', 'winner_name'],
  victim_forbidden_self_sabotage: ['tag_veto', 'max_tag', 'forbidden_cosine'],
  carrier_access_leak: ['cls', 'intended_carrier'],
  margin_noise: ['margin', 'head_margin', 'head_rank']
};

/**
 * Classify a run's results rows into the six failure classes.
 *
 * @param {Array} results — a run's payload.results[]; junk tolerated, error
 *   rows skipped (see the module comment).
 * @param {string} repoId — the repository under test (the steal predicate's
 *   self-side).
 * @param {object} ctx — { boundaryRows } — the SUITE's payload.boundary
 *   (the migrated boundary positives); absent/empty for pre-WI-7 suites and
 *   unbound generations, which is the honest absence of class 4.
 * @returns {{ classes: Object, failure_rows: Array, failing_total: number }}
 *   classes — all six keys ALWAYS present (a stable shape for the FE):
 *   each { count, rows } with the class's evidence fields on its rows;
 *   aspirational_frontmatter additionally carries by_subject_class (the
 *   histogram) and its rows are the boundary queries. failure_rows — the
 *   per-row partition { query, kind, cls, failure_class, ...evidence }, one
 *   entry per failing row, exactly once. failing_total — failure_rows'
 *   length (the partition pin's operand: the per-row class counts sum to
 *   it; class 4 is not part of it).
 */
function classifyFailureRows(results, repoId, ctx = {}) {
  const classes = {};
  for (const key of FAILURE_CLASSES) {
    classes[key] = { count: 0, rows: [] };
  }
  classes.aspirational_frontmatter.by_subject_class = {};
  const failureRows = [];
  const list = Array.isArray(results) ? results : [];
  for (const r of list) {
    if (!r || typeof r !== 'object' || typeof r.query !== 'string' || !r.query) continue;
    if (r.error) continue; // a measurement failure is not a routing failure
    const lostPos = lostPositive(r);
    const claimedNeg = r.kind !== 'positive' && r.head_claimed === true;
    if (!lostPos && !claimedNeg) continue; // passing rows are not failures

    let klass;
    if (claimedNeg && (r.cls === 'abstention' || r.intended_carrier === 'out')) {
      klass = 'carrier_access_leak';
    } else if (lostPos && r.tag_veto) {
      klass = 'victim_forbidden_self_sabotage';
    } else if (lostPos && isSteal(r, repoId)) {
      klass = 'rival_lexical_echo';
    } else if (claimedNeg) {
      klass = 'out_of_family_advertising';
    } else {
      klass = 'margin_noise';
    }

    const row = { query: r.query, kind: r.kind, cls: r.cls || null, failure_class: klass };
    for (const f of CLASS_EVIDENCE[klass] || []) {
      if (r[f] !== undefined) row[f] = r[f];
    }
    failureRows.push(row);
    classes[klass].count += 1;
    classes[klass].rows.push(row);
  }
  // class 4 — the suite's boundary population, histogrammed by subject
  // class. A null-prototype counter first (a '__proto__' label must count,
  // never inherit), then copied into a plain object for the payload.
  const boundary = Array.isArray(ctx.boundaryRows) ? ctx.boundaryRows : [];
  const hist = Object.create(null);
  for (const b of boundary) {
    const label = b && typeof b.subject_class === 'string' && b.subject_class ? b.subject_class : '(unlabeled)';
    hist[label] = (hist[label] || 0) + 1;
  }
  classes.aspirational_frontmatter.count = boundary.length;
  classes.aspirational_frontmatter.by_subject_class = { ...hist };
  classes.aspirational_frontmatter.rows = boundary
    .filter((b) => b && typeof b.query === 'string' && b.query)
    .map((b) => ({
      query: b.query,
      kind: b.kind || 'negative',
      cls: b.cls || 'boundary',
      subject_class: b.subject_class || null
    }));
  return { classes, failure_rows: failureRows, failing_total: failureRows.length };
}

module.exports = { FAILURE_CLASSES, CLASS_EVIDENCE, classifyFailureRows };
