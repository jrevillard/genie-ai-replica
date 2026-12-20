# Forward-port semantic audit: main → feat/agentic-foundations/prd

- Issue: #2995
- Forward-port audited: !1690, squash commit `3ee534594f5`
  (`merge: forward-port origin/main into feat/agentic-foundations/prd (#2991)`)
- Audit date: 2026-12-20
- **Result: no semantic conflict in production behaviour across the 716
  both-sides files** (0 lost-feature, 0 runtime wrong-behaviour; 4 latent
  wrong-behaviour findings in dead legacy shims; 9 benign choices; 14 flagged
  rows in total). The supplementary check, run against !1624's umbrella merge,
  found **one lost test guard**, restored here.
- Per-file ledger (716 rows): `2026-12-20-forward-port-semantic-audit-ledger.tsv`

## Premises verified

| Claim | Check |
|---|---|
| BASE `13115c919` | `git merge-base 402f333e3d 0cedb1952` returns exactly it |
| prd side `402f333e3d` | 1882 files changed vs BASE |
| main side `0cedb1952` | 913 files changed vs BASE |
| both-sides set | **716 files** (issue says 716) |
| merged result `3ee534594f5` | exists, is an ancestor of the audited tip |

`3ee534594f5` is a **squash** (single parent `402f333e3d`), so the literal
conflict resolutions cannot be read from the commit. The conflict set was
reproduced with
`git merge-tree --write-tree --name-only 402f333e3d 0cedb1952`: **246 files**
(the issue says 241; git-version/rename-detection drift). 23 of them fall
outside the name-based both-sides set and were audited separately: 0 flags.
Of the 23, ten backend `src/domain/` entries are rename-side paths that exist at
none of the named commits (the modules live under other names);
`sse-frame.js` exists only at the merged result and the tip (the resolution
created it); of the twelve okf-server entries, seven are present on main (six
`src/host` paths plus `src/domain/import/job-registry.js`); five `src/host`
paths exist only at the merged result and the tip; `job-registry.js` is absent
from the merged result and the tip at that path (the module is re-homed to
`src/host/jobs/job-registry.js` there).

The audited tip `db9fea8a4` (`origin/feat/agentic-foundations/prd`) is 1 commit
past the forward-port; `origin/main` at `2636a8ed2` was 196 commits past it when measured (a moving
ref).
Every candidate was also checked at the tip.

The merged tree carries **no conflict markers**, and no audited file was
reverted to BASE.

## Method

Per file, in one read-only batch review per component:

```bash
git diff 13115c919..402f333e3d -- <path>   # prd intent
git diff 13115c919..0cedb1952 -- <path>   # main intent
git show 3ee534594f5:<path>               # merged result
git show HEAD:<path>                     # current tip, for staleness
```

A file was flagged only when one side's behaviour change was silently
dropped or contradicted. MERGED equal to one side is a **candidate**, not a
verdict: it was kept as a flag only when the other side's change was
independent (not superseded by an intentional later design on the kept
side).

Cross-checks on top of the per-batch reading:

- blob-identity relations at BASE/PRD/MAIN/MERGED for all 716 files;
- a normalized-line detector: every line MAIN (or PRD) added but absent
  verbatim from MERGED, biggest hits re-homed by `git grep -F` at MERGED and
  HEAD (e.g. prd's `services/lifecycle-service.js` content lives in
  `src/domain/lifecycle/service.js`; several main lines absent at MERGED are
  present again at the tip through later main merges);
- require-resolution of every flagged shim, and a reachability check from
  `src/host/main.js`.

## Flags recorded

None of these is a live behaviour loss; the last row is a lost test guard,
restored.

| File | Severity | What happened | Disposition |
|---|---|---|---|
| `components/okf-server/services/producer-service.js` | latent wrong-behaviour | Dead legacy shim kept from prd while the merge took main's moves/deletions: `../config` and `./concept-splitter` were present at prd, moved by main (`src/host/config.js`, `src/domain/concept-split/`), absent at merged. | No fix: unreachable from `src/host/main.js` (only legacy controllers require it). Cleanup candidate. |
| `components/okf-server/services/ragas-suite-service.js` | latent wrong-behaviour | Dead shim: 7 requires of modules present at prd and absent at merged (moved by main or re-homed by the merge). | Same. |
| `components/okf-server/services/topic-link-authoring-service.js` | latent wrong-behaviour | Dead shim: 4 requires of modules present at prd and absent at merged (moved by main or re-homed by the merge). | Same. |
| `components/okf-server/services/validation-service.js` | latent wrong-behaviour | Dead shim: `../lib/concept-meta-loader` present at prd and absent at merged (re-homed by the merge). | Same. |
| `components/okf-server/services/head-suite-service.js` | benign-choice | Old-path duplicate kept beside main's `src/domain/head-suite/service.js` move; the live file carries prd's behaviour. | None. |
| `components/gov-chat-backend/src/host/identity/session-service.js` | benign-choice | Merged kept main; prd's removal of the dead session-statistics surface was not applied. No production caller. | None. |
| `components/gov-chat-backend/src/adapters/arangodb/collections.js` | benign-choice | Merged kept main; prd's removal of unused `CATEGORY_TRANSLATIONS` not applied (zero refs). | None. |
| `components/gov-chat-frontend/src/services/faqService.js` | benign-choice | main's `translateMarkdown` superseded by `okfTranslationService.translateFaq`; the only caller switched. | None. |
| `components/gov-chat-frontend/src/services/chatHistoryService.js` | benign-choice | prd deleted the dead `getConversationFolder`; main had migrated it. Moot. | None. |
| `components/gov-chat-frontend/src/services/okfTranslationService.js` | benign-choice | prd's shared-helper refactor kept; main's inline twin is equivalent. | None. |
| `mobile/genie_ai_mobile/lib/i18n/locales/man.dart` | benign-choice | prd re-translated the block; main's Mandinka wording superseded, key kept. | None. |
| `docs/superpowers/specs/2026-12-14-okf-server-hexagonal-design.md` | benign-choice | Documentation only: main's revision kept, prd's later #2902 revisions absent. | None. |
| `docs/superpowers/plans/2026-12-14-okf-server-hexagonal-mr2-repository.md` | benign-choice | Documentation only: main's one-line variant kept. | None. |
| `tests/config-validator/__tests__/config-validation.test.js` | lost test guard (restored) | The OKF exactly-once guard existed at BASE and on main and was removed on prd. The general #2272 gate is weaker: it exempts a key as soon as any occurrence is profile-guarded. | Restored the test; it passes (76 OKF vars, 0 duplicates at `db9fea8a4`). |

## Per-component counts (the 716 both-sides files)

`reviewed` = files judged semantically, flags counted inside it (the rest are
both-sides-identical or deleted by both, which cannot lose a side); `flags` =
rows above.

| Component | both-sides | reviewed | flags | no overlap |
|---|---:|---:|---:|---:|
| components/gov-chat-backend | 279 | 77 | 2 | 202 |
| components/okf-server | 182 | 142 | 5 | 40 |
| components/gov-chat-frontend | 112 | 48 | 3 | 64 |
| mobile | 27 | 17 | 1 | 10 |
| components/shared | 25 | 5 | 0 | 20 |
| docs (incl. docs/superpowers) | 15 | 5 | 2 | 10 |
| genie-ai-overlay | 14 | 8 | 0 | 6 |
| (root) | 13 | 8 | 0 | 5 |
| site | 11 | 4 | 0 | 7 |
| tests | 7 | 6 | 1 | 1 |
| charts | 6 | 6 | 0 | 0 |
| deploy | 6 | 5 | 0 | 1 |
| components/ragas-service | 4 | 1 | 0 | 3 |
| _bmad-output | 3 | 0 | 0 | 3 |
| components/pii-service | 3 | 0 | 0 | 3 |
| scripts | 3 | 3 | 0 | 0 |
| .claude | 2 | 2 | 0 | 0 |
| components/document-repository | 2 | 2 | 0 | 0 |
| .agents | 1 | 0 | 0 | 1 |
| configs | 1 | 0 | 0 | 1 |
| **Total** | **716** | **339** | **14** | **377** |

## Supplementary check: !1600's fix lines vs !1624's umbrella merge

!1624's branch `wave/bff-connector-suites` has
`feat/agentic-foundations/prd` at `db9fea8a4` in its history (measured commit
`06a7d8ee3`, an earlier tip of that branch). Because the forward-port is a
squash, ancestry cannot show whether main's `7e3d03344` (hexagonal migration
review findings) survived. Method: per file, `git diff --no-renames -U0
7e3d03344^ 7e3d03344 -- <file>`, each added non-blank line whitespace-normalized
and matched against `git show 06a7d8ee3:<file>`; result: 4801 lines, 4411
present, 390 absent across 36 files. **Every one of the 390 absent lines is also
absent from `db9fea8a4` itself** (so !1624's merge is not the cause).

Verdict for all 36 affected files: legitimate evolution, except one.
The absent lines are main's variant of files prd wrote independently
(typically larger prd suites; e.g. `token-transport` verified behaviour by
behaviour, `retrieval-config-store` and `extractors` reworded but equivalent),
or prd adapters implementing the same intent another way
(`repoDocOrNull`, canonical `isArangoNotFound`/`isGraphGone`, injected
`deleteGraceHours` getter, deliberate no-runtime-DDL design #2457).
**One real loss:** `tests/config-validator/__tests__/config-validation.test.js`
lost the OKF exactly-once guard that existed at BASE and on main (removed on
prd). The general #2272 gate in the same file is weaker: it exempts a key as
soon as ANY occurrence is profile-guarded. The guard is restored here (env.j2 at
`db9fea8a4`: 76 OKF vars, 0 duplicates, checked with the real parser; the test
passes). Per the operator ruling of 2026-12-20, any removal would be argued in a
separate issue, not dropped inside this forward-port.

## What could not be judged

The scope has limits worth stating:

- The both-sides set is **name-based**: a file renamed on one side and edited on
  the other is not paired. The 23 reproduced conflicts outside the set were
  still audited, but a rename that merged cleanly elsewhere would not be.
- Binary and generated files were judged mechanically (blob identity), not by
  content.
- Because the forward-port is a squash, "the side a resolution claims to keep"
  is reconstructed by comparing the merged file to each side, not read from the
  resolution itself.

## Appendix: the 23 conflicts outside the both-sides set

Audited separately; no flag on any of them. The existence column is at
BASE / PRD / MAIN / MERGED / TIP.

| Path | Exists at | Verdict |
|---|---|---|
| `components/gov-chat-backend/src/domain/agent-frame-writer.js` | none | no flag: rename-side path, present at none of the named commits; the module lives elsewhere (e.g. `services/` at the tip) |
| `components/gov-chat-backend/src/domain/agent-json-result.js` | none | no flag: rename-side path, present at none of the named commits; the module lives elsewhere (e.g. `services/` at the tip) |
| `components/gov-chat-backend/src/domain/agent-residual-budget.js` | none | no flag: rename-side path, present at none of the named commits; the module lives elsewhere (e.g. `services/` at the tip) |
| `components/gov-chat-backend/src/domain/agent-routing.js` | none | no flag: rename-side path, present at none of the named commits; the module lives elsewhere (e.g. `services/` at the tip) |
| `components/gov-chat-backend/src/domain/agent-run-contract.js` | none | no flag: rename-side path, present at none of the named commits; the module lives elsewhere (e.g. `services/` at the tip) |
| `components/gov-chat-backend/src/domain/agent-seam-parser.js` | none | no flag: rename-side path, present at none of the named commits; the module lives elsewhere (e.g. `services/` at the tip) |
| `components/gov-chat-backend/src/domain/agent-seam-stream.js` | none | no flag: rename-side path, present at none of the named commits; the module lives elsewhere (e.g. `services/` at the tip) |
| `components/gov-chat-backend/src/domain/translation/agentic-translation-leg.js` | none | no flag: rename-side path, present at none of the named commits; the module lives elsewhere (e.g. `services/` at the tip) |
| `components/gov-chat-backend/src/domain/translation/stream-unit-relay.js` | none | no flag: rename-side path, present at none of the named commits; the module lives elsewhere (e.g. `services/` at the tip) |
| `components/gov-chat-backend/src/domain/translation/whole-answer.js` | none | no flag: rename-side path, present at none of the named commits; the module lives elsewhere (e.g. `services/` at the tip) |
| `components/gov-chat-backend/src/domain/sse-frame.js` | merged, tip | no flag: the resolution created it; behaviour reviewed with its module |
| `components/okf-server/src/domain/import/job-registry.js` | main | no flag: the module is re-homed to `src/host/jobs/job-registry.js` at merged and tip |
| `components/okf-server/src/host/db/collections.js` | main, merged, tip | no flag: behaviour preserved in the merged tree |
| `components/okf-server/src/host/http/lib/concept-meta-loader.js` | merged, tip | no flag: behaviour preserved in the merged tree |
| `components/okf-server/src/host/http/lib/eligible-row.js` | merged, tip | no flag: behaviour preserved in the merged tree |
| `components/okf-server/src/host/http/lib/retired-route.js` | merged, tip | no flag: behaviour preserved in the merged tree |
| `components/okf-server/src/host/http/lib/run-lease.js` | merged, tip | no flag: behaviour preserved in the merged tree |
| `components/okf-server/src/host/http/middleware/auth.js` | main, merged, tip | no flag: behaviour preserved in the merged tree |
| `components/okf-server/src/host/http/middleware/derivation-rate-limit.js` | merged, tip | no flag: behaviour preserved in the merged tree |
| `components/okf-server/src/host/http/routers/okf-routes.js` | main, merged, tip | no flag: behaviour preserved in the merged tree |
| `components/okf-server/src/host/http/routers/repos-routes.js` | main, merged, tip | no flag: behaviour preserved in the merged tree |
| `components/okf-server/src/host/main.js` | main, merged, tip | no flag: behaviour preserved in the merged tree |
| `components/okf-server/src/host/workers/ingestWorker.js` | main, merged, tip | no flag: behaviour preserved in the merged tree |
