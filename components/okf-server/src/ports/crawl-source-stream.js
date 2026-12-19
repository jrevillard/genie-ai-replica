'use strict';

// The crawl-source-stream port — the page-walking I/O hands the crawl
// conversion domain drives when it converts a crawled source (mode A and
// B): the browser session (open), the download-to-temp leg, the page
// iterator, and the awaited temp-file lifecycle (read + quiet unlink).
// Implementations live under src/adapters/crawl/ (playwright today); the
// domain receives the stream through createCrawlConversion(deps) and
// asserts its shape with assertPort at construction.

// open(spec) → the live session handle. Throws on a browser-side failure.
// downloadToTempFile(handle, spec) → the local temp path.
// iteratePages(handle, onPage) → walks every page, awaiting onPage(row).
// readFile(tmpPath) → the whole file's text (the mode-A read).
// unlinkQuiet(tmpPath) → awaits the unlink, swallowing ENOENT (the
//   2026-09-09 live catch: a fire-and-forget unlink outlived the runner).

// #2903 — the port-member convention: ONE home (this file) for the member list
// assertPort checks; the domain and the adapter both import it.
const PORT_MEMBERS = ['open', 'downloadToTempFile', 'iteratePages', 'readFile', 'unlinkQuiet'];

module.exports = { PORT_MEMBERS };
