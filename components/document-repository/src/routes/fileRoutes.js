const express = require('express');
const fileController = require('../controllers/fileController');
const appConfig = require('../config/appConfig');
const { uploadSingle, uploadMultiple, validateFiles, handleMulterError } = require('../middlewares/fileUpload');
const { authenticateToken, authorizeRole } = require('../middlewares/keycloak-auth-middleware');
const { ADMIN_ONLY, DOCUMENT_LIFECYCLE, SERVICE_CALLBACK, INGESTION_LOG_READ } = require('../config/rolePolicy');

const router = express.Router();

// Apply authentication to all routes
router.use(authenticateToken);

/**
 * @swagger
 * /api/files/upload:
 *   post:
 *     summary: Upload a single file
 *     tags: [Files]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             properties:
 *               file:
 *                 type: string
 *                 format: binary
 *                 description: The file to upload
 *               description:
 *                 type: string
 *                 description: File description
 *               category:
 *                 type: string
 *                 enum: [general, data, reports, documents]
 *                 description: File category
 *               tags:
 *                 type: array
 *                 items:
 *                   type: string
 *                 description: Array of tags
 *     responses:
 *       '200':
 *         description: File uploaded successfully
 *       '401':
 *         description: Unauthorized
 *       '403':
 *         description: Forbidden - Admin role required
 */
// handleMulterError sits immediately after the multer middleware (and before
// validateFiles) because that is where Express reaches it: when fileFilter
// calls cb(new Error(...)), multer forwards the error with next(err), and the
// router then skips every remaining 3-arg layer in this stack until it hits a
// 4-arg error handler. Without it the error ran past this route entirely and
// landed in app.js's global errorHandler, which has no branch for it → a
// client-side "csv is not allowed" (a 400 by design; see the allowlist in
// config/appConfig.js and the [NOT PLANNED] csv/json rows in the OKF
// import-scope gap analysis) was answered 500 Internal Server Error with the
// reason discarded. Production evidence 2026-10-12: POST /api/files/upload
// with a .csv → 500. Note there was no "Handling custom file filter error"
// warn line in the log — proof this handler was never reached.
router.post(
  '/upload',
  authorizeRole(ADMIN_ONLY),
  uploadSingle,
  handleMulterError,
  validateFiles,
  fileController.uploadFile
);

/**
 * @swagger
 * /api/files/uploads:
 *   post:
 *     summary: Upload multiple files
 *     tags: [Files]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             properties:
 *               files:
 *                 type: array
 *                 items:
 *                   type: string
 *                   format: binary
 *                 description: Array of files to upload (max 5)
 *               description:
 *                 type: string
 *                 description: Description for all files
 *               category:
 *                 type: string
 *                 enum: [general, data, reports, documents]
 *                 description: Category for all files
 *               tags:
 *                 type: array
 *                 items:
 *                   type: string
 *                 description: Array of tags for all files
 *     responses:
 *       '200':
 *         description: Files uploaded successfully
 *       '401':
 *         description: Unauthorized
 *       '403':
 *         description: Forbidden - Admin role required
 */
// Same reasoning as /upload above: uploadMultiple's fileFilter rejection has
// to be caught by a 4-arg handler inside this route's own middleware stack,
// or it becomes a 500 from the global handler.
router.post(
  '/uploads',
  authorizeRole(ADMIN_ONLY),
  uploadMultiple,
  handleMulterError,
  validateFiles,
  fileController.uploadMultipleFiles
);

/**
 * @swagger
 * /api/files/upload-link:
 *   post:
 *     summary: Upload a link (webpage), crawl the content and save as a file (Synchronous/Single Page)
 *     tags: [Files]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - url
 *             properties:
 *               url:
 *                 type: string
 *                 description: The URL to crawl and save
 *     responses:
 *       '200':
 *         description: Link uploaded and processed successfully
 *       '401':
 *         description: Unauthorized
 *       '403':
 *         description: Forbidden - Admin role required
 */
router.post('/upload-link', authorizeRole(ADMIN_ONLY), fileController.uploadLink);

/**
 * @swagger
 * /api/files/crawl/schedule:
 *   post:
 *     summary: Schedule a new asynchronous site crawl (Full Site)
 *     tags: [Files]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - url
 *               - depth
 *             properties:
 *               url:
 *                 type: string
 *                 description: The target URL to crawl
 *               depth:
 *                 type: integer
 *                 minimum: 1
 *                 maximum: 20
 *                 description: The crawl depth (1-20)
 *               config:
 *                 type: object
 *                 properties:
 *                   followExternalLinks:
 *                     type: boolean
 *                   maxExternalDepth:
 *                     type: integer
 *                   contentSelector:
 *                     type: string
 *                   excludePatterns:
 *                     type: array
 *                     items:
 *                       type: string
 *     responses:
 *       '202':
 *         description: Crawl scheduled successfully
 *       '400':
 *         description: Invalid input
 *       '401':
 *         description: Unauthorized
 *       '403':
 *         description: Forbidden - Admin role required
 */
router.post('/crawl/schedule', authorizeRole(ADMIN_ONLY), fileController.scheduleSiteCrawl);

/**
 * @swagger
 * /api/files:
 *   get:
 *     summary: Get all files with pagination and filtering
 *     tags: [Files]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           default: 1
 *         description: Page number
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 10
 *           maximum: 50
 *         description: Items per page
 *       - in: query
 *         name: category
 *         schema:
 *           type: string
 *         description: Filter by category
 *       - in: query
 *         name: mimeType
 *         schema:
 *           type: string
 *         description: Filter by MIME type
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         description: Search in file names and descriptions
 *     responses:
 *       '200':
 *         description: List of files
 *       '401':
 *         description: Unauthorized
 */
router.get('/', fileController.getFiles);

/**
 * @swagger
 * /api/files/search:
 *   get:
 *     summary: Search files by metadata
 *     tags: [Files]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: q
 *         required: true
 *         schema:
 *           type: string
 *           minLength: 2
 *           maxLength: 100
 *         description: Search query
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 10
 *           maximum: 50
 *         description: Number of results
 *       - in: query
 *         name: category
 *         schema:
 *           type: string
 *         description: Filter by category
 *       - in: query
 *         name: mimeType
 *         schema:
 *           type: string
 *         description: Filter by MIME type
 *     responses:
 *       '200':
 *         description: Search results
 *       '401':
 *         description: Unauthorized
 */
router.get('/search', fileController.searchMetadata);

/**
 * @swagger
 * /api/files/search/files:
 *   get:
 *     summary: Search files by text query
 *     description: Full-text search across file names, source URLs, and authors
 *     tags: [Files]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: q
 *         required: true
 *         schema:
 *           type: string
 *           minLength: 2
 *           maxLength: 100
 *         description: Search query
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 50
 *           default: 10
 *         description: Maximum number of results
 *       - in: query
 *         name: mimeType
 *         schema:
 *           type: string
 *         description: Filter by MIME type
 *     responses:
 *       '200':
 *         description: Search results
 *       '401':
 *         description: Unauthorized
 */
router.get('/search/files', fileController.searchFiles);

/**
 * @swagger
 * /api/files/{fileId}:
 *   get:
 *     summary: Get file metadata by ID
 *     tags: [Files]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: fileId
 *         required: true
 *         schema:
 *           type: string
 *         description: File ID
 *     responses:
 *       '200':
 *         description: File metadata
 *       '401':
 *         description: Unauthorized
 *       '404':
 *         description: File not found
 */
router.get('/:fileId', fileController.getMetadata);

/**
 * @swagger
 * /api/files/{fileId}/crawl-job:
 *   get:
 *     summary: Get the crawl job status for a file
 *     tags: [Files]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: fileId
 *         required: true
 *         schema:
 *           type: string
 *         description: File ID
 *     responses:
 *       '200':
 *         description: Crawl job details
 *       '401':
 *         description: Unauthorized
 *       '403':
 *         description: Forbidden - Admin role required
 *       '404':
 *         description: Job not found
 */
router.get('/:fileId/crawl-job', authorizeRole(ADMIN_ONLY), fileController.getCrawlJob);

/**
 * @swagger
 * /api/files/{fileId}/crawl-metrics:
 *   get:
 *     summary: Get the live crawl metrics for a file
 *     tags: [Files]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: fileId
 *         required: true
 *         schema:
 *           type: string
 *         description: File ID
 *     responses:
 *       '200':
 *         description: Crawl metrics
 *       '401':
 *         description: Unauthorized
 *       '403':
 *         description: Forbidden - Admin role required
 */
router.get('/:fileId/crawl-metrics', authorizeRole(ADMIN_ONLY), fileController.getCrawlMetrics);

/**
 * @swagger
 * /api/files/{fileId}/crawl-log:
 *   get:
 *     summary: Get all crawl log entries for a file
 *     tags: [Files]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: fileId
 *         required: true
 *         schema:
 *           type: string
 *         description: File ID
 *     responses:
 *       '200':
 *         description: List of crawl log entries
 *       '401':
 *         description: Unauthorized
 *       '403':
 *         description: Forbidden - Admin role required
 */
router.get('/:fileId/crawl-log', authorizeRole(ADMIN_ONLY), fileController.getCrawlLogs);

/**
 * @swagger
 * /api/files/{fileId}/kill-crawl:
 *   post:
 *     summary: Triggers the kill signal for a crawl task
 *     tags: [Files]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: fileId
 *         required: true
 *         schema:
 *           type: string
 *         description: File ID
 *     responses:
 *       '200':
 *         description: Kill signal sent successfully
 *       '401':
 *         description: Unauthorized
 *       '403':
 *         description: Forbidden - Admin role required
 *       '404':
 *         description: Job not found
 */
router.post('/:fileId/kill-crawl', authorizeRole(ADMIN_ONLY), fileController.killCrawlTask);

/**
 * @swagger
 * /api/files/{fileId}/kill-ingest:
 *   post:
 *     summary: Triggers the kill signal for a ingestion task
 *     tags: [Files]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: fileId
 *         required: true
 *         schema:
 *           type: string
 *         description: File ID
 *     responses:
 *       '200':
 *         description: Kill signal sent successfully
 *       '401':
 *         description: Unauthorized
 *       '403':
 *         description: Forbidden - Admin role required
 *       '404':
 *         description: Job not found
 */
router.post('/:fileId/kill-ingest', authorizeRole(ADMIN_ONLY), fileController.killIngestion);

/**
 * @swagger
 * /api/files/{fileId}/view:
 *   get:
 *     summary: Get file as base64 for viewing
 *     tags: [Files]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: fileId
 *         required: true
 *         schema:
 *           type: string
 *         description: File ID
 *     responses:
 *       '200':
 *         description: File content in base64
 *       '401':
 *         description: Unauthorized
 *       '404':
 *         description: File not found
 */
router.get('/:fileId/view', fileController.viewFile);

/**
 * @swagger
 * /api/files/{fileId}/viewbrowser:
 *   get:
 *     summary: View file in browser (if supported)
 *     tags: [Files]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: fileId
 *         required: true
 *         schema:
 *           type: string
 *         description: File ID
 *     responses:
 *       '200':
 *         description: File content for browser viewing
 *       '401':
 *         description: Unauthorized
 *       '404':
 *         description: File not found
 */
router.get('/:fileId/viewbrowser', fileController.viewFileInBrowser);

/**
 * @swagger
 * /api/files/{fileId}/download:
 *   get:
 *     summary: Download file by ID
 *     tags: [Files]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: fileId
 *         required: true
 *         schema:
 *           type: string
 *         description: File ID
 *     responses:
 *       '200':
 *         description: File downloaded successfully
 *       '401':
 *         description: Unauthorized
 *       '404':
 *         description: File not found
 */
router.get('/:fileId/download', fileController.downloadFile);

/**
 * @swagger
 * /api/files/downloads:
 *   post:
 *     summary: Download multiple files as a ZIP archive
 *     tags: [Files]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - fileIds
 *             properties:
 *               fileIds:
 *                 type: array
 *                 items:
 *                   type: string
 *                 description: Array of file IDs to download
 *     responses:
 *       '200':
 *         description: ZIP archive downloaded successfully
 *       '401':
 *         description: Unauthorized
 */
router.post('/downloads', fileController.downloadMultipleFiles);

/**
 * @swagger
 * /api/files/{fileId}:
 *   delete:
 *     summary: Delete file by ID
 *     tags: [Files]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: fileId
 *         required: true
 *         schema:
 *           type: string
 *         description: File ID
 *     responses:
 *       '200':
 *         description: File deleted successfully
 *       '401':
 *         description: Unauthorized
 *       '404':
 *         description: File not found
 */
// Story #978 lifecycle: the okf-server service account deletes SUPERSEDED
// bundle zips at publish (one live bundle per repo) — same trust as the
// ingest-bundle route above.
router.delete('/:fileId', authorizeRole(DOCUMENT_LIFECYCLE), fileController.deleteFile);

/**
 * @swagger
 * /api/files:
 *   delete:
 *     summary: Delete multiple files by IDs
 *     tags: [Files]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - fileIds
 *             properties:
 *               fileIds:
 *                 type: array
 *                 items:
 *                   type: string
 *                 description: Array of file IDs to delete
 *     responses:
 *       '200':
 *         description: Files deleted successfully
 *       '401':
 *         description: Unauthorized
 */
router.delete('/', authorizeRole(ADMIN_ONLY), fileController.deleteMultipleFiles);

/**
 * @swagger
 * /api/files/{fileId}:
 *   patch:
 *     summary: Update file metadata
 *     tags: [Files]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: fileId
 *         required: true
 *         schema:
 *           type: string
 *         description: File ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               updates:
 *                 type: object
 *                 description: JSON object with the fields to update
 *     responses:
 *       '200':
 *         description: File metadata updated successfully
 *       '401':
 *         description: Unauthorized
 *       '403':
 *         description: Forbidden - Admin role required
 *       '404':
 *         description: File not found
 */
// okf-service allowed (Story 1-8g-q, 2026-10-11): okf-server stamps
// okf_repo_id onto each source file it imports (producer-documents
// stampSources), so the wizard can tell a file that already belongs to a
// repository from a free-form one. That stamp was 403-ing 41/41 files —
// this route alone carried the Admin-only gate while every comparable
// orchestrator mutation below (ingest, retract, delete, enqueue, status)
// already permitted the same service account. This restores the intended
// role; it is not an admin escalation (mapRole maps okf-service to exactly
// that scalar — it holds no admin composite).
router.patch('/:fileId', authorizeRole(DOCUMENT_LIFECYCLE), fileController.updateFile);

/**
 * @swagger
 * /api/files/{fileId}/ingest:
 *   post:
 *     summary: Ingest a file
 *     tags: [Files]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: fileId
 *         required: true
 *         schema:
 *           type: string
 *         description: File ID
 *     responses:
 *       '200':
 *         description: File ingested successfully
 *       '401':
 *         description: Unauthorized
 *       '403':
 *         description: Forbidden - Admin role required
 *       '404':
 *         description: File not found
 *       '409':
 *         description: Conflict - an ingest for this file is already running
 */
// okf-service allowed (Story 2.9.6/2.9.4): the OKF orchestrator's worker owns
// draining per-concept Pending files — it authenticates as the okf-server
// service client (okf-service role), same as the enqueue route below.
router.post('/:fileId/ingest', authorizeRole(DOCUMENT_LIFECYCLE), fileController.ingestFile);

/**
 * @swagger
 * /api/files/{fileId}/retract:
 *   post:
 *     summary: Retract a file
 *     tags: [Files]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: fileId
 *         required: true
 *         schema:
 *           type: string
 *         description: File ID
 *     responses:
 *       '200':
 *         description: File retracted successfully
 *       '401':
 *         description: Unauthorized
 *       '403':
 *         description: Forbidden - Admin role required
 *       '404':
 *         description: File not found
 */
// okf-service allowed: the 2.9.4 orphan sweeper retracts chunks via the service
// client; retracts carry the file's graph_name (G5 — never the wrong graph).
router.post('/:fileId/retract', authorizeRole(DOCUMENT_LIFECYCLE), fileController.retractFile);

/**
 * @swagger
 * /api/files/ingest:
 *   post:
 *     summary: Ingest multiple files
 *     tags: [Files]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [fileIds]
 *             properties:
 *               fileIds:
 *                 type: array
 *                 items: { type: string }
 *                 minItems: 1
 *                 maxItems: 50
 *     responses:
 *       '207':
 *         description: Multi-status — partial success possible; check successCount and per-file results
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, description: 'true if at least one file succeeded' }
 *                 successCount: { type: integer }
 *                 failureCount: { type: integer }
 *                 results:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       fileId: { type: string }
 *                       success: { type: boolean }
 *                       duplicate: { type: boolean, description: 'true when an ingest for this file was already running — the file IS being ingested by that task; success=true means queued, not queued by this request' }
 *                       message: { type: string, description: 'duplicate entries carry the conflict reason instead of error' }
 *                       error: { type: string, description: 'present only when success=false' }
 *       '400':
 *         description: Validation error (e.g. fileIds missing, empty, or &gt; 50)
 *       '401':
 *         description: Unauthorized
 *       '403':
 *         description: Forbidden - Admin role required
 */
router.post('/ingest', authorizeRole(ADMIN_ONLY), fileController.ingestMultipleFiles);

/**
 * @swagger
 * /api/files/ingest/recover-stuck:
 *   post:
 *     summary: Release files stuck in 'Ingesting' back to 'Pending' (dataprep startup recovery)
 *     description: >
 *       Called by the dataprep service once at startup. Its in-memory task
 *       registry dies with the process, so any file still marked 'Ingesting'
 *       after a restart is orphaned; this flips those rows to 'Pending' and
 *       logs a WARN entry per file. Same role as the dataprep status callback.
 *     tags: [Files]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       '200':
 *         description: Files released (possibly none)
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean }
 *                 recovered:
 *                   type: array
 *                   items: { type: string }
 *                 count: { type: integer }
 *       '400':
 *         description: Validation error (e.g. excludeFileIds not an array of strings)
 *       '401':
 *         description: Unauthorized
 *       '403':
 *         description: Forbidden - service callback role required
 *       '500':
 *         description: Recovery query failed
 */
router.post('/ingest/recover-stuck', authorizeRole(SERVICE_CALLBACK), fileController.recoverStuckIngests);

/**
 * @swagger
 * /api/files/ingest-bundle:
 *   post:
 *     summary: Ingest an OKF bundle (bypasses upload allowlist; ClamAV scanned; threads graph_name)
 *     tags: [Files]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - bundle
 *               - graph_name
 *               - repo_id
 *             properties:
 *               bundle:
 *                 type: string
 *                 format: byte
 *                 description: Base64-encoded bundle content
 *               graph_name:
 *                 type: string
 *                 description: The OKF graph name (OKF_{repo_id})
 *               repo_id:
 *                 type: string
 *                 description: The OKF repository ID
 *               originalFileName:
 *                 type: string
 *                 description: Original file name for the stored file
 *               labels:
 *                 type: array
 *                 items:
 *                   type: string
 *                 description: Selected knowledge-hierarchy labels (persisted on the files doc; scopes chunk labeling)
 *     responses:
 *       '202':
 *         description: Bundle accepted for async ingestion
 *       '400':
 *         description: Invalid input or malware detected
 *       '403':
 *         description: Forbidden - Admin role required
 */
// The bundle body is exempt from the app's global 10mb JSON parser (see
// app.js) — this route parses it with its own, config-driven limit
// (upload.bundleMaxBodyMb, OKF_BUNDLE_MAX_MB, default 100 MB = 10× the
// global JSON cap).
const bundleBodyLimit = `${appConfig.upload.bundleMaxBodyMb}mb`;
router.post(
  '/ingest-bundle',
  express.json({ limit: bundleBodyLimit }),
  authorizeRole(DOCUMENT_LIFECYCLE),
  fileController.bundleIngest
);

/**
 * @swagger
 * /api/files/retract:
 *   post:
 *     summary: Retract multiple files
 *     tags: [Files]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [fileIds]
 *             properties:
 *               fileIds:
 *                 type: array
 *                 items: { type: string }
 *                 minItems: 1
 *                 maxItems: 50
 *     responses:
 *       '207':
 *         description: Multi-status — partial success possible; check successCount and per-file results
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, description: 'true if at least one file succeeded' }
 *                 successCount: { type: integer }
 *                 failureCount: { type: integer }
 *                 results:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       fileId: { type: string }
 *                       success: { type: boolean }
 *                       error: { type: string, description: 'present only when success=false' }
 *       '400':
 *         description: Validation error (e.g. fileIds missing, empty, or &gt; 50)
 *       '401':
 *         description: Unauthorized
 *       '403':
 *         description: Forbidden - Admin role required
 */
router.post('/retract', authorizeRole(ADMIN_ONLY), fileController.retractMultipleFiles);

/**
 * @swagger
 * /api/files/{fileId}/ingestion-log:
 *   post:
 *     summary: Add an ingestion log entry for a file
 *     tags: [Files]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: fileId
 *         required: true
 *         schema:
 *           type: string
 *         description: File ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - level
 *               - message
 *             properties:
 *               level:
 *                 type: string
 *                 enum: [info, warn, error, debug]
 *                 description: Log level
 *               message:
 *                 type: string
 *                 description: The log message
 *               stage:
 *                 type: string
 *                 description: The ingestion stage (e.g., 'dataprep', 'embedding')
 *     responses:
 *       '201':
 *         description: Log entry added successfully
 *       '401':
 *         description: Unauthorized
 *       '403':
 *         description: Forbidden - Admin or dataprep-service role required
 *       '404':
 *         description: File not found
 */
// Story 4.8-amend: the OKF ingest worker mirrors per-concept ingestion
// progress to the bundle zip's ingestion log (David's 3rd-time directive
// 2026-08-20). The okf-server service-account client holds the bootstrap
// `tools-admin` super-role (see genie-realm.yaml client role mapping) so
// the worker's mirror POSTs succeed.
router.post('/:fileId/ingestion-log', authorizeRole(SERVICE_CALLBACK), fileController.addIngestionLog);

/**
 * @swagger
 * /api/files/{fileId}/ingestion-log:
 *   get:
 *     summary: Get all ingestion log entries for a file
 *     tags: [Files]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: fileId
 *         required: true
 *         schema:
 *           type: string
 *         description: File ID
 *     responses:
 *       '200':
 *         description: List of log entries
 *       '401':
 *         description: Unauthorized
 */
router.get('/:fileId/ingestion-log', authorizeRole(INGESTION_LOG_READ), fileController.getIngestionLogs);

/**
 * @swagger
 * /api/files/{fileId}/status:
 *   patch:
 *     summary: Update file ingestion status and chunk count (for internal/OPEA use)
 *     tags: [Files]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: fileId
 *         required: true
 *         schema:
 *           type: string
 *         description: File ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               dataprep:
 *                 type: object
 *                 properties:
 *                   status:
 *                     type: string
 *                     enum: [Pending, Ingesting, Ingested, Ingested with Warnings, Ingestion Error, Retracted]
 *                   chunk_count:
 *                     type: integer
 *     responses:
 *       '200':
 *         description: File status updated successfully
 *       '401':
 *         description: Unauthorized
 */
router.patch(
  '/:fileId/status',
  // Story 4.8-amend: the okf-server service client drives the BUNDLE state
  // machine (Pending → Ingesting → Ingested|Error) through this route.
  authorizeRole(SERVICE_CALLBACK),
  fileController.updateFileStatus
);

module.exports = router;
