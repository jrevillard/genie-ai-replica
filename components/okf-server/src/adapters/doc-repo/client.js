// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// ADAPTER (doc-repo tool dir) — THE doc-repo client (MR 4a of the
// okf-server hexagonal carry-over, #2711; moved out of domain/ per #2901
// — the BFF keeps such HTTP clients under adapters/). The HTTP GET lives
// here, not in the domain: the domain only consumes fetchDocMeta/
// docRepoFileFields. One metadata GET + the envelope unwrap (issue #1686).
//
// Three services read doc-repo metadata: the importer (producer-documents), the
// crawl provenance stamper (crawl-conversion-service) and the SOURCES-BUSY
// gate (lifecycle-service). They used to carry their OWN copy of the GET, and
// the envelope handling drifted between them (a copy that handled only
// {file} | {data} silently degraded the {data: {file}} shape to id-only
// stamping — review 2026-10-29).
//
// A LEAF module on purpose: hosting this helper inside producer-service made
// the crawl stamper and the lifecycle gate depend on the whole conversion
// require chain (ingest-service, the converters, the pii client chain) for a
// single HTTP GET. The transport is the service-token hexagon's authedAxios
// (MR3c) — injected, so this module imports nothing.

/** doc-repo GET /api/files/:id response envelopes have varied across versions
 * ({file}, {data: {file}}, {data}) — unwrap every shape the fleet ships. */
function docRepoFileOf(res) {
  const d = (res && res.data) || {};
  return d.file || (d.data && d.data.file) || d.data || d || {};
}

/**
 * The doc-repo file fields the OKF side stores, coerced ONCE. The importer
 * (producer-service) and the crawl provenance stamper (crawl-conversion-
 * service) each carried their own copy of this coercion, and they drifted:
 * the importer accepted a `mimetype` fallback the stamper did not, so the two
 * paths could store a different file_type for the same document.
 *
 * The `mimetype` fallback is the union of the two former copies: doc-repo
 * writes `file_type` (metadataService), so it is present in practice — the
 * fallback only matters for an older doc-repo build.
 */
function docRepoFileFields(f) {
  return {
    file_name: f.file_name || null,
    file_type: f.file_type || f.type || f.mimetype || null,
    // `file_size` is what doc-repo WRITES (fileService, metadataService,
    // crawlWorker — #1743); the `size`/`size_bytes` fallbacks only matter for
    // an older doc-repo build. Without the `file_size` read every size_bytes
    // stamp is null on the wire and the size caps never fire from metadata.
    // Precedence = array order: the first numeric-looking value wins.
    size_bytes: [f.file_size, f.size, f.size_bytes].find(Number.isFinite) ?? null,
    uploaded_date: f.uploaded_date || null
  };
}

/**
 * @param {{authedAxios: object, config: object}} deps — authedAxios is the
 *   service-token hexagon's client (the shim wires its shim); config is the
 *   config module (property reads stay per call).
 */
function createDocRepoClient({ authedAxios, config }) {
  /** The doc-repo metadata for one file. `timeout` is a parameter because the
   * SOURCES-BUSY gate is latency-critical (5 s fail-closed re-check) while the
   * import path tolerates 10 s. */
  async function fetchDocMeta(fileId, timeout = 10000) {
    const res = await authedAxios.get(`${config.documentRepository.url}/api/files/${encodeURIComponent(fileId)}`, {
      timeout
    });
    return docRepoFileOf(res);
  }

  /**
   * #1827 (dangling origin links): does the file EXIST? One of
   *   - 'present'  — doc-repo answered with the file's metadata,
   *   - 'missing'  — doc-repo answered 404: definitive; the file is gone and
   *                  the card may say so (never confounded with access),
   *   - 'transient'— anything else (network error, 5xx, 403 scope refusal):
   *                  NOT a verdict — the caller leaves the row unmarked and a
   *                  later check retries. A gated file must never read as
   *                  removed, and an outage must never purge working links.
   */
  async function fetchDocMetaStatus(fileId, timeout = 2500) {
    try {
      await fetchDocMeta(fileId, timeout);
      return 'present';
    } catch (err) {
      if (err && err.response && err.response.status === 404) return 'missing';
      return 'transient';
    }
  }

  /** POST the bundle zip for ingestion (the bundle doc is stored first). */
  async function ingestBundle(payload, opts) {
    return authedAxios.post(`${config.documentRepository.url}/api/files/ingest-bundle`, payload, opts);
  }

  /** PATCH one file's dataprep status (bundle born/ingested/retracted). */
  async function patchFileStatus(fileId, patch, opts) {
    return authedAxios.patch(
      `${config.documentRepository.url}/api/files/${encodeURIComponent(fileId)}/status`,
      patch,
      opts
    );
  }

  /** DELETE one backing file from the document repository. */
  async function deleteFile(fileId, opts) {
    return authedAxios.delete(`${config.documentRepository.url}/api/files/${encodeURIComponent(fileId)}`, opts);
  }

  /** GET a file's raw view (the PII rescan's bytes). */
  async function fetchFileView(fileId, opts) {
    return authedAxios.get(`${config.documentRepository.url}/api/files/${encodeURIComponent(fileId)}/view`, opts);
  }

  return {
    fetchDocMeta,
    fetchDocMetaStatus,
    docRepoFileFields,
    docRepoFileOf,
    ingestBundle,
    patchFileStatus,
    deleteFile,
    fetchFileView
  };
}

module.exports = { createDocRepoClient };
