const fileService = require('../services/fileService');
const metadataService = require('../services/metadataService');
const config = require('../config/appConfig');
const Joi = require('joi');
const path = require('path');
const fs = require('fs').promises;
const { logger, dbService, isDataprepTaskAlive } = require('../../shared-lib');
const archiver = require('archiver');
const axios = require('axios');

// Constants
const MAX_FILES_UPLOAD = config.upload.maxFilesUpload; // Maximum number of files that can be uploaded at once

// #1252: the per-file WARN ingestion-log entries for a released stuck-ingest
// batch are bookkeeping written AFTER the response. At batch scale (10k+
// rows, cold ArangoDB) they once ran inside the request and outran the
// dataprep caller's 30 s control-plane timeout: attempt 1 timed out and its
// attempt 2 found nothing left 'Ingesting' — "No stuck ingests found at
// startup" reported over an already-released batch. The UPDATE is the
// recovery and happens before this drain starts, so the response always
// carries the release truth; a batch whose writes are still draining when
// dataprep's timer fires is reported correctly by that attempt.
// Failure policy unchanged from the in-request phase: a lost or failed log
// line must not fail the recovery (there is nothing left to retry — the
// rows are already 'Pending'); the rejection is logged here, which is the
// only place a dropped WARN entry is visible to an operator. A process
// crash mid-drain loses the remaining log lines the same way — the rows
// stay released.
const RECOVERY_LOG_CHUNK = 50;
async function drainRecoveryLogs(recovered) {
  for (let i = 0; i < recovered.length; i += RECOVERY_LOG_CHUNK) {
    const chunk = recovered.slice(i, i + RECOVERY_LOG_CHUNK);
    const logResults = await Promise.allSettled(
      chunk.map((fileId) =>
        fileService.addIngestionLog(fileId, {
          level: 'WARN',
          stage: 'dataprep',
          message:
            'Ingestion interrupted: the ingestion service restarted while this file was being processed. ' +
            'Status released to Pending so it can be ingested again.'
        })
      )
    );
    logResults.forEach((result, j) => {
      if (result.status === 'rejected') {
        // The reason is not guaranteed to be an Error, so stringify defensively.
        const reason = result.reason && result.reason.message ? result.reason.message : String(result.reason);
        logger.error(`Failed to log recovery for ${chunk[j]}: ${reason}`);
      }
    });
  }
}

/**
 * Sanitize a filename for use in Content-Disposition headers.
 * Strips header-breaking characters from BOTH the disposition token and the
 * filename, and applies RFC 5987 encoding for non-ASCII characters.
 * @param {string} disposition - typically 'attachment' or 'inline'
 * @param {string} filename
 * @returns {string} Sanitized header value (e.g. `attachment; filename="..."; filename*=UTF-8''...`)
 */
function buildContentDisposition(disposition, filename) {
  // Strip characters that break the Content-Disposition header or allow
  // header/value injection. Empirically verified that Node's setHeader
  // rejects ALL C0 controls (0x00-0x1F) AND DEL (0x7F) with ERR_INVALID_CHAR
  // — see the !494 follow-up tests. 0x80-0xFF are accepted (latin1 range).
  //   0x00-0x1F + 0x7F — forbidden in HTTP header values (Node ERR_INVALID_CHAR)
  //   "               — would close the quoted-string prematurely, masking
  //                     the trailing filename and leaking subsequent chars
  // Also strip from the disposition token itself: callers today hardcode
  // 'attachment'/'inline', but the function is module-exported and may
  // eventually receive user-controlled input — defense in depth.
  const safeDisposition = String(disposition || 'attachment').replace(/[\x00-\x1F\x7F"]/g, ''); // eslint-disable-line no-control-regex
  // Null/undefined filenames are coerced to '' so callers don't get a
  // TypeError on a malformed ArangoDB document (file.file_name missing).
  const safe = filename == null ? '' : String(filename).replace(/[\x00-\x1F\x7F"]/g, ''); // eslint-disable-line no-control-regex

  // Check for non-ASCII characters via a single regex test (cheaper than
  // split+some walk on the hot path).
  const hasNonAscii = /[^\x00-\x7F]/.test(safe); // eslint-disable-line no-control-regex
  if (hasNonAscii) {
    const encoded = encodeURIComponent(safe).replace(/['()]/g, escape);
    return `${safeDisposition}; filename="${safe}"; filename*=UTF-8''${encoded}`;
  }
  return `${safeDisposition}; filename="${safe}"`;
}

// Maximum items allowed in batch fileIds operations
const MAX_BATCH_SIZE = 50;

// Schema for batch fileIds validation.
// Reject purely numeric strings up-front: semantic file_ids are timestamped
// (e.g. `1774623200119_e9887fa8`) while ArangoDB _keys are bare integers.
// A frontend regression that re-sends _key would otherwise silently hit
// "not found" instead of triggering a 400 with a diagnostic.
//
// chunkOverlap cap (1000) matches LangChain's RecursiveCharacterTextSplitter
// default chunk_size — values beyond chunk_size collapse the splitter to a
// single degenerate chunk and silently break ingestion without an error.
const fileIdPattern = /^\d+$/;
const batchFileIdsSchema = Joi.object({
  fileIds: Joi.array()
    .items(Joi.string().min(1).pattern(fileIdPattern, { invert: true }))
    .min(1)
    .max(MAX_BATCH_SIZE)
    .required(),
  // Optional per-request overlap; consumed only by ingestMultipleFiles.
  // `.allow(null)` preserves the legacy "null means env fallback" contract;
  // `.max(...)` caps DoS via LangChain splitter collapse (see comment above).
  chunkOverlap: Joi.number().integer().min(0).max(1000).allow(null).optional()
});

// Per-request overlap for the single-file ingest route. Same Joi contract
// as the batch schema so both endpoints honor string coercion ("200" -> 200)
// and reject floats/negatives identically — without a schema, ingestFile
// would bypass the validator and silently drop string overlap values.
const singleIngestSchema = Joi.object({
  chunkOverlap: Joi.number().integer().min(0).max(1000).allow(null).optional()
});

// Body of the dataprep startup recovery (#610): the caller's still-live task
// ids, excluded from the release so a retry landing after the service started
// serving cannot flip an ingest that is actually running. Optional/empty by
// default (nothing to exclude at a cold boot). Unknown keys are ALLOWED: a
// 400 here would fail fast as a permanent rejection on the dataprep side and
// silently disable the self-healing until the next restart — a future caller
// adding a field must degrade, not die.
const recoverStuckSchema = Joi.object({
  excludeFileIds: Joi.array().items(Joi.string().min(1)).max(10000).default([])
}).unknown(true);

// WS2 (David, 2026-09-25): bundle zips (is_bundle=true) are OKF per-version
// ingestion artifacts — they live forever, governed by the OKF lifecycle
// (supersede/superseded by minting a new version), not by doc-repo's
// document management tab. Only the okf-service service account may delete
// them; every other caller gets a 403 with code=BUNDLE_PROTECTED so the UI
// can hide the action entirely. Live-caught 2026-09-25: all 4 ingested
// repos' bundle zips were deleted by the hourly ingest sweep because this
// protection did not exist; without it the entire ingest pipeline loses
// the per-version trace. One guard serves BOTH delete handlers so the
// policy is single-sourced — a handler renders only its own message.
const isOkfServiceCaller = (req) => {
  const callerRoles = req.user && Array.isArray(req.user.roles) ? req.user.roles : [];
  return callerRoles.some((r) => String(r).toLowerCase() === 'okf-service');
};

// D4 (chat-source resolution, 2026-11-04): okf_restricted is okf-server's
// LOCAL snapshot of the source repo's 6-1c restriction — stamped by the
// import (producer-documents stampSources) and re-propagated by the
// Access-panel toggle (propagateRestrictedToSources). The serve paths refuse
// a restricted backing file to callers who are neither Admin nor okf-service:
// the citizen-facing "original source" link (W5) must not become a side door
// around the repo fence, and doc-repo must not need okf-server reachable at
// download time (that is WHY the restriction is a stamped snapshot). 403, not
// 404: the file exists in doc-repo's own inventory — this is an authorization
// refusal the UI can render as an honest "source unavailable", distinct from
// WS2's delete-protection 403 and from the okf-server fence's anti-enum 404.
const mayServeOkfRestricted = (req, file) => {
  const callerRoles = req.user && Array.isArray(req.user.roles) ? req.user.roles : [];
  // Case-insensitive like isOkfServiceCaller — the token's role spelling has
  // drifted across realms ('Admin' policy vs lowercase claims) and the refusal
  // must key on the ROLE, not its casing. tools-admin is the okf super-role
  // (scope-authz treats it as unrestricted).
  if (callerRoles.some((r) => ['admin', 'tools-admin'].includes(String(r).toLowerCase())) || isOkfServiceCaller(req)) {
    return true;
  }
  // D4's own letter: refused WITHOUT the okf scope — a caller holding the
  // repo's scope (exact repo, read or admin level) or an ADMIN wildcard is
  // INSIDE the fence's exception. Same grammar as okf-server's
  // deriveScopeAuthz, parsed locally (doc-repo has no scope-authz
  // dependency). #2124: a READ-level wildcard does NOT cross the fence —
  // okf-server's fence gates the `*` on the admin level, this copy must
  // not become the side door around that gate.
  const repoId = file && file.okf_repo_id;
  if (!repoId) return false; // fail-closed: no repo id, no scope to match
  const scopes = req.user && Array.isArray(req.user.okfScopes) ? req.user.okfScopes : [];
  return scopes.some((s) => {
    if (typeof s !== 'string') return false;
    const parts = s.split(':');
    return (
      parts.length === 4 &&
      parts[0] === 'okf' &&
      (parts[3] === 'read' || parts[3] === 'admin') &&
      ((parts[2] === '*' && parts[3] === 'admin') || parts[2] === repoId)
    );
  });
};
const assertServeAllowed = (file, req) => {
  if (file && file.okf_restricted === true && !mayServeOkfRestricted(req, file)) {
    throw {
      status: 403,
      error: 'OKF_RESTRICTED',
      message: 'This document belongs to a restricted OKF repository and cannot be downloaded or viewed without access'
    };
  }
};

// DW-426 (review 2026-10-29 round 3): ONE IN-list AQL replaces the per-file
// getMetadataById loop (~N round-trips → 1).
// Review !622 wave 2 (#78677): this guard now FAILS CLOSED — a failed lookup
// throws, and the callers refuse the delete with 503 BUNDLE_GUARD_UNAVAILABLE.
// "Not bundle-protected" is a claim that needs evidence; answering [] on a
// transient Arango outage silently skipped the WS2 protection during exactly
// the incident class it was built for.
const bundleProtectedIds = async (fileIds) => {
  const db = await dbService.getConnection('files');
  const cursor = await db.query('FOR f IN files FILTER f.file_id IN @ids AND f.is_bundle == true RETURN f.file_id', {
    ids: fileIds
  });
  return await cursor.all();
};

// Shared refusal for the fail-closed guard: the protection could not be
// evaluated, so the destructive mutation does not proceed.
const bundleGuardUnavailable = (res, error) => {
  logger.error('Bundle-protection lookup failed — refusing delete (fail-closed)', error);
  return res.status(503).json({
    success: false,
    code: 'BUNDLE_GUARD_UNAVAILABLE',
    error: 'Cannot confirm bundle protection right now — delete refused. Retry when the database is reachable.'
  });
};

// Schema for file upload validation
const uploadSchema = Joi.object({
  author: Joi.string().max(200).optional(),
  labels: Joi.array().items(Joi.string()).default([]),
  crawlDate: Joi.date().optional(),
  sourceUrl: Joi.string().uri().optional(),
  language: Joi.string().optional().allow('', null) // Allow language to be passed
});

const searchSchema = Joi.object({
  q: Joi.string().min(2).max(100).required(),
  limit: Joi.number().integer().min(1).max(50).default(10),
  mimeType: Joi.string().optional()
});

// UPDATED: Added 'killed' to validation per state machine spec
const getFilesSchema = Joi.object({
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(50).default(10),
  language: Joi.string().min(2).max(5).optional(),
  mimeType: Joi.string().optional(),
  search: Joi.string().max(100).optional(),
  dataprepStatus: Joi.string()
    .valid('pending', 'ingesting', 'ingested', 'ingested with warnings', 'ingestion error', 'retracted', 'killed')
    .optional(),
  // Story 4.8-amend: the OKF ingest worker mirrors per-concept ingest
  // progress to the bundle zip's ingestion log, so it needs to resolve
  // the bundle file_id from doc-repo via repo_id + is_bundle=true.
  // Accept any non-empty string for repo_id (was Joi.string().uuid(), but
  // the smoke uses short test IDs + some integration paths pass prefixed IDs;
  // the route is authenticated + scoped, so no security risk in relaxing).
  repo_id: Joi.string().min(1).max(256).optional(),
  is_bundle: Joi.boolean().optional(),
  // Story 3.10 T1 (D1): origin filter for the OKF wizard's source picker —
  // "show me the crawled files". 'link' reserved for the future add-by-link
  // path distinct from the crawler.
  source: Joi.string().valid('crawl', 'upload', 'link').optional()
});

const updateFileSchema = Joi.object({
  file_name: Joi.string()
    .max(255)
    .pattern(/^[^\r\n]*$/)
    .optional(),
  labels: Joi.array().items(Joi.string()).optional(),
  author: Joi.string().max(200).optional(),
  create_date: Joi.date().optional(),
  crawl_date: Joi.date().optional(),
  source_url: Joi.string().uri().optional(),
  language: Joi.string().min(2).max(5).optional(),
  // Story 1-8g-q (2026-10-11): okf-server stamps okf_repo_id onto each source
  // file it imports, so the wizard can tell a file that already belongs to a
  // repository from a free-form one. Joi rejects unknown keys by default, so
  // without this the stamp is refused as a 400 the moment the route gate is
  // fixed — two independent blockers, both needed for the stamp to land.
  // Loose string (not .uuid()), matching repo_id above: repository ids in this
  // system are not guaranteed UUID-shaped, and the stamp must be clearable on
  // detach. Additive: this only widens the whitelist.
  okf_repo_id: Joi.string().allow(null, '').max(256).optional(),
  // D4 (chat-source resolution, 2026-11-04): okf-server's LOCAL snapshot of
  // the source repo's 6-1c restriction, stamped beside okf_repo_id by the
  // import and re-propagated by the Access-panel toggle. Serve paths refuse
  // a restricted backing file to callers who are neither Admin nor
  // okf-service (assertServeAllowed) — no runtime dependency on okf-server,
  // per the W4 mechanism decision (stamped restricted snapshot).
  okf_restricted: Joi.boolean().optional()
});

// --- NEW SCHEMAS ADDED ---

// Schema for new log entry
const ingestionLogSchema = Joi.object({
  level: Joi.string().valid('INFO', 'WARN', 'ERROR').required(),
  stage: Joi.string().required(),
  message: Joi.string().required()
});

// Schema for status update from OPEA
// UPDATED: Added 'Killed' to supported statuses
const updateStatusSchema = Joi.object({
  dataprep: Joi.object({
    status: Joi.string()
      .valid('Pending', 'Ingesting', 'Ingested', 'Ingested with Warnings', 'Ingestion Error', 'Retracted', 'Killed')
      .required(),
    ingest_date: Joi.string().isoDate().optional().allow(null, ''),
    retract_date: Joi.string().isoDate().optional().allow(null, '')
  }).required(),
  chunk_count: Joi.number().integer().min(0).optional()
});

// Schema for scheduling a site crawl
const scheduleCrawlSchema = Joi.object({
  url: Joi.string().uri().required(),
  depth: Joi.number().integer().min(1).max(20).required(),
  config: Joi.object({
    followExternalLinks: Joi.boolean().optional(),
    maxExternalDepth: Joi.number().integer().min(0).max(5).optional(),
    contentSelector: Joi.string().max(200).optional(),
    excludePatterns: Joi.array().items(Joi.string()).optional()
  }).optional()
});

// The reason a dataprep call failed, as dataprep reported it: the response
// body's `detail` (or `message`), falling back to the error's own message.
// ONE extraction for every caller — three copies of this chain had already
// drifted apart, and a drift here blinds the ingestion log exactly when it
// matters.
function errorDetail(err) {
  const data = err && err.response && err.response.data;
  return String((data && (data.detail || data.message)) || (err && err.message) || '');
}

// The dataprep ingest IDEMPOTENCY GUARD classifier — the ONE canonical copy
// in shared-lib (okf-server's ingest worker consumes the same; a producer
// contract change is one edit). It answers whether a 409 is dataprep saying
// an ingest for THIS fileId is ALREADY running — a success signal for the
// live task, which this path must carve out of the failure path rather than
// turn into a file failure. Fails CLOSED: any other 409 stays on the error
// path — never a silent fake success.
const { isIngestAlreadyRunning } = require('../../shared-lib/dataprep-ingest-contract');

class FileController {
  constructor() {
    // Bind methods to preserve 'this' context
    this.downloadFile = this.downloadFile.bind(this);
    this.downloadMultipleFiles = this.downloadMultipleFiles.bind(this);
    this.viewFile = this.viewFile.bind(this);
    this.viewFileInBrowser = this.viewFileInBrowser.bind(this);
    this.uploadFile = this.uploadFile.bind(this);
    this.uploadMultipleFiles = this.uploadMultipleFiles.bind(this);
    this.uploadLink = this.uploadLink.bind(this);
    this.getFiles = this.getFiles.bind(this);
    this.deleteFile = this.deleteFile.bind(this);
    this.searchFiles = this.searchFiles.bind(this);
    this.updateFile = this.updateFile.bind(this);
    this.searchMetadata = this.searchMetadata.bind(this);
    this.getMetadata = this.getMetadata.bind(this);
    this.ingestFile = this.ingestFile.bind(this);
    this.retractFile = this.retractFile.bind(this);
    this.ingestMultipleFiles = this.ingestMultipleFiles.bind(this);
    this.retractMultipleFiles = this.retractMultipleFiles.bind(this);

    // --- NEW BINDS ---
    this.addIngestionLog = this.addIngestionLog.bind(this);
    this.getIngestionLogs = this.getIngestionLogs.bind(this);
    this.updateFileStatus = this.updateFileStatus.bind(this);
    this.bundleIngest = this.bundleIngest.bind(this);
    this._markIngestFailure = this._markIngestFailure.bind(this);
    this.killIngestion = this.killIngestion.bind(this);
    this.recoverStuckIngests = this.recoverStuckIngests.bind(this);

    // --- CRAWLER BINDS ---
    this.scheduleSiteCrawl = this.scheduleSiteCrawl.bind(this);
    this.getCrawlJob = this.getCrawlJob.bind(this);
    this.getCrawlMetrics = this.getCrawlMetrics.bind(this);
    this.getCrawlLogs = this.getCrawlLogs.bind(this);
    this.killCrawlTask = this.killCrawlTask.bind(this);
  }

  /**
   * Process and validate labels from request body
   * @private
   * @param {Object} body - Request body
   * @returns {Array} Processed labels array
   */
  _processLabels(body) {
    if (!body.labels) return [];

    try {
      let labels = body.labels;

      if (typeof labels === 'string') {
        try {
          labels = JSON.parse(labels);
        } catch {
          labels = labels.split(',').map((label) => label.trim());
        }
      }

      // Ensure we have an array
      if (!Array.isArray(labels)) {
        labels = [labels];
      }

      // Filter out empty labels and ensure all labels are strings
      return labels.map((label) => String(label).trim()).filter((label) => label.length > 0);
    } catch (error) {
      logger.error('[FILE-CONTROLLER] Error processing labels:', error);
      return [];
    }
  }

  /**
   * Validate request body against upload schema
   * @private
   * @param {Object} body - Request body
   * @returns {Object} Validation result
   */
  _validateUploadRequest(body) {
    const { error, value } = uploadSchema.validate(body);
    if (error) {
      throw {
        status: 400,
        error: 'Validation error',
        message: error.details[0].message
      };
    }
    return value;
  }

  /**
   * Handle upload errors
   * @private
   * @param {Error} error - Error object
   * @returns {Object} Error response
   */
  _handleUploadError(error) {
    logger.error('Upload error:', error);

    if (error.status) {
      return {
        status: error.status,
        response: {
          success: false,
          error: error.error,
          message: error.message
        }
      };
    }

    // --- UPDATED: Added specific check for language error ---
    if (
      error.message.includes('documents are supported for ingestion') ||
      error.message.includes('conflicting languages')
    ) {
      return {
        status: 400,
        response: {
          success: false,
          error: 'Language not supported or conflict',
          message: error.message
        }
      };
    }

    if (error.message.includes('File type') && error.message.includes('not allowed')) {
      return {
        status: 400,
        response: {
          success: false,
          error: 'Invalid file type',
          message: error.message
        }
      };
    }

    if (error.message.includes('File size exceeds')) {
      return {
        status: 400,
        response: {
          success: false,
          error: 'File too large',
          message: error.message
        }
      };
    }

    if (error.message.includes('virus')) {
      return {
        status: 400,
        response: {
          success: false,
          error: 'Security threat detected',
          message: `File failed security scan. ${error.message}`
        }
      };
    }

    return {
      status: 500,
      response: {
        success: false,
        error: 'Upload failed',
        message: 'An error occurred while uploading the file(s)'
      }
    };
  }

  /**
   * Format file record for response
   * @private
   * @param {Object} fileRecord - File record from service
   * @returns {Object} Formatted file record
   */
  _formatFileRecord(fileRecord) {
    return {
      file_id: fileRecord.file_id,
      file_name: fileRecord.file_name,
      file_size: fileRecord.file_size,
      file_type: fileRecord.file_type,
      storage_path: fileRecord.storage_path,
      file_hash: fileRecord.file_hash,
      labels: fileRecord.labels,
      author: fileRecord.author,
      upload_date: fileRecord.uploaded_date,
      create_date: fileRecord.create_date,
      crawl_date: fileRecord.crawl_date,
      source_url: fileRecord.source_url,
      language: fileRecord.language,
      chunk_count: fileRecord.chunk_count,
      dataprep: {
        status: fileRecord.dataprep.status,
        ingest_date: fileRecord.dataprep.ingest_date,
        retract_date: fileRecord.dataprep.retract_date
      }
    };
  }

  /**
   * Get file record and physical file path
   * @private
   * @param {string} fileId - File ID
   * @returns {Object} Object containing file record and file path
   * @throws {Error} If file not found or invalid fileId
   */
  async _getFileAndPath(fileId) {
    if (!fileId) {
      throw {
        status: 400,
        error: 'Missing file ID',
        message: 'File ID is required'
      };
    }

    // retrieve file from database and search actual file on disk
    const file = await metadataService.getMetadataById(fileId);
    logger.debug(`[FILE-CONTROLLER] Retrieved file: ${JSON.stringify(file, null, 2)}`);

    if (!file) {
      throw {
        status: 404,
        error: 'File not found',
        message: 'File metadata not found in database'
      };
    }

    const fileExtension = path.extname(file.file_name).slice(1);
    logger.debug(`[FILE-CONTROLLER] File extension: ${fileExtension}`);
    const fileNameOnDisk = file.file_id + '.' + fileExtension;
    const filePath = file.storage_path || path.join(config.upload.uploadDir, fileNameOnDisk);
    const resolvedPath = path.resolve(filePath);
    const allowedDir = path.resolve(config.upload.uploadDir);
    if (!resolvedPath.startsWith(allowedDir + path.sep) && resolvedPath !== allowedDir) {
      throw {
        status: 400,
        error: 'Invalid file path',
        message: 'File path is outside the allowed upload directory'
      };
    }
    logger.debug(`[FILE-CONTROLLER] filePath: ${resolvedPath}`);

    // Check if file exists
    try {
      await fs.access(resolvedPath);
    } catch {
      throw {
        status: 404,
        error: 'File not found',
        message: 'The physical file does not exist'
      };
    }
    return { file, filePath: resolvedPath };
  }

  /**
   * Upload a file
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   */
  uploadFile = async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({
          success: false,
          error: 'No file uploaded',
          message: 'Please select a file to upload'
        });
      }

      req.body.labels = this._processLabels(req.body);
      const validatedData = this._validateUploadRequest(req.body);
      const fileRecord = await fileService.uploadFile(req.file, validatedData);

      logger.debug(`[FILE-CONTROLLER] fileRecord: ${fileRecord}`);

      res.status(201).json({
        success: true,
        message: 'File uploaded successfully',
        data: this._formatFileRecord(fileRecord)
      });
    } catch (error) {
      logger.error('[FILE-CONTROLLER] Upload process error:', error);
      const { status, response } = this._handleUploadError(error);
      res.status(status).json(response);
    }
  };

  /**
   * Upload multiple files
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   */
  uploadMultipleFiles = async (req, res) => {
    try {
      if (!req.files || req.files.length === 0) {
        return res.status(400).json({
          success: false,
          error: 'No files uploaded',
          message: 'Please select at least one file to upload'
        });
      }

      if (req.files.length > MAX_FILES_UPLOAD) {
        return res.status(400).json({
          success: false,
          error: 'Too many files',
          message: `Maximum ${MAX_FILES_UPLOAD} files can be uploaded at once`
        });
      }

      req.body.labels = this._processLabels(req.body);
      const validatedData = this._validateUploadRequest(req.body);
      const uploadPromises = req.files.map((file) => fileService.uploadFile(file, validatedData));
      const fileRecords = await Promise.all(uploadPromises);

      res.status(201).json({
        success: true,
        message: 'Files uploaded successfully',
        data: fileRecords.map((record) => this._formatFileRecord(record))
      });
    } catch (error) {
      const { status, response } = this._handleUploadError(error);
      res.status(status).json(response);
    }
  };

  uploadLink = async (req, res) => {
    try {
      const { url, fileType = 'md' } = req.body;
      if (!url) {
        return res.status(400).json({ success: false, error: 'URL is required' });
      }

      // Call fileService to handle crawling and saving
      const fileRecord = await fileService.uploadLink(url, fileType);

      logger.debug(`[FILE-CONTROLLER] fileRecord: ${fileRecord}`);

      res.status(201).json({
        success: true,
        message: 'URL crawled and html file saved successfully',
        data: this._formatFileRecord(fileRecord)
      });
    } catch (error) {
      const { status, response } = this._handleUploadError(error);
      res.status(status).json(response);
    }
  };

  /**
   * Get all files with pagination and filtering
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   */
  async getFiles(req, res) {
    try {
      // Validate query parameters
      const { error, value } = getFilesSchema.validate(req.query);
      if (error) {
        return res.status(400).json({
          success: false,
          error: 'Validation error',
          message: error.details[0].message
        });
      }

      const result = await fileService.getFiles(value);

      res.json({
        success: true,
        message: 'Files retrieved successfully',
        data: result.files,
        pagination: result.pagination
      });
    } catch (error) {
      logger.error('Get files error:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to retrieve files',
        message: 'An error occurred while retrieving files'
      });
    }
  }

  /**
   * Download file
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   */
  async downloadFile(req, res) {
    try {
      const { fileId } = req.params;
      const { file, filePath } = await this._getFileAndPath(fileId);
      // D4: the serve gate runs BEFORE any bytes move (see assertServeAllowed).
      assertServeAllowed(file, req);

      // Set appropriate headers, use file_name as the filename
      res.setHeader('Content-Disposition', buildContentDisposition('attachment', file.file_name));
      res.setHeader('Content-Type', file.file_type);

      // Send file
      res.sendFile(path.resolve(filePath));
    } catch (error) {
      logger.error('Download file error:', error);

      if (error.status) {
        return res.status(error.status).json({
          success: false,
          error: error.error,
          message: error.message
        });
      }

      res.status(500).json({
        success: false,
        error: 'Download failed',
        message: 'An error occurred while downloading the file'
      });
    }
  }

  async downloadMultipleFiles(req, res) {
    try {
      const { error, value } = batchFileIdsSchema.validate(req.body);
      if (error) {
        return res.status(400).json({
          success: false,
          error: 'Validation error',
          message: error.details[0].message
        });
      }
      const { fileIds } = value;

      // Set response headers for ZIP
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', 'attachment; filename="files.zip"');

      const archive = archiver('zip', { zlib: { level: 9 } });
      archive.pipe(res);

      for (const fileId of fileIds) {
        try {
          const { file, filePath } = await this._getFileAndPath(fileId);
          // D4: per-file refusal — the zip carries an honest error entry
          // naming the refusal, not a fake "could not find".
          assertServeAllowed(file, req);
          archive.file(filePath, { name: file.file_name });
        } catch (err) {
          // Optionally, add a text file with error info for missing files.
          // D4: when the failure carries a code (OKF_RESTRICTED), name it —
          // a refusal must not masquerade as a missing file.
          const reason = err && err.error ? `${err.error}: ${err.message}` : `Could not find file with ID ${fileId}`;
          archive.append(`Error: ${reason}\n`, { name: `ERROR_${fileId}.txt` });
        }
      }

      archive.finalize();
    } catch (error) {
      logger.error('Download multiple files error:', error);
      res.status(500).json({
        success: false,
        error: 'Batch download failed',
        message: 'An error occurred while downloading multiple files'
      });
    }
  }

  // Byte reader, split from the former all-in-one _getFileBase64 so an
  // ingest can load metadata, run its refusal guards, and only then pay for
  // buffer + base64 copies of what may be a multi-GB file (review, #1350
  // closeout). The old wrapper lost its last caller when viewFile moved to
  // the split path (D4 rewire) and is gone — the two-step shape IS the
  // contract now, so the wrapper cannot silently drift back.
  async _readFileBase64(filePath) {
    const fileBuffer = await fs.readFile(filePath);
    return fileBuffer.toString('base64');
  }

  /**
   * Get file as base64
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   */
  async viewFile(req, res) {
    try {
      const { fileId } = req.params;
      // D4: same shape as the ingest path's byte-reader split — run the
      // refusal guard on the metadata BEFORE paying for the base64 copies.
      const { file, filePath } = await this._getFileAndPath(fileId);
      assertServeAllowed(file, req);
      const base64String = await this._readFileBase64(filePath);

      // construct response with file information and base64 string
      res.json({
        success: true,
        message: 'File retrieved successfully',
        data: {
          id: file.file_id,
          file_name: file.file_name,
          file_size: file.file_size,
          file_type: file.file_type,
          base64: base64String
        }
      });
    } catch (error) {
      logger.error('Get file as base64 error:', error);

      if (error.status) {
        return res.status(error.status).json({
          success: false,
          error: error.error,
          message: error.message
        });
      }

      res.status(500).json({
        success: false,
        error: 'Failed to retrieve file',
        message: 'An error occurred while retrieving the file'
      });
    }
  }

  async viewFileInBrowser(req, res) {
    try {
      const { fileId } = req.params;
      const { file, filePath } = await this._getFileAndPath(fileId);
      // D4: the serve gate runs BEFORE any bytes move (see assertServeAllowed).
      assertServeAllowed(file, req);

      // Set appropriate headers for viewing in browser
      res.setHeader('Content-Disposition', buildContentDisposition('inline', file.file_name));
      res.setHeader('Content-Type', file.file_type);

      // Send file
      res.sendFile(path.resolve(filePath));
    } catch (error) {
      logger.error('View file in browser error:', error);

      if (error.status) {
        return res.status(error.status).json({
          success: false,
          error: error.error,
          message: error.message
        });
      }

      res.status(500).json({
        success: false,
        error: 'Failed to retrieve file',
        message: 'An error occurred while retrieving the file'
      });
    }
  }

  /**
   * Delete file by ID
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   */
  async deleteFile(req, res) {
    try {
      const { fileId } = req.params;

      if (!fileId) {
        return res.status(400).json({
          success: false,
          error: 'Missing file ID',
          message: 'File ID is required'
        });
      }

      // WS2 (David, 2026-09-25): bundle zips are OKF per-version ingestion
      // artifacts (see bundleProtectedIds). Only the okf-service account may
      // delete them; every other caller gets an explicit 403 with
      // code=BUNDLE_PROTECTED so the UI can hide the action entirely.
      if (!isOkfServiceCaller(req)) {
        let protectedIds;
        try {
          protectedIds = await bundleProtectedIds([fileId]);
        } catch (guardError) {
          return bundleGuardUnavailable(res, guardError);
        }
        const [protectedId] = protectedIds;
        if (protectedId) {
          return res.status(403).json({
            success: false,
            code: 'BUNDLE_PROTECTED',
            error: 'Bundle zips are managed by the OKF lifecycle and cannot be deleted from document management',
            message:
              'Bundle zip files are owned by the OKF repository lifecycle. Delete is only allowed via the okf-service account.'
          });
        }
      }

      const deleted = await fileService.deleteFile(fileId);
      if (deleted) {
        res.json({
          success: true,
          message: 'File deleted successfully'
        });
      } else {
        return res.status(404).json({
          success: false,
          error: 'File not found'
        });
      }
    } catch (error) {
      logger.error('Delete file error:', error);

      // Kill-before-delete in progress or unconfirmed within the wait window —
      // the file is untouched; the client should retry shortly. Code per the
      // kill-first contract ruling (#992). Optional-chained: a non-Error
      // rejection (driver edge, thrown string) must fall through to the 500
      // arm, not raise a TypeError inside the catch (review !622 wave 2,
      // #78678).
      if (error?.message?.includes('still stopping')) {
        return res.status(409).json({
          success: false,
          code: 'CRAWL_ACTIVE',
          error: 'Crawl still stopping',
          message: error.message
        });
      }

      if (error?.message?.includes('not found')) {
        return res.status(404).json({
          success: false,
          error: 'File not found',
          message: 'The requested file does not exist'
        });
      }

      // The serving guard (#78744): a still-serving document refuses delete
      // with a mapped 409, not a generic 500.
      if (error?.statusCode === 409) {
        return res.status(409).json({
          success: false,
          code: 'STILL_SERVING',
          error: 'File is still serving the corpus',
          message: error.message
        });
      }

      res.status(500).json({
        success: false,
        error: 'Delete failed',
        message: 'An error occurred while deleting the file'
      });
    }
  }

  /**
   * Delete multiple files
   */
  async deleteMultipleFiles(req, res) {
    try {
      const { error, value } = batchFileIdsSchema.validate(req.body);
      if (error) {
        return res.status(400).json({
          success: false,
          error: 'Validation error',
          message: error.details[0].message
        });
      }
      const { fileIds } = value;

      // WS2 (David, 2026-09-25): bundle protection in batch mode. A bundle in
      // the batch is a PER-FILE refusal now (#1350 round-28 review, matching the
      // client partial-refusal rendering): the deletable subset is deleted and the bundle rows
      // come back as per-file outcomes with code=BUNDLE_PROTECTED, surfacing
      // in the same partial-refusal strip the client already renders for
      // STILL_SERVING rows. The old whole-batch 403 deleted ZERO files even
      // when a mixed selection was mostly deletable — exactly the silent
      // wholesale refusal that amendment removed on the frontend. The
      // fail-closed guard (503 BUNDLE_GUARD_UNAVAILABLE) still refuses the
      // WHOLE request when the protection cannot be evaluated at all.
      let bundleRefused = new Set();
      if (!isOkfServiceCaller(req)) {
        let protectedIds;
        try {
          protectedIds = await bundleProtectedIds(fileIds);
        } catch (guardError) {
          return bundleGuardUnavailable(res, guardError);
        }
        bundleRefused = new Set(protectedIds);
        if (bundleRefused.size > 0) {
          logger.warn('[FILE-CONTROLLER] Batch delete skipping bundle-protected files', {
            protected_ids: [...bundleRefused],
            requested: fileIds.length,
            deletable: fileIds.length - bundleRefused.size
          });
        }
      }

      const results = [];
      for (const fileId of fileIds) {
        if (bundleRefused.has(fileId)) {
          results.push({
            fileId,
            success: false,
            code: 'BUNDLE_PROTECTED',
            error: 'Bundle zips are managed by the OKF lifecycle and cannot be deleted from document management'
          });
          continue;
        }
        try {
          const deleted = await fileService.deleteFile(fileId);
          results.push({ fileId, success: !!deleted });
        } catch (error) {
          results.push({ fileId, success: false, error: error.message });
        }
      }

      res.json({
        message: 'Batch delete completed',
        results
      });
    } catch (error) {
      logger.error('Delete multiple files error:', error);
      res.status(500).json({
        success: false,
        error: 'Batch delete failed',
        message: 'An error occurred while deleting multiple files'
      });
    }
  }

  /**
   * Update file metadata
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   */
  async updateFile(req, res) {
    try {
      const { fileId } = req.params;

      logger.debug(`[FILE-CONTROLLER] Update File Request: ${JSON.stringify(req.body, null, 2)}`);

      if (!fileId) {
        return res.status(400).json({
          success: false,
          error: 'Missing file ID',
          message: 'File ID is required'
        });
      }

      // Validate request body
      const { error, value } = updateFileSchema.validate(req.body);
      if (error) {
        return res.status(400).json({
          success: false,
          error: 'Validation error',
          message: error.details[0].message
        });
      }
      logger.debug(`[FILE-CONTROLLER] Update request data: ${JSON.stringify(value, null, 2)}`);

      // Process labels if provided
      if (value.labels) {
        value.labels = this._processLabels({ labels: value.labels });
      }

      // Get current file record
      const currentFile = await metadataService.getMetadataById(fileId);
      if (!currentFile) {
        return res.status(404).json({
          success: false,
          error: 'File not found',
          message: 'The requested file does not exist'
        });
      }

      // Update file record in database
      const db = await fileService.getDb();
      const updatedFile = await db
        .query(
          `
        FOR file IN files
        FILTER file.file_id == @fileId
        UPDATE file WITH @updates IN files
        RETURN NEW
      `,
          {
            fileId,
            updates: value
          }
        )
        .then((cursor) => cursor.next());

      if (!updatedFile) {
        throw new Error('Failed to update file record');
      }

      res.json({
        success: true,
        message: 'File updated successfully',
        data: this._formatFileRecord(updatedFile)
      });
    } catch (error) {
      logger.error('Update file error:', error);

      if (error.message.includes('not found')) {
        return res.status(404).json({
          success: false,
          error: 'File not found',
          message: 'The requested file does not exist'
        });
      }

      res.status(500).json({
        success: false,
        error: 'Update failed',
        message: 'An error occurred while updating the file'
      });
    }
  }

  /**
   * Search files
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   */
  async searchFiles(req, res) {
    try {
      // Validate query parameters
      const { error, value } = searchSchema.validate(req.query);
      if (error) {
        return res.status(400).json({
          success: false,
          error: 'Validation error',
          message: error.details[0].message
        });
      }

      const { q, ...options } = value;
      const results = await fileService.searchFiles(q, options);

      res.json({
        success: true,
        message: 'Search completed successfully',
        data: results,
        query: q,
        resultCount: results.length
      });
    } catch (error) {
      logger.error('Search files error:', error);
      res.status(500).json({
        success: false,
        error: 'Search failed',
        message: 'An error occurred while searching files'
      });
    }
  }

  /**
   * Search file by metadata
   */
  async searchMetadata(req, res) {
    try {
      const {
        file_name,
        file_type,
        uploaded_date_from,
        uploaded_date_to,
        create_date_from,
        create_date_to,
        labels,
        author,
        status,
        language
      } = req.query;

      const allowedFields = [
        'file_name',
        'file_type',
        'uploaded_date_from',
        'uploaded_date_to',
        'create_date_from',
        'create_date_to',
        'labels',
        'author',
        'status',
        'language'
      ];

      const invalidFields = Object.keys(req.query).filter((key) => !allowedFields.includes(key));
      if (invalidFields.length > 0) {
        return res.status(400).json({
          success: false,
          error: 'Invalid query parameters',
          message: `Invalid query parameters: ${invalidFields.join(', ')}`
        });
      }

      // Parse labels if present (comma-separated string to array)
      const labelsArray = labels ? (Array.isArray(labels) ? labels : labels.split(',').map((l) => l.trim())) : [];

      const results = await metadataService.searchMetadata(
        file_name,
        file_type,
        uploaded_date_from,
        uploaded_date_to,
        create_date_from,
        create_date_to,
        labelsArray,
        author,
        status,
        language
      );

      res.json({
        success: true,
        message: 'Metadata search completed successfully',
        data: results,
        query: req.query,
        resultCount: results.length
      });
    } catch (error) {
      logger.error('Search metadata error:', error);
      res.status(500).json({
        success: false,
        error: error.message || 'Search failed'
      });
    }
  }

  /**
   * Get file metadata by file_id
   */
  async getMetadata(req, res) {
    try {
      const { fileId } = req.params;

      if (!fileId) {
        return res.status(400).json({
          success: false,
          error: 'Missing file ID',
          message: 'File ID is required'
        });
      }

      const metadata = await metadataService.getMetadataById(fileId);
      if (!metadata) {
        return res.status(404).json({
          success: false,
          error: 'Metadata not found',
          message: 'No metadata found for the specified file ID'
        });
      }

      res.json({
        success: true,
        message: 'Metadata retrieved successfully',
        data: metadata
      });
    } catch (error) {
      logger.error('Get metadata by ID error:', error);
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to retrieve metadata'
      });
    }
  }

  // --- Helper for ingesting a single file ---

  async _ingestFileById(fileId, chunkOverlap) {
    // Metadata first, bytes later: the guards below can refuse this ingest, and
    // materialising buffer + base64 copies of a potentially multi-GB zip just to
    // answer a refusal was heap pressure on a guaranteed-return path (review,
    // #1350 closeout). The bytes are read right before the dataprep post.
    const { file, filePath } = await this._getFileAndPath(fileId);
    // Review #1350: a bundle-zip doc (is_bundle=true) must NEVER reach dataprep as a
    // chunkable document — the zip is the OKF ingestion INPUT; posting its
    // bytes to the ingest endpoint is the exact corruption is_bundle exists to
    // prevent. The bundleIngest route already skips its own kick for bundles,
    // but the ADMIN ingest entries (POST /:fileId/ingest, POST /ingest) funnel
    // through here unguarded — 'Ingest Selected' on a selection containing a
    // Pending bundle zip (uploadBundle stores bundles 'Pending') would have
    // re-chunked the whole corpus zip. One guard in the shared helper covers
    // every entry; the outcome rides back as a per-file result so batch
    // callers keep their partial-success shape (mirroring the delete path).
    if (file.is_bundle) {
      logger.warn(
        `[FILE-CONTROLLER] Refusing ingest of bundle zip ${fileId}: is_bundle docs are OKF ingestion inputs, never chunkable documents`
      );
      return {
        success: false,
        bundleProtected: true,
        // Same code the delete path answers per-file, so a batch client
        // classifies this row the same way on either endpoint.
        code: 'BUNDLE_PROTECTED',
        error: 'Bundle zip files are OKF ingestion inputs and cannot be ingested as documents'
      };
    }
    // Case-insensitive: dataprep persists the status capitalized ('Ingested'), not lowercase
    const status = file.dataprep ? (file.dataprep.status || '').toLowerCase() : '';
    if (status === 'ingested') {
      return { success: false, error: 'File has already been ingested' };
    }
    // 'Ingested with Warnings' is indexed but incomplete, and re-ingesting it after
    // raising the phase budget is its documented remedy — so it must pass the
    // guard above. But its chunks are still in the graph, and dataprep appends
    // rather than replaces, so a plain re-ingest leaves a second copy of every
    // chunk under the same file_id. The chunk_count written back afterwards
    // describes only the new copy, so nothing visible reports the duplicate.
    //
    // The dataprep retract endpoint is called directly rather than through
    // _retractFileById: that one also wipes the ingestion log, and for this case
    // the log is the diagnosis the operator is in the middle of reading.
    //
    // It has one side effect worth naming: dataprep's retract_file ends by
    // setting the document's status to 'Retracted'. That is accurate — the graph
    // genuinely is empty — and the ingest sets 'Ingesting' on success below. But
    // between the two the document is left showing 'Retracted' next to the
    // PREVIOUS run's chunk_count, which describes chunks that no longer exist.
    // Zeroing it here keeps the two consistent in that window, and `clearedPreviously`
    // stops the success path from reinstating the same stale number from
    // `file.chunk_count`.
    // True only when this call cleared the document's existing chunks below.
    let clearedPreviously = false;
    if (status === 'ingested with warnings') {
      // #1262: probe BEFORE the destructive retract. The clear below deletes a
      // STILL-RUNNING task's in-flight chunks without cancelling it, and the
      // 409 that then answered the ingest marked the file 'Ingestion Error'
      // while the live task went on writing its own final status — two
      // writers owning one status, and the re-ingest racing the very ingest
      // that made the request redundant. When a task is alive, do neither:
      // the live task owns the file; surface the duplicate exactly the way
      // the normal path's 409 carve-out does (INFO log row, 409 to the
      // client / `duplicate: true` in the batch). A failed probe (dataprep
      // unreachable) fails OPEN — the degraded re-ingest is the operator's
      // remedy for incomplete chunks, and an unreachable dataprep would fail
      // the retract or the ingest on its own.
      if (await this._dataprepTaskAlive(file.file_id)) {
        await this._writeIngestionLog(
          fileId,
          'INFO',
          'Re-ingest request ignored: an ingest for this file is already running — the live task owns the file'
        );
        const busyErr = new Error(
          'An ingest for this file is already running. Wait for it to finish before starting another one.'
        );
        busyErr.ingestAlreadyRunning = true;
        throw busyErr;
      }
      const retractUrl = `${config.dataprep.host}:${config.dataprep.port}${config.dataprep.retractPath}`;
      logger.debug(
        `[FILE-CONTROLLER] Clearing previously ingested chunks for degraded file ${fileId} before re-ingest`
      );
      let retractResponse;
      try {
        retractResponse = await axios.post(retractUrl, { fileId: file.file_id });
      } catch (retractErr) {
        // Continuing would double-index the document, and a duplicated knowledge
        // base entry is far harder to notice than a failed re-ingest.
        logger.error(`[FILE-CONTROLLER] Failed to clear degraded chunks for ${fileId}: ${retractErr.message}`);
        return {
          success: false,
          error: 'Could not clear the previous chunks of the degraded document; re-ingest aborted'
        };
      }
      if (!retractResponse.data || !retractResponse.data.success) {
        return {
          success: false,
          error: 'Could not clear the previous chunks of the degraded document; re-ingest aborted',
          details: retractResponse.data
        };
      }
      clearedPreviously = true;
      // The graph is already empty at this point, so a failure to zero the
      // count is cosmetic, not structural: it leaves the document showing the
      // PREVIOUS run's chunk_count over an empty graph until the re-ingest
      // reports a new one. Aborting here instead would strand the document in
      // exactly the state this block exists to avoid — cleared, but with a count
      // describing chunks that no longer exist — and would make a metadata
      // write failure look like a failed re-ingest.
      try {
        await metadataService.updateMetadata(fileId, { chunk_count: 0 });
      } catch (countErr) {
        logger.warn(
          `[FILE-CONTROLLER] Could not zero chunk_count for cleared file ${fileId}, continuing: ${countErr.message}`
        );
      }
    }
    // Read + encode the bytes only once every guard has passed and the degraded
    // re-ingest has cleared the graph — this is the point of no return for this
    // call, and the only point where the file contents are actually needed.
    const base64String = await this._readFileBase64(filePath);
    const dataprepUrl = `${config.dataprep.host}:${config.dataprep.port}${config.dataprep.ingestPath}`;
    logger.debug(`[FILE-CONTROLLER] Sending file to dataprep service at ${dataprepUrl}`);
    let response;
    try {
      response = await axios.post(dataprepUrl, {
        fileId: file.file_id,
        fileName: file.file_name,
        fileType: file.file_type,
        fileLabels: file.labels,
        storagePath: file.storage_path,
        fileBase64: base64String,
        graphName: file.graph_name || null,
        // DW-442 (review 2026-10-29 round 3): name the repo explicitly —
        // dataprep's OKF completion routing accepts and prefers an explicit
        // repo id over guessing it from the graph name.
        repoId: file.repo_id || null,
        // Story 2.9.7: chunk-doc version stamping (null = unminted legacy).
        bundleVersion: file.bundle_version != null ? file.bundle_version : null,
        // Optional per-request override; dataprep falls back to env DATAPREP_CHUNK_OVERLAP when omitted.
        chunkOverlap: Number.isInteger(chunkOverlap) ? chunkOverlap : undefined
      });
    } catch (err) {
      // Follow the ingestion state machine: a dataprep failure MUST transition
      // Pending/Ingesting -> 'Ingestion Error' and record an ingestion-log entry
      // (the UI surfaces these; a stuck 'Ingesting' with empty logs is a defect —
      // API smoke test caught it on the bundle path). RETHROW so the caller's
      // error mapping is preserved (e.g. the regular path maps dataprep 429 busy
      // -> 429; the bundle fire-and-forget .catch() logs).
      //
      // EXCEPT a 429: "dataprep busy" is TRANSIENT (single-flight), not a file
      // failure — marking the file 'Ingestion Error' poisons it permanently
      // (the 2.9.4 worker backs off and retries, but a poisoned file is never
      // Pending again — live-caught run 9). Leave it Pending; rethrow the 429.
      //
      // EXCEPT a 409 too: dataprep's idempotency guard means an ingest for THIS
      // file is already running. The live task owns the file and writes its own
      // final status, so marking it 'Ingestion Error' here poisoned a healthy
      // ingest and left a false permanent ERROR record in the ingestion log.
      // The status stays untouched — a second writer would race the live task.
      //
      // EXCEPT after a degraded clear: that path already retracted the file's
      // chunks and zeroed its count BEFORE this POST, so the file is damaged
      // whatever dataprep answers — the failure path is the honest report.
      const busy = this._isDataprepBusy(err);
      const alreadyRunning = !clearedPreviously && isIngestAlreadyRunning(err, file.file_id);
      if (alreadyRunning) {
        await this._writeIngestionLog(
          fileId,
          'INFO',
          `Duplicate ingest request ignored (dataprep 409): ${errorDetail(err)}`
        );
        // The route maps this error to 409. It reads the flag rather than
        // re-deriving the decision from its own copy of the id, so the two
        // can never disagree about one event.
        err.ingestAlreadyRunning = true;
      } else if (!busy) {
        await this._markIngestFailure(fileId, file, `dataprep call failed: ${errorDetail(err)}`);
      }
      throw err;
    }
    if (response.data.success) {
      await metadataService.updateMetadata(fileId, {
        // After a degraded clear, `file.chunk_count` is the PREVIOUS run's count of
        // chunks that no longer exist — dataprep's ingest response carries no
        // chunk_count of its own ("Ingestion started in background"), so the
        // `|| file.chunk_count` fallback below would reinstate exactly the stale
        // number the clear removed. Report 0 and let dataprep's background task
        // write the real count when the ingest finishes.
        chunk_count: response.data.chunk_count || (clearedPreviously ? 0 : file.chunk_count) || 0,
        dataprep: {
          status: 'Ingesting',
          ingest_date: new Date().toISOString(),
          retract_date: file.dataprep.retract_date || null
        }
      });
      return { success: true };
    } else {
      await this._markIngestFailure(fileId, file, `dataprep rejected: ${JSON.stringify(response.data).slice(0, 300)}`);
      return { success: false, error: response.data };
    }
  }

  // --- #1019: a busy dataprep (429) is TRANSIENT — the batch absorbs it ---
  // The ingest slot gate answers 429 only when every slot is busy. Inside a
  // BATCH submission that is not a file failure: the file is healthy, the
  // machine is just busy. The batch retries with exponential backoff so a
  // tight burst no longer reports failureCount N-1 — the delay bounds keep a
  // pathological venue from hanging the request forever, and a row that is
  // STILL busy after the last attempt reports the 429 with its retry count.
  // Single-file ingest keeps its immediate-429 contract (the UI tells the
  // operator to wait; a one-file submit should not hang on a long holdout).
  _isDataprepBusy(err) {
    return !!(err && err.response && err.response.status === 429);
  }

  // The shared parse of the three busy-wait knobs: a non-integer or a value
  // outside [0, max] (null = uncapped) falls back to the default — bounded
  // BOTH ways where a bound exists, so a typo'd 999999 in .env cannot turn
  // the batch handler into an unbounded retry stream.
  _boundedIntEnv(name, max, fallback) {
    const n = parseInt(process.env[name], 10);
    return Number.isInteger(n) && n >= 0 && (max === null || n <= max) ? n : fallback;
  }

  _ingestBusyAttempts() {
    // Bounded BOTH ways: outside 0..20 the value is REJECTED to the default
    // 5 — the 30s delay cap bounds each wait, not the count. 20 retries ≈
    // 8.5 min worst case per file.
    return this._boundedIntEnv('DOC_REPO_INGEST_BUSY_RETRIES', 20, 5);
  }

  _ingestBusyBaseMs() {
    return this._boundedIntEnv('DOC_REPO_INGEST_BUSY_BASE_MS', null, 2000);
  }

  _ingestBusyBudgetMs() {
    // The batch's TOTAL busy-wait budget (all files, one clock). The Kong
    // files-route read timeout is 60s and the handler sends nothing until the
    // whole batch resolves — so the budget (45s default) is what keeps the
    // worst-case batch inside the gateway window instead of surfacing a Kong
    // 504 that erases every row's result (#1944's okf-import lesson).
    return this._boundedIntEnv('DOC_REPO_INGEST_BUSY_BUDGET_MS', null, 45000);
  }

  /** Injectable sleep — tests stub this; production waits the real delay. */
  _sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async _ingestFileByIdWithBusyRetry(fileId, chunkOverlap, busyState) {
    const maxRetries = this._ingestBusyAttempts();
    const baseMs = this._ingestBusyBaseMs();
    let attempt = 0;
    for (;;) {
      try {
        const result = await this._ingestFileById(fileId, chunkOverlap);
        return attempt > 0 ? { ...result, busyRetries: attempt } : result;
      } catch (err) {
        const busy = this._isDataprepBusy(err);
        // Provenance even at 0 retries: a busy row must stay distinguishable
        // from any other failure row when the deployer pins retries to 0.
        if (busy) err.busyRetries = attempt;
        const delay = Math.min(baseMs * Math.pow(2, attempt), 30000);
        const overBudget = Date.now() + delay > busyState.deadline;
        if (!busy || attempt >= maxRetries || overBudget) {
          if (busy && overBudget && attempt > 0) err.busyBudgetExhausted = true;
          throw err;
        }
        attempt += 1;
        logger.warn(
          `[FILE-CONTROLLER] dataprep busy (429) for ${fileId} — retry ${attempt}/${maxRetries} in ${delay}ms (#1019)`
        );
        await this._writeIngestionLog(
          fileId,
          'INFO',
          `dataprep busy (429) — retry ${attempt}/${maxRetries} in ${delay}ms`
        );
        await this._sleep(delay);
      }
    }
  }
  /** Transition a file to 'Ingestion Error' + write an ingestion-log entry (state machine). */
  async _markIngestFailure(fileId, file, detail) {
    try {
      await metadataService.updateMetadata(fileId, {
        dataprep: {
          status: 'Ingestion Error',
          ingest_date: file.dataprep ? file.dataprep.ingest_date || new Date().toISOString() : new Date().toISOString(),
          retract_date: (file.dataprep && file.dataprep.retract_date) || null
        }
      });
    } catch (metaErr) {
      logger.error(`Failed to mark file ${fileId} as Ingestion Error: ${metaErr.message}`);
    }
    await this._writeIngestionLog(fileId, 'ERROR', detail);
    logger.error(`Ingest failed for ${fileId}: ${detail}`);
  }

  /** Write one ingestion-log row. A log-write failure never masks the ingest outcome. */
  async _writeIngestionLog(fileId, level, message) {
    try {
      await fileService.addIngestionLog(fileId, {
        level,
        stage: 'dataprep',
        message: String(message).slice(0, 500)
      });
    } catch (logErr) {
      logger.error(`Failed to write ingestion log for ${fileId}: ${logErr.message}`);
    }
  }

  /** Dataprep task liveness probe (POST /v1/dataprep/task_status, body
   * {fileId} → {alive}) — the same endpoint okf-server's dataprepTaskAlive
   * consumes. False on ANY failure: dead/unknown = safe to proceed, so a
   * dataprep outage never blocks the degraded re-ingest remedy (#1262). */
  async _dataprepTaskAlive(fileId) {
    // The wire contract (path, body, bounded timeout, fail-open) is shared
    // with okf-server's ingest worker: one implementation, so a contract
    // change cannot land on one side only.
    return isDataprepTaskAlive(axios, `${config.dataprep.host}:${config.dataprep.port}`, fileId, {
      onError: (err) =>
        logger.warn(
          `[FILE-CONTROLLER] Task liveness probe failed for ${fileId} — treating task as dead: ${err.message}`
        )
    });
  }

  // --- OKF Bundle Ingest (Story 2.5) ---
  // Accepts a base64 bundle, ClamAV scans (reuses fileService.uploadBundle),
  // bypasses the upload allowlist/langdetect/text-extraction pipeline, and
  // creates a files doc carrying graph_name + repo_id (T5 extractMetadata fix).
  // Returns 202 and kicks off ingestion fire-and-forget (code-review fix,
  // 2026-08-14): there is NO background worker that drains Pending files today
  // (crawlWorker polls crawl_job only), so the route itself must trigger
  // _ingestFileById — which reads graph_name from the files doc (T1) — without
  // blocking the response. The Redis-Streams ingestionWorker (Story 2.9.4)
  // will replace this kick when it lands.
  async bundleIngest(req, res) {
    try {
      // Round 11 (!622): the app.js parser exemption matches this path
      // case-sensitively while the Express router matches case-insensitively
      // (POST /API/files/INGEST-BUNDLE gets NO parser at all), and a
      // non-JSON Content-Type skips the route's own express.json — both
      // leave req.body undefined. Destructuring it threw a generic 500
      // ('Cannot destructure') instead of a clean 400.
      if (!req.body || typeof req.body !== 'object') {
        return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'a JSON request body is required' });
      }
      const { bundle, graph_name, repo_id, originalFileName, labels, defer_kick, bundle_version, is_bundle, source } =
        req.body;

      // Joi validation
      const schema = Joi.object({
        bundle: Joi.string().base64().required(),
        // Story #978 born-right graph naming (David, 2026-08-31): okf-server
        // derives the graph name from the repo NAME + version —
        // `OKF_<name-slug>_v<N>` — so the legacy uuid-only shape
        // (`OKF_<repo_id>`) is no longer the only legal form.
        graph_name: Joi.string()
          .pattern(/^OKF_[a-z0-9-]+(_v[0-9]+)?$/)
          .required(),
        // Relaxed to the same shape GET /api/files validates (getFilesSchema
        // above): repository ids are not guaranteed UUID-shaped — the smoke
        // uses short test IDs and some integration paths pass prefixed IDs.
        // The route is authenticated + role-gated, so the shape carries no
        // security weight (review 2026-10-29 round 3; was .uuid()).
        repo_id: Joi.string().min(1).max(256).required(),
        originalFileName: Joi.string().allow('').optional(),
        // Selected knowledge-hierarchy labels ride on the files doc (same as
        // the single-upload path) and flow to dataprep as file_labels, where
        // they scope chunk labeling (see dataprep _finalize_chunk_labels).
        labels: Joi.array().items(Joi.string().max(200)).default([]),
        // Story 2.9.7 (ADR-031): the minted repo version rides the files doc
        // and is forwarded to datapretreat at kick time (null = unminted).
        bundle_version: Joi.number().integer().min(1).allow(null).default(null),
        // Story 2.9.1: when true, store + ClamAV-scan + create the Pending
        // files doc but do NOT kick dataprep — the OKF ingestionWorker (2.9.4)
        // owns draining. Per-concept orchestrator enqueues use this so they
        // never race dataprep's single-ingest lock (429).
        defer_kick: Joi.boolean().default(false),
        // Story 2.9.5-amend (2026-08-18): a ZIP BUNDLE file doc — the zip is the
        // ingestion INPUT, stored at 'Ingested' + is_bundle=true (never re-chunked;
        // its concepts are enqueued separately). The worker ignores it (non-Pending).
        is_bundle: Joi.boolean().default(false),
        // ROUND 28 (review — ingest-bundle collision): WHO is storing this
        // bundle. The (repo_id, bundle_version) reuse guard is an idempotency
        // mechanism for the PUBLISH-export path's interrupted retry — it must
        // never fire for a user-zip import, or the import silently receives
        // the publish zip instead of storing its own bytes (silent data loss
        // on the re-import-into-a-published-repo workflow). Explicit opt-in:
        // reuse fires ONLY for 'publish-export'; both okf-server callers
        // declare their source.
        source: Joi.string().valid('publish-export', 'user-import').optional()
      });
      const { error, value } = schema.validate({
        bundle,
        graph_name,
        repo_id,
        originalFileName,
        labels,
        defer_kick,
        bundle_version,
        is_bundle,
        source
      });
      if (error) {
        return res.status(400).json({ error: 'VALIDATION_ERROR', message: error.details[0].message });
      }

      // Ownership assertion: the LEGACY uuid-named graph must match
      // OKF_{repo_id}. Born-right names (`OKF_<slug>_v<N>`) derive from the
      // repo NAME + version — doc-repo cannot recompute them, so they pass on
      // format alone (okf-server derives them from the registry server-side;
      // this route is internal, service-token-gated).
      const isBornRightName = /^OKF_[a-z0-9-]+_v[0-9]+$/.test(graph_name);
      const isLegacyOwned = graph_name === `OKF_${repo_id}`;
      if (!isBornRightName && !isLegacyOwned) {
        return res.status(400).json({
          error: 'OWNERSHIP_MISMATCH',
          message: `graph_name must be the born-right OKF_<slug>_v<N> form or equal OKF_${repo_id}`
        });
      }

      // IDEMPOTENT PER (repo_id, bundle_version) — PUBLISH-EXPORT CALLERS
      // ONLY (!622 round 21c, #80943; scoped round 28, review: ingest-bundle
      // collision). An interrupted publish that died between the zip store
      // and the registry's bundles[] merge leaves a zip no registry entry
      // references; the retry re-exported version N and APPENDED a second
      // entry — and bundleProtectedIds makes the orphan undeletable. When
      // this exact version already has a stored zip, return IT instead of
      // minting a duplicate file (bundleProtectedIds still protects the
      // reuse — the bundle is the same corpus fingerprint).
      // The guard is ENDPOINT-GLOBAL no more: it previously also matched a
      // USER-zip import that sent the same (repo_id, repo.version) — that
      // caller received the PUBLISH zip while its own bytes were dropped,
      // silently (silent data loss on the re-import-into-a-published-repo
      // workflow). Reuse now requires the caller to declare
      // source='publish-export'; findBundleByRepoVersion additionally
      // filters to publish-export docs, so a post-import publish retry can
      // never adopt the user's zip through the lookup either.
      if (repo_id && value.bundle_version != null && value.source === 'publish-export') {
        const existing = await fileService.findBundleByRepoVersion(repo_id, value.bundle_version);
        if (existing) {
          logger.info('ingest-bundle: reuse existing bundle for (repo_id, bundle_version)', {
            repo_id,
            bundle_version: value.bundle_version,
            existing_file_id: existing.file_id
          });
          return res.status(200).json({
            ...existing,
            reused: true,
            message: `bundle for version ${value.bundle_version} already stored — returning the existing file`
          });
        }
      }

      // Decode base64 → buffer
      const buffer = Buffer.from(bundle, 'base64');

      // Store + ClamAV scan + files doc (graph_name + repo_id + bundle_version
      // persisted via T5 + Story 2.9.7; is_bundle stores the ZIP + labels;
      // source identifies the caller class — publish-export vs user-import —
      // so the reuse lookup can tell the two bundle families apart).
      const result = await fileService.uploadBundle(buffer, {
        originalFileName,
        graph_name,
        repo_id,
        bundle_version: value.bundle_version,
        labels: value.labels,
        is_bundle: value.is_bundle,
        source: value.source
      });

      // Fire-and-forget ingestion kick (does not block the 202). dataprep.status
      // transitions Pending → Ingesting via _ingestFileById; a failure is
      // logged and surfaces via the files doc status, never a silent drop.
      // SKIPPED when defer_kick (Story 2.9.1): the doc stays 'Pending' for the
      // 2.9.4 worker to drain (per-concept enqueues would race the 429 lock).
      // ALWAYS skipped for a bundle-zip doc (is_bundle): the zip is the ingestion
      // INPUT, not a chunkable file — its concepts were enqueued separately.
      if (!value.defer_kick && !value.is_bundle) {
        setImmediate(() => {
          this._ingestFileById(result.file_id).catch((ingestErr) => {
            // A duplicate kick (dataprep's 409 idempotency guard) is not a
            // failure: the bundle is already being ingested. Logging it as an
            // error would put the same false ERROR into the log stream that
            // the ingestion log no longer carries.
            if (ingestErr.ingestAlreadyRunning) {
              logger.info(
                `[FILE-CONTROLLER] Bundle ingest already running for ${result.file_id} — duplicate kick ignored`
              );
              return;
            }
            logger.error(`[FILE-CONTROLLER] Bundle async ingestion failed for ${result.file_id}: ${ingestErr.message}`);
          });
        });
      }

      return res.status(value.is_bundle ? 201 : 202).json({
        success: true,
        message: value.is_bundle ? 'OKF bundle zip stored' : 'Bundle accepted for async ingestion',
        file_id: result.file_id,
        graph_name,
        ...(value.is_bundle ? { is_bundle: true, file_name: result.file_name } : {})
      });
    } catch (err) {
      if (err.message && err.message.includes('virus')) {
        // AC2/AC6: reject + log + audit trail (malware attempt must be visible)
        logger.error(`[FILE-CONTROLLER] Bundle ingest malware rejected: ${err.message}`);
        return res.status(400).json({ error: 'MALWARE_DETECTED', message: err.message });
      }
      logger.error(`Bundle ingest error: ${err.message}`);
      return res.status(500).json({ error: 'BUNDLE_INGEST_ERROR', message: err.message });
    }
  }

  // --- Single file ingest ---
  async ingestFile(req, res) {
    try {
      const { fileId } = req.params;
      // Same Joi contract as the batch endpoint — string "200" coerces to 200,
      // floats/negatives rejected, missing field accepted as undefined.
      const { value: singleBody } = singleIngestSchema.validate(req.body || {});
      const chunkOverlap = Number.isInteger(singleBody.chunkOverlap) ? singleBody.chunkOverlap : undefined;
      const result = await this._ingestFileById(fileId, chunkOverlap);
      if (result.success) {
        return res.json({ success: true, message: 'File ingested successfully' });
      } else if (result.bundleProtected) {
        // Review #1350: a bundle zip refused by the shared guard is a client-error
        // refusal (4xx), not a dataprep failure — same code the delete path
        // answers, so the UI treats one policy with one string.
        logger.warn(`[FILE-CONTROLLER] Bundle-zip ingest refused for ${fileId} (BUNDLE_PROTECTED)`);
        return res.status(403).json({
          success: false,
          code: 'BUNDLE_PROTECTED',
          error: result.error,
          message:
            'Bundle zip files are owned by the OKF repository lifecycle and are ingested via the OKF pipeline, not as documents.'
        });
      } else {
        return res.status(500).json({ success: false, error: 'Data prep failed.', details: result.error });
      }
    } catch (error) {
      // A 409 from dataprep is its idempotency guard: an ingest for THIS file
      // is already running, so the duplicate request conflicts with a live
      // ingest. 409 Conflict says that; a 500 would report a healthy ingest
      // as a server failure. The flag is set by _ingestFileById, which owns
      // the decision — re-deriving it here could disagree with it. Handled
      // BEFORE the error log: a duplicate request is not a failure, and a
      // full axios error with its stack says it was.
      if (error.ingestAlreadyRunning) {
        logger.info(
          `[FILE-CONTROLLER] Ingest request ignored for ${req.params.fileId}: an ingest for this file is already running`
        );
        return res.status(409).json({
          success: false,
          error: 'Conflict',
          message: 'An ingest for this file is already running. Wait for it to finish before starting another one.'
        });
      }

      logger.error('Ingest file error:', error);

      // --- FIXED: Check for 429 Busy status from Dataprep ---
      if (this._isDataprepBusy(error)) {
        return res.status(429).json({
          success: false,
          error: 'Too Many Requests',
          message:
            'Only a single dataprep job can be run at any given time. Wait until the current job finishes before submitting new jobs'
        });
      }

      res.status(500).json({ success: false, error: error.message });
    }
  }

  // --- Multiple file ingest ---
  async ingestMultipleFiles(req, res) {
    try {
      const { error, value } = batchFileIdsSchema.validate(req.body);
      if (error) {
        return res.status(400).json({ success: false, error: 'Validation error', message: error.details[0].message });
      }
      const { fileIds, chunkOverlap: validatedOverlap } = value;
      // Use the Joi-validated value rather than req.body: Joi has already
      // coerced strings ("200" → 200) and rejected floats/negatives/strings-
      // that-cannot-coerce. Reading from req.body bypassed that contract.
      const batchOverlap = Number.isInteger(validatedOverlap) ? validatedOverlap : undefined;
      const results = [];
      // ONE budget clock for the whole batch (#1019 / Kong 60s read cut): the
      // handler sends nothing until every row resolves, so the budget bounds
      // the total busy-wait, not just a single file's.
      const busyState = { deadline: Date.now() + this._ingestBusyBudgetMs() };
      for (const fileId of fileIds) {
        try {
          const result = await this._ingestFileByIdWithBusyRetry(fileId, batchOverlap, busyState);
          results.push({ fileId, ...result });
        } catch (error) {
          // A duplicate (dataprep's 409 idempotency guard) is not an ingest
          // failure: the file IS being ingested, by the task that is already
          // running. Reporting it as a failure would tell the operator a
          // healthy ingest failed, and keep the file selected for a retry
          // that hits the same 409.
          results.push(
            error.ingestAlreadyRunning
              ? { fileId, success: true, duplicate: true, message: 'An ingest for this file is already running.' }
              : {
                  fileId,
                  success: false,
                  error: error.message,
                  ...(error.busyRetries != null ? { busyRetries: error.busyRetries } : {}),
                  ...(error.busyBudgetExhausted ? { busyBudgetExhausted: true } : {})
                }
          );
        }
      }
      const successCount = results.filter((r) => r.success).length;
      return res.status(207).json({
        success: successCount > 0,
        successCount,
        failureCount: results.length - successCount,
        results
      });
    } catch (error) {
      logger.error('Ingest multiple files error:', error);
      return res.status(500).json({ success: false, error: error.message });
    }
  }

  // --- Helper for retracting a single file ---
  async _retractFileById(fileId) {
    const file = await metadataService.getMetadataById(fileId);
    if (!file) return { success: false, error: 'File not found' };
    // Case-insensitive: dataprep persists the status capitalized ('Retracted'), not lowercase
    if (!file.dataprep || (file.dataprep.status || '').toLowerCase() === 'retracted') {
      return { success: false, error: 'File has already been retracted' };
    }
    const dataprepUrl = `${config.dataprep.host}:${config.dataprep.port}${config.dataprep.retractPath}`;
    // G5 fix (Story 2.9.6): retract must target the graph the file was ingested
    // into — the file's graph_name (OKF per-repo graphs), falling back to
    // dataprep's unified default when unset.
    const response = await axios.post(dataprepUrl, {
      fileId: file.file_id,
      graphName: file.graph_name || null
    });
    if (response.data.success) {
      await metadataService.updateMetadata(fileId, {
        chunk_count: 0, // Reset chunk count on retract
        dataprep: {
          status: 'retracted',
          ingest_date: file.dataprep.ingest_date || null,
          retract_date: new Date().toISOString()
        }
      });
      // Clean up the ingestion log entries for this file (no longer relevant once retracted).
      try {
        await fileService.deleteIngestionLogs(file.file_id);
      } catch (logErr) {
        logger.warn(`Retract: failed to clean ingestion logs for ${fileId}: ${logErr.message}`);
      }
      return { success: true };
    } else {
      return { success: false, error: response.data };
    }
  }

  // --- Single file retract ---
  async retractFile(req, res) {
    try {
      const { fileId } = req.params;
      const result = await this._retractFileById(fileId);
      if (result.success) {
        return res.json({ success: true, message: 'File retracted successfully' });
      } else if (result.error === 'File not found') {
        return res.status(404).json({ success: false, error: 'File not found' });
      } else {
        return res.status(500).json({ success: false, error: 'Dataprep retract failed', details: result.error });
      }
    } catch (error) {
      logger.error('Retract file error:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  // --- Multiple file retract ---
  async retractMultipleFiles(req, res) {
    try {
      const { error, value } = batchFileIdsSchema.validate(req.body);
      if (error) {
        return res.status(400).json({ success: false, error: 'Validation error', message: error.details[0].message });
      }
      const { fileIds } = value;
      const results = [];
      for (const fileId of fileIds) {
        try {
          const result = await this._retractFileById(fileId);
          results.push({ fileId, ...result });
        } catch (error) {
          results.push({ fileId, success: false, error: error.message });
        }
      }
      const successCount = results.filter((r) => r.success).length;
      return res.status(207).json({
        success: successCount > 0,
        successCount,
        failureCount: results.length - successCount,
        results
      });
    } catch (error) {
      logger.error('Retract multiple files error:', error);
      return res.status(500).json({ success: false, error: error.message });
    }
  }

  // --- NEW METHODS ---

  /**
   * Add an ingestion log entry
   */
  async addIngestionLog(req, res) {
    try {
      const { fileId } = req.params;
      const { error, value } = ingestionLogSchema.validate(req.body);

      if (error) {
        return res.status(400).json({
          success: false,
          error: 'Validation error',
          message: error.details[0].message
        });
      }

      const logEntry = await fileService.addIngestionLog(fileId, value);
      res.status(201).json({
        success: true,
        message: 'Log entry created',
        data: logEntry
      });
    } catch (error) {
      logger.error('Add ingestion log error:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to add log entry',
        message: error.message
      });
    }
  }

  /**
   * Get all ingestion logs for a file
   */
  async getIngestionLogs(req, res) {
    try {
      const { fileId } = req.params;
      const logs = await fileService.getIngestionLogs(fileId);
      res.json({
        success: true,
        message: 'Logs retrieved successfully',
        data: logs,
        resultCount: logs.length
      });
    } catch (error) {
      logger.error('Get ingestion logs error:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to retrieve logs',
        message: error.message
      });
    }
  }

  /**
   * Update file status (called by OPEA service)
   */
  async updateFileStatus(req, res) {
    try {
      const { fileId } = req.params;
      const { error, value } = updateStatusSchema.validate(req.body);

      if (error) {
        return res.status(400).json({
          success: false,
          error: 'Validation error',
          message: error.details[0].message
        });
      }

      // Use metadataService.updateMetadata to safely update allowed fields
      const updatedFile = await metadataService.updateMetadata(fileId, value);

      res.json({
        success: true,
        message: 'File status updated successfully',
        data: updatedFile
      });
    } catch (error) {
      logger.error('Update file status error:', error);
      if (error.message.includes('not found')) {
        return res.status(404).json({ success: false, error: 'File not found' });
      }
      res.status(500).json({
        success: false,
        error: 'Failed to update file status',
        message: error.message
      });
    }
  }

  /**
   * Kill ingestion for a specific file
   */
  async killIngestion(req, res) {
    try {
      const { fileId } = req.params;
      // Triggers the signal in genieai_dataprep_microservice.py
      const dataprepUrl = `${config.dataprep.host}:${config.dataprep.port}/v1/dataprep/kill_ingest`;

      const response = await axios.post(dataprepUrl, { fileId });
      // dataprep reports "no active task" as {success:false, status:404} in a
      // 200 body — forward it as a real error status so the UI does not show
      // "Kill request sent" for a file whose ingest already finished (or was
      // never dispatched). Live 2026-09-15: the Bali kill toasted success on a
      // completed file while the repo-wide drain kept running.
      if (response.data && response.data.success === false) {
        // Whitelist the forwarded status: dataprep's documented "no active
        // task" body is {success:false, status:404}, and that one maps
        // through; every OTHER status value in a 200 body — a 200 echo, a
        // garbage string — maps to 502, so the client can neither read the
        // failure as a success nor receive an invalid echoed HTTP status
        // (review 2026-10-29 round 3; same false-success class as the
        // 2026-09-15 fix below).
        const upstream = Number(response.data.status);
        return res.status(upstream === 404 ? 404 : 502).json({
          success: false,
          error: 'NO_ACTIVE_INGEST',
          message: response.data.message || 'No active ingestion task found for this file.'
        });
      }
      res.json(response.data);
    } catch (error) {
      logger.error('Kill ingestion error:', error);
      res.status(500).json({ success: false, message: error.message });
    }
  }

  /**
   * Release files stuck in 'Ingesting' back to 'Pending' (#610).
   * Called by dataprep once at startup: its in-memory task registry dies with
   * the process, so rows still 'Ingesting' after a restart are orphaned — the
   * UI keeps the Ingest button disabled and kill-ingest 404s forever.
   */
  async recoverStuckIngests(req, res) {
    try {
      // The caller's still-live task ids: an ingest accepted while the
      // recovery was retrying is not an orphan and must not be released.
      // Joi returns the ORIGINAL input on error, so the error must be
      // checked — an unchecked malformed body reaches the AQL bind and
      // surfaces as a 500 (retried 30× by dataprep) instead of a 400.
      const { error, value } = recoverStuckSchema.validate(req.body || {});
      if (error) {
        return res.status(400).json({ success: false, error: 'Validation error', message: error.details[0].message });
      }
      const recovered = await metadataService.recoverStuckIngests(value.excludeFileIds);
      // The response precedes the log writes (#1252, drainRecoveryLogs
      // above): the caller's 30 s control-plane budget covers the release
      // UPDATE, not the per-file bookkeeping. Chunks of 50 keep the drain's
      // pressure bounded (an unbounded fan-out would fire hundreds of
      // simultaneous ArangoDB inserts at the just-booted stack).
      res.json({ success: true, recovered, count: recovered.length });
      // A throw in the drain itself would be an unhandled rejection; the
      // per-write rejections are already absorbed inside the drain.
      drainRecoveryLogs(recovered).catch((error) => logger.error(`Recovery log drain failed: ${error.message}`));
    } catch (error) {
      logger.error('Recover stuck ingests error:', error);
      return res.status(500).json({ success: false, error: error.message });
    }
  }

  // --- NEW CRAWLER METHODS ---

  /**
   * Schedule a new site crawl
   */
  async scheduleSiteCrawl(req, res) {
    try {
      const { error, value } = scheduleCrawlSchema.validate(req.body);

      if (error) {
        return res.status(400).json({
          success: false,
          error: 'Validation error',
          message: error.details[0].message
        });
      }

      const { url, depth, config } = value;

      // Delegate to service (passing config)
      const fileRecord = await fileService.scheduleSiteCrawl(url, depth, config);

      res.status(202).json({
        success: true,
        message: 'Site crawl scheduled successfully',
        data: this._formatFileRecord(fileRecord)
      });
    } catch (error) {
      logger.error('[FILE-CONTROLLER] Schedule crawl error:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to schedule crawl',
        message: error.message
      });
    }
  }

  /**
   * Get the status of a crawl job
   */
  async getCrawlJob(req, res) {
    try {
      const { fileId } = req.params;
      if (!fileId) {
        return res.status(400).json({ success: false, error: 'File ID required' });
      }

      const job = await fileService.getCrawlJobByFileId(fileId);

      if (!job) {
        return res.status(404).json({ success: false, error: 'Crawl job not found' });
      }

      res.json({
        success: true,
        message: 'Crawl job retrieved',
        data: job
      });
    } catch (error) {
      logger.error('[FILE-CONTROLLER] Get crawl job error:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  /**
   * Get live crawl metrics
   */
  async getCrawlMetrics(req, res) {
    try {
      const { fileId } = req.params;
      if (!fileId) {
        return res.status(400).json({ success: false, error: 'File ID required' });
      }

      // Call service
      const metrics = await fileService.getCrawlMetrics(fileId);

      if (!metrics) {
        // Return defaults if no metrics found yet
        return res.json({ success: true, data: { crawlRate: 0, processed: 0 } });
      }

      res.json({
        success: true,
        message: 'Crawl metrics retrieved',
        data: metrics
      });
    } catch (error) {
      logger.error('[FILE-CONTROLLER] Get crawl metrics error:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  /**
   * Get crawl logs
   */
  async getCrawlLogs(req, res) {
    try {
      const { fileId } = req.params;
      if (!fileId) {
        return res.status(400).json({ success: false, error: 'File ID required' });
      }

      const logs = await fileService.getCrawlLogs(fileId);

      res.json({
        success: true,
        message: 'Crawl logs retrieved',
        data: logs,
        count: logs.length
      });
    } catch (error) {
      logger.error('[FILE-CONTROLLER] Get crawl logs error:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }

  /**
   * Send a kill signal to a crawl job
   */
  async killCrawlTask(req, res) {
    try {
      const { fileId } = req.params;
      if (!fileId) {
        return res.status(400).json({ success: false, error: 'File ID required' });
      }

      await fileService.killCrawlTask(fileId);

      res.json({
        success: true,
        message: 'Kill signal sent to crawl task'
      });
    } catch (error) {
      logger.error('[FILE-CONTROLLER] Kill crawl error:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }
}

module.exports = new FileController();
// Re-export module-scoped helpers so test suites can import the canonical
// implementations instead of re-declaring them inline (test-coupling junk).
// Backwards-compatible: the default export remains the FileController instance.
module.exports.buildContentDisposition = buildContentDisposition;
module.exports.batchFileIdsSchema = batchFileIdsSchema;
module.exports.singleIngestSchema = singleIngestSchema;
module.exports.MAX_BATCH_SIZE = MAX_BATCH_SIZE;
