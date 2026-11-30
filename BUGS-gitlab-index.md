# Bug reports — GitLab filing index

Upstream repo: https://opensource.unicc.org/un/itu/genie-ai (GitLab was
unreachable on 2026-11-30; file these when it returns).

Each file below is issue-ready: summary, environment, affected code,
reproduction, fix, verification.

| # | File | Suggested GitLab title | Component | Severity | Status |
|---|------|------------------------|-----------|----------|--------|
| 1 | [BUGREPORT-head-suite-bind-ids.md](BUGREPORT-head-suite-bind-ids.md) | `[okf-server] Unscoped head-suite generation always fails: "bind parameter 'ids' was not declared in the query"` | okf-server | bug / high | **Fixed locally** (patch in report; rebuild ships it) |
| 2 | [BUGREPORT-service-tree-translations-replace-all.md](BUGREPORT-service-tree-translations-replace-all.md) | `[gov-chat-backend] Service-tree translation writes are replace-all: any partial translations payload silently deletes the missing languages` | gov-chat-backend (+ AdminDashboard UX guard) | bug / high, data-loss | **Worked around** (full 14-language matrix restored on all 11 demo nodes; backend fix still needed) |
| 3 | [BUGREPORT-pii-review-stale-verdict.md](BUGREPORT-pii-review-stale-verdict.md) | `[gov-chat-frontend] Publish dialog PII verdict goes stale when a scan completes while the dialog is open` | gov-chat-frontend (OkfPiiReviewSummary) | bug / medium, misleading compliance verdict | **Fixed locally** (watcher on repo.pii_scan_status / pii_scanned_at; rebuild ships it) |
| 4 | [BUGREPORT-crawler-charset-mojibake.md](BUGREPORT-crawler-charset-mojibake.md) | `[document-repository] Crawler decodes every page as UTF-8, ignoring the response charset: windows-1251 sites (mfa.gov.by) crawl as U+FFFD mojibake` | document-repository (crawler.js + iconv-lite dep) | bug / high, unrecoverable content corruption | **Fixed locally + deployed** (arraybuffer + charset-aware iconv-lite decode); existing MFA crawl data permanently damaged — **re-crawl required** once egress to mfa.gov.by is restored |
| 5 | [BUGREPORT-svg-stripped-from-concept-browser.md](BUGREPORT-svg-stripped-from-concept-browser.md) | `[gov-chat-frontend] OKF repository browser silently strips embedded SVG from concept bodies` | gov-chat-frontend (ConceptBrowserDialog DOMPurify profile) | bug / low-medium, content fidelity | **Fixed locally + deployed** (svg + svgFilters profiles added); note: no embedded SVG exists in stored content today, only remote .svg image links (which already rendered) |

## Filing notes

- Labels: `bug`, `data-loss` (#2, #4), `demo-belarus` (all five were caught by the
  Belarus demo hardening work, 2026-11-30).
- #1, #3, #4, #5 ship in our local build already; upstream still needs the patches.
- #4 is the urgent one for content quality: every windows-1251 crawl is silently
  corrupted at capture time.
- #2 needs an upstream decision (merge-by-default vs explicit replace
  flag) — the report lists three fix options with a recommendation.
