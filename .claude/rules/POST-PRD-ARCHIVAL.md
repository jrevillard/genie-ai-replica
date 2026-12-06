# Post-PRD Initiative Archival (stub)

Full procedure: `docs/post-prd-archival.md` — when a completed BMAD
initiative is archived before the next one starts
(`_bmad-output/archived/<initiative-key>/`), what moves, what stays.

Hard rules: archive on `main`, never from a worktree; keep
`deferred-work.md` in place (cross-initiative backlog, not a completed
artifact); keep shared `research/` in place; never rename files inside
the archive.

**Branch-local cleanup (the not-yet-merged initiative):** before the
initiative branch merges to `main`, its BMAD working files that are absent
from `main` are DELETED from the branch — not archived, so the merge lands
none of them. Keep = what a permanent surface (ADR, baseline doc, LIVE test
input, committed deck, `See <path>` code comment) names by full path, plus
the explicit ledgers (`deferred-work.md`, completion plan, acceptance
REPORT, cited research/design). Indexes and BMAD state files never keep
anything; repairs ship in the same MR (repointed links, pruned CI
`changes:`). Full mechanics: `docs/post-prd-archival.md` § *The
not-yet-merged initiative: branch-local cleanup*.
