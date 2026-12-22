# Story — #2322: suite xlsx import/export + template downloads on both Testing Lab tabs

**Evidence (David, 2026-12-03):** the RAGAS Benchmarks tab exchanged suites as xlsx; the
Suites & analytics tab could not import or export at all, and the two formats shared nothing.
Both tabs needed ONE consistent layout plus a fill-in template an admin can complete in Excel.

## Security baseline (recorded BEFORE any modification, 2026-12-03)

- **Formula injection:** every written cell already routes through `_deformula` (the !622
  round-21 guard); the three new columns and the template writer ride the same
  `_append_text_safe` path — pinned by test (the data_only discriminator).
- **Untrusted upload parsing:** import accepts raw bytes (express.raw 20 MiB outer gate) →
  the sidecar's openpyxl reader; cell values are consumed as data only, validation is
  server-side row-by-row. No new dependency (openpyxl already the pinned parser).
- **Access control:** the new routes mirror the audited RAGAS split exactly — export/
  template `requireRepoScope('repo_id','read')`, import `'admin'` + raw-body; the parser's
  blast radius is bounded to admins.
- **Sidecar egress:** the shared client's relative-path guard moved verbatim into
  `ragas-sidecar-client.js` — the SSRF pin stays true (pinned test untouched).
- **No secrets** in any touched file; **no new dependencies**.

Verdict: no new vulnerability class. The formal /security-review + /code-review (high) run
on the full branch diff after implementation; findings reconcile to FIXED / FALSE-POSITIVE
(justified) / RISK-ACCEPTED (David only).

## Delivered (TDD — every contract watched RED first)

- **Format (components/ragas-service/xlsx_io.py):** `SUITE_HEADERS` splits —
  `SUITE_HEADERS_BASE` (his six, verbatim; the RESULTS workbook keeps them in both its
  uses — one-way artifact) and `SUITE_HEADERS` (base + class/expected_repo/reason) on the
  suite + template writers. `suite_rows(entries, extended=False)` serves the Gold tab.
  The reader accepts both widths (legacy six-column files import byte-identically, the
  three fields arrive ""). `write_template_workbook()`: a Read me sheet (every column,
  the six-class vocabulary, the N/A / blank-line / @@@@@ conventions, which tab consumes
  which class) + Test Dataset with ONE clearly-marked EXAMPLE row (its non-numeric id
  passes the new-N spine — an un-edited template imports as a single valid entry).
- **Sidecar:** `POST /xlsx/template` serves the template bytes (fail-closed auth, same
  envelope family as the other xlsx endpoints).
- **RAGAS guard:** a file carrying ANY routing column offered to the RAGAS import REJECTS
  `400 SUITE_HAS_CLASSES` with the row number and the Suites-tab guidance — silently
  reclassifying negative probes as benchmark entries was the silent-loss anti-goal.
  All-blank payloads import unchanged with the three reader fields STRIPPED (explicit
  pick — the RAGAS suite-doc shape never grows the routing fields).
- **Shared sidecar client:** extracted verbatim into `services/ragas-sidecar-client.js`
  (one egress guard + typed-unavailable mapping, two consumers).
- **Mapping core (head-suite-service):** `exportSuiteXlsx` maps positives blank-classed
  and every negative with class + expected_repo + reason — the abstention probe's
  `out_repo` rides column H. `importSuiteXlsx` validates BEFORE writing: unknown class →
  400 naming the row + the vocabulary; abstention without a repo → 400 row-numbered;
  repo-less confusables ACCEPTED (validConfusables accepts them today); PER-CLASS caps
  from CLASS_MAX (over-cap → 400 with per-class counts, never truncation); dedup by
  normText reported. The saved doc carries `generator: 'import:xlsx'` and NO context
  block — necessarily UNBOUND; the response says `unbound: true`.
- **Routes (both tabs):** `GET /:repo_id/routing-testsuite/template` + `/:suite_key/export`
  (read) + `POST /:repo_id/routing-testsuite/import` (admin, raw 20 MiB);
  `GET /:repo_id/ragas-testsuite/template` (read). ONE template controller serves both
  tabs. Template + import literals sit ABOVE `/:suite_key` (the runs rule) — now a pinned
  route-order contract, not just a comment.
- **Frontend:** the Suites tab gains Export suite / Import suite / Download template
  beside Generate (import hidden readOnly — admin mutation; export + template read-scope);
  the RAGAS tab gains Download template beside Export suite. Every tip carries its
  control's visibility (the 2026-12-03 rule). Four thin service wrappers + four store
  actions. An import loads the created suite as current and resets the run panels exactly
  like a fresh generation. i18n keys in all 14 locales, verbatim, parse-checked per file.

## Acceptance

- okf-server jest 2821/2824 (the 3 melt import-order failures = the worktree artifact —
  a bare `node -e` child resolving axios from a directory with no node_modules; files
  untouched by this branch; the suite passes on the main checkout).
- okf-server coverage **89.19 / 76.58 / 90.41 / 90.62** — above the last reported baseline
  (88.63/75.91/89.67/90.12) on all four metrics.
- Sidecar pytest 111/111. Frontend jest 4953/4955 with the coverage drives; the 2
  failures are the known #2259 eventBusAlias order-dependent flake (pre-existing on main).
- The okf-surface i18n contract passes (1109 keys — it caught the template key landing
  one level deep; relocated in en + all 13 locales, parity kept).
- Prettier (pinned 3.9.6) + eslint clean on every touched file; ruff line budget verified
  locally (no local ruff binary — CI runs `ruff check` on these exact files).

## Non-goals / fences

- The RESULTS workbook stays legacy-six — his Gold/Run tabs are one-way artifacts.
- No binding is minted at import (the xlsx carries no binding data); binding rides the
  existing superadmin bind route.
- No per-row editing of imported suites beyond the existing rows PATCH (imported suites
  are ordinary suite docs — every existing suite surface works on them unchanged).

## Ship checklist

- BMAD: this story rides the MR.
- CHANGELOG: Added entry under [Unreleased] (the two template downloads, the Suites-tab
  import/export, the extended-layout compatibility note).
