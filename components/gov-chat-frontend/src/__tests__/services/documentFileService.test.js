'use strict';

// Closure-based references for jest.mock hoisting compatibility
const mockGet = jest.fn();
const mockPost = jest.fn();
const mockPut = jest.fn();
const mockDelete = jest.fn();
const mockPatch = jest.fn();

jest.mock('@/adapters/http', () =>
  require('@/__tests__/helpers/httpAdapterMock').createHttpAdapterMock({
    read: (...args) => mockGet(...args),
    create: (...args) => mockPost(...args),
    replace: (...args) => mockPut(...args),
    remove: (...args) => mockDelete(...args),
    amend: (...args) => mockPatch(...args)
  })
);

const documentFileService = require('@/services/documentFileService').default;

describe('documentFileService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  // =========================================================================
  // getFiles
  // =========================================================================
  describe('getFiles', () => {
    it('fetches paginated file list', async () => {
      mockGet.mockResolvedValue({
        data: { files: [{ _key: 'file-1', originalName: 'doc.pdf' }], pagination: { total: 1 } }
      });

      const result = await documentFileService.getFiles({ page: 1, limit: 10 });

      expect(mockGet).toHaveBeenCalledWith('/files', { params: { page: 1, limit: 10 } });
      expect(result.files).toHaveLength(1);
    });

    it('passes search and category filters', async () => {
      mockGet.mockResolvedValue({ data: { files: [], pagination: { total: 0 } } });

      await documentFileService.getFiles({ category: 'reports', search: 'annual' });

      expect(mockGet).toHaveBeenCalledWith('/files', {
        params: { category: 'reports', search: 'annual' }
      });
    });

    it('throws on API failure', async () => {
      mockGet.mockRejectedValue(new Error('Server error'));

      await expect(documentFileService.getFiles({})).rejects.toThrow('Server error');
    });
  });

  // =========================================================================
  // getFileMetadata
  // =========================================================================
  describe('getFileMetadata', () => {
    it('fetches file metadata and unwraps double data', async () => {
      mockGet.mockResolvedValue({
        data: { data: { _key: 'file-1', filename: 'test.pdf' } }
      });

      const result = await documentFileService.getFileMetadata('file-1');

      expect(mockGet).toHaveBeenCalledWith('/files/file-1');
      expect(result).toEqual({ _key: 'file-1', filename: 'test.pdf' });
    });

    it('throws on API failure', async () => {
      mockGet.mockRejectedValue(new Error('Not found'));

      await expect(documentFileService.getFileMetadata('nonexistent')).rejects.toThrow('Not found');
    });
  });

  // =========================================================================
  // downloadFile
  // =========================================================================
  describe('downloadFile', () => {
    it('asks the authenticated client for the content (a plain link 401s)', async () => {
      // doc-repo's download route sits behind `authenticateToken` and is not
      // on the public-path list: the Authorization header has to be added by
      // the client, which is what this call does.
      const blob = { size: 3 };
      mockGet.mockResolvedValue({
        data: blob,
        headers: { 'content-disposition': 'attachment; filename="kenya-v18.zip"' }
      });

      const result = await documentFileService.downloadFile('file 1');

      expect(mockGet).toHaveBeenCalledWith('/files/file%201/download', {}, { responseType: 'blob' });
      expect(result.blob).toBe(blob);
      expect(result.fileName).toBe('kenya-v18.zip');
    });

    it('answers a null file name when the server carries no content-disposition', async () => {
      mockGet.mockResolvedValue({ data: { size: 1 }, headers: {} });

      const result = await documentFileService.downloadFile('file-1');

      expect(result.fileName).toBe(null);
    });

    it('throws on API failure', async () => {
      mockGet.mockRejectedValue(new Error('TOKEN_INVALID'));

      await expect(documentFileService.downloadFile('file-1')).rejects.toThrow('TOKEN_INVALID');
    });
  });

  // =========================================================================
  // uploadFile
  // =========================================================================
  describe('uploadFile', () => {
    it('uploads file with multipart/form-data headers', async () => {
      const formData = new FormData();
      mockPost.mockResolvedValue({ data: { _key: 'file-new', originalName: 'upload.pdf' } });

      const result = await documentFileService.uploadFile(formData);

      expect(mockPost).toHaveBeenCalledWith('/files/upload', formData, {
        headers: { 'Content-Type': 'multipart/form-data' }
      });
      expect(result._key).toBe('file-new');
    });

    it('throws on API failure', async () => {
      mockPost.mockRejectedValue(new Error('Upload failed'));

      await expect(documentFileService.uploadFile(new FormData())).rejects.toThrow('Upload failed');
    });
  });

  // =========================================================================
  // uploadLink
  // =========================================================================
  describe('uploadLink', () => {
    it('uploads a file from a URL', async () => {
      mockPost.mockResolvedValue({ data: { _key: 'file-link', originalName: 'page.html' } });

      const result = await documentFileService.uploadLink('https://example.com');

      expect(mockPost).toHaveBeenCalledWith('/files/upload-link', { url: 'https://example.com' });
      expect(result._key).toBe('file-link');
    });
  });

  // =========================================================================
  // updateFile
  // =========================================================================
  describe('updateFile', () => {
    it('updates file metadata', async () => {
      mockPatch.mockResolvedValue({ data: { _key: 'file-1', originalName: 'updated.pdf' } });

      const result = await documentFileService.updateFile('file-1', { originalName: 'updated.pdf' });

      expect(mockPatch).toHaveBeenCalledWith('/files/file-1', { originalName: 'updated.pdf' });
      expect(result.originalName).toBe('updated.pdf');
    });
  });

  // =========================================================================
  // deleteFile
  // =========================================================================
  describe('deleteFile', () => {
    it('deletes a file', async () => {
      mockDelete.mockResolvedValue({ data: { success: true } });

      const result = await documentFileService.deleteFile('file-1');

      expect(mockDelete).toHaveBeenCalledWith('/files/file-1');
      expect(result).toEqual({ success: true });
    });
  });

  // =========================================================================
  // ingestFile
  // =========================================================================
  describe('ingestFile', () => {
    it('triggers ingestion for a single file', async () => {
      mockPost.mockResolvedValue({ data: { success: true } });

      const result = await documentFileService.ingestFile('file-1');

      expect(result).toEqual({ success: true });
    });

    it('silences the global error toast for a 409 duplicate (#1261 — the caller owns the display)', async () => {
      mockPost.mockResolvedValue({ data: { success: true } });

      await documentFileService.ingestFile('file-1');

      // A 409 (an ingest already running) is an expected, handled outcome for
      // this call — the dialog shows its own informational message, so the
      // global handler must stay silent for exactly that status (a 500 must
      // still toast).
      expect(mockPost).toHaveBeenCalledWith('/files/file-1/ingest', {}, { silentStatuses: [409] });
    });
  });

  // =========================================================================
  // ingestMultipleFiles
  // =========================================================================
  describe('ingestMultipleFiles', () => {
    it('triggers ingestion for multiple files', async () => {
      mockPost.mockResolvedValue({ data: { success: true, processed: 3 } });

      const result = await documentFileService.ingestMultipleFiles(['file-1', 'file-2', 'file-3']);

      expect(mockPost).toHaveBeenCalledWith('/files/ingest', { fileIds: ['file-1', 'file-2', 'file-3'] });
      expect(result.processed).toBe(3);
    });
  });

  // =========================================================================
  // retractMultipleFiles
  // =========================================================================
  describe('retractMultipleFiles', () => {
    it('retracts multiple files', async () => {
      mockPost.mockResolvedValue({ data: { success: true, retracted: 2 } });

      const result = await documentFileService.retractMultipleFiles(['file-1', 'file-2']);

      expect(mockPost).toHaveBeenCalledWith('/files/retract', { fileIds: ['file-1', 'file-2'] });
      expect(result.retracted).toBe(2);
    });
  });

  // =========================================================================
  // deleteMultipleFiles
  // =========================================================================
  describe('deleteMultipleFiles', () => {
    it('deletes a batch through the files route with a data body', async () => {
      mockDelete.mockResolvedValue({ data: { results: [] } });

      await documentFileService.deleteMultipleFiles(['file-1']);

      expect(mockDelete).toHaveBeenCalledWith('/files', { data: { fileIds: ['file-1'] } });
    });
  });

  // =========================================================================
  // failure propagation
  // =========================================================================
  describe('failure propagation', () => {
    it('rethrows every call so the dialogs own the failure display', async () => {
      const boom = new Error('net');
      mockGet.mockRejectedValue(boom);
      mockPost.mockRejectedValue(boom);
      mockPatch.mockRejectedValue(boom);
      mockDelete.mockRejectedValue(boom);

      await expect(documentFileService.uploadLink('u')).rejects.toThrow('net');
      await expect(documentFileService.updateFile('file-1', {})).rejects.toThrow('net');
      await expect(documentFileService.deleteFile('file-1')).rejects.toThrow('net');
      await expect(documentFileService.deleteMultipleFiles(['file-1'])).rejects.toThrow('net');
      await expect(documentFileService.ingestFile('file-1')).rejects.toThrow('net');
      await expect(documentFileService.ingestMultipleFiles(['file-1'])).rejects.toThrow('net');
      await expect(documentFileService.retractMultipleFiles(['file-1'])).rejects.toThrow('net');
      await expect(documentFileService.getIngestionLogs('file-1')).rejects.toThrow('net');
      await expect(documentFileService.scheduleSiteCrawl({})).rejects.toThrow('net');
      await expect(documentFileService.getCrawlJob('file-1')).rejects.toThrow('net');
      await expect(documentFileService.getCrawlMetrics('file-1')).rejects.toThrow('net');
      await expect(documentFileService.getCrawlLogs('file-1')).rejects.toThrow('net');
      await expect(documentFileService.killCrawl('file-1')).rejects.toThrow('net');
      await expect(documentFileService.killIngestion('file-1')).rejects.toThrow('net');
    });
  });

  // =========================================================================
  // getIngestionLogs
  // =========================================================================
  describe('getIngestionLogs', () => {
    it('fetches ingestion logs for a file', async () => {
      mockGet.mockResolvedValue({
        data: { success: true, data: [{ timestamp: '2026-05-19', status: 'completed' }] }
      });

      const result = await documentFileService.getIngestionLogs('file-1');

      expect(mockGet).toHaveBeenCalledWith('/files/file-1/ingestion-log');
      expect(result.data).toHaveLength(1);
    });
  });

  // =========================================================================
  // Crawler methods
  // =========================================================================
  describe('Crawler methods', () => {
    describe('scheduleSiteCrawl', () => {
      it('schedules a site crawl', async () => {
        mockPost.mockResolvedValue({ data: { _key: 'file-crawl', status: 'scheduled' } });

        const result = await documentFileService.scheduleSiteCrawl({
          url: 'https://example.com',
          depth: 3
        });

        expect(mockPost).toHaveBeenCalledWith('/files/crawl/schedule', {
          url: 'https://example.com',
          depth: 3
        });
        expect(result.status).toBe('scheduled');
      });
    });

    describe('getCrawlJob', () => {
      it('fetches crawl job status', async () => {
        mockGet.mockResolvedValue({ data: { status: 'running', progress: 45 } });

        const result = await documentFileService.getCrawlJob('file-1');

        expect(mockGet).toHaveBeenCalledWith('/files/file-1/crawl-job', {}, { silentStatuses: [404] });
        expect(result.status).toBe('running');
      });
    });

    describe('getCrawlMetrics', () => {
      it('fetches crawl metrics', async () => {
        mockGet.mockResolvedValue({
          data: { success: true, data: { pagesCrawled: 100, pagesQueued: 50 } }
        });

        const result = await documentFileService.getCrawlMetrics('file-1');

        expect(mockGet).toHaveBeenCalledWith('/files/file-1/crawl-metrics', {}, { silentStatuses: [404] });
        expect(result.data.pagesCrawled).toBe(100);
      });
    });

    describe('getCrawlLogs', () => {
      it('fetches crawl logs', async () => {
        mockGet.mockResolvedValue({ data: { logs: [{ message: 'Started', timestamp: '2026-05-19T00:00:00Z' }] } });

        const result = await documentFileService.getCrawlLogs('file-1');

        expect(mockGet).toHaveBeenCalledWith('/files/file-1/crawl-log', {}, { silentStatuses: [404] });
        expect(result.logs).toHaveLength(1);
      });
    });

    describe('killCrawl', () => {
      it('sends kill signal to crawl job', async () => {
        mockPost.mockResolvedValue({ data: { success: true } });

        const result = await documentFileService.killCrawl('file-1');

        expect(mockPost).toHaveBeenCalledWith('/files/file-1/kill-crawl');
        expect(result).toEqual({ success: true });
      });
    });

    describe('killIngestion', () => {
      it('sends kill signal to ingestion job', async () => {
        mockPost.mockResolvedValue({ data: { success: true } });

        const result = await documentFileService.killIngestion('file-1');

        expect(mockPost).toHaveBeenCalledWith('/files/file-1/kill-ingest');
        expect(result).toEqual({ success: true });
      });
    });
  });
});
