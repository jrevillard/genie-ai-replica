import { assertApiClient } from '../ports/api-client';
import httpApiClient from '../adapters/http';

const apiClient = assertApiClient(httpApiClient, ['amend', 'create', 'read', 'remove']);

/**
 * Service for handling all document file-related API requests for the document repository.
 */
const documentFileService = {
  /**
   * Gets a paginated and filtered list of file metadata.
   * @param {Object} params - The query parameters.
   * @param {number} [params.page=1] - Page number.
   * @param {number} [params.limit=10] - Items per page.
   * @param {string} [params.category] - Filter by category.
   * @param {string} [params.search] - Search term.
   * @returns {Promise<Object>} The paginated list of files.
   */
  async getFiles(params) {
    try {
      const response = await apiClient.read('/files', { params });
      return response.data;
    } catch (error) {
      console.error('Error fetching files:', error);
      throw error;
    }
  },

  /**
   * Gets the metadata for a single file.
   * @param {string} fileId - The unique ID of the file.
   * @returns {Promise<Object>} The file metadata object.
   */
  async getFileMetadata(fileId) {
    try {
      const response = await apiClient.read(`/files/${fileId}`);

      // This is the key change:
      // Instead of returning the whole response.data object,
      // we extract and return the nested 'data' property which contains the file.
      return response.data.data;
    } catch (error) {
      console.error(`Error fetching metadata for file ${fileId}:`, error);
      throw error;
    }
  },

  /**
   * Uploads a single file using FormData.
   * @param {FormData} formData - The FormData object containing the file and any metadata.
   * @returns {Promise<Object>} The response from the server.
   */
  async uploadFile(formData) {
    try {
      const response = await apiClient.create('/files/upload', formData, {
        headers: { 'Content-Type': 'multipart/form-data' }
      });
      return response.data;
    } catch (error) {
      console.error('Error uploading single file:', error);
      throw error;
    }
  },

  /**
   * Uploads a file by crawling a public URL (Synchronous / Single Page).
   * @param {string} url - The URL to crawl.
   * @returns {Promise<Object>} The response from the server.
   */
  async uploadLink(url) {
    try {
      const response = await apiClient.create('/files/upload-link', { url });
      return response.data;
    } catch (error) {
      console.error('Error uploading link:', error);
      throw error;
    }
  },

  /**
   * Updates the metadata for a specific file.
   * @param {string} fileId - The ID of the file to update.
   * @param {Object} updates - An object containing the fields to update.
   * @returns {Promise<Object>} The updated file metadata.
   */
  async updateFile(fileId, updates) {
    try {
      const response = await apiClient.amend(`/files/${fileId}`, updates);
      return response.data;
    } catch (error) {
      console.error(`Error updating file ${fileId}:`, error);
      throw error;
    }
  },

  /**
   * Downloads a file's CONTENT through the authenticated client.
   *
   * WHY NOT A PLAIN `<a href>`: doc-repo's file router applies
   * `authenticateToken` to every route, and the download route is not on the
   * public-path list — a browser NAVIGATION sends no Authorization header
   * (the SPA holds its token in memory),
   * so the link answers `401 TOKEN_INVALID`. Verified live against the
   * running stack: `GET /api/files/<id>/download` without a bearer answers
   * 401. The axios interceptor is what adds the header, so the download has
   * to go through it.
   *
   * @param {string} fileId - The ID of the file to download.
   * @returns {Promise<{blob: Blob, fileName: string|null}>} The content and
   *   the server's file name (from content-disposition) when it carries one.
   */
  async downloadFile(fileId) {
    try {
      const response = await apiClient.read(
        `/files/${encodeURIComponent(fileId)}/download`,
        {},
        { responseType: 'blob' }
      );
      const disposition = (response && response.headers && response.headers['content-disposition']) || '';
      const match = /filename="?([^";]+)"?/.exec(disposition);
      return { blob: response.data, fileName: match ? match[1] : null };
    } catch (error) {
      console.error(`Error downloading file ${fileId}:`, error);
      throw error;
    }
  },

  /**
   * Fetch a file's view body as a blob for the in-dialog viewer. Rides
   * native fetch: the viewer needs the raw blob and its caller owns the
   * error display, so the api client's error envelope would change the
   * outcome.
   * @param {string} fileUrl - The view URL.
   * @param {string} accessToken - OIDC access token.
   * @returns {Promise<Blob>} The file body.
   */
  async fetchViewBlob(fileUrl, accessToken) {
    const response = await fetch(fileUrl, {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: 'no-store'
    });

    if (!response.ok) throw new Error(`Failed to fetch file: ${response.status}`);

    return response.blob();
  },

  /**
   * Deletes a single file.
   * @param {string} fileId - The ID of the file to delete.
   * @returns {Promise<Object>} The confirmation response.
   */
  async deleteFile(fileId) {
    try {
      const response = await apiClient.remove(`/files/${fileId}`);
      return response.data;
    } catch (error) {
      console.error(`Error deleting file ${fileId}:`, error);
      throw error;
    }
  },

  /**
   * Triggers the ingestion process for a single file.
   * @param {string} fileId - The ID of the file to ingest.
   * @returns {Promise<Object>} The confirmation response.
   */
  async ingestFile(fileId) {
    try {
      // This corresponds to the backend route: POST /api/files/:fileId/ingest
<<<<<<< HEAD
      // #1261: a 409 is dataprep's idempotency guard — an ingest for this
      // file is ALREADY running, so the caller (FileDetailsDialog) owns the
      // display of that outcome and the global error toast must stay silent
      // for exactly that status.
      const response = await apiClient.create(`/files/${fileId}/ingest`, {}, { silentStatuses: [409] });
=======
      const response = await apiClient.create(`/files/${fileId}/ingest`);
>>>>>>> origin/main
      return response.data;
    } catch (error) {
      console.error(`Error ingesting file ${fileId}:`, error);
      throw error;
    }
  },

  /**
   * Triggers the ingestion process for multiple files.
   * @param {string[]} fileIds - An array of file IDs to ingest.
   * @returns {Promise<Object>} The confirmation response.
   */
  async ingestMultipleFiles(fileIds) {
    try {
      const response = await apiClient.create('/files/ingest', { fileIds });
      return response.data;
    } catch (error) {
      console.error('Error ingesting multiple files:', error);
      throw error;
    }
  },

  /**
   * Retracts multiple files from the system.
   * @param {string[]} fileIds - An array of file IDs to retract.
   * @returns {Promise<Object>} The confirmation response.
   */
  async retractMultipleFiles(fileIds) {
    try {
      const response = await apiClient.create('/files/retract', { fileIds });
      return response.data;
    } catch (error) {
      console.error('Error retracting multiple files:', error);
      throw error;
    }
  },

  /**
   * Deletes multiple files in one batch (Document Management tab — Batch
   * Delete button). Admin-only on the server (route guards it); bundles are
   * refused with 403 BUNDLE_PROTECTED server-side so the UI never needs
   * to know about them.
   * @param {string[]} fileIds - An array of file IDs to delete.
   * @returns {Promise<{results: Array<{fileId: string, success: boolean, error?: string}>}>}
   */
  async deleteMultipleFiles(fileIds) {
    try {
      const response = await apiClient.remove('/files', { data: { fileIds } });
      return response.data;
    } catch (error) {
      console.error('Error deleting multiple files:', error);
      throw error;
    }
  },

  /**
   * Gets all ingestion logs for a specific file.
   * @param {string} fileId - The ID of the file.
   * @returns {Promise<Object>} The API response containing the list of logs.
   */
  async getIngestionLogs(fileId) {
    try {
      // This corresponds to the backend route: GET /api/files/:fileId/ingestion-log
      const response = await apiClient.read(`/files/${fileId}/ingestion-log`);
      return response.data; // Assumes backend returns { success: true, data: [...] }
    } catch (error) {
      console.error(`Error fetching ingestion logs for file ${fileId}:`, error);
      throw error;
    }
  },

  // --- NEW CRAWLER METHODS ---

  /**
   * Schedules a new asynchronous full-site crawl.
   * @param {Object} options - The crawl options.
   * @param {string} options.url - The URL to crawl.
   * @param {number} options.depth - The depth of the crawl (1-20).
   * @param {Object} [options.config] - Advanced config (selectors, exclusions).
   * @returns {Promise<Object>} The response containing the new file stub.
   */
  async scheduleSiteCrawl(options) {
    try {
      const response = await apiClient.create('/files/crawl/schedule', options);
      return response.data;
    } catch (error) {
      console.error('Error scheduling site crawl:', error);
      throw error;
    }
  },

  /**
   * Gets the crawl job status for a specific file.
   * @param {string} fileId - The ID of the file associated with the crawl job.
   * @returns {Promise<Object>} The API response containing the crawl job details.
   */
  async getCrawlJob(fileId) {
<<<<<<< HEAD
    // #2795 — silence ONLY the expected-absent 404 ("no crawl job" for a
    // crawl-origin file whose job is not yet present): a 5xx on the probe
    // stays visible to the interceptor's toast + log.
    const response = await apiClient.read(`/files/${fileId}/crawl-job`, {}, { silentStatuses: [404] });
=======
    // { silent: true }: a 404 ("no crawl job") is an expected, handled outcome
    // for crawl-origin files whose job is not (yet) present — it must not
    // surface a user-facing error toast via the shared HTTP error interceptor.
    const response = await apiClient.read(`/files/${fileId}/crawl-job`, {}, { silent: true });
>>>>>>> origin/main
    return response.data;
  },

  /**
   * Gets the live crawl metrics for a specific file.
   * @param {string} fileId - The ID of the file.
   * @returns {Promise<Object>} The API response containing the crawl metrics.
   */
  async getCrawlMetrics(fileId) {
    try {
<<<<<<< HEAD
      // #2795 — silence ONLY the expected-absent 404 (metrics absent while
      // no crawl is running); a 5xx on the probe stays visible.
      const response = await apiClient.read(`/files/${fileId}/crawl-metrics`, {}, { silentStatuses: [404] });
=======
      // { silent: true }: metrics may be absent while no crawl is running; avoid
      // a user-facing toast for this expected-no-data case.
      const response = await apiClient.read(`/files/${fileId}/crawl-metrics`, {}, { silent: true });
>>>>>>> origin/main
      // Expected return: { success: true, data: { ...metrics } }
      return response.data;
    } catch (error) {
      console.error(`Error fetching crawl metrics for file ${fileId}:`, error);
      throw error;
    }
  },

  /**
   * Gets the crawl logs for a specific file.
   * @param {string} fileId - The ID of the file.
   * @returns {Promise<Object>} The API response containing the list of crawl logs.
   */
  async getCrawlLogs(fileId) {
    try {
<<<<<<< HEAD
      // #2795 — silence ONLY the expected-absent 404 (an empty/missing log
      // set is a normal state); a 5xx on the probe stays visible.
      const response = await apiClient.read(`/files/${fileId}/crawl-log`, {}, { silentStatuses: [404] });
=======
      // { silent: true }: an empty/missing log set is a normal state, not a
      // user-facing error.
      const response = await apiClient.read(`/files/${fileId}/crawl-log`, {}, { silent: true });
>>>>>>> origin/main
      return response.data;
    } catch (error) {
      console.error(`Error fetching crawl logs for file ${fileId}:`, error);
      throw error;
    }
  },

  /**
   * Sends a kill signal to a running crawl task.
   * @param {string} fileId - The ID of the file associated with the crawl job.
   * @returns {Promise<Object>} The API response confirming the kill signal.
   */
  async killCrawl(fileId) {
    try {
      const response = await apiClient.create(`/files/${fileId}/kill-crawl`);
      return response.data;
    } catch (error) {
      console.error(`Error sending kill signal for file ${fileId}:`, error);
      throw error;
    }
  },

  /**
   * Sends a kill signal to a running ingestion task.
   * @param {string} fileId - The ID of the file associated with the ingestion job.
   * @returns {Promise<Object>} The API response confirming the kill signal.
   */
  async killIngestion(fileId) {
    try {
      const response = await apiClient.create(`/files/${fileId}/kill-ingest`);
      return response.data;
    } catch (error) {
      console.error(`Error killing ingestion for ${fileId}:`, error);
      throw error;
    }
  }
};

export default documentFileService;
