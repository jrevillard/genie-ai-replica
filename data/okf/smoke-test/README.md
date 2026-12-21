# OKF smoke harness

The `run-smoke*.js` family is the story smoke harness — every OKF story
extends and re-runs it live before its work is called done (the standing
review rule). They run INSIDE the okf-server container against a live
deployment; `kenya-bundle*` are the fixture corpora and `mint-tokens.mjs`
mints the scoped smoke tokens.

| Script | What it proves |
|---|---|
| `run-smoke.js` | The whole write-side control plane end-to-end: import, publish, ingest, labels, ACL, PII, cleanup (and both scoped and scopeless token paths). |
| `run-smoke-happy.js` | The full clean-bundle lifecycle on a dedicated repo: zip import (`kenya-bundle-clean`, 5 conforming concepts), the lifecycle walk (submit → approve → publish v1 → ingest), the RAG drain, then the version-threading re-entry (modified re-import → retract → publish v2 → ingest) and the chunk `bundle_version=1` stamps. |
| `run-smoke-building-gate.js` | The building gates: an active RAG drain freezes the lifecycle (`DRAIN_IN_PROGRESS`) and an active conversion record freezes it too (`BUILD_IN_PROGRESS`) until the conversion turns terminal. |
| `run-smoke-import-documents.js` | The document→OKF import pipeline (mode B). |
| `run-smoke-lifecycle.js` | The lifecycle state machine: submit → review → approve, per-transition refusals. |
| `run-smoke-ceiling.js` | The concept-document ceiling: the editor save refuses an over-ceiling body (409 `CONCEPT_TOO_LARGE`, and **writes nothing**), the concept read carries the server's `max_doc_chars`, and the publish gate refuses a repo holding an over-ceiling corpus **before the mint** (no version burned). |

Run pattern (from the repo root):

```bash
docker cp data/okf/smoke-test/run-smoke.js <okf-server-container>:/app/
docker cp data/okf/smoke-test/kenya-bundle-clean <okf-server-container>:/app/
docker exec -e OKF_SMOKE_TOKEN_ADMIN=<...> <okf-server-container> node /app/run-smoke.js
```

`run-smoke-ceiling.js` needs no fixture corpus (it imports its own two
concepts), so its copy is the script alone:

```bash
docker cp data/okf/smoke-test/run-smoke-ceiling.js <okf-server-container>:/app/
docker exec -e OKF_SMOKE_TOKEN_ADMIN=<...> <okf-server-container> node /app/run-smoke-ceiling.js
```

It reads the ceiling from `OKF_MAX_CONCEPT_DOC_CHARS` (default 250000) — the
same variable the server enforces — and creates and removes its own repository,
so it leaves no residue.

Tokens: `node mint-tokens.mjs` prints the `OKF_SMOKE_TOKEN_*` values
(scoped `okf:smoke:{repo}:read` on the smoke repo, plus the admin token).
Bundles live on the container at `/app/<name>` — the script headers show
the exact `docker cp` set per script.

## Venue-run requirement (2026-12-10 re-anchor, #1945)

`run-smoke-happy.js` was re-anchored to the lifecycle walk (the #1568
pattern run-smoke.js already follows) and **has not executed live since**:
the re-anchor shipped from a venue with no okf-server (no docker, and the
shared k8s stack runs `OKF_ENABLED=0`). Only static checks covered it
(`node --check`, prettier, and source-verified contracts for every route,
gate and response shape it asserts). First run needs a venue with a live
okf-server + worker + dataprep drain; budget ~30–60 min for the two drains
plus the settle windows.

## Removed one-shots (2026-11-02 review round)

`fix-escape.js`, `list-escape.js`, `probe-escape.js`,
`legacy-golden-capture.cjs`, `legacy-golden-{pre,post}-rebase.json`,
`legacy-ingest-smoke.js`, `file-crawler-issues.sh`, `file-stage1-issues.sh`,
`run-lifecycle.sh`, `editor-smoke-tokens.json` and the superseded
`kenya-bundle-2.0` corpus were deleted as one-shot session artifacts (the
same sweep that removed the frontend codemods). Their output, where it
mattered, is baked into the surviving fixtures and this family.

## Route-citation gate (#2540)

Every `/api/okf` route a harness cites is checked against okf-server's OWN
route table by `tests/okf-smoke-routes/check-smoke-routes.sh` (CI:
`lint:smoke-routes`). A harness citing a retired route (a registration
wrapped in `retired(...)`) or a nonexistent route
fails the gate with the offending call named — the harnesses are manual
(docker cp + node, nothing executes them in CI), so this gate is what makes
a route rename loud instead of a silent kill (#2506, #2540). The pinned
citation census catches a NARROWING of the extraction (an existing citation
the gate stops reading fails the run until the pins are updated); it does
not see a NET-NEW call written in a shape the extractor cannot read, so new
harness code keeps to the extraction forms the gate documents. The
document-repository (`/api/files/...`) and Keycloak surfaces the same
harnesses call are out of its scope by design.
