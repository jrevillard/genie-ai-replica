# Story — #2200: the RAGAS repo picker renders the whole catalogue

**Evidence (2026-11-26, 33+ repos):** the Benchmarks tab showed 25 checkboxes,
no more; the OPEN repository could be missing from them entirely while
`selectedRepoIds` still carried its id invisibly. Three causes: the hard
`.slice(0, 25)` in `loadRepoChoices()`; seed-before-load with no reconcile;
`repoOkfService.list()` sending no cursor — the store held only the first
server page (default 50), so past 50 repos the drops happened upstream of
the panel.

## Delivered (TDD — five pins watched RED first)

- **`repoOkfService.list()` follows `next_cursor`** with a hard cap
  (LIST_PAGE_CAP = 20 pages at limit=100 → a ~2,000-repo ceiling). Hitting the cap
  `console.warn`s (verbose-logging rule — never a silent drop). The legacy
  bare-array body still terminates in one request; the `{items}` unwrap
  (dashboard regression) is preserved. ONE production caller (the store's
  `fetchRepos`) — every consumer now sees the full catalogue. The pattern
  mirrors the okf-server conformance controller's bounded loop.
- **The cap is gone from `loadRepoChoices()`** — every fetched repo renders.
- **The current repo is always present**: injected at the TOP of
  `repoChoices` when the store list omits it (the template's 'current'
  pill + disabled checkbox already handle the rest), and the seeded
  selection is RE-ASSERTED after the load resolves — the mounted() seed
  runs before the await, so a mid-load clear cannot strand the mandatory
  selection.
- **The picker list is scroll-bound** (max-height 180px + overflow-y) —
  the visible delta of rendering 33+ checkboxes in the same space.

## Acceptance

- 31 rows render from a 30-row store + current repo (pin), including the
  injected current repo badged 'current' at the top when the store omits
  it (pin).
- The selection re-asserts after load (pin).
- The service follows the cursor across pages (pin), single-pages when
  there is no cursor (pin), caps + warns (pin), and terminates on the
  legacy array (pin).
- >50 repos: the cursor-following service IS the proof — the panel renders
  whatever the store holds, and the store now holds every page. Live check
  on the venue (33 repos, 1 page) rides the smoke pass; the 2-page shape is
  pinned at the service boundary.

## Non-goals / fences

- The picker's existing filter (current + HEAD clones when a repo is open;
  everything when not) is the panel's design — untouched.
- No virtualization: the issue virtualizes "past a few hundred"; the
  scroll bound plus the 2,000-repo service cap (20 pages x limit=100)
  keeps this MR minimal. If a venue ever approaches the cap the service
  warns and the cap is the visible place to revisit.
- okf-server: the endpoint already pages and the conformance controller
  already models the bounded loop — the ONLY server change this wave
  carries is the catalogue's VERSION (the merge with #2193, below), which
  is opt-in and leaves the list's own query untouched.

## Review round (/code-review high — 6 findings) + security (empty)

SECURITY: empty findings list (the cursor is encodeURIComponent-ed into a
fixed-endpoint query VALUE — no host/protocol/path control; the injected
current-repo object renders through escaped interpolation; the loop is
bounded regardless of server output).

ADOPTED (three pins added, watched red first):
- A mid-loop page failure used to discard every page already fetched
  (re-creating the missing-repos symptom silently): pages in hand now
  resolve with a warn — only a FIRST-page failure throws into the
  caller's error path.
- Every page now sends limit=100 (the conformance controller's pattern):
  half the round-trips, the cap ceiling 2,000 repos.
- The cap warn fired on an exact-multiple boundary (the server sets
  next_cursor on every FULL page): the loop now probes ONE more page —
  a real truncation warns, a boundary does not, and the probe's page
  rides along.

DISPOSITIONED:
- The sibling's truncated flag (getConformanceDebt returns one): the cap
  here is a runaway guard for a state no venue approaches (2,000 repos),
  the warn is the signal, and a flag would ripple the return shape
  through the store and every list consumer for an unreachable state.
- The post-load re-assert 'defends a state nothing creates': the ISSUE'S
  OWN fix shape names the reconcile explicitly ('re-assert its selection
  AFTER the list load resolves') — the pin proves David's acceptance.
- The raw 180px max-height: height BOUNDS in this component family are
  raw by precedent (640px rail, 340px access panel, 60vh dialog); the
  padding rides the scale (var(--space-xs)).

Test-infra note: setup.js installs a file-lifetime jest.fn for
console.warn — spyOn on it leaks history across tests; the cursor
describe asserts on the shared mock with mockClear per test.

## Live verification (local build, 2026-11-27)

Playwright smoke against the rebuilt local build (the #2200 runtime files
copied into `C:\Dev\builds\main`, frontend container rebuilt):

```
[smoke #2200] venue repos=13 picker rows=13
[smoke #2200] current repo e057868b-b580-4e44-aac0-db2fed25187f visible, checked, disabled, badged
  ok 1 [chromium] › smoke #2200: the picker renders the whole catalogue, current repo first (5.4s)
```

- **rows == repos (13 == 13)** — the picker renders EVERY repo the list
  endpoint returned: the `.slice(0, 25)` cap is gone and the store's cursor
  -following reaches the end of the catalogue.
- **the current repo is present, checked, disabled and badged** — the
  injection + post-load reconcile hold on a LIVE venue, not only in the
  component test.
- The assertion is RELATIVE (`rows === repos.length`), so it holds whatever
  the venue's repo count is. The count itself (13 today, 33 when #2200 was
  filed) is live data and is only a precondition — never the claim.

Smoke-harness corrections made while getting this green (the spec, not the
product): the Testing Lab button is a SIBLING of the card button inside
the `okf-studio-card-<id>` wrapper (`okf-studio-repo-<id>` is the card
button itself, so a locator scoped to it can never match), and the picker
lives in the "RAGAS Benchmarks" TAB — the dialog opens on "Head", and the
ragas pane carries no test id of its own, so the panel's own root id
(`ragas-panel`) is the anchor.

## The merge with #2193 — the catalogue's VERSION

#2193 (the dashboard's conditional poll) and this wave (the
cursor-following catalogue) both rewrite `repoOkfService.list()`, and they
meet on ONE contract — the catalogue's VERSION:

- this wave's `list()` follows the endpoint's cursor, so the catalogue
  spans PAGES;
- #2193's poll asks the server ONE question — "did the catalogue change?"
  — and revalidates ONE url.

Taken naively, the poll revalidates page 1 only: a repository whose state
changed on page 3 is never seen, and the dashboard card never flips — the
exact symptom the poll exists to remove. A validator over ONE page cannot
answer a question about the WHOLE catalogue.

So the SERVER answers it for the whole authorised set. The list route
computes the catalogue's VERSION when the caller asks for it — a hash over
the `(repo_id, _rev)` pairs AND the per-repo concept counts, computed IN
the database (SHA512 over the sorted parts, so nothing but the hash
crosses the wire).

`_rev` is the signal because ArangoDB stamps EVERY write with it — a
lifecycle change, a frontmatter write, a drain flag — so no writer can
slip past by forgetting to restamp `updated_at`.

THE COUNTS are in the marker because the list's body is a function of TWO
collections: the repository documents AND the per-repo counts read from
`okf_concepts_meta` (`concept_count`, `failed_count`, `indexing_pending`
— the ones the card renders). A concept's `index_status` flips when the
drain indexes it, and NOTHING writes a repository document then: the
drain's per-concept callback touches the meta rows alone. A marker over
the documents alone would certify a body whose counts had changed — the
poll would answer 304 and the card's counts would freeze for the whole
drain. MEASURED on the local build (2026-11-29): the marker costs 6-7 ms
for 13 repositories and 9,515 concept rows (3 ms for the documents
alone), and it MOVES when a concept's status flips — both measured
against the running database, not inferred.

The marker is stamped as the response's validator, so:

- a revalidation carrying it is answered **304** — the answer "no
  repository changed", for every page of the catalogue;
- an unchanged catalogue **never fetches a page**: the marker alone
  answers it.

The validator is WEAK — `W/"<marker>"` (RFC 9110 §8.8.3.1). The marker
identifies the CATALOGUE, not one representation of it: the same marker
rides a first page of any limit, and those bodies differ. A strong tag
would claim two different representations are byte-identical, and they
are not. The COMPARISON is the RFC's weak one too (§13.1.2): `W/"abc"`
and `"abc"` name the same entity, so a validator that arrives in the
other strength still answers 304. The helper's comparison and the
route's are the SAME function (`lib/conditional-get`'s
`matchesIfNoneMatch`), so the two paths can never disagree about what
"the same validator" means.

The ORDER is load-bearing: the marker is computed BEFORE the page is
fetched, so it is never NEWER than the body it certifies. A write landing
in that window leaves the marker stale — the poll re-reads once, one
redundant round trip — and never leaves it fresh, which would certify a
body that missed the write.

The LIST stays ONE query. The marker is OPT-IN ON THE SERVER
(`?catalogue_version=1`) and only the FIRST page asks — it is a property
of the catalogue, not of a page. The CLIENT asks on every first-page read
(one URL builder serves the poll and the wizard/editor/picker alike, and
the poll's validator must be the MARKER's), so those readers pay the
marker's scan: measured at 6-7 ms on the venue's data, against a list
read that already scans the same collections three times for its counts.

A CHANGE costs ONE request for page 1: the revalidation already fetched
it, and it is handed to the walk as its seed (a change used to fetch page
1 twice — once to revalidate, once to walk).

| fact | owner | why |
|---|---|---|
| the catalogue spans pages | this wave's `list()` | the marker covers the WHOLE set |
| the poll asks ONE question | #2193's `listConditional()` | one revalidation, one url |
| the server answers for the whole set | `repository-service.catalogueVersion()` | computed over every authorised repo AND its counts |
| a change hands back the WHOLE catalogue | the merged `walkCatalogue()` | the store recomputes its lanes from it |
| one walk, one unwrapping, one validator shape | the merged `walkCatalogue()` | a second copy drifts |
| one comparison for "the same validator" | `lib/conditional-get.matchesIfNoneMatch` | the route and the helper cannot drift |

## The review round (/code-review high + /security-review) — the fixes

The resolution was reviewed in FULL (both rounds against the LANDED tree,
not the diff's description). Every finding is resolved:

| finding | the fix |
|---|---|
| the marker covered the documents but NOT the counts the body carries — a 304 could certify a body whose counts had changed | the counts ride the marker (above) |
| the marker could hash the rows in any order (the determinism the scheme rests on was unpinned) | the pin asserts the SORT — and a marker that drops the sort is a mutation the pin kills |
| the client's pins used a tag form the resolution never produced | the resolution stamps a WEAK tag (RFC-conformant for a catalogue-level validator) and the pins use the production form |
| `If-None-Match` was compared with EXACT equality — a tag in the other strength missed the 304 and the poll re-read the whole catalogue every tick | the RFC's WEAK comparison, ONE function for both paths |
| a change fetched page 1 twice | the revalidation's page is the walk's seed |
| the server's "opt-in" comment claimed the wizard/editor/picker pay nothing — they do | the comment now says what the client actually does, with the measured cost |

The security review found **no CRITICAL and no IMPORTANT finding**: the
marker is computed over the CALLER'S OWN authorised set, in the database,
with every dynamic value bound, and nothing but the hash crosses the
wire. Its three MINOR findings were the counts, the ETag's strength and
the unindexed scan — all addressed above or measured and accepted.

The pins are MUTATION-CHECKED: 14 mutations, 14 killed, 0 survived
(`tooling/mutate.js` + `tooling/mutation-check.sh` — the list computing
the marker, the marker ignoring the authorised set, the empty set
certifying something, the marker forgetting the revisions or the sort or
the counts, the route answering 200 instead of 304, the page fetched
before the 304, the marker computed without the flag, the helper ignoring
the explicit validator, the comparison exact again, the route stamping a
strong tag, the client dropping the version parameter, the client
fetching page 1 twice).

The resolution is written once, asserted, parse-checked and
mutation-tested: the pins go RED when the revalidation stops at page 1,
when the marker is dropped, and when the poll reads a partial catalogue as
whole.

## The /simplify round — four reviewers (reuse, simplification, efficiency, altitude)

The resolution's diff was reviewed for QUALITY (not correctness — that was
/code-review's round, above): what is duplicated, what is wasted, what
special-cases what should be general. Adopted:

| finding | the fix |
|---|---|
| the route hand-rolled the early 304 and built the entity tag in two places | `lib/conditional-get` owns the WHOLE mechanism — `entityTag` (the format), `matchesIfNoneMatch` (the comparison) and `sendConditionalLazy` (the ORDER: the route hands the body over as a THUNK, so the comparison happens before the page is fetched). The validator is an ARGUMENT, so "the marker is computed before the body" is structural, not discipline |
| the catalogue's version copied `list`'s authorisation preamble (the type check, the two filters) — a third copy of a rule that must never drift | ONE definition (`assertAuthzSet` + `scopeFilters`), used by `list`, `getById` and the catalogue's version. The catalogue's version now REFUSES a wrong-typed authz (pinned, and mutation-checked): it is the read that would leak |
| the marker read `okf_concepts_meta` by repository without ensuring the index every sibling reader of that collection ensures first | `ensureTreeIndex` before the query — the marker reads the WHOLE authorised set on every poll, so it is the one read in this service that scales with the corpus |
| the list's three count attaches ran one after another | they run together (`Promise.all`): one round trip's latency instead of three |
| the client carried a dead module-map read-back, a write-only `url` in the per-stage state and a redundant legacy-array branch; the three "unchanged" answers differed only in their validator | all gone; the three answers share one shape |
| the list's note said only the poll's path calls the marker, and the route's said the marker covers the `(repo_id, _rev)` pairs | both corrected to what the code does — the client asks on every first-page read, and the marker covers the COUNTS too |

Skipped, with the reason:

- **a dedicated version endpoint** (altitudes) — a redesign of the API
  contract: it changes what the route answers, adds a round trip per change,
  and the wave's contract was reviewed and signed off as sound;
- **one definition of the counts** (altitudes) — the shared definition
  would move the marker off the database-side hash, and the counts for the
  whole authorised set would cross the wire on every poll (30k rows on a
  10k-repository deployment);
- **one validator channel on the client** (altitudes) — the dual channel
  (the ETag and the body marker) is the defence against a proxy that
  strips the header; one channel would make the poll re-read the catalogue
  every tick in exactly that case;
- **sharing the counts between the marker and the list** (efficiency) —
  the same wire cost as above; the list's own three attaches now run
  together instead, which measured faster than the single grouped query
  the reviewer proposed (4.80 ms against 5.31 ms);
- **the marker as an opt-in per call site** (efficiency) — the flag would
  make the poll's validator depend on a call site, and the failure mode (a
  poll with no validator re-reads the whole catalogue every tick) is worse
  than the 6-7 ms it saves;
- **the state in the Vuex module instead of the service** (simplification) —
  a design call on the store/service boundary, not a mechanical edit.

MEASURED against the running ArangoDB (13 repositories, 9,515 concept rows):
the counts leg is **SCOPED** — one authorised repository returns one group,
all thirteen return thirteen — so the marker depends on the caller's own
set and on nothing else (the reviewer had flagged the possibility of a full
collection scan; it is not one).

The pins are MUTATION-CHECKED: **15 mutations, 15 killed, 0 survived** — the
list above plus the catalogue's version opening its scope to a wrong-typed
authz.

## The landing's own tooling — two hazards this round removed

- The landing's patcher applied the resolution's server half by HAND-WRITTEN
  REGIONS, and every change to the resolution broke an anchor — silently,
  until the completeness check caught it. It is now a **three-way merge**
  (ours = the tree, base = the resolution's base, theirs = the resolution):
  a merge has no anchors to break, and a conflict is REFUSED rather than
  resolved automatically.
- The landing's client came from the generator's own **templates** — a
  duplicate of the contract, and after this round they were STALE: the
  landing carried a client the worktree did not have. The generator now
  EXTRACTS the pieces from the worktree's own file, and the rehearsal
  ASSERTS that the landed tree's client IS the worktree's client, byte for
  byte.

**Landing order:** #2193 lands first; this wave's branch then carries the
merge with main (the resolution commit — the merged client AND the
server's catalogue version), and the MR merges on top of it.

## Ship checklist

- BMAD: this story rides the MR; the #2189 story's "Found mid-wave" section
  (graph edge scan) rides ALONG — it missed the previous squash (written
  post-commit) and its durable copies are main's commit message + MR body.
- CHANGELOG bullet under Unreleased → Fixed.
- GitLab: #2200 in-progress at branch cut; MR body `Closes #2200`; squash
  merge. Review rounds per the standing workflow.
