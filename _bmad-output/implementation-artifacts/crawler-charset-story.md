# Story: #2228 — the crawler decodes the server's charset

**Date:** 2026-12-01 · **Branch:** `fix/okf-2228-crawler-charset` · **Issue:** un/itu/genie-ai#2228

## The defect

The crawl fetch used axios with `responseType: 'text'`. In Node, axios
decodes with `responseEncoding` (default **utf8**) and **ignores the
server-declared charset** — the Content-Type parameter and the HTML
`<meta charset>` alike. Sites serving windows-1251 (mfa.gov.by among
them) had every non-ASCII byte replaced with U+FFFD **at fetch time**;
cheerio → turndown → markdown → concept import → vector ingest
faithfully persisted the destroyed text. No later stage could repair it.

Evidence (byte-level, 2026-11-30): 317 lines of the mfa.gov.by crawl
carry U+FFFD; president.gov.by — a UTF-8 site crawled by the SAME crawler
— carries zero. 105 of 107 stored concepts in `mfa-gov-by-full-crawl`
carry mojibake; the PII scan over it reports "clean" (nothing
recognizable — a consequence, not a mitigation).

## The fix (re-implementation)

The original local fix (2026-11-30) never reached a branch — it was lost
in a build-tree sync before this session. Rebuilt from the issue's spec:

1. `responseType: 'arraybuffer'` — the fetch loop gets BYTES.
2. `decodeHtmlBody(buffer, contentType)` (new, exported): charset from
   the Content-Type parameter → else sniff `<meta charset>` from a
   **latin1** rendering of the first 2 KB (latin1 never corrupts the
   sniff; a premature utf8 decode of cp1251 bytes would) → else UTF-8.
   Decode via **iconv-lite** (new dependency, MIT, pure JS). Unknown
   charset and absent-dependency paths degrade to UTF-8 with a warning —
   never throw into the crawl loop.
3. The decode runs ONCE on the fetch success path; every downstream
   consumer (cheerio → turndown → markdown) reads `response.data` as
   text, unchanged.
4. The `responseType: 'stream'` path (binaries) is untouched.

Verbose logging: `crawler.charset_used` { charset, source } when a
non-default charset is applied; `crawler.charset_degraded` with the
requested charset and the reason on every degrade.

## The proof (TDD, RED first)

RED measured: `decodeHtmlBody is not a function` on the pristine
crawler. GREEN: 5 decoder tests (header-declared, meta-sniffed, latin1
sniff isolation, default-UTF-8, unknown-charset degrade) + the
missing-dependency degrade test (iconv-lite mocked absent) + the existing
95-test crawler suite, all green. Full doc-repo suite green with
coverage thresholds satisfied.

## Operations

- **Existing mfa.gov.by crawl data is permanently damaged** — re-crawl +
  re-import required once egress to mfa.gov.by (195.50.7.181:443) is
  restored (currently ECONNREFUSED from the deployment host; the site was
  reachable during the original crawl).
- iconv-lite resolves transitively today (cheerio's encoding-sniffer);
  the explicit dependency pins the contract.
