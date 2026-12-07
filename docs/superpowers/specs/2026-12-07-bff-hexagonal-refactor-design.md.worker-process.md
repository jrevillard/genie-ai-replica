# Worker process for the BFF hexagonal refactor (self-check)

Companion to `2026-12-07-bff-hexagonal-refactor-design.md`. Source of truth: the
issue-orchestrator skill's `scripts/worker_prompt_template.py` (initial prompt,
Additions 1-8, standing reminder). Read it again at each check; this file is a
checklist pointer, not a second protocol.

- Branch: `refactor/bff-hexagonal` (long-lived), stacked MRs per domain slice.
- Worktree per slice under `.claude/worktrees/`, never the main checkout.
- English everywhere (code, comments, commits, MR text).
- One MR = one slice; draft from the first coherent commit; `Closes #<iid>`.
- Before EVERY global: `review_policy.py --facts ... --log ... --cap C --require-global`;
  invoke `/code-review` once only on exit 0 + action=global_review.
- Review log under `~/.claude/state/review/`, unique per dispatch, never edited.
- C=5 global / F=3 fix reviews (this run's budgets.json defaults unless overridden).
- Findings: smallest fix / already handled / extracted issue (`status::backlog` once).
- Quality pass always: `/simplify` then `/test-audit`; broad impact resets c=0.
- At C or F not clean: keep draft, post disposition, `status::awaiting-operator`, park.
- Never push to `main`/`release/*`. Never merge or enable auto-merge.
- This repo is merge-train: never rebase.
- Doubt/blocker: comment on the issue, `status::awaiting-operator`, continue independent work.
- KISS/LEAN; mobile twin for frontend; local test infra only; report validation gaps.
- Finish: green CI, full coverage of HEAD, no review in flight, report, un-draft LAST.
