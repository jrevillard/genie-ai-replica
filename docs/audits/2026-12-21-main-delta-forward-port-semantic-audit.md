# Forward-port semantic audit: main → feat/agentic-foundations/prd

- Issue: #3072
- Forward-port of main's delta since the audited snapshot `0cedb1952`
  (2026-12-20) onto `feat/agentic-foundations/prd`
- Audit date: 2026-12-21
- **Result: no lost behaviour on either side across the 285 delta files**
  (0 lost main refactor, 0 lost PRD feature). Every main-intent change is
  carried by the merged tree — directly, or through the hexagonal path it
  was dissolved into — and every PRD intent is carried: the kept
  `services/` shim layer, the run-lease host vocabulary, the ragas/head-suite
  lease-liveness stamps, the verbatim-body safe stringify, the
  frontmatter-history block, the read-path self-heal and the
  `stripLease`/`deleteGraceHours` getter postures.
- Per-file ledger (285 rows):
  `2026-12-21-main-delta-forward-port-semantic-audit.tsv`

## Premises verified

| Claim | Check |
|---|---|
| base `0cedb1952` | ancestor of `origin/main`, NOT of `origin/feat/agentic-foundations/prd` |
| merge-base PRD↔main | `13115c919` (pre-dating the audited snapshot — this is a FORWARD-port, not a plain merge) |
| main delta | 285 files (`git diff --name-only 0cedb1952..origin/main`) |
| conflict set | 63 files (`git merge-tree --write-tree --name-only --merge-base=0cedb1952 origin/main origin/feat/agentic-foundations/prd`) |
| delta composition | 139 main-only carried · 63 conflicts resolved · 57 both-touched (unions / side-picks) · 26 main-deleted paths kept on the PRD side |

## Method

Per file, the ledger classifies over blob identity:

```bash
git rev-parse 0cedb1952:<path>                       # base
git rev-parse origin/main:<path>                     # main intent (may be absent — deleted)
git rev-parse origin/feat/agentic-foundations/prd:<path>  # PRD intent (may be absent)
git hash-object <path>                               # merged result (the worktree)
```

Classes: `main-only delta carried` (139), `CONFLICT-RESOLVED` (63, each with
a hand-written note), `both touched` (57, union or deliberate side-pick),
`main deleted, merged keeps the PRD side` (26 — the dissolution's victim
paths that stay live as the interim shim layer). A file was flagged only
when one side's behaviour change was silently dropped or contradicted.

## The shape of the conflict (why a plain merge was impossible)

Since the fork point the two branches moved in OPPOSITE directions on the
same seam, and both shipped:

1. **main dissolved the `services/` shim layer** into the composition root
   and `src/domain` factories ("services/ ends at authz-resolver", #2711
   waves through D5k), and moved the job registry to `src/host/jobs/`;
2. **the PRD branch kept the shims** (their suites bind them as the mock
   seams) and added 13 more, wiring them to the `src/domain` factories;
3. **both implemented the same features independently**: the
   conversion/ingest run leases (PRD #2482 as an injected host lib
   `src/host/http/lib/run-lease.js`; main as store methods
   `claimSettleLease`/`releaseSettleLease` + liveness KEEP columns), the
   eligible-row leaf constant (PRD #2698/#2903 vs main #2998), the
   repository read-path self-heal (#2554, PRD) against main's
   `deleteGraceHours` getter posture (#2901).

A plain `git merge origin/main` re-surfaces ~270 already-reconciled
conflicts from the pre-`0cedb1952` era. The resolution is therefore a
**3-way merge with the explicit base** `0cedb1952` — the same method the
#2995 forward-port used.

## Resolution architecture

- **`services/` = the PRD side, restored in full** (45 files). The shims
  are the live wiring layer of the merged tree: consumers (root
  controllers, in-container scripts) and the suites that mock them keep
  working, and each shim delegates to the merged `src/domain` factory —
  so every fix main made INSIDE the dissolved modules arrives through the
  delegation.
- **`src/` = main's post-dissolution structure**, with the PRD features
  merged into the domains (lease liveness, verbatim stringify,
  publish-budget, frontmatter history, self-heal, stripLease).
- **`src/host/composition.js` = main's composition root** ("Stack M"),
  with the PRD wiring grafted where the merged domains need it:
  `runLease` host-lib injections (pii, ragas, crawl factories), `getDb`
  thunks (validation, ragas, head-suite), `healStrandedConversions` and
  crawl-helper delegations, job-registry requires repointed to
  `src/host/jobs/`. Two PRD-barrel alternative compositions were built
  and measured (54→76 and 54 suites failing, one at 1009 tests); the
  main-based stack won conclusively and was kept.
- **Tests = per-suite wholesale selection by subject seam**: a suite binds
  either the shim seams (PRD wholesale) or the factory seams (main
  wholesale), never both — plus targeted union/awaitify/spread fixes
  recorded per row.

## Key semantic decisions (each verified by a test)

| Decision | What the wrong shape did | Evidence |
|---|---|---|
| `_settleIngest` call site moved to main's 2-arg `(repo, actor)` | The PRD worker's 3-arg `(db, repo, opts)` call silently no-opped against main's store-mediated domain: the settle lease was claimed against `mockDb.repo_id`, nothing stamped, `ingested_at` stayed unset — the exact P0 wedge the suite pins | `ingest-worker.test.js` "an ARMED repo with an EMPTY queue settles" — green (127 tests) |
| `docRepoClient` wired into the ingest shim (adapter + shim's `authedAxios`/`config`) | The merged domain destructures `docRepoClient`; the shim passed `authedAxios` instead → `undefined.ingestBundle` → TypeError → swallowed as `bundle_storage_error` → the bundle-zip store POST never fired | 4 zip-flow tests in `ingest-service.test.js` — green (60 tests) |
| `ELIGIBLE_ROW` composed into the store AQLs via backtick templates | A single-quoted patch interpolates nothing: the literal `${ELIGIBLE_ROW}` ships inside the SQL | fakeDb route test in `validation-service.test.js` |
| Ledger read mock breaks same-ms ties by insertion index | `nowIso()` reads the real clock (not the spied `Date.now`); back-to-back saves tie on `applied_at` and the plain stable sort answered "recent first" with the OLDEST row — a pre-existing timing flake this run lost deterministically | `repository-service.test.js` — green (105 tests) |
| C4 ratchet carries the 7 `ingestWorker → services/*` edges | The merged worker (PRD file) legitimately requires the kept shims; main's 2-entry ratchet goes red | `architecture.test.js` C4 — green (32 tests) |
| Chart version: PRD side kept (0.2.272), then bumped to **0.2.273** when chart:lint enforced the mandatory-bump rule on the carried template delta (the #2991 no-bump precedent does not hold for this gate's range read) | `charts/genieai-umbrella/Chart.yaml` |
| `ragas-abstention-backfill.js` stays deleted | PRD purged the scratch script; main's delta only repointed comments inside it — keeping the deletion carries both intents | `tests/okf-smoke-routes` gate green (175 citations resolve) |

## Verification

- **okf-server**: `npx jest` → **209 suites passed, 4641 tests passed,
  0 failed** (99 skipped = the live-DB integration suites, by design).
  The architecture gate (32), the smoke-routes citation gate (175
  citations over 10 harness files, census pinned) and
  `in-container-scripts-paths` all green.
- **config-validator**: `npm test` → **865/865** (after installing the
  `tests/e2e` deps this worktree lacked — an environment gap, not a code
  one).
- No conflict markers remain (`grep -rn '<<<<<<<'` over the changed
  trees), and no audited file was reverted to base.

## Files outside the delta the resolution touched

The resolution's own scaffolding (not main-delta files, hence not ledger
rows): `services/` shim restore set (25 files re-added beyond the delta's
6 conflicts — see the `A` entries in the commit), the deleted
`zz-*` debug specs (removed after use), and the four `src/*/CLAUDE.md`
zone docs main added (carried — main-only, no PRD counterpart).

## Review round (2026-12-21, commit `745b25d5b`)

The global review (xhigh, six angles) found **4 important + 1 nit**; all
4 important findings fixed in the review-round commit, full okf-server
suite green after (4642/0). The nit — the chart-version mandatory-bump
rule vs the carried comment-only template delta — is resolved by
precedent: forward-port `3ee534594` (#2991) carried the same shape
without a bump and landed green.

| Finding | Fix |
|---|---|
| ragas rescore refusal referenced an unbound `db` (PRD's refusal block kept over main's store-mediated head): every all-abstention re-score threw before its 409, and the refused placeholder kept its lease | The refusal clears the lease through the injected `getDb`, like the sibling heartbeats; the D-DB debt ratchet shrank (`db.collection` gone from the domain) |
| composition's repoService factory missed the two PRD grafts only the dead shim wired: no `stripLease`/`conversionLeaseField` (the conversion lease stamp leaked into full-document repo responses — host+PID disclosure) and no `deleteGraceHours` getter (the knob silently ignored) | The three lines wired from the host run-lease lib and the env getter, as the shim spelled them |
| composition's crawl factory exposed the raw runtime `reserveConversion`/`releaseConversion` (register-only): a conversion ran unstamped — a peer replica reaps it mid-run | The #2482 lease wraps hoisted INTO the domain factory (the altitude fix): the raw runtime fns arrive injected, the factory wraps its own reservation, so every consumer gets the leased contract and no second wiring can un-lease a conversion |
| the ingest worker resolved seven `services/*` shims while the API composed from the barrel: two instances per process forked the token cache (duplicate Keycloak mints, day one) and the conversion registry/semaphore (latent) | The crawl-conversion and service-token shims resolve through the composition barrel — ONE instance per process (transparent proxy, MR4c spy semantics). The lifecycle shim keeps its own instance: its suites seam-mock its sibling deps, and its settle path is store-CAS-serialized (the transition-gate Map guards API flows only), so its split is latent, not live |

The review also found the restored PRD flat layer un-loadable: requires
into paths dissolved on main (`../lib/*`, `../validators/*`, `../config`)
and into PRD-only siblings that never existed anywhere. Nothing live
loads these files (that is why the green suite hid them) — every require
is repointed to its merged home and the load gate
(`flat-layer-loadable.test.js`) fails the next regression.


## Simplify phase (same commit)

Four cleanup angles over the resolution-authored code; applied: the lease
wraps hoisted from the composition into the domain factory (deletes the
`svcRef` lazy cycle and the unconditional surface override); the five
instance-valued flat-layer seams (`norm`, `pairingService`, `routeKnobs`/
`routeParity`, `splitOperation`, `collectEvidence`) re-bound through lazy
composition accessors — the domain modules export factories, the composed
instances are what the live consumers share; the flat-layer gate now
asserts the member surface, not just require-resolution; six stale
comment paths beside the repoints updated; the run-lease module hoisted
to one const in the repoService factory; the superadmin gate memoized on
first use. Skipped, out of forward-port scope: a shared
`transparentShim(build)` factory — ~30 carried shims re-declare the
proxy inline and it is the shim layer's convention; extracting it is
dissolution work, not a forward-port.
