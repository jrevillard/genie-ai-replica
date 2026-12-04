# OKF Testing Lab — evaluation tooling

Read-only analysis views over stored RAGAS runs, the drivers that re-score or
repair suites, and the fixtures for scoped-Testing-Lab work. Not wired to CI.
The RAGAS surface they drive lives in the okf-server + the RAGAS sidecar.

> The salvaged Story-1.3/1.8 routing scratch probes (probe1.3, routing_probe,
> tag_dryrun, smoke-1-8*) were removed from the tree: their productized
> successor is `components/okf-server/services/head-test-service.js`
> (POST `/api/okf/repos/:id/routing-test`), and the copies carried a known
> fidelity gap (no BGE query-instruction prefix). Git history keeps the
> originals. The one-shot remediations (NCD tag repairs, the #1667 id
> normalization, the locale-conflict resolver, the ROPC verify, the
> abstention backfill) were removed for the same reason: each was an
> incident-specific fix whose incident is closed.

## Analysis views (read-only)

| Script | What it does |
|---|---|
| `ragas-probe.js` | Read-only shape probe — repos, suites, runs and their metrics |
| `ragas-diff.js` | Read-only row-by-row comparison of two runs: per-metric means, the answer-changed set, per-row deltas |
| `ragas-compare-runs.js` | Read-only: compare two stored RAGAS runs |
| `ragas-precision-analysis.js` | Read-only: why `context_precision` dropped between two runs |
| `ragas-row-inspector.js` | Read-only: the run-doc fields for named failing rows |
| `ragas-why-scored-low.js` | Read-only: for the judge-stage rows, what is actually missing (reference content vs retrieved context) |
| `ragas-entity-probe.js` | Read-only probe: score rows' `context_entities_recall` with different judges |
| `ragas-job-result.js` | Read-only: fetch a finished (or in-flight) sidecar job and report what it measured |
| `ragas-judge-coverage.js` | Read-only: how much each judge actually scored, and on which rows |
| `ragas-judge-verdict.js` | Read-only: the verdict on the judge-stage rows |
| `ragas-ladder-crosstab.js` | Read-only: cross-tabulate the attribution stage against the ladder's verdict for the same rows |
| `ragas-baseline-by-stage.js` | Read-only: the stored (original-judge) scores of a run, sliced by the failure-attribution stage |
| `ragas-compare-judges.js` | Read-only: compare a finished re-score job against the stored scores of the run it re-scored |
| `run-judge-baseline.js` | Read-only: the recent runs with their judge, row count and per-metric means |
| `row-peek.js` / `run-peek.js` / `run-results.js` | Read-only Arango views: rows of a run, newest runs of a suite, full summary of one run |

## Drivers (write or re-score)

| Script | What it does |
|---|---|
| `smoke-8-6.js` | Live smoke of the whole RAGAS surface against the deployed stack (sidecar + okf-server + remote GPU judge) |
| `ragas-compare.js` | Re-runs an existing suite and compares the new run against the stored one |
| `ragas-rescore-judge.js` | Re-score a stored run with a different judge (needs `x-ragas-secret`) |
| `ragas-rescore-env-judge.js` | Re-score a stored run's rows with the env judge for one metric, over all rows |
| `ragas-product-rescore.js` | Run the product re-score path in-container — the same code the UI button calls, landing as a real run doc |
| `ragas-regenerate-reference.js` | Run inside the okf-server container: rewrite a suite entry's reference answer so it is grounded in the corpus VERBATIM, written only if `context_entities_recall` scores better than the original |
| `ragas-regenerate-entry.js` | Run inside the okf-server container: regenerate an entry (question + expected passage + answer) for rows whose reference cannot be grounded; `--audit` lists them, `--judge env` picks the env judge |
| `ragas-gate-audit.js` | Run inside the okf-server container: read-only — score a suite's original references with the regeneration gate's metric and list the ones the corpus cannot ground |
| `trigger-explain.js` | Run inside the okf-server container: regenerate attribution + advisor advice for one run against the deployed code |

The regenerate/gate-audit pair is the reference-repair workflow: `--audit`
first, regenerate what the audit cannot ground.

**Sidecar-internal scripts.** `ragas-rescore-judge.js` and `trigger-explain.js`
call the RAGAS sidecar / the deployed service directly and expect
`x-ragas-secret` (`RAGAS_INTERNAL_SECRET` / `OKF_INTERNAL_SECRET`). They are
dev tools, not part of the product surface.

## The group-scoped scenario (the fixture for a scoped Testing Lab)

`lab-scoped-scenario.js` builds the deployment state a **scoped** Testing Lab
run needs: repositories that are fenced behind a group, and principals whose
group memberships differ. It exists because the Lab's universe today is the
DEPLOYMENT's — it scores every repository head that competes, whichever
caller opened the run. A scoped evaluation has to be able to say "this
repository is OUTSIDE the evaluated set", and that can only be tested against
a deployment where the fences differ per principal.

**What it builds** (all in the target deployment's Keycloak realm):

| Piece | Name | What it is |
|---|---|---|
| fence A | the smoke repository | `acl.restricted = true`, held by `okf-lab-scope-a` |
| fence B | the repository an earlier grant already fenced | `acl.restricted = true`, held by `okf-lab-scope-b` |
| group A | `okf-lab-scope-a` | holds the scope-shaped realm role `okf:t:<fence A>:read` |
| group B | `okf-lab-scope-b` | holds the scope-shaped realm role `okf:t:<fence B>:read` |
| principal A | `okf-lab-principal-a` | member of group A only |
| principal B | `okf-lab-principal-b` | member of group B only |
| principal AB | `okf-lab-principal-ab` | member of BOTH groups — the union case |
| control | `okf-lab-principal-none` | no group — the scopeless caller |

The grants go through the PRODUCT's own facility
(`POST /api/okf/repos/:id/access/grant-group`), which creates the
scope-shaped realm role and assigns it to the group; a member of the group
carries that role in `realm_access.roles`, and the okf-server middleware folds
realm role names that are scope strings into the caller's effective scopes.

**The global scope mode is left at its default (`open`).** The per-repo fence
is what decides, and that is the posture the deployment runs in — flipping
the global mode would change the deployment's behaviour far beyond the test.

**Run it** (from the build root — it reads `.env`):

```bash
node scripts/okf-testing-lab/lab-scoped-scenario.js            # apply + verify
node scripts/okf-testing-lab/lab-scoped-scenario.js --verify   # verify only
node scripts/okf-testing-lab/lab-scoped-scenario.js --teardown # remove it all
```

It is idempotent, and it restores what it borrowed: the throwaway
tools-admin caller is deleted and direct access grants are put back the way
it found them.

**The verification is structural, not a name check.** The fence's graph name
is minted from the repository's name and version, so the script derives each
fence as the SET DIFFERENCE between the principal that holds it and the
control that holds none, and then asserts:

- the control traverses neither fence;
- a group holder traverses its own fence and NOT the other one;
- a member of BOTH groups traverses BOTH — the union — and the union is
  exactly `control + A + B`, strictly larger than either group alone.

**Credentials.** The principals' passwords are random and written to
`okf-scenario-credentials.json` in the build root — git-ignored, host-side,
never printed and never committed. Read them from there to log a principal
into the UI. Delete the file when the scenario is torn down.
