# Post-PRD Initiative Archival

When a PRD initiative is completed (all epics implemented, sprints closed) and a new PRD initiative begins in the same project, archive the completed initiative before starting the new one.

## When

- After all implementation artifacts (stories, sprints, retrospectives) for the current initiative are committed
- Before creating new PRD/architecture/epics files for the next initiative

## Where

Archive at `_bmad-output/archived/<initiative-key>/` to keep the active directories completely clean:

```
_bmad-output/
├── archived/
│   └── <initiative-key>/
│       ├── planning-artifacts/
│       └── implementation-artifacts/
├── planning-artifacts/      # active initiative only
└── implementation-artifacts/ # active initiative only
```

## Procedure

1. **Commit all work** on the completed initiative (both main and any worktree branches)
2. **On `main`** (not in a worktree):
   - Create `_bmad-output/archived/<initiative-key>/planning-artifacts/`
   - Create `_bmad-output/archived/<initiative-key>/implementation-artifacts/`
   - Move all completed initiative files from `planning-artifacts/` and `implementation-artifacts/` into the archive
   - Keep shared resources (e.g., `research/`) in place
   - Keep `deferred-work.md` in `implementation-artifacts/` — it is a cross-initiative backlog of actionable technical debt, not a completed artifact
   - Commit with message: `chore: archive <initiative-key> initiative artifacts`
3. **In the new initiative worktree**: name files with standard BMAD names (`prd.md`, `architecture.md`, `epics.md`) since the active directories are now clean

## Naming Convention

- `<initiative-key>`: lowercase kebab-case matching the PRD scope (e.g., `keycloak-idp`, `mobile-oidc`)
- Do NOT rename files inside the archive — the directory provides the context

## What NOT to Do

- Do NOT archive from a worktree — always archive on `main` to keep history linear
- Do NOT rename archived files — keep original names, the directory path provides context
- Do NOT delete `research/` or other shared resources that may span initiatives

## The not-yet-merged initiative: branch-local cleanup

The archive-by-move above applies to an initiative whose artifacts already
landed on `main`. An initiative delivered on a long-lived branch (e.g.
`feat/agentic-foundations/prd`) faces the opposite problem: its BMAD working
files would land on `main` THROUGH the merge. For that case the cleanup runs
ON THE BRANCH, before the merge — deletion, not archival. Deleting from the
branch removes the files from the eventual diff; archiving them first would
re-add all of them to `main` under the archive path.

Mechanics (executed 2026-12-06 on `chore/docs-cycle-cleanup`, the cleanup
branch over `feat/agentic-foundations/prd`):

1. **Candidate** = a tracked file under the BMAD roots (`_bmad-output/`,
   `docs/superpowers/`) that is ABSENT from `origin/main` ("prd-only").
   Files `main` already carries are not this cleanup's to delete.
2. **Keep** a candidate when a permanent surface names it by full path — an
   ADR, a `docs/baselines/` checklist, a LIVE test reading the artifact as
   input data (e.g. `tests/rag-benchmarks/test_assessment_grade_set.py`
   reads six campaign set directories — those directories are test
   fixtures, not scratch), a committed deck or its source links, a code
   comment carrying a `See <path>` pointer — plus the explicit ledgers:
   `deferred-work.md` (its `source_spec:` pointers must stay actionable),
   the completion plan, the acceptance REPORT, cited `research/` and
   design docs.
3. **Never let an index keep anything.** BMAD-internal state files
   (`sprint-status.yaml`, `epics.md`, memlogs) and inventory documents (a
   list of a campaign's artifacts) are not evidence — their references may
   dangle; they are state, not product docs. (The completion plan of rule 2
   is kept as a ledger the checklist cites, not as evidence.)
4. **Repairs ship in the same MR**: a permanent file whose link target is
   deleted is repointed in the same commit (the deck's archify link now
   points at the committed asset under
   `docs/presentations/agentic-migration/src/assets/archify/`); when a run
   deletes a directory that a CI `changes:` entry names, that entry is
   pruned too.

After the merge, the surviving evidence set archives on `main` by the move
procedure above, like any earlier initiative.
