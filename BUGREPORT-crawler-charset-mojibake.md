# Bug 4 — Crawler decodes every page as UTF-8, ignoring the response charset: windows-1251 sites crawl as U+FFFD mojibake

**Component:** document-repository (`src/utils/crawler.js` fetch path) · **Severity:** high
(content corruption at the point of capture — **unrecoverable downstream**) ·
**Status:** fixed upstream as #2228 (`024f934f`), local duplicate
`63be50bc` dropped in the 2026-12-01 rebase (crawler.js byte-identical;
ours carried only a local babel dep placement, not kept) · Found 2026-11-30 (Belarus demo)

## Summary

The crawl fetch uses axios with `responseType: 'text'`. In Node, axios always decodes
the body with `responseEncoding` (default **utf8**) and **ignores the charset declared
by the server** (both the `Content-Type` parameter and the HTML `<meta charset>`).
Sites serving windows-1251 (typical for `.by` government sites — mfa.gov.by among
them) therefore have every non-ASCII byte replaced with U+FFFD **at fetch time**.
Cheerio → turndown → markdown → concept import → vector ingest all faithfully persist
the destroyed text; no later stage can repair it because the original bytes are gone.

## Evidence (byte-level, 2026-11-30)

- Crawl source file in the document repository
  (`1796015675506_e70ccbd2.md`, the full mfa.gov.by/en crawl, 1.17 MB):
  **317 lines contain U+FFFD**, stored as the literal UTF-8 sequence `\xef\xbf\xbd` —
  e.g. `Biala Podlaska (\xef\xbf\xbd…)` where the site renders Cyrillic
  («Бяла Подляска»). Raw bytes inspected inside the container.
- Contrast case isolates the cause: the president.gov.by/en crawl
  (`1796009796454_b913f242.md`) is **0 lines with U+FFFD** — that site serves UTF-8,
  the identical crawler handles it perfectly. Same tool, different charset, divergent
  result ⇒ the decoder, not the sites.
- Downstream state: **105 of 107** concepts in repo `mfa-gov-by-full-crawl`
  contain U+FFFD in their stored bodies; the PII scan over that mojibake reports
  "clean" (nothing recognizable to flag — a consequence, not a mitigation).
  president (158 concepts) and tourism (92 concepts): 0 affected.

## Root cause

`src/utils/crawler.js`, fetch loop:

```js
const response = await axios.get(url, { headers, responseType: 'text', … });
… return response;           // response.data = UTF-8-mangled string
```

Consumers (`crawlWorker` → `pageProcessor.js`: `cheerio.load(html)` →
`turndownService.turndown(contentHtml)`) receive the already-mangled string.

## Fix (applied locally, built + deployed 2026-11-30)

1. `responseType: 'arraybuffer'` — fetch bytes, not pre-decoded text.
2. New `decodeHtmlBody(buffer, contentType)`:
   charset from the `Content-Type` parameter → else sniff `<meta charset>` from a
   latin1 rendering of the first 2 KB → else UTF-8 default; decode via **iconv-lite**
   (pure JS, added to package.json; missing-dependency and unknown-charset paths
   degrade to utf8 with a warning, never throw into the crawl loop).
3. Decode runs inside the fetch success path before `return response`, so every
   downstream consumer sees proper text with no caller changes.

Verified: decoder unit-checked for header-declared, meta-sniffed and default-UTF-8
cases; rebuilt container loads the module, `iconv.encodingExists('windows-1251')`
true, uploaded files intact (named volume).

## Consequences / operations

- **Existing mfa.gov.by crawl data is permanently damaged.** U+FFFD replaced the
  original bytes at capture; no rescan/re-ingest can restore the Cyrillic. The repo
  must be **re-crawled** (and concepts re-imported) with the fixed crawler. Note:
  as of 2026-11-30 09:1x, egress from the deployment to mfa.gov.by (195.50.7.181:443)
  is refused (`ECONNREFUSED`) — the site was reachable during the original crawl, so
  this is a current network/firewall condition on the demo host; re-crawl once
  egress is restored.
- Same latent damage applies to any future windows-1251 source (president.gov.by RU
  pages, likely most `.by` ministries).

## Notes for upstream

- `iconv-lite` is a new (pure-JS, no native build) dependency of document-repository.
- The `responseType: 'stream'` path (line ~609, large binary downloads) is untouched —
  binary files must stay bytes.

## Resolution (2026-12-01, updated)

**Fixed upstream as #2228** — `024f934f fix(doc-repo): the crawler
decodes the server charset, not just UTF-8 (#2228)`, merged into
`release/belarus` in `9151f68`. Upstream's crawler.js is byte-identical
to our local `63be50bc` (same arraybuffer + iconv-lite +
header→meta-sniff→utf-8 precedence, same degrade paths) — ours
preferred the file, theirs adds unit tests
(`crawler-charset.test.js`, `crawler-charset-degrade.test.js`). Both
end at the same code; the running image now carries the fix and
`decodeHtmlBody('привет', …)` round-trips. The operational notes above
(the permanently damaged first mfa.gov.by crawl, the egress outage to
.by sites) remain the standing TODO: re-crawl mfa.gov.by when the
network path allows it.

## Resolution completed (2026-12-01, ~05:15 UTC)

Egress to mfa.gov.by recovered; the standing TODO is DONE. Re-crawl +
repair executed against the live system:

- Re-fetched all 105 crawl-page concepts from mfa.gov.by **inside the
  document-repository container with the fixed decoder**
  (`decodeHtmlBody` — server charset, here `windows-1251`), converting
  with the exact `pageProcessor` pipeline (cheerio clean → main-content
  → turndown, identical settings). 105/105 OK, 0 errors, 0 mojibake
  markers, clean Cyrillic verified per body.
- Rewrote the 105 concept **bodies** in `okf_concepts_meta` (repo
  `mfa-gov-by-full-crawl` = `c738b39d-8b36-4120-a766-834b69b0487d`);
  frontmatter/links/sources/titles untouched. Rows reset to
  `index_status='parsed'`, repo drain armed (`rag_drain_active=true`).
  One okf-server restart was needed to wake the claim lanes (worker
  healthy after restart).
- The ingest worker drained all 107 concepts (always-retract path
  cleared the stale mojibake chunks, then re-embedded the corrected
  markdown): final state `parsed=0, indexed=107, fails=0`. Graph now:
  1131 SOURCE nodes, 3962 ENTITY nodes, 3855 embeddings — **0 mojibake
  markers across ENTITY + SOURCE**. Drain disarmed afterwards.

No code change involved in this step — pure data repair through the
normal ingest pipeline.
