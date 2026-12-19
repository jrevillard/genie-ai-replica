'use strict';

// The crawl source-stream adapter (MR 4j of the hexagonal carry-over,
// #2711) — the streaming machinery carried VERBATIM from
// services/crawl-conversion-service.js: the doc-repo /download stream open
// (idle-timeout only — a 10 GB download is legitimately slow, a stalled
// stream must fail), the temp-file download with the MID-STREAM cap (the
// unique tmp path: a repo_id-keyed path collided across parallel jest
// workers), the readline split iterator (the SINGLE shared implementation —
// the cross-link pass and the rewrite+import pass see IDENTICAL pages), the
// mode-A whole-file read and the awaited unlink. Node builtins are this
// adapter's tools (the C3 rule: only relative imports are restricted);
// authedAxios and the doc-repo base URL are INJECTED.

const readline = require('readline');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { assertPort } = require('../../domain/port-check');
<<<<<<< HEAD
const { PORT_MEMBERS } = require('../../ports/crawl-source-stream');
=======
>>>>>>> origin/main

function createCrawlSourceStream({ authedAxios, config }) {
  const streamApi = {
    /** Open a streaming read of the crawled markdown from doc-repo. */
    async open(fileId) {
      // /download streams the RAW file (express sendFile). /view would return a
      // JSON envelope with the file base64-encoded — markers would never match.
      const res = await authedAxios.get(`${config.documentRepository.url}/api/files/${fileId}/download`, {
        responseType: 'stream',
        // Idle-timeout only: a 10 GB download is legitimately slow, but a
        // stalled stream must fail. axios applies `timeout` between bytes.
        timeout: 120000,
        maxContentLength: Infinity,
        maxBodyLength: Infinity
      });
      return res;
    },

    /**
     * DOWNLOAD phase: stream doc-repo's raw response to a local temp file.
     * Enforces the per-file cap MID-STREAM (metadata sizes can lie). Resolves
     * with the byte count downloaded. The caller owns unlinking the file.
     */
    async downloadToTempFile(repoId, res, cap, onBytes) {
      // UNIQUE temp name (live-caught 2026-09-09): a repo_id-keyed path collided
      // ACROSS parallel jest workers sharing os.tmpdir() — one file's awaited
      // unlink deleted another file's in-flight download (ENOENT mid-read). pid +
      // timestamp makes every conversion's temp file its own.
      const tmpPath = path.join(os.tmpdir(), `okf-conv-${repoId}-${process.pid}-${Date.now()}.md`);
      const out = fs.createWriteStream(tmpPath);
      let bytes = 0;
      await new Promise((resolve, reject) => {
        res.data.on('data', (chunk) => {
          bytes += chunk.length;
          out.write(chunk);
          if (bytes > cap) {
            out.destroy();
            res.data.destroy(new Error('exceeded the per-file source cap'));
            return;
          }
          if (typeof onBytes === 'function') onBytes(bytes);
        });
        res.data.on('end', () => out.end());
        res.data.on('error', (e) => {
          out.destroy();
          reject(e);
        });
        out.on('error', reject);
        out.on('finish', resolve);
      });
      return { tmpPath, bytes };
    },

    /**
     * Stream-split the temp file into crawled pages, invoking onPage({url, body})
     * for every non-empty page. The SINGLE shared split implementation — the
     * cross-link map pass and the rewrite+import pass see IDENTICAL pages
     * (David: "we cannot afford any problems with splitting").
     */
    async iteratePages(tmpPath, onPage) {
      const rl = readline.createInterface({ input: fs.createReadStream(tmpPath), crlfDelay: Infinity });
      let current = null; // { url, lines: [] }
      const closePage = async () => {
        if (!current) return;
        const pageUrl = current.url || '';
        let body = current.lines.join('\n');
        current = null;
        body = body.replace(/^---\s*\n/, '');
        body = body
          .split('\n')
          .filter((line) => line.trim() !== '---')
          .join('\n')
          .trim();
        if (!body) return;
        await onPage({ url: pageUrl, body });
      };
      for await (const line of rl) {
        const marker = line.match(/^## Source:\s*(.*?)\s*$/);
        if (marker) {
          await closePage();
          current = { url: marker[1].trim(), lines: [] };
        } else if (current) {
          current.lines.push(line);
        }
      }
      await closePage();
    },

    /** The mode-A whole-file read. */
    async readFile(tmpPath) {
      return (await fs.promises.readFile(tmpPath)).toString('utf8');
    },

    /** AWAITED (live-caught 2026-09-09): a fire-and-forget unlink outlived the
     * runner — the next conversion of the same repo downloaded a fresh temp
     * file while the previous run's unlink deleted it mid-read (ENOENT). */
    async unlinkQuiet(tmpPath) {
      await fs.promises.unlink(tmpPath).catch(() => {});
    }
  };
<<<<<<< HEAD
  assertPort(streamApi, 'crawl-source-stream', PORT_MEMBERS);
=======
  assertPort(streamApi, 'crawl-source-stream', [
    'open',
    'downloadToTempFile',
    'iteratePages',
    'readFile',
    'unlinkQuiet'
  ]);
>>>>>>> origin/main
  return streamApi;
}

module.exports = { createCrawlSourceStream };
