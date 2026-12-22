# Post-PRD Initiative Cleanup

When a PRD initiative is completed (all epics implemented, sprints closed) and a
new PRD initiative begins in the same project, clean the completed initiative's
working files before starting the new one.

## The rule: delete, do not archive

**The repository's history IS the archive.** A deleted file stays in the git
history forever; a file copied into `_bmad-output/archived/` is duplicated in
the working tree, forever, in every future branch and every future clone. The
archive directory was a workaround for a fear that git does not have.

So the cleanup is a **deletion**, not a move. What survives in the tree is
what a permanent surface still points at. Everything else goes.

This reverses the earlier `chore: archive <initiative> initiative artifacts`
commits: they moved working files into `_bmad-output/archived/<key>/` and those
copies stayed. Under the current rule they are themselves delete candidates —
they are working files of a finished initiative that no permanent surface names.

## Why this is safe

- `git log --diff-filter=D -- <path>` recovers any deleted file, with its
  content, from any commit that carried it.
- A deleted file's content is recoverable from the merge that introduced it —
  including files a branch cleanup deleted before the merge.
- The permanent record of a decision is its **ADR** (`docs/adr/`), not the
  planning artifact it was derived from. The ADR states the decision; the
  working file behind it is scratch that happened to be written down.

## The keep-set

Delete a BMAD working file UNLESS a permanent surface names it by full path.

A permanent surface is: an ADR, a `docs/baselines/` checklist, a CI `changes:`
entry, a LIVE test that reads the artifact as input data, a committed deck or
its source links, a code comment carrying a `See <path>` pointer.

Plus these explicit keepers:

| Keeper                         | Why                                                                   |
| ------------------------------ | --------------------------------------------------------------------- |
| `deferred-work.md`             | cross-initiative backlog of actionable debt, not a completed artifact |
| `planning-artifacts/research/` | shared research that may span initiatives                             |
| a ledger's own targets         | `deferred-work.md`'s `source_spec:` pointers must stay actionable     |

And these explicit non-keepers — an index is state, not evidence:

| Non-keeper                              | Why                                                               |
| --------------------------------------- | ----------------------------------------------------------------- |
| `sprint-status.yaml`, `epics.md`        | BMAD state, rewritten per initiative; their references may dangle |
| memlogs, decision logs, inventory lists | BMAD scratch                                                      |

## The procedure

1. **Commit all work** on the completed initiative.
2. **On `main`** (not in a worktree):
   - List the BMAD working files: tracked files under `_bmad-output/` and
     `docs/superpowers/`. For a LANDED initiative every one of them is a
     candidate — the keep-set decides.
   - Compute the keep-set (above) and delete the rest.
   - **Repair every reference whose target was deleted, in the same commit.**
     A reference is repaired IN THE FILE THAT CARRIES IT — never by
     restoring the target. Three repairs, in order of preference:
     - **repoint** it at a live file that carries the same content (a
       surviving companion, a successor spec, the ADR that states the
       decision);
     - **drop** the pointer when the referring text already states the
       content without it (a code comment that spells out the rule it
       points at needs no path);
     - **name the history** when the deleted file is the evidence the
       reference is about: say so in prose and point at the git history,
       which keeps it. "the design addendum (deleted with the
       initiative's working files; the git history keeps it)" is a repaired
       reference; a dangling path is not.
   - A repoint must never aim a **write** target at a locked artifact: a
     documented `--out` path that lands on a committed reference baseline
     would overwrite the thing it compares against — point it at a versioned
     path instead.
   - Prune any CI `changes:` entry naming a deleted directory.
3. **In the new initiative worktree**: name files with standard BMAD names
   (`prd.md`, `architecture.md`, `epics.md`) since the active directories are
   now clean.

## The not-yet-merged initiative: branch-local cleanup

An initiative delivered on a long-lived branch (e.g.
`feat/agentic-foundations/prd`) faces the opposite problem: its BMAD working
files would land on `main` THROUGH the merge. For that case the cleanup runs
ON THE BRANCH, before the merge — same deletion, different timing. Deleting
from the branch removes the files from the eventual diff; copying them to an
archive path first would re-add all of them to `main`.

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
4. **Repairs ship in the same MR**: every reference whose target was deleted
   is repaired in the file that carries it (the deck's archify link now
   points at the committed asset under
   `docs/presentations/agentic-migration/src/assets/archify/`); when a run
   deletes a directory that a CI `changes:` entry names, that entry is
   pruned too.

## The trap that cost the merge its files

Rule 1 says a candidate is a file ABSENT from `origin/main`. That test is
only sound if `origin/main` is CURRENT. The 2026-12-21 merge of
`feat/agentic-foundations/prd` deleted 73 files `main` carried — 39
`admin-logs` story files, a backend test, an okf-server module, 20 lab
scratch scripts — because the branch's cleanup commit judged them "prd-only"
against a **stale** `origin/main` the branch had been based on. The same
stale test deleted `_bmad-output/archived/admin-logs-victorialogs/`, an
archive a branch-side commit had created and never merged.

**Fetch before you test.** `git fetch origin main` first, then compare
against the FETCH_HEAD, not against a branch's stale base. A cleanup branch
must be rebased onto the current `main` before its candidate set is computed.

The content is recoverable — every one of those 73 files is in `ee357fa2c`
(the branch-side commit that deleted them), and the deleted
`admin-logs-victorialogs` archive is in `cc4238fcc`/`d65fe8d33`, both
reachable from `origin/feat/agentic-foundations/prd`. But the point of the
rule is that a cleanup must never depend on a branch ref surviving: `git log
--diff-filter=D -- <path>` is the recovery path, and it works for every file
ever committed, on any branch.

## What NOT to Do

- Do NOT copy files into `_bmad-output/archived/` — delete them; git keeps
  the history and the copy is the thing that pollutes the tree.
- Do NOT delete `research/` or other shared resources that may span
  initiatives.
- Do NOT compute the candidate set against a stale `origin/main`.
- Do NOT delete an artifact a LIVE test reads as input data — those
  directories are test fixtures, not scratch, and the CI `changes:` entries
  that name them must keep matching.
