# Worker process for the BFF hexagonal refactor (self-check)

Companion to `2026-12-07-bff-hexagonal-refactor-design.md`. Source of truth: the
issue-orchestrator skill's `scripts/worker_prompt_template.py` (initial prompt,
Additions 1-8, standing reminder). Read it again at each check; this file is a
checklist pointer, not a second protocol.

- Branch: `refactor/bff-hexagonal` (long-lived), stacked MRs per domain slice.
- Worktree per slice under `.claude/worktrees/`, never the main checkout.
- English everywhere (code, comments, commits, MR text).
- One MR = one slice; draft from the first coherent commit; `Closes #<iid>`.
- Before EVERY global: `review_policy.py --facts <run-facts.json> --log <run-review.jsonl>
  --cap C --require-global`; invoke `/code-review` once only on exit 0 +
  action=global_review. Record finish with the same command WITHOUT `--require-global`.
- Review log: one unique log per dispatch, under `~/.claude/state/review/` (never
  /tmp), reused, never edited to refill counters; its path is reported to the orchestrator.
- C=5 global / F=3 fix reviews (this run's budgets.json defaults unless overridden).
- Findings: smallest fix / already handled / extracted issue (`status::backlog` once).
- Every review dispatch names its skill explicitly: global = `/code-review`;
  fix review = `superpowers:requesting-code-review` on BASE_SHA..HEAD_SHA;
  quality = `/simplify` then `/test-audit`. A dispatch without its named skill is
  not a valid review.
- Review roles are labelled in the description: `Global code-review`, `FIX-REVIEW`,
  `Simplify: <angle>`, `Test-audit: <angle>`.
- Quality pass always: `/simplify` then `/test-audit`; broad impact resets c=0.
- At C or F not clean: keep draft, post disposition, `status::awaiting-operator`, park.
- A slow reviewer is working, not stuck: no time-based cut, no inline replacement, no
  unbounded polling; end the turn and wait for the completion notification.
- Never push to `main`/`release/*`. Never merge or enable auto-merge.
- Merge strategy comes from the project config (`merge_strategy` in the home
  manifest / `PROJECT_CONFIG_JSON`): `rebase` = one merge-prep rebase on
  `origin/main`; `merge-train` = never rebase. Do not assume which one applies.
- Doubt/blocker: comment on the issue, `status::awaiting-operator`, continue independent work.
- KISS/LEAN; mobile twin for frontend; local test infra only; report validation gaps.
- Finish: green CI, full coverage of HEAD, no review in flight, report, un-draft LAST.
