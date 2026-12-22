# Story — #2201: the RAGAS picker follows the evaluation context's carrier

**Evidence (the issue, 2026-11-26):** "The RAGAS Benchmarks tab has an
Evaluation Context selector (`contextId`) that binds the suite to a context
— but choosing a context does NOT change which repositories are
pre-selected. The operator must hand-pick repositories and can easily mint
a suite whose `repo_ids` disagree with the context's carrier — the exact
mismatch the context-native machinery (MR !1057 / #2102) exists to prevent:
the suite's pairing then reports unexpected tiers, or rows skip with
`pool_evaporated`."

## The gap

The Lab could name a principal and measure something else. Two facts made
that possible:

1. **The selection was never derived.** `mounted()` seeds
   `selectedRepoIds = [currentRepoId]` and nothing else ever touched it. The
   context picker (`contextId`) and the repository picker were two
   independent controls that never met.
2. **The surface carried only a COUNT.** `evalContextSurfaceMixin` reads
   `ctx.resolved.repos.length` — how many repositories a context reaches.
   The IDS, which are what a picker needs, were in the payload
   (`resolved.repos[].repo_id`) but no surface read them.

**What the server does with a bound context** (`ragas-suite-service.js`,
`beginSuiteGeneration`): the caller's `repo_ids` are REPLACED by the
carrier's — "the POOL is the carrier's when the suite is minted FOR a
context — the caller's `repo_ids` are REPLACED, not merged with it. A
caller may not widen the corpus beyond what the context names." So the
operator's hand-picked list was not even the thing that would be measured.

## The model

| fact | owner | weight |
|---|---|---|
| which repositories the context measures | the server (`resolved.repo_ids`) | the selection follows it |
| which of them can be measured | the server (`availability.verdict`, #2202) | the intersection |
| the repository under test | the panel (`repo.repo_id`) | always included — it is the attribution anchor |
| a manual override | the operator | survives a background load; dies at the next context change |

**The derivation.** `contextDerivedSelection` = the carrier's MEASURABLE
repositories + the repository under test (first). The current repository
is not a choice — its checkbox is disabled by contract — but it is always
the subject of the measurement, so it is always in the selection.

**When the derivation runs.** On an explicit context change
(`watch: contextId`). The carrier arrives from the picker as its own
event, and the context id as the model update; the watcher fires on the
next tick, by which time the new carrier has landed. A background load
(the catalogue, the repository list) re-derives ONLY when the operator has
not touched the selection — the same discipline the metric selection
follows (`metricsTouched`).

**The refusals, stated before the click.** Each one is a 409 the operator
would otherwise meet with no way to act on it:

| reason | the server's refusal |
|---|---|
| `current_unavailable` | 409 `RAGAS_REPO_UNAVAILABLE` (the subject cannot be measured) |
| `current_out_of_carrier` | 409 `UNDER_TEST_OUT_OF_CARRIER` (the subject is not in the carrier) |
| `carrier_unmeasurable` | 409 `RAGAS_REPO_UNAVAILABLE` (the corpus IS the carrier, so one unmeasurable member refuses the whole generation) |
| `carrier_empty` | 409 — the corpus would be empty |

They are a LIST, not one code: an operator can be wrong in more than one
way, and each fact gets its own sentence.

## What was delivered

- **The catalogue carries the carrier's IDS** — `listContexts()` projects
  `resolved.repo_ids` onto every context. The projection is ADDITIVE: the
  stored document is untouched (the carrier's rows stay the authority —
  `carrierOf` reads them), and a document with no resolution answers with
  an empty list rather than `undefined`.
- **The surface reads them** — `evalContextSurfaceMixin.contextCarrierIds`
  prefers `resolved.repo_ids`, falls back to `resolved.repos` (an older
  catalogue document), and then to a suite's frozen snapshot (`repos`).
- **The panel derives** — the selection, the intersection with
  availability, the manual-override flag, and the refusal list.
- **The panel says** — a hint under the context picker ("the selection
  follows this context's carrier; changing the context re-derives it") and
  one line per refusal.

## The boundary with #2202

#2202 owns the AVAILABILITY of a repository (can this one be measured, and
if not why). #2201 owns the SELECTION (which repositories the operator is
looking at). They meet in exactly one place: the intersection — the
carrier's repositories that #2202's verdict says are measurable.

The carrier rule itself is NOT re-implemented here. The server answers it
with the pairing tiers (409 `UNDER_TEST_OUT_OF_CARRIER` on the run path);
the panel answers it for the picker, where the bound context is known.

## The ship checklist

- [x] The catalogue carries `resolved.repo_ids` (server test).
- [x] The surface reads the ids in all three shapes (mixin test).
- [x] The selection is the carrier ∩ available + the subject (panel test).
- [x] A manual override survives a background load and dies at a context
      change (panel test, through a real checkbox event).
- [x] Every refusal has its own line, and the Generate button is disabled
      (panel test).
- [x] The hint names the carrier's size (panel test).
- [x] UI strings in all 14 locales (the locale-consistency contract).
- [x] The live round: the local build carries the wave and the picker
      shows the carrier's selection.

**The live round, measured 2026-11-29.** The wave is deployed on the local
build (the server projection, the mixin and the panel). The browser proof
(`tests/e2e/okf/__smoke2201.spec.js`) shows the picker carrying the
carrier: the hint under the context picker names the carrier's size ("the
selection follows this context's carrier — 1 repositories"), the selection
is the carrier PLUS the repository under test (the attribution anchor, and
the only entry whose checkbox the panel disables), and a subject OUTSIDE
the carrier leaves Generate disabled with the refusal stated. The server's
own carrier ids were read back and match what the panel derived.
