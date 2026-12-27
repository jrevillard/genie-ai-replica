'use strict';

// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The doc-repo producer-source adapter (MR 4l of the hexagonal
// carry-over, #2711) — the documents-import's three HTTP legs, moved
// VERBATIM from services/producer-service.js (the legacy shim, deleted in
// #3207): the per-file okf_repo_id
// stamp PATCH, the /download stream-to-Buffer read with the hard byte
// cap (crawl-parity: the content-length is often absent, so the cap is
// enforced on accumulation), and the per-file ingestion-log mirror
// (non-fatal by design: a failed mirror never aborts an import). node
// builtins are adapter tools under C3.

function createProducerSource({ authedAxios, config, logger }) {
  async function patchFileMeta(fileId, body) {
    await authedAxios.patch(`${config.documentRepository.url}/api/files/${encodeURIComponent(fileId)}`, body, {
      timeout: 10000
    });
  }

  async function downloadBuffer(fileId, cap) {
    const res = await authedAxios.get(
      `${config.documentRepository.url}/api/files/${encodeURIComponent(fileId)}/download`,
      {
        responseType: 'stream',
        timeout: 120000,
        maxContentLength: Infinity,
        maxBodyLength: Infinity
      }
    );
    return new Promise((resolve, reject) => {
      const chunks = [];
      let bytes = 0;
      res.data.on('data', (c) => {
        bytes += c.length;
        if (cap && bytes > cap) {
          res.data.destroy();
          const e = new Error(
            `document too large to convert (${bytes} bytes > limit ${cap}). Raise OKF_MAX_CRAWL_SOURCE_MB.`
          );
          e.code = 'DOC_SOURCE_TOO_LARGE';
          reject(e);
          return;
        }
        chunks.push(c);
      });
      res.data.on('end', () => resolve(Buffer.concat(chunks)));
      res.data.on('error', reject);
    });
  }

  async function mirrorIngestionLog(fileId, message) {
    try {
      await authedAxios.post(
        `${config.documentRepository.url}/api/files/${encodeURIComponent(fileId)}/ingestion-log`,
        { level: 'WARN', stage: 'OKF topics', message },
        { timeout: 10000 }
      );
    } catch (err) {
      // The diagnosis travels IN the message string: the winston console
      // formatter strips metadata fields, so a mirror failure logged as
      // metadata would be invisible in the log stream.
      const status = err && err.response && err.response.status;
      const body = err && err.response && err.response.data ? JSON.stringify(err.response.data).substring(0, 200) : '';
      logger.warn(
        `Ingestion-log mirror failed (non-fatal): [${fileId}] status=${status || 'n/a'} err=${err.message}` +
          `${body ? ' body=' + body : ''}`
      );
    }
  }

  return { patchFileMeta, downloadBuffer, mirrorIngestionLog };
}

module.exports = { createProducerSource };
