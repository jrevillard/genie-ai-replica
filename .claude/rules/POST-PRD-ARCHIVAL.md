# Post-PRD Initiative Cleanup (stub)

Full procedure: `docs/post-prd-archival.md` — what is deleted when a completed
BMAD initiative is cleaned up before the next one starts.

**The rule: DELETE, do not archive.** The repository's git history IS the
archive. A deleted file stays recoverable in history forever; a copy under
`_bmad-output/archived/` is duplicated in the working tree forever. Earlier
`chore: archive <key> initiative artifacts` commits copied working files into
`_bmad-output/archived/<key>/`; under the current rule those copies are
themselves delete candidates — **unless a permanent surface names a file
inside them** (e.g. `archived/opea-1.5-upgrade/`'s spec files, which the
`env` template, `genie-ai-overlay/retriever/config.py` and the `v02` baseline
all point at; that archive stays).

Hard rules:

- **Keep-set = a permanent surface names the file.** An ADR, a `docs/baselines/`
  checklist, a CI `changes:` entry, a LIVE test that reads the artifact as
  input data (those directories are test fixtures, not scratch), a committed
  deck or its source links, a code comment carrying a `See <path>` pointer —
  and a reference by BARE FILENAME counts too (a code comment saying "the
  capability minimums live in the spec's `model-requirements.md`" names that
  file even without the `_bmad-output/` prefix). Plus the explicit keepers:
  `deferred-work.md` (its `source_spec:` pointers must stay actionable),
  `planning-artifacts/research/` (shared), the completion plan, the
  acceptance REPORT.
- **The keep-set is CLOSED under reference.** A kept artifact's own links and
  front-matter `sources:` keep their targets: if the ARCHITECTURE-SPINE
  survives (an ADR cites it) its declared PRD survives with it.
- **Never let an index keep anything**: `sprint-status.yaml`, `epics.md`,
  memlogs, inventory lists are state, not evidence.
- **Repairs ship in the same MR**: repoint every permanent surface whose
  target was deleted; prune a CI `changes:` entry naming a deleted directory.
- **Never repoint a WRITE target at a locked artifact.** A documented
  `--out` path must not point at a committed reference artifact — the command
  would overwrite the baseline it is supposed to compare against.
- **Fetch before you test.** The candidate set is computed against
  `origin/main` — a STALE `origin/main` made the 2026-12-21 merge delete 73
  files `main` carried. Rebase the cleanup branch onto current `main` first.
- Never delete `research/` or other shared resources that may span
  initiatives.

**The candidate set differs per case.** A LANDED initiative's candidates are
the BMAD working files present in the tree minus the keep-set. Only the
not-yet-merged branch case uses "absent from `origin/main`" — there, candidates
are the BMAD-root files ABSENT from `origin/main` ("prd-only"), so files
`main` already carries are not that cleanup's to delete.

**Branch-local cleanup (the not-yet-merged initiative):** the same deletion,
run ON THE BRANCH before the merge — so the merge lands none of them. Full
mechanics: `docs/post-prd-archival.md` § *The not-yet-merged initiative:
branch-local cleanup*.
