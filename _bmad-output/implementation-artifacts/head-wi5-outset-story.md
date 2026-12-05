# WI-5 — the unanswerability gate at suite generation (carrier-aware out_set)

Issue: #2336 · MR: (this branch) · Base: 3a39ea4cc (the WI-6 merge)

## Problem

Aspirational frontmatter: a repository claims a subject class its concepts
don't carry (a primary-text repo advertising commentary); the suite
generator mints positives for the claimed vocabulary — and when the carrier
holds NO repository of that class, the rows are unanswerable by
construction and pollute the pass bar.

## The gate (one mechanism, code-owned)

Fires ONLY on a bound context (context-aware generation, #2061 E-7). A
deployment suite has no carrier to compare against and the behaviour is
unchanged (no `out_set` key, byte-identical rows).

- **The carrier topic map** — the siblings' frontmatter `topic` values
  (loadSiblingContext now returns them) PLUS the classes the generation
  LLM reports the under-test's own content as actually covering
  (`carried_classes`). The claim/carry distinction lives in that second
  half: the LLM reads the summary/content, so an advertised-but-uncovered
  class stays out of the map.
- **The classification** — the prompt tags every positive with a
  `subject_class` (the ONE class tag the query is about) under an
  UNANSWERABILITY RULE that names the map as the vocabulary. Code checks
  membership: class in the map → stays a positive; out → MIGRATES to
  `payload.out_set`.
- **The migration** — a reclassification, never a discard: the row is
  preserved (`kind: 'negative'`, `cls: 'out_set'`, `subject_class`,
  `intended_carrier: 'in'`, a reason naming the class), counted in the
  `head-suite.generate.out_set` log line + the `okf.headsuite.outset` span,
  and persists as `payload.out_set` (binding only — absent otherwise, the
  same honesty rule as the context snapshot).
- **The run never scores them** — `payload.out_set` is outside
  `positive`/`negative`, so the pass bar stays honest; the boundary rows
  are the population the Lab's boundary machinery (WI-7, #2338) consumes.
- **Fail-soft** — unlabeled positives STAY positives: the gate moves only
  rows it can classify. No new numeric knob (membership, not cosine).

## Fixture (synthetic, the family rule)

Carrier whose map lacks class X (`commentary`); the under-test claims X;
candidates reference X. Control: a sibling carrying X keeps them positives.

## Tests (RED first — watched failing)

The migration test + the prompt-vocabulary test failed RED for the right
reasons (all positives kept; no map in the prompt). The three controls
(unlabeled fail-soft, no-binding unchanged, X-sibling keeps) pass trivially
pre-impl and become load-bearing at GREEN — they pin that the gate never
over-fires. 160/160 in the suite; full okf-server 2876/2876; coverage
89.5 (baseline series 89.47–89.50, head-suite 87.26 up from 87.07).

## Out of scope (this dispatch)

Scoring the boundary rows (the run/boundary verdict is the Lab's pairing
machinery, #2338); the FE surface for `payload.out_set` (data-only here —
the suite rows UI renders positive/negative as before); the removals half.
