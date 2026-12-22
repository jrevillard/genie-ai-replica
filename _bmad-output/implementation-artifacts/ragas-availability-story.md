# Story — #2202: the availability of a benchmark corpus member is shown, not inferred

**Evidence (the rectification plan, 2026-11-26):** "Availability not gated:
headless repos silently hidden (r.head filter), all others selectable
regardless of ingest/lifecycle/authorization; failures only surface
post-hoc as pairing skips."

## The gap

Two silent drops, on the same surface:

1. **The picker filtered.** `loadRepoChoices()` kept only the current repo
   and the repos with a `head` — `.filter((r) => !currentId || r.repo_id ===
   currentId || r.head)`. A repository without a vectorized head was not
   shown at all. The operator could not tell "not offered" from "not
   measurable".
2. **The corpus build skipped.** `buildCorpusDocuments()` does `if (!total)
   continue;` — a picked repository with no published chunks is dropped from
   the corpus SILENTLY. The suite was then minted over a SMALLER corpus than
   the operator named, and the shortfall surfaced later as a coverage number
   nobody asked for.

## The model (one authority, on the server)

`components/okf-server/services/ragas-availability-service.js` is the single
place that answers "can this repository serve as a corpus member right now,
and if not, why". The panel renders the verdict; the server refuses on it.
They can never disagree, because there is only one implementation.

| reason | when | block? |
|---|---|---|
| `not_in_carrier` | a context is bound and the repo is not in its carrier | yes |
| `not_ingested` | the repo was never drained — its concepts are in no graph | yes |
| `no_head` | drained, but the vectorized head was never built | yes |
| `serving` | the repo is serving: its graph is live and its content read only | **no — a note** |

**Why `serving` is a NOTE and not a block.** The codebase's own rule is that
a serving repository is READ ONLY — every content change refuses with 409
`REPO_READ_ONLY` ("retract it to change", `lifecycle-service.js:19-21`). But
measuring the LIVE corpus is exactly what a benchmark of the live system is
FOR: the repository is offered, and the operator is told ("retract it first
for a stable measurement") if they want a stable corpus instead. Blocking it
would refuse the normal case — the repository under test is serving by
definition.

**The order of the checks.** The carrier gate comes first: a repository
outside the bound context's carrier is not measurable whatever its own state
is, and that is the most specific answer the operator can be given.

## What was delivered

- **The service** — `assess` / `assessAll` / `unavailable` / `refusalFor`,
  with the reason set closed (a frontend mapping an unknown reason would
  render nothing at all — a silent gap in the very surface that exists to
  close silent gaps).
- **The server refusal** — `beginSuiteGeneration` refuses an unavailable
  pick UP FRONT: 409 `RAGAS_REPO_UNAVAILABLE`, naming the repository and its
  reason, BEFORE any suite doc exists and before the sidecar is contacted.
  The RUN path already refuses through the pairing gate (the same 409-family
  discipline, before any run doc) — the tiers are reused, not duplicated.
- **The verdict on the card** — `GET /okf/repos`'s summary projection carries
  `availability`, so the panel renders the server's answer instead of
  re-deriving one that could disagree with the refusal.
- **The picker** — every repository renders; an unavailable one is disabled
  and carries its reason; a serving one carries the note. The old filter is
  gone.

## Acceptance

- The service's reasons are pinned (15 pins): each reason, the order, the
  projection-length vector shape (#2191), the note-not-block rule, and the
  refusal's code/status/message.
- The refusal is pinned at the owner boundary (`beginSuiteGeneration`): a
  never-drained pick and a headless pick both refuse with 409, BEFORE any
  suite doc exists and before the sidecar is contacted.
- The card's verdict is pinned (`repository-service.list`): the summary
  carries it, and a drained repo with a built head is available.
- The picker is pinned (4 pins): every repo renders, an unavailable one is
  disabled and names its reason, a serving one is offered with its note, and
  a card with NO verdict is offered (an older server knows nothing — the
  server refuses with a reason if it cannot measure it).
- The i18n strings ship in all 14 locales (the locale-consistency contract
  requires the identical deep key set everywhere).

## The boundary with #2201

`not_in_carrier` is computed server-side (the binding is server-side) and
the SERVER refuses on it today. The PICKER can only show that reason once
the frontend knows the bound context's carrier — which needs the context
surface, i.e. #2201's dependency ("#2201 depends on #2202's availability
data + the surface extension"). #2201 then lands the carrier-default
SELECTION on top of the availability data this story delivers.

## Fences

- No virtualization of the picker: it is scroll-bound (180px), and the
  catalogue cap belongs to #2200's cursor-following service.
- The `okf-server` pairing tiers are REUSED, not forked: the run path's
  refusal is still the pairing gate's.
- The repository card gains ONE field (`availability`) — additive; the full
  document is unchanged behind `GET /:id`.

## Test-infra note

The three RAGAS suites' `getById` fixtures modelled a repository with no
ingest and no head — i.e. they implicitly modelled "any repository can be
minted over", which is exactly the gap this story closes. They now model a
DRAINED repository with a BUILT head, and the new pins cover the refusal the
fixtures used to paper over.

## Live verification (local build, 2026-11-27)

Deployed to the local build (the #2202 runtime files copied into
`C:\Dev\builds\main`, frontend + okf-server images rebuilt, both containers
recreated and healthy; the markers grepped INSIDE the running containers —
`RAGAS_REPO_UNAVAILABLE` + `availabilityService.assessAll` in the running
okf-server, `ragas-repo-unavailable` in the built frontend bundle).

Playwright smoke against the rebuilt local build:

```
[smoke #2202] venue repos=13 unavailable=0 (none)
[smoke #2202] venue repos=13 picker rows=13
[smoke #2202] no unavailable repo on this venue; disabled rows=1
  ok 1 [chromium] › smoke #2202: the picker shows every repo and says why one
    cannot be measured (7.6s)
```

- **rows == repos (13 == 13)** — every repository renders. The old filter
  dropped the headless ones SILENTLY; a shorter list here would mean the
  filter is back.
- **every card carries a verdict** — the smoke asserts an `availability`
  object on every row of the API response, so the panel renders the server's
  answer rather than re-deriving one.
- **disabled rows == 1** — the current repository, which is disabled and
  badged 'current' by the panel's own contract.
- **unavailable == 0 on this venue** — every repository here is drained with
  a built head, so the venue cannot exercise the unavailable rendering LIVE.
  That path is pinned by the component tests (the row is disabled and names
  its reason); the server-side refusal is pinned at the owner boundary.

## Ship checklist

- BMAD: this story rides the MR.
- CHANGELOG bullet under Unreleased → Fixed.
- GitLab: #2202 in-progress at branch cut; MR body `Closes #2202`; squash
  merge. Review rounds per the standing workflow.
- The branch is STACKED on #2200's branch (the picker rewrite is #2200's
  line, and #2202 edits it): it rebases onto `main` once #2200 lands, and
  #2200's commits drop out of the diff.
