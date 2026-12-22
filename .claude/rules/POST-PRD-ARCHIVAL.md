# Post-PRD Initiative Cleanup (stub)

Full procedure: `docs/post-prd-archival.md` — what is deleted when a completed
BMAD initiative is cleaned up before the next one starts.

**The rule: DELETE, do not archive.** The repository's git history IS the
archive. A deleted file stays recoverable in history forever; a copy under
`_bmad-output/archived/` is duplicated in the working tree forever. Earlier
`chore: archive <key> initiative artifacts` commits copied working files into
`_bmad-output/archived/<key>/`; under the current rule those copies are
themselves delete candidates (nothing permanent names them).

Hard rules:

- **Keep-set = a permanent surface names the file by full path.** An ADR, a
  `docs/baselines/` checklist, a CI `changes:` entry, a LIVE test that reads
  the artifact as input data (those directories are test fixtures, not
  scratch), a committed deck or its source links, a code comment carrying a
  `See <path>` pointer. Plus the explicit keepers: `deferred-work.md` (its
  `source_spec:` pointers must stay actionable), `planning-artifacts/research/`
  (shared), the completion plan, the acceptance REPORT.
- **Never let an index keep anything**: `sprint-status.yaml`, `epics.md`,
  memlogs, inventory lists are state, not evidence.
- **Repairs ship in the same MR**: repoint every permanent surface whose
  target was deleted; prune a CI `changes:` entry naming a deleted directory.
- **Fetch before you test.** The candidate set is computed against
  `origin/main` — a STALE `origin/main` made the 2026-12-21 merge delete 73
  files `main` carried. Rebase the cleanup branch onto current `main` first.
- Never delete `research/` or other shared resources that may span
  initiatives.

**Branch-local cleanup (the not-yet-merged initiative):** the same deletion,
run ON THE BRANCH before the merge — so the merge lands none of them.
Candidates are the BMAD-root files ABSENT from `origin/main` ("prd-only"); files
`main` already carries are not this cleanup's to delete. Full mechanics:
`docs/post-prd-archival.md` § *The not-yet-merged initiative*.
