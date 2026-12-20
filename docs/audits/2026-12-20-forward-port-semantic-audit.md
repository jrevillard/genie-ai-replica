# Forward-port semantic audit: main → feat/agentic-foundations/prd

- Issue: #2995
- Forward-port audited: !1690, squash commit `3ee534594f5`
  (`merge: forward-port origin/main into feat/agentic-foundations/prd (#2991)`)
- Audit date: 2026-12-20
- **Result: no confirmed semantic conflict.** 0 lost-feature, 0 runtime
  wrong-behaviour. 4 latent wrong-behaviour findings in dead legacy shims,
  9 benign choices. No code change is needed; the per-file ledger is
  `2026-12-20-forward-port-semantic-audit-ledger.tsv` (716 rows).

## Premises verified

| Claim | Check |
|---|---|
| BASE `13115c919` | `git merge-base 402f333e3d 0cedb1952` returns exactly it |
| prd side `402f333e3d` | 1882 files changed vs BASE |
| main side `0cedb1952` | 913 files changed vs BASE |
| both-sides set | **716 files** (issue says 716) |
| merged result `3ee534594f5` | exists, is an ancestor of the current tip |
| textual conflicts | reproduced: see below |

`3ee534594f5` is a **squash** (single parent `402f333e3d`), so the literal
conflict resolutions cannot be read from the commit. The conflict set was
reproduced with
`git merge-tree --write-tree --name-only 402f333e3d 0cedb1952`: **246 files**
(the issue says 241; git-version/rename-detection drift). 23 of them fall
outside the name-based both-sides set (add/add and moved-module cases) and
were audited too. The merged tree carries **no conflict markers**, and no
audited file was reverted to BASE.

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
  present again at the current tip through later main merges);
- require-resolution of every flagged shim, and a reachability check from
  `src/host/main.js`.

The current tip is 194 commits past the forward-port, so every candidate was
also checked at HEAD.

## Flags recorded

None of these is a live behaviour loss.

| File | Severity | What happened | Disposition |
|---|---|---|---|
| `components/okf-server/services/producer-service.js` | latent wrong-behaviour | Dead legacy shim kept from prd while the merge took main's deletions of `config.js` and `services/concept-splitter.js`. `../config` existed on prd and was moved by main; `./concept-splitter` was already absent on prd. | No fix: unreachable from `src/host/main.js` (legacy controllers only). Cleanup candidate. |
| `components/okf-server/services/ragas-suite-service.js` | latent wrong-behaviour | Dead shim requires 7 modules main moved; several already absent on prd. | Same. |
| `components/okf-server/services/topic-link-authoring-service.js` | latent wrong-behaviour | Dead shim requires 4 moved modules. | Same. |
| `components/okf-server/services/validation-service.js` | latent wrong-behaviour | Dead shim requires `../lib/concept-meta-loader` (absent already on prd). | Same. |
| `components/okf-server/services/head-suite-service.js` | benign-choice | Old-path duplicate kept beside main's `src/domain/head-suite/service.js` move; the live file carries prd's behaviour. | None. |
| `components/gov-chat-backend/src/host/identity/session-service.js` | benign-choice | Merged kept main; prd's removal of the dead session-statistics surface was not applied. No production caller. | None. |
| `components/gov-chat-backend/src/adapters/arangodb/collections.js` | benign-choice | Merged kept main; prd's removal of unused `CATEGORY_TRANSLATIONS` not applied (zero refs). | None. |
| `components/gov-chat-frontend/src/services/faqService.js` | benign-choice | main's `translateMarkdown` superseded by `okfTranslationService.translateFaq`; the only caller switched. | None. |
| `components/gov-chat-frontend/src/services/chatHistoryService.js` | benign-choice | prd deleted the dead `getConversationFolder`; main had migrated it. Moot. | None. |
| `components/gov-chat-frontend/src/services/okfTranslationService.js` | benign-choice | prd's shared-helper refactor kept; main's inline twin is equivalent. | None. |
| `mobile/genie_ai_mobile/lib/i18n/locales/man.dart` | benign-choice | prd re-translated the block; main's Mandinka wording superseded, key kept. | None. |
| `docs/superpowers/specs/2026-12-14-okf-server-hexagonal-design.md` | benign-choice | Documentation only: main's revision kept, prd's later #2902 revisions absent. | None. |
| `docs/superpowers/plans/2026-12-14-okf-server-hexagonal-mr2-repository.md` | benign-choice | Documentation only: main's one-line variant kept. | None. |

## Per-component counts

`both-sides` = files changed on both sides; `reviewed` = files judged
semantically (the rest are both-sides-identical or deleted by both, which cannot
lose a side); `flags` = rows above.

| Component | both-sides | reviewed | flags | no overlap |
|---|---:|---:|---:|---:|
| components/gov-chat-backend | 279 | 77 | 2 | 202 |
| components/okf-server | 182 | 142 | 5 | 40 |
| components/gov-chat-frontend | 112 | 48 | 3 | 64 |
| mobile | 27 | 17 | 1 | 10 |
| docs/site | 26 | 9 | 2 | 17 |
| components/shared | 25 | 5 | 0 | 20 |
| genie-ai-overlay | 14 | 8 | 0 | 6 |
| (root) | 13 | 8 | 0 | 5 |
| tests | 7 | 6 | 0 | 1 |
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
| **Total** | **716** | **362** | **13** | **354** |

## What could not be judged

Nothing was left unjudged, but the scope has limits worth stating:

- The both-sides set is **name-based**: a file renamed on one side and edited on
  the other is not paired. The 23 reproduced conflicts outside the set were
  still audited, but a rename that merged cleanly elsewhere would not be.
- Binary and generated files were judged mechanically (blob identity), not by
  content.
- Because the forward-port is a squash, "the side a resolution claims to keep"
  is reconstructed by comparing the merged file to each side, not read from the
  resolution itself.
