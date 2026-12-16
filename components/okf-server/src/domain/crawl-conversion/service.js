'use strict';

// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The crawl-conversion domain (MR 4j of the hexagonal carry-over, #2711 —
// carried VERBATIM from services/crawl-conversion-service.js, assembled from
// byte-identical slices of the legacy file). Server-side, streaming
// crawl-to-OKF conversion jobs: stream-split on the Source markers, sanitize,
// rewrite cross-links, batch and import IN-PROCESS, with live progress on
// repo.conversion. The WHY (the 10 GB requirement, the memory bounds, the
// terminal-state sweep lesson, the #1684 reservation, David's citations)
// travels with the code below.
//
// MR 4j layering: the AQL record patches, the provenance stamp and the boot
// sweep live behind the crawl-conversion-store port; the doc-repo download
// stream, the temp-file machinery and the shared split iterator live in the
// crawl source-stream adapter (node builtins are adapter tools); the shared
// doc-repo metadata client is the MR 4a hexagon (injected built); ingest
// arrives as the sibling module (still legacy until its own slice); the
// in-process registry, the FIFO semaphore and the sweep latch stay in the
// shim and arrive INJECTED (reserveConversion/releaseConversion/
// acquireSlot/releaseSlot/slotStats/claimSweep). The env knobs (dlog,
// maxSourceBytes) are injected for the same reason. Every op on the port
// THROWS — the keep-soft (non-fatal) semantics are carried HERE.

const { assertPort } = require('../port-check');

const PORT_MEMBERS = ['patchConversionRecord', 'stampSourceRow', 'sweepInterrupted', 'fetchRepoDoc'];

/** Serialized-bytes budget per import flush (mirrors the old client logic). */
const BATCH_BYTES = 4 * 1024 * 1024;
/** Concept count per flush — the import service caps ONE request at 200; the
 * in-process call still funnels through the 200-cap helper, so respect it. */
const BATCH_CONCEPTS = 200;
/** Progress patch cadence while accumulating a page (bytes). */
const PROGRESS_BYTES = 8 * 1024 * 1024;
/** Progress patch cadence during the split loop (pages). */
const PROGRESS_PAGES = 50;
/** Mode A ceiling: the whole file must fit ONE import payload (50mb chain). */
const MODE_A_SOURCE_LIMIT_BYTES = 45 * 1024 * 1024;

/**
 * TERMINAL conversion states — a conversion in ANY OTHER state is, by definition,
 * stranded after a restart, because the in-process runner that would advance it
 * died with the process.
 *
 * TERMINAL-BASED ON PURPOSE (2026-10-12). This sweep used to enumerate the ACTIVE
 * states — ['queued', 'downloading', 'splitting', 'adding'] — and the DOCUMENT
 * import path writes four more that were never added to it: 'converting',
 * 'cross-linking', 'classifying' and 'linking-topics'
 * (producer-service.js + src/domain/producer-documents/service.js (MR 4l moved the writes into the hexagon)). An okf-server restart during any of
 * those left the repository non-terminal FOREVER: this sweep is the only thing
 * that resolves an interrupted conversion, and it did not match. The monthly
 * image rebuild guarantees the trigger, so this was a scheduled occurrence, not
 * an edge case.
 *
 * Enumerating ACTIVE states means the list must be edited every time a writer
 * adds one, and NOTHING enforces that — which is exactly how four were missed.
 * Enumerating TERMINAL states means a new intermediate status is swept the day it
 * is written, with no edit here at all.
 *
 * The invariant is enforced from the writers' side by
 * __tests__/conversion-terminal-states.test.js, which reads every writer's source
 * and asserts the two sets stay disjoint and complete.
 */
const TERMINAL_STATES = ['done', 'failed'];

/**
 * Baseline F-1 (security review, 2026-11-15): the crawl-seed url is
 * CALLER-SUPPLIED and the editor renders `source_document.url` as a raw
 * `:href` anchor — a `javascript:` (or any non-http) scheme stamped here
 * would be a stored-XSS payload against every steward who opens the repo.
 * Only a lowercase http(s) URL may ever be stamped; anything else is
 * stripped to null so the stored value cannot carry an executable scheme.
 * CASE-SENSITIVE on purpose: the frontend's isExternalUrl render gate is
 * case-sensitive too (startsWith 'http://'/'https://'), and two gates that
 * disagreed on case would let the stamp admit what the render then demotes
 * to plain text — one allow-list, one casing.
 */
function safeSourceUrl(url) {
  const s = typeof url === 'string' ? url.trim() : '';
  return /^https?:\/\//.test(s) ? s : null;
}

/**
 * Port of the frontend sanitizer (crawlerToOkfService.sanitizeConceptBody):
 * external images → plain links (the editor CSP is img-src 'self' data:),
 * multi-line "card" links unwrapped. Runs server-side now so the 10 GB
 * source never touches a browser.
 */
function sanitizeCrawlBody(body) {
  if (!body) return body;
  let out = String(body);
  // Alt text may contain ESCAPED brackets (wiki: "Naturalis \[2013\]") — a
  // plain [^\]]* class stops at the escaped bracket and silently leaves the
  // image as raw markdown (live: 7 pages in an 840-page crawl). Escaped
  // pairs are consumed atomically; emitted link text is unescaped.
  out = out.replace(/!\[((?:[^\\\]]|\\.)*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_m, alt, url) => {
    const text = (alt || '').replace(/\\(.)/g, '$1').trim() || 'image';
    return `[${text}](${url})`;
  });
  out = out.replace(/\[\s*\n+((?:[^\\\]]|\\.)*)\s*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_m, innerRaw, url) => {
    const inner = innerRaw.replace(/\\(.)/g, '$1');
    const lines = inner
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (lines.length === 0) return `[link](${url})`;
    const head = lines[0].replace(/^#+\s*/, '');
    const rest = lines.slice(1);
    const linkLine = `[${head}](${url})`;
    return rest.length > 0 ? `${linkLine}\n\n${rest.join('\n\n')}` : head ? linkLine : `[link](${url})`;
  });
  return out;
}

/**
 * Normalize a crawl URL to the cross-link map key (scheme/www/fragment/
 * trailing-slash insensitive) so links like
 * https://www.x.example/p/#sec still resolve to the crawled page.
 */
function crawlUrlKey(u) {
  try {
    const x = new URL(u);
    return (x.hostname.replace(/^www\./, '') + x.pathname.replace(/\/+$/, '')).toLowerCase();
  } catch {
    return String(u).trim().toLowerCase();
  }
}

/**
 * Rewrite markdown links pointing at OTHER crawled pages into
 * concept-relative links (./path.md). Out-of-crawl links stay absolute —
 * and are NOT link material (David's rule 3: true externals stay plain
 * markdown, no link entries). When `collected` is passed, every RESOLVED
 * cross-link is recorded there as { target, label } (anchor text) EXCLUDING
 * self-references — the author-graph source the converter writes into the
 * page's frontmatter links[].
 */
function rewriteCrossLinks(body, pageMap, ownPath, collected) {
  if (!body || !pageMap || pageMap.size === 0) return body;
  // TITLE-ATTR TOLERANCE (live audit 2026-09-08): the crawler's markdown puts
  // a title attribute on every link — `](url "title")` — and the old regex
  // demanded `)` right after the URL, so it resolved ZERO of 91,212 scanned
  // links (6,367 in-crawl targets blocked solely by the title attribute).
  return String(body).replace(/\]\((https?:\/\/[^)\s]+?)(?:\s+"[^"]*")?\)/g, (m, linkUrl) => {
    const target = pageMap.get(crawlUrlKey(String(linkUrl).replace(/\\([()])/g, '$1')));
    if (!target) return m;
    if (collected && target !== ownPath) {
      // The stored label is filled by the parser's body scan (collectLabel
      // walks the markdown tokens — nested images/headings included — so the
      // anchor text is REAL there). The frontmatter links[] entry carries the
      // target; the persist-time dedupe (concept-meta-service) merges the two
      // copies and prefers the labeled one.
      collected.push({ target: './' + target, label: '' });
    }
    return `](./${target})`;
  });
}

/** Dedupe collected links by target (first label wins) — the frontmatter
 * links[] is a CURATED list, not a clickstream. */
function dedupeLinks(collected) {
  const seen = new Set();
  const out = [];
  for (const l of collected || []) {
    if (seen.has(l.target)) continue;
    seen.add(l.target);
    out.push(l);
  }
  return out;
}

function fmtBytes(n) {
  if (!Number.isFinite(n)) return String(n);
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

/** Terminal-state predicate used by polling UIs. */
function isTerminal(conversion) {
  // The ONE terminal-state vocabulary (the writer-coverage test asserts the
  // invariant against TERMINAL_STATES — two literals would drift apart).
  return !!conversion && TERMINAL_STATES.includes(conversion.status);
}

/**
 * The ONE failed-conversion record vocabulary. Three writers spell it out —
 * the crawl failure, the documents failure, a refused start — and the copies
 * drift: the change that added `stage`/`summary` had to touch two of them in
 * lockstep, and the web client renders whichever copy wrote last. The
 * path-specific counters ride along in `extra`. They CANNOT override the
 * record's own fields: the failed record is ONE vocabulary, and a caller that
 * passed `{ status: 'x' }` would silently defeat it — so `extra` is spread
 * first and the vocabulary last.
 *
 * @param {Error} err the failure
 * @param {object} [extra] path-specific fields (counters, per-file list, …)
 */
function failedConversionRecord(err, extra = {}) {
  return {
    ...extra,
    status: 'failed',
    stage: 'failed',
    error: err.message,
    code: err.code || 'CONVERSION_FAILED',
    // The record is MERGED into the repository's conversion slot — the
    // previous run's summary must not survive a failure.
    summary: null,
    finished_at: new Date().toISOString()
  };
}

/**
 * @param {{store: object, stream: object, docRepo: object, ingest: object,
 *   identity: object, logger: object, withSpan: Function, dlog: Function,
 *   reserveConversion: Function, releaseConversion: Function,
 *   acquireSlot: Function, releaseSlot: Function, slotStats: Function,
 *   claimSweep: Function, maxSourceBytes: Function, config: object}} deps
 */
function createCrawlConversionService(deps) {
  const {
    store,
    stream,
    docRepo,
    ingest,
    identity,
    logger,
    withSpan,
    dlog,
    reserveConversion,
    releaseConversion,
    acquireSlot,
    releaseSlot,
    slotStats,
    claimSweep,
    maxSourceBytes,
    config
  } = deps;
  assertPort(store, 'crawl-conversion-store', PORT_MEMBERS);
  assertPort(stream, 'crawl-source-stream', ['open', 'downloadToTempFile', 'iteratePages', 'readFile', 'unlinkQuiet']);

  /**
   * One-time sweep: jobs interrupted by a server restart are marked failed.
   * Called at startup or lazily on the first startConversion call. In-process
   * live runners are never touched (a restarted process has an empty
   * registry by definition). The once-per-process latch is the shim's
   * (claimSweep — claimed BEFORE the await, the legacy shape).
   *
   * The record it writes is the ONE failed-record vocabulary
   * (failedConversionRecord): status, stage, error, code and summary: null —
   * a failed record carries no result, so the previous run's counts must not
   * survive beside the failure. The sweep is ONE AQL statement and cannot call
   * the helper, so its fields are spelled out in the adapter's query.
   */
  async function sweepInterruptedOnce() {
    if (!claimSweep()) return;
    try {
      await store.sweepInterrupted(TERMINAL_STATES);
    } catch (err) {
      logger.warn('Conversion sweep failed (non-fatal)', { error: err.message });
    }
  }

  /**
   * Patch conversion fields on the repo doc. Keep-soft: progress writes are
   * best-effort — a failed progress patch must never kill the conversion.
   */
  async function patchConversion(repoId, patch) {
    try {
      await store.patchConversionRecord(repoId, { ...patch, updated_at: new Date().toISOString() });
    } catch (err) {
      logger.warn('Conversion progress patch failed (non-fatal)', { repo_id: repoId, error: err.message });
    }
  }

  /**
   * SOURCE PROVENANCE (David, 2026-09-02): a repo created from a doc-repo
   * document must SHOW that document in the editor — stamp its details on the
   * repo doc at conversion start (fail-soft: a lookup failure leaves the id
   * only, never blocks the conversion). The editor renders
   * repo.source_document as the "Source document" panel.
   */
  async function stampSourceDocument(repoId, { file_id, url, crawl_job_id }) {
    try {
      // Shared doc-repo metadata fetch + envelope unwrap ({file} | {data: {file}}
      // | {data}) — the previous two-shape unwrap silently degraded {data:
      // {file}} to id-only stamping (issue #1686: one fetch, one unwrap, shared
      // with the importer and the SOURCES-BUSY gate).
      const f = await docRepo.fetchDocMeta(file_id);
      // The metadata size doubles as the cap/mode-A guard + progress total
      // (/download streams chunked with no content-length).
      await store.stampSourceRow(repoId, {
        repo_id: repoId,
        file_id,
        ...docRepo.docRepoFileFields(f),
        url: safeSourceUrl(url),
        crawl_job_id: crawl_job_id || null,
        generated_at: new Date().toISOString()
      });
      const size = Number.isFinite(f.size) ? f.size : Number.isFinite(f.size_bytes) ? f.size_bytes : null;
      return { file_name: f.file_name || null, size_bytes: size };
    } catch (err) {
      logger.warn('Source-document stamp failed (non-fatal)', { repo_id: repoId, file_id, error: err.message });
      return null;
    }
  }

  async function runConversion(job) {
    const { repo_id, file_id, url, split_mode, requested_name, classification, actor } = job;
    dlog(
      `job start repo=${repo_id} file=${file_id} url=${url || '-'} mode=${split_mode} name=${requested_name || '-'}`
    );
    const startedAt = new Date().toISOString();
    await patchConversion(repo_id, {
      status: 'downloading',
      stage: 'downloading',
      requested_name,
      bytes_done: 0,
      bytes_total: null,
      pages_done: 0,
      batches_done: 0,
      // The record is SHARED with the zip import, which carries
      // `concepts_total` for as long as the MERGE keeps it — a repo that was
      // zip-imported once would otherwise keep that marker through every later
      // crawl, and the mint's zip-import-in-flight check (version-service)
      // would misread this crawl as one (#1709 review round 2). Nulling it
      // here hands the record over to the crawl cleanly.
      concepts_total: null,
      error: null,
      started_at: startedAt,
      finished_at: null
    });

    let bytesTotal = null;
    let bytesDone = 0;
    let pagesDone = 0;
    let batchesDone = 0;
    let nextProgressBytes = PROGRESS_BYTES;
    let nextProgressPages = PROGRESS_PAGES;
    let tmpPath = null;
    const pagePaths = [];
    // B1 (audit 2026-09-29): the wizard's per-source merge accounting needs
    // WHAT THE INGEST DID (created vs slug-updated), not just a page count.
    // ingestRepoConcepts already computes it per flush — accumulate it here and
    // write it on the terminal record. The index concept is deliberately NOT
    // folded in: it is a meta row, not a produced topic (the frontend counts
    // exclude it too).
    const ingestSummary = { created: 0, updated: 0, skipped_dedup: 0 };

    // (b) REPO-GONE GUARD (David, 2026-09-04): if the repository is deleted
    // mid-conversion (or was never committed), the run must self-terminate to
    // 'failed' with the reason — never linger as an active conversion patching
    // a nonexistent doc (patchConversion silently no-ops). Checked per flush:
    // the cheapest reliable point (Document read per batch, not per page).
    const assertRepoAlive = async () => {
      const repo = await store.fetchRepoDoc(repo_id);
      if (!repo || repo.deleted_at) {
        const e = new Error('repository ' + repo_id + ' was deleted mid-conversion — terminating the import');
        e.code = 'REPO_GONE';
        throw e;
      }
    };

    const flushBatch = async (concepts) => {
      if (concepts.length === 0) return;
      await assertRepoAlive();
      const t0 = Date.now();
      dlog(
        `flush repo=${repo_id} batch=${batchesDone + 1} concepts=${concepts.length} bytes≈${pendingApprox(concepts)} started=${t0 % 100000}`
      );
      // skipCuration: the curation PASS runs once at conversion end (below) —
      // per-flush it would re-run over the ever-growing row set (O(n²) LLM
      // calls). The classification still rides for per-page TYPE inference in
      // the import pipeline (_importOneConcept → classifyConcept).
      await ingest
        .ingestRepoConcepts(repo_id, { concepts, classification, skipCuration: true }, actor) // IMPORT (not RAG)
        .then((s) => {
          if (s) {
            ingestSummary.created += s.created || 0;
            ingestSummary.updated += s.updated || 0;
            ingestSummary.skipped_dedup += s.skipped_dedup || 0;
          }
          return s;
        });
      batchesDone += 1;
      dlog(`flush done repo=${repo_id} batch=${batchesDone} concepts=${concepts.length} ms=${Date.now() - t0}`);
      await patchConversion(repo_id, {
        status: 'adding',
        stage: 'adding',
        bytes_done: bytesDone,
        pages_done: pagesDone,
        batches_done: batchesDone
      });
    };

    // Rough serialized size for the debug line (no stringify of big bodies).
    function pendingApprox(list) {
      return list.reduce((n, c) => n + (c.body ? c.body.length : 0), 0);
    }

    try {
      // Size authority, in order: doc-repo metadata (fetched at start), then
      // the response content-length. /download often streams chunked with no
      // content-length — without the metadata size, the cap + mode-A guard
      // and the progress bar would silently never fire.
      const metaSize = Number(job.source_size);
      const res = await stream.open(file_id);
      dlog(
        `stream open file=${file_id} status=${res.status} len=${res.headers && res.headers['content-length']} metaSize=${Number.isFinite(metaSize) ? metaSize : '-'}`
      );
      const lenHeader = parseInt(
        res.headers && (res.headers['content-length'] || res.headers['x-original-content-length']),
        10
      );
      if (Number.isFinite(metaSize) && metaSize > 0) bytesTotal = metaSize;
      else if (Number.isFinite(lenHeader) && lenHeader > 0) bytesTotal = lenHeader;
      const sourceBytes = bytesTotal;

      // Per-file cap + mode A body limit — fail BEFORE any ingest work.
      const cap = maxSourceBytes();
      if (Number.isFinite(sourceBytes) && sourceBytes > cap) {
        const e = new Error(
          `The crawled file is too large to convert (${fmtBytes(sourceBytes)} > limit ${fmtBytes(cap)}). Raise OKF_MAX_CRAWL_SOURCE_MB to allow it.`
        );
        e.code = 'CRAWL_SOURCE_TOO_LARGE';
        throw e;
      }
      if (split_mode === 'A' && Number.isFinite(sourceBytes) && sourceBytes > MODE_A_SOURCE_LIMIT_BYTES) {
        const e = new Error(
          `Whole-crawl mode needs the file to fit a single ingest payload (limit ${fmtBytes(MODE_A_SOURCE_LIMIT_BYTES)}); this file is ${fmtBytes(sourceBytes)}. Use "One concept per page" — it scales to the deployment cap.`
        );
        e.code = 'MODE_A_TOO_LARGE';
        throw e;
      }

      // DOWNLOAD phase — stream to a temp file first. The in-process ingest of
      // a batch can take minutes (PII/LLM retries); doing it while the source
      // socket idles gets the stream ABORTED upstream (live: attempt 3 died
      // with 'aborted' at 4.6 MB). A local temp file decouples them completely.
      const effectiveCap = split_mode === 'A' ? Math.min(cap, MODE_A_SOURCE_LIMIT_BYTES) : cap;
      const dl = await stream.downloadToTempFile(repo_id, res, effectiveCap, (b) => {
        if (b >= nextProgressBytes) {
          nextProgressBytes += PROGRESS_BYTES;
          patchConversion(repo_id, {
            status: 'downloading',
            bytes_done: b,
            bytes_total: bytesTotal,
            pages_done: 0,
            batches_done: 0
          });
        }
      });
      tmpPath = dl.tmpPath;
      bytesDone = dl.bytes;
      bytesTotal = bytesTotal || bytesDone; // no length source → real download size

      // SPLIT + ADD phases read from the local temp file — no upstream socket.
      if (split_mode === 'A') {
        await patchConversion(repo_id, { status: 'splitting', bytes_done: bytesDone, bytes_total: bytesTotal });
        const raw = await stream.readFile(tmpPath);
        const mega = ingest.buildMegaConcept(raw, file_id);
        if (mega.length > 0) {
          // Mode B pushes {path, title}; keep the same shape so the index
          // block below can render entries for both modes.
          pagePaths.push({ path: mega[0].path, title: mega[0].frontmatter && mega[0].frontmatter.title });
          await flushBatch(mega);
        }
        pagesDone = mega.length;
      } else {
        // CROSS-LINKING (David, 2026-09-02): "topics must be cross-linked where
        // appropriate across files". The OKF graph derives direct page-to-page
        // edges from concept-relative markdown links, so we rewrite links that
        // point at OTHER crawled pages from absolute URLs to ./path.md. A page
        // may link forward, so the map must be complete BEFORE any rewrite:
        // PASS 1 splits and collects the map (bodies discarded), PASS 2 splits
        // identically, rewrites links and ingests. ONE shared iterator keeps
        // the two passes bit-identical — no split divergence, ever.
        await patchConversion(repo_id, { status: 'splitting', bytes_done: bytesDone, bytes_total: bytesTotal });

        const pageMap = new Map(); // normalized crawl url -> concept path
        let mapIndex = 0;
        await stream.iteratePages(tmpPath, ({ url }) => {
          mapIndex += 1;
          if (url) pageMap.set(crawlUrlKey(url), identity.conceptPathForUrl(url, mapIndex));
        });

        let pending = []; // concepts awaiting a batch flush
        let pendingBytes = 0;
        let addIndex = 0;
        await stream.iteratePages(tmpPath, async ({ url, body }) => {
          addIndex += 1;
          pagesDone += 1;
          const conceptPath = identity.conceptPathForUrl(url, addIndex);
          // AUTHOR LINKS (David's link-resolution spec, 2026-09-05): resolved
          // in-crawl hyperlinks become the page's frontmatter links[] — the
          // author graph the editor graph + serving graph both build on.
          // Self-references and externals never enter the list.
          const resolvedLinks = [];
          const rewritten = rewriteCrossLinks(body, pageMap, conceptPath, resolvedLinks);
          // TITLE PRIORITY (David, 2026-09-06): URL name -> first heading ->
          // concept path. Never raw link text or arbitrary markdown.
          const title =
            identity.deriveTitleFromUrl(url) ||
            identity.deriveTitleFromBody(rewritten) ||
            identity.cleanTitle(conceptPath.replace(/\.md$/, ''));
          pagePaths.push({ path: conceptPath, title });
          if (pagesDone >= nextProgressPages) {
            nextProgressPages += PROGRESS_PAGES;
            await patchConversion(repo_id, {
              status: 'splitting',
              bytes_done: bytesDone,
              bytes_total: bytesTotal,
              pages_done: pagesDone,
              batches_done: batchesDone
            });
          }
          pending.push({
            path: conceptPath,
            frontmatter: {
              type: 'topic',
              title,
              ...(resolvedLinks.length > 0 ? { links: dedupeLinks(resolvedLinks) } : {}),
              sources: url
                ? [{ kind: 'crawl', resource: url, file_id, crawl_job_id: job.crawl_job_id || null }]
                : [{ kind: 'crawl', file_id, crawl_job_id: job.crawl_job_id || null }]
            },
            body: sanitizeCrawlBody(rewritten)
          });
          pendingBytes += body.length;
          if (pending.length >= BATCH_CONCEPTS || pendingBytes >= BATCH_BYTES) {
            const batch = pending;
            pending = [];
            pendingBytes = 0;
            await flushBatch(batch);
          }
        });
        if (pending.length > 0) {
          const batch = pending;
          pending = [];
          await flushBatch(batch);
        }
      }
      // Rooted-graph index concept (ingested LAST; links resolve per-path).
      if (pagePaths.length > 0) {
        const indexTitle = requested_name || 'Crawled knowledge base';
        const contents = pagePaths.map((p) => `- [${p.title || p.path.replace(/\.md$/, '')}](./${p.path})`).join('\n');
        const index = [
          {
            path: 'index.md',
            frontmatter: {
              type: 'index',
              title: indexTitle,
              // Born-right (#1651): the index's source entry carries its
              // doc-repo file URL — the per-page entries above already do.
              sources: [
                {
                  kind: 'crawl',
                  resource: `${config.documentRepository.url}/api/files/${file_id}`,
                  file_id,
                  crawl_job_id: job.crawl_job_id || null
                }
              ]
            },
            body: `# ${indexTitle}\n\nThis repository was created from a website crawl. The concepts below are the crawled pages, one per page.\n\n## Contents\n\n${contents}\n`
          }
        ];
        await ingest.ingestRepoConcepts(repo_id, { concepts: index, classification, skipCuration: true }, actor);
        batchesDone += 1;
      }

      // CURATION PASS ONCE PER CONVERSION (live audit 2026-09-08): labels,
      // descriptions and the type taxonomy through the SAME shared finalize the
      // zip flow uses (multi-format end goal — one curation entry, every
      // adapter). Visible on the card: the conversion stage reads 'curating'
      // while the pass runs, then the record closes 'done'. Fail-soft: the
      // conversion completes even when the pass fails; repo.curation carries
      // the honest counters.
      if (classification) {
        await patchConversion(repo_id, { status: 'adding', stage: 'curating' });
        try {
          const cRepo = await store.fetchRepoDoc(repo_id);
          await ingest.runImportCuration(repo_id, cRepo, classification);
        } catch (err) {
          logger.warn('Crawl curation pass failed (non-fatal)', { repo_id: repo_id, error: err.message });
        }
      }

      await patchConversion(repo_id, {
        status: 'done',
        stage: 'done',
        bytes_done: bytesDone,
        bytes_total: bytesTotal,
        pages_done: pagesDone,
        batches_done: batchesDone,
        // B1: per-source merge accounting (created vs exact-slug auto-merged) —
        // the wizard's Produce step renders this instead of a bare count delta.
        summary: { ...ingestSummary },
        finished_at: new Date().toISOString()
      });
      logger.info(
        `Crawl conversion DONE repo=${repo_id} pages=${pagesDone} batches=${batchesDone} bytes=${bytesDone} (values in message — winston strips metadata)`
      );
    } catch (err) {
      logger.error(
        `Crawl conversion FAILED repo=${repo_id} code=${err.code || '-'} at_bytes=${bytesDone} pages=${pagesDone} error=${err.message}`
      );
      await patchConversion(
        repo_id,
        failedConversionRecord(err, {
          bytes_done: bytesDone,
          pages_done: pagesDone,
          batches_done: batchesDone
        })
      );
      throw err;
    } finally {
      if (tmpPath) {
        // AWAITED (live-caught 2026-09-09): a fire-and-forget unlink outlived the
        // runner — the next conversion of the same repo downloaded a fresh temp
        // file while the previous run's unlink deleted it mid-read (ENOENT).
        await stream.unlinkQuiet(tmpPath);
      }
    }
  }

  /**
   * Register + start a conversion for an ALREADY-CREATED repo. Returns the
   * initial conversion record immediately; the job runs in the background.
   * @param {Object} p
   * @param {string} p.repo_id    existing repo (the controller created it)
   * @param {string} p.file_id    doc-repo file_id of the crawled .md
   * @param {string} [p.url]      crawl seed URL
   * @param {string} [p.crawl_job_id] audit provenance
   * @param {'A'|'B'} p.split_mode
   * @param {string} [p.requested_name]
   * @param {Object} [p.actor]
   * @returns {Promise<Object>} the conversion record written to the repo doc
   */
  async function startConversion({
    repo_id,
    file_id,
    url,
    crawl_job_id,
    split_mode,
    requested_name,
    classification,
    actor
  }) {
    if (!repo_id || !file_id) {
      const e = new Error('startConversion requires repo_id and file_id');
      e.code = 'VALIDATION_ERROR';
      e.status = 400;
      throw e;
    }
    if (!['A', 'B'].includes(split_mode)) {
      const e = new Error(`split_mode must be 'A' or 'B' (got ${JSON.stringify(split_mode)})`);
      e.code = 'VALIDATION_ERROR';
      e.status = 400;
      throw e;
    }
    await sweepInterruptedOnce();

    // ONE conversion per repo at a time (live-caught via test flake 2026-09-09):
    // concurrent conversions of one repo would interleave batch flushes +
    // conversion-record patches and corrupt the progress record. The RESERVATION
    // is the guard — claimed synchronously by the one shared implementation, so
    // the repo is invisible to a second start (either path) for the whole of
    // the awaited window below (issue #1684).
    const settleInFlight = reserveConversion(repo_id);

    const queued = {
      status: 'queued',
      stage: 'queued',
      file_id,
      url: url || null,
      split_mode,
      classification: classification || null, // TYPE INFERENCE provenance
      error: null,
      started_at: new Date().toISOString()
    };
    // Both stages below are fail-soft in this service (the progress patch only
    // warns, the provenance stamp returns null) — neither can throw, so the
    // reservation cannot leak here.
    await patchConversion(repo_id, queued);

    // Provenance first (fail-soft) so the editor can show the source document
    // even while the conversion is still queued — and its size doubles as the
    // cap/mode-A guard + progress total for the run.
    const sourceMeta = await stampSourceDocument(repo_id, { file_id, url, crawl_job_id });
    const job = {
      repo_id,
      file_id,
      url,
      crawl_job_id,
      split_mode,
      requested_name,
      // TYPE INFERENCE + curation provenance. Was DROPPED here (live audit
      // 2026-09-08: crawl imports ran with no classification — zero type
      // inference, zero curation, zero LLM calls; the queued record showed
      // the mode while the import never saw it).
      classification,
      source_size: sourceMeta && Number.isFinite(sourceMeta.size_bytes) ? sourceMeta.size_bytes : null,
      actor: actor || null
    };
    // The background runner: it settles the registry's value and releases the
    // reservation in its finally.
    const runner = (async () => {
      let acquired = false;
      try {
        const st = slotStats();
        dlog(`runner queued repo=${repo_id} running=${st.running}/${st.max} waiting=${st.waiting}`);
        // The slot acquire is INSIDE the try: a rejection there must still
        // release the reservation, or the repo stays 409-locked forever.
        await acquireSlot();
        acquired = true;
        dlog(`runner START repo=${repo_id}`);
        await withSpan('okf.crawl.conversion', async (span) => {
          span.setAttribute('okf.repo_id', repo_id);
          span.setAttribute('okf.file_id', file_id);
          span.setAttribute('okf.split_mode', split_mode);
          await runConversion(job);
        });
      } catch {
        // Terminal state already recorded by runConversion; swallow so the
        // background promise never surfaces as an unhandled rejection.
      } finally {
        if (acquired) releaseSlot();
        releaseConversion(repo_id, settleInFlight);
      }
    })();
    // The runner swallows its own errors (the terminal state is recorded by
    // runConversion); this guard keeps a rejection raised in its finally from
    // surfacing as an unhandled rejection — Node 22 treats those as fatal.
    runner.catch(() => {});
    return queued;
  }

  return {
    startConversion,
    sweepInterruptedOnce,
    isTerminal,
    failedConversionRecord,
    sanitizeCrawlBody,
    safeSourceUrl
  };
}

module.exports = {
  createCrawlConversionService,
  TERMINAL_STATES,
  MODE_A_SOURCE_LIMIT_BYTES,
  sanitizeCrawlBody,
  safeSourceUrl,
  crawlUrlKey,
  rewriteCrossLinks,
  failedConversionRecord,
  isTerminal
};
