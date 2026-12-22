# Story: #2230 — concept delete: the cascade closes its gaps

**Date:** 2026-12-01 · **Branch:** `feat/okf-2230-concept-delete` · **Issue:** un/itu/genie-ai#2230

## What already shipped (Story #978)

The issue's headline requirements were mostly live already, verified
against main before writing a line:

- **The route** `DELETE /api/okf/repos/:repo_id/concepts/:concept_id`
  (admin scope) existed; **the lifecycle gate** (`assertWritable`) refuses
  serving/published repos (409 REPO_READ_ONLY — "retract it to make
  changes") and freezes during a drain (409 DRAIN_IN_PROGRESS) — exactly
  the issue's requirement 3, with the published-refusal reason.
- **The core cascade** removed the meta row, the graph SOURCE chunks, the
  HAS_SOURCE edges, the LINKS_TO edges and the ENTITY vertex, and wrote a
  `concept.delete` audit row.
- **The UI affordance** existed in three places (RepoEditor, the Import
  step, the Validate step) with confirm-first dialogs; the store action
  refreshes the concept lists.

Note on the issue's storage premises: topic links are NOT an
`okf_topic_links` collection — the run state lives on the repo document
(`topic_links`) and the links themselves are graph LINKS_TO edges plus
per-meta-row `links[]` author entries. The issue's "okf_topic_links both
directions" maps onto the LINKS_TO sweep (already shipped) plus the NEW
meta.links sweep below.

## The gaps this MR closes (TDD, RED first — measured)

- **G1 — reverse links:** every OTHER concept whose `links[]` named the
  deleted concept kept an entry whose target no longer existed (an edge to
  a ghost in the editor's graph view). One AQL UPDATE sweeps those entries
  (repo-scoped, self-excluded); the count rides the response as
  `reverse_link_rows`.
- **G2 — the concept's ingestion_log rows:** dataprep keys per-concept
  progress by `file_id == concept_id`; the rows stayed behind. The
  per-concept purge reuses the W8 repo-purge's SHARED-ID guard (the same
  concept_id in another repo keeps its log). `log_rows_purged` rides the
  response.
- **G3 — the audit names the repo's lifecycle state** (requirement 4:
  who, when, concept id, lifecycle at deletion time), best-effort — a
  registry read failure never fails an already-done delete.

`meta` removal already kills any claim state (`worker_claimed_at`,
`next_attempt_after` die with the row) — requirement 2b's "can never be
claimed" holds.

## Deferred with evidence (filed as the follow-up)

Head-suite/RAGAS-suite reference FLAGGING: the suites' storage was not
re-surveyed for this MR; a count-only flag needs the right collection and
a wrong guess would be worse than none. Follow-up issue tracks it.

## The proof

New suite `ingest-delete-cascade.test.js` (4 tests) at the
ingest-service boundary, asserting the REAL arangojs aql shape
(`{query, bindVars}` — the same shape the routes harness pins). RED
measured: G1/G2/G3 fail on the pristine service (no sweep queries, no
lifecycle state in the audit); the meta-miss contract already held. GREEN
with the routes + split-operation suites; full okf-server suite green.

## Live verification (deploy-time)

The OKF smoke harness exercises delete on a seeded repo; after this MR
the acceptance query (no orphan meta/link rows for a deleted concept) is
checkable live — the reverse-links sweep is visible as
`reverse_link_rows >= 1` in the DELETE response.
