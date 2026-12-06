# head-wi7-explain-failures story — WI-7, #2338

Family: head-tuning WI-3/1/4a/2/6 LANDED, WI-5 (!1265) merged on the train.
WI-7 is the LAST family item. Branch `feat/okf-wi7-explain-failures` off
main (3a39ea4cc); rebases onto post-!1265 main before merge-ready.

## Problem (from the issue, verbatim intent)

Every failure currently looks like "add more forbidden tags". Six failure
classes exist; only one is tag-fixable. Explain Failures must group rows by
the six classes with per-class actions, non-technical copy, and the evidence
(query, margin, cosine) on every action.

## The six classes → actions (positional, from the issue)

| # | Class | Row evidence | Action |
|---|---|---|---|
| 1 | rival lexical echo | lost positive stolen (isSteal) | tags (the ranked pair-advice chips, one click) |
| 2 | out-of-family advertising | claimed in-carrier negative | removals (the removal chips) |
| 3 | victim forbidden self-sabotage | lost positive with tag_veto | reword card (WI-3's collision cards) |
| 4 | aspirational frontmatter | the suite's boundary population | boundary pointer (frontmatter topics vs content) |
| 5 | carrier/access leaks | claimed exclusion-pool negative | "fix access" pointer to the grant/eval-context surface |
| 6 | margin noise | lost positive, no veto/steal, gate said no | scope-split pointer |

## THE RENAME — decided this wave, before any FE consumer lands

payload.out_set → **payload.boundary** (rows' cls 'out_set' → 'boundary').
binding.out_set KEEPS its name (the context/binding surface, per
TESTING-LAB-SCOPING). Why: WI-7's FE puts the suite's migrated rows in the
SAME dialog as the binding-derived surfaces; the product's human-facing
word for these probes is already "boundary"; three fence comments in
head-suite-service.js exist only to police the collision; WI-5 was FE-silent, but suites minted by the DEPLOYED pre-rename
builds persist the old key — the reader-side fallback
(suiteBoundaryRows) is LOAD-BEARING; do not simplify it away. Lands as the first commit AFTER the rebase
onto post-!1265 main (the branch is frozen while on the train). Consumers:
the gate block, both log lines, the span attribute, the unit tests. The run
NEVER reads the key (it iterates positive/negative only) — no run-side
change.

## The classifier — services/head-failure-classes.js

DETERMINISTIC, pure (no DB, no LLM, no clock — the detector's law). Exports
classifyFailureRows(results, repoId, ctx) where ctx = { boundaryRows }.
Returns the six-bucket map + the per-row partition. Rules, FIXED precedence
(first match wins):

Failing rows are exactly two kinds:
- lost positives: lostPositive(r) (the shared family predicate — the drift law)
- wrongly claimed negatives: kind !== 'positive' && !r.error && r.head_claimed === true

1. carrier_access_leak — claimed negative with
   cls === 'abstention' || intended_carrier === 'out': the row probes the
   EXCLUSION boundary and the head answered it. (Winner can never be
   out-of-carrier — routing ranks carrier repos only — so the leak is
   detectable only from the exclusion-pool provenance. Honest evidence
   bound, stated in the code.)
2. victim_forbidden_self_sabotage — lost positive with tag_veto.
   (A veto on a claimed negative is the veto WORKING — the detector's own
   law; never classified.)
3. rival_lexical_echo — lost positive with isSteal(r, repoId).
4. out_of_family_advertising — any remaining claimed negative
   (in-carrier family: confusable/near-miss the head claimed).
5. aspirational_frontmatter — SUITE-LEVEL card, NOT per-row: sourced
   from ctx.boundaryRows (the suite's payload.boundary histogram by
   subject_class). Per-row aspiration is NOT honestly derivable at explain
   time for legacy suites (the carried_classes record is generation-time
   only — deriving carry from frontmatter claims alone would classify every
   unadvertised-but-carried class as aspirational). The gate already moves
   the rows at mint; the explain surfaces the population. Pre-WI-5 suites:
   no boundary key → honest absence, card skipped.
6. margin_noise — the residual lost positive (no veto, no steal:
   margin-kill or legacy no-winner).

THE PARTITION PIN (the issue's test #1): every failing RUN row lands in
exactly ONE class — the sum of per-row class counts equals the failing-row
count, asserted over a fixture mixing all classes. Boundary rows never
enter results, so the partition statement is untouched by class 4.

THE CLASS-5 COPY LAW (the issue's test #2): class-5 rows expose NO
tag-tuning affordances — the FE card renders the access pointer only.

## Wiring — explainSuiteFailures (additive)

The explain payload GAINS failure_classes (the map) + failure_rows (the
per-row partition). failure_classification (the four-way accounting)
STAYS — incremental over the existing machinery, every existing consumer
untouched. The explain fetches the suite doc (one query by repo+suite_key)
for payload.boundary → ctx.boundaryRows. Span attribute
okf.headsuite.failure_classes (total failing classified). Verbose
structured log head-suite.explain.failure_classes (per-class counts).

## FE — the Explain Failures section (suites tab)

Six class cards render from failure_classes (present → grouped; absent →
the section renders exactly as today, honest absence). Per card:
non-technical headline (i18n), count, evidence lines (query + the class's
measured field), and the action:
- 1 → points at the ranked steal pairs (existing chips; no new affordance)
- 2 → the removal chips (existing)
- 3 → the collision cards (existing)
- 4 → boundary pointer copy (+ class histogram)
- 5 → "fix access" pointer to the Access panel — NO tag affordances
- 6 → scope-split pointer copy
The old one-line four-way summary stays above the cards.

i18n: all keys land in ALL 14 locales (verbatim strings, the standing rule).

## Tests (RED-first, every one watched failing)

- __tests__/head-failure-classes.test.js (new): the precedence table per
  class; the partition pin over a mixed fixture; junk-row tolerance; error
  rows never classified; claimed negative with veto NOT self-sabotage;
  legacy rows (no intended_carrier) still classified; boundary histogram.
- head-suite-service.test.js: explain payload carries failure_classes +
  failure_rows; failure_classification unchanged; suite-doc fetch feeds
  ctx.boundaryRows; no suite boundary → class 4 count 0 + absent rows.
- testing-lab-dialog.test.js (#2338 describe): cards render per class;
  class-5 card has no tag chips; honest absence (no failure_classes → no
  cards, old line intact); evidence fields on the cards.
- Rename (post-rebase commit): the WI-5 describe flips to payload.boundary
  RED→GREEN; boundary row cls 'boundary'.

## Out of scope (this dispatch)

The LLM-advice legs (suggested_tags/pair_advice/sharpening — untouched);
boundary-row editing UI; sibling-carry derivation (the documented WI-5
asymmetry follow-up, deferred with #2340–#2345); the scope-split SEAM
itself (class 6 points at the existing split affordance).

## Wave sequence

1. (base 3a39ea4cc) story → RED → GREEN → commit the classifier + FE.
2. Train merges !1265 → rebase onto main → the rename commit RED→GREEN.
3. Push, MR, /code-review + /simplify + /security-review, coverage ≥
   baseline, local-build deploy + smoke, merge-ready on David's click.

## Deferred from this story

- the word "boundary" is ALSO the run-verdict term (lastRunSummary.boundary
  = the held/breached verdict over SCORED abstention probes) while the
  payload.boundary rows are the NEVER-scored migrated aspirational
  positives — the class-4 copy says "boundary set"; disambiguate in user
  testing if the two populations conflate.

- boundary rows in the suites tab's own list render (the card points;
  a full boundary-list UI is FE follow-up if the Lab wants it).
- the sibling-carry asymmetry derivation (WI-5's documented follow-up).
