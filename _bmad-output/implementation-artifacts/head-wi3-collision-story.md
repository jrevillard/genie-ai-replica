# Story — #2334 (WI-3): Forbidden-collision detector — deterministic, no LLM

**Evidence (issue #2334):** a repository's own `forbidden[]` list can eat its good
queries — token/lemma collision between a forbidden tag and legitimate query
vocabulary (shape: forbidden cosine ≈0.58 against queries that should pass). The
advisor only sees the veto AFTER the kill; nothing warns the curator that a tag
they added is aimed at their own subject's vocabulary.

## Security baseline (recorded BEFORE any modification, 2026-12-03)

Baseline ran over the five anchor files on fresh origin/main (ab6b3a131): **no
HIGH or MEDIUM findings at ≥0.7 confidence**. Load-bearing invariants this story
preserves:

- Every AQL query keeps bind parameters — the detector is PURE (no DB, no LLM);
  the standalone read pins `doc.repo_id === repoId` before returning (the family's
  anti-enumeration 404).
- The new route carries `requireRepoScope('repo_id','read')` like its explain-GET
  siblings — a read of run data the caller can already read via
  `GET .../runs/:run_key`.
- No new dependency, no secrets, no filesystem, no eval. The reword dictionary is
  a module constant (code-owned data, not user input).
- Known baseline observation (below threshold, fixed when the path is next
  touched): the rival legs read rival repos without caller authz
  (`head-suite-service.js` pair_advice loop) — WI-2's territory, recorded there.

Verdict: no new vulnerability class. /security-review + /code-review (high) run
on the full branch diff after implementation.

## Design

- **New pure module** `services/forbidden-collision-detector.js`:
  `tokenize(text)` (lowercase, split non-alphanumerics, drop a fixed English
  stopword set), `lemmatize(token)` (conservative: possessive strip, `ies→y`,
  `es` after s/x/z/ch, plain trailing-s — token-level, NEVER substring: "art"
  does not match "start"), `detectForbiddenCollisions(rows, forbiddenTags)` →
  cards[] `{forbidden_tag, colliding_queries[], max_cosine, proposal}`. A query
  collides when any tag lemma equals any query lemma (token-to-token).
  `max_cosine` is MEASURED — the max `forbidden_cosine` the run recorded on the
  colliding rows, null when none recorded. `proposal` = `reword` (the colliding
  lemma has a variant in the fixed noun-variant dictionary → swap it in the tag)
  or `flag` (human decision). Pure functions only — the LLM law (fail-soft) is
  satisfied trivially: nothing here can fail on a model.
- **Explain-time integration** (`explainSuiteFailures`):
  `out.forbidden_collision_cards` computed right after the frontmatter read,
  BEFORE the empty-run early return — the card is an early warning on PASSING
  queries too; a clean run with a latent collision still carries it. Fail-soft:
  a detector throw degrades to `[]` with a warn log, never a broken explain.
- **Standalone repo card**: `GET /okf/repos/:repo_id/routing-forbidden-collisions`
  (`read` scope), optional `?run_key=` (named run pinned to the repo — a key from
  another repo is 404, anti-enumeration); no run → 200 with `cards: []` + note
  (nothing measured ≠ collisions absent). Service fn `forbiddenCollisionCards`
  follows the explain/steal-matrix shape.
- **Frontend**: none in WI-3 — WI-7's class-first panel renders the cards
  (class 3, "reword card"). The card DATA contract lands here so WI-7 consumes a
  pinned shape.

## Acceptance (issue tests — the bar, not a ceiling)

1. Collision case detected: forbidden tag whose lemma equals a noun common in ≥3
   PASSING queries → one card, 4 colliding (3 passing + 1 lost), `max_cosine` =
   the fixture's expected value (0.58 the issue's number appears as a row's
   recorded cosine; the card's max is measured at 0.61 from the lost row).
2. Zero false cards on the control repo (clean lexical separation).
3. Pure-function unit tests; lemma matching NOT substring ("art" not in "start";
   'art' query still matches).
4. Plural lemma: 'songs' ↔ 'song'; 'cities' ↔ 'city'.
5. Stopword safety: 'law-of-the-sea' does not collide on "the"/"of".
6. Proposal: dictionary variant → reword card; unknown lemma → flag card.
7. Explain payload carries the cards; empty forbidden list → []; clean run with
   a latent collision still warns (computed before the early return).
8. Standalone: named foreign run_key → 404; no run → 200 empty + note; fixture
   run → cards with measured cosines.

## Verification record (2026-12-03)

- TDD: every contract watched RED first (detector module missing;
  `forbiddenCollisionCards is not a function`; cards field undefined;
  `routingForbiddenCollisions` undefined) then GREEN.
- Suites: detector 11/11; head-suite-service 130/130; controller surface 100/100;
  full okf-server 2804/2804 (melt import-order excluded — environmental, the
  bare `node -e` child cannot resolve axios in a fresh worktree; CI runs it with
  real node_modules).
- Coverage: 89.24/76.71/90.47/90.68 — above the pre-wave baseline on all four.
- Prettier clean on all seven touched files; `node --check` on the four source
  files. Local eslint cannot load cross-tree (flat-config base path) — CI lint is
  the authoritative gate (documented precedent).

## Bookkeeping

- CHANGELOG under [Unreleased]/Added.
- MR `feat/okf-head-collision-detector` → main, `Closes #2334`, squash via
  merge-mr.js at merge time. Local build deploy + smoke before merge (standing).

## Fix round (2026-12-03 — /code-review high + CI lint)

/code-review (high) returned 2 Important + 2 nits; CI lint failed on one
`no-useless-assignment`. All four findings FIXED (each RED-first), plus the
lint fix:

1. **Important — unknown repo answered 200 empty**: `forbiddenCollisionCards`
   now runs the family's `getById(repoId, { authz })` pre-flight; a missing
   repo is `REPO_NOT_FOUND` 404 like every sibling, and the caller's authz
   rides the read. Test: ghost repo rejects 404; getById receives `{ authz }`.
2. **Important — non-ASCII fragmentation minted false cards**: `tokenize`
   now diacritic-folds (NFD + strip combining marks + ß→ss) and drops
   single-character fragments ('número' no longer becomes ['n','mero']); the
   stopword set gained the highest-frequency true function words of the other
   first-class locales (es/pt/fr/de) — 'ley de acceso' can no longer collide
   on 'de'. Real accented collisions still match ('gestión' ↔ 'Gestión de…').
3. **Nit promoted to contract — only positives collide**: a tag covering
   failing NEGATIVES is the tag WORKING (the advisor proposed it for exactly
   those rows). `colliding_queries` is positive-only, `max_cosine` is measured
   over positive rows only, and the negatives a tag rightly covers ride as
   `negatives_covered`. A tag colliding with only negatives mints NO card.
4. **Nit — proposal normalization**: `proposalFor` now derives words with
   tokenize's apostrophe-edge strip, so a quote-wrapped tag still recognizes
   its own lemma and rewords ('art' quoted → 'artwork').
5. **CI lint** — `no-useless-assignment` on `let run = null` (every path
   overwrote before read): dead initializer dropped.

Re-verified: detector 16/16, head-suite-service 132/132, surface 100/100;
full okf-server 2811/2811 (melt exclusion unchanged, environmental); coverage
89.25/76.72/90.48/90.68 — above baseline; prettier clean.

## /simplify round (2026-12-03 — 4 angles, 8 applied, 1 skipped)

Applied (behavior-preserving, suites re-verified green after every step):
- ONE `splitWords` primitive — tokenize and proposalFor shared a
  hand-copied fold/split/strip pipeline whose drift already bit once (fix
  round #4); the invariant now holds by construction.
- ONE `lostPositive` predicate — the detector module OWNS the #2303
  lost-positive rule and explainSuiteFailures's positiveKills filter calls
  it; the cards and the failure classification can no longer disagree on
  what "lost" means.
- The family's bare `getById(repoId, { authz })` pre-flight — reuse
  verified getById THROWS the canonical REPO_NOT_FOUND 404 and never
  resolves null, so the added null-guard was a dead branch kept green by a
  mock; the ghost test now mocks the throw itself.
- `Promise.all` for the independent run-query + frontmatter read (one
  round-trip of latency per card request); dead `SORT/LIMIT` off the
  named-run query (a key equality matches at most one doc); the dead
  fallback arm in proposalFor's flag branch dropped (proof: a minted card
  guarantees every tag lemma traces to a word); the tags guard runs before
  the O(rows) filter; the duplicated 'los' stopword removed; the two test
  seed builders delegate to ONE makeRunDoc.

Skipped (out-of-diff, deferred to WI-1): extracting latestRun/loadRunDoc
helpers — the consolidation touches three PRE-EXISTING call sites
(loadRivalLatestPositives, beginRecommendTagSet, the advisor list); WI-1
adds steal-matrix queries of the same shape and consolidates the trio
there.

## Security review record (2026-12-03, post-implementation)

The /security-review on the FULL branch diff (3 commits): **no HIGH or
MEDIUM findings at ≥0.7 confidence — the diff introduces no new
vulnerability class.** All five categories clean: bind-parameter-only AQL
(both new queries), the route carries requireRepoScope('repo_id','read')
byte-identical to its GET siblings, the getById(authz) pre-flight throws
the canonical 404, anti-enumeration holds on both run paths, the module is
pure, no secrets, no injection sinks, no PII in the new log lines.

One below-threshold note was FIXED rather than argued: the
`NOUN_VARIANTS[lem]` lookup could resolve a prototype-inherited value for
a tag literally named 'constructor' (garbage in a JSON field, no execution
sink). Now an own-property check; the tag flags for a human. The RED state
is proven by evidence: the old lookup resolves 'constructor' to
`function Object() { [native code] }` (a garbage reword); the guarded
lookup flags. Detector suite 17/17.

npm audit (okf-server, --omit=dev): 45 PRE-EXISTING advisories (41
moderate / 3 high / 1 critical — the @opentelemetry/sdk-node chain,
cross-spawn, xlsx), all in the existing lockfile; this wave adds ZERO new
dependencies. These belong to the CVE-remediation playbook's monthly loop,
unchanged by this diff — documented, not silently ignored.

Local build: okf-server rebuilt from the branch (marker + route gated),
redeployed, smoke #2334 PASS on live data — the venue repo had a run, so
the detector minted 2 REAL cards (contract shape validated per card:
forbidden_tag/colliding_queries/negatives_covered/max_cosine/proposal)
plus both 404s (named missing run, unknown repo).
