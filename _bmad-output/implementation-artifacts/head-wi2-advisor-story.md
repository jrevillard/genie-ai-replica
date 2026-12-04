# WI-2 — Rival advisor extensions: removals + scope-tightening (#2333)

Story for MR feat/okf-wi2-advisor → main. Grounded in the WHOLE head-tuning
initiative (the 7-issue family; #2303's pair_advice contract is load-bearing;
#2061 knob resolution; #2335's ledger seam landed in main tip 91b577f46).

## Why (the initiative context)

The rival leg (#2303) proposes only forbidden-tag ADDITIONS — the prompt reads
"Propose UP TO 5 NEW forbidden tags". Two failure shapes are unreachable by
additions (the triage's verified premise): a rival advertising a subject class
outside its own family (a collection claiming its rival family's class), and
echo/flashpoint tokens needing REMOVAL. WI-2 completes the advisor: the rival
can be tuned DOWN as well as fenced.

## Deliverables (okf-server only)

(a) **Removal leg** — inside the existing per-pair loop, an LLM prompt
proposes UP TO 5 topics/entities to DROP from the rival. New guardrail
`guardRemovals(repoId, removals, opts)` in head-test-service beside
guardSuggestions: it re-embeds the virtual head WITHOUT the removed items and
refuses any degradation of the rival's own latest positives beyond ε.
(b) **Scope-tightening leg** — proposes a family-precise scope reword with a
MANDATORY `notes` rationale (admins approve reasons, not tags); validated
against the pinned scope vocabulary when the deployment pins one
(`OKF_SCOPE_VOCABULARY`, comma-separated; env read PER CALL — the #2061 lesson).
Both fail-soft per pair under `ADVISOR_MAX_RIVAL_PAIRS`.

## Design decisions

- **The simulation never writes.** `buildVectorizedHead` PERSISTS the head it
  builds — a guardrail that rebuilds through it would mutate the rival's
  routing mid-advice. `guardRemovals` computes virtual heads arithmetically:
  a field centroid is the MEAN of that field's tag vectors (the field weight
  cancels inside averageVectors), and the head vector is the default-weight
  average over present fields (topic 1.0, entity 0.7, keyword 0.5, summary
  0.5, scope 0.3 — read from frontmatter-service's FIELD_RANGES, exported
  additively; ONE source, no drifted copy).
- **Same-generation embeddings.** The current-vs-virtual comparison uses ONE
  fresh embedding pass for the affected fields' values (both sides of the
  delta embed in the same generation — mixing generations would measure model
  drift, not the removal's effect). The rival positives embed through
  `embedQueryBatch` — the PREFIXED query contract (1-8g-b: anything that
  simulates the gate must embed like the gate).
- **Per-item independent simulation**: each removal is measured as the only
  change against the current head; a degradation > ε rejects THAT item with
  the reason naming the degraded positive. ε = `OKF_GUARD_REMOVALS_EPSILON`
  (default 0.03; the family's parseFloat env pattern).
- **Never touches the forbidden list**: only topic/entity removals are
  accepted; a `forbidden` field proposal is rejected with the reason.
- **Payload additive** — `pair.removals` and `pair.scope` join the pair rows;
  nothing existing moves (#2303's contract holds; the run doc + redaction
  family untouched). Evidence for the future GUI apply path travels in the
  payload (the #2335 ledger obligation: the retro-instrumentation happens
  when the apply path exists; the advice already carries field/value + the
  run_key's query).
- The LLM legs stay fail-soft: each new leg has its own try/catch; a failure
  leaves the pair's note set and the loop continues.

## Fixture (synthetic, per the issue)

Two content families with overlapping vocabulary: a primary-text repo and a
commentary repo. The rival wins a stolen positive at ~0.001 margin because its
topics lexically echo the query frame; one rival topic is out-of-family
advertising. Concrete numbers in the issue are fixture expectations, not
deployment references.

## Tests (RED-first, watched failing)

- guardRemovals: a safe removal accepted; a removal that degrades a rival
  positive beyond ε rejected with the reason naming the query; forbidden-field
  and unknown-value removals rejected; missing embeddings rejected honestly;
  empty list short-circuits before any repo/TEI access; no head write.
- The legs: pair.removals minted + guarded against the rival's own positives;
  pair.scope carries proposed + notes, the mandatory-rationale rejection, and
  the pinned-vocabulary rejection; fail-soft per leg; the additions contract
  (proposed_tags/rejected/source) unchanged in the same run.
