'use strict';

// shared-lib needs NO jest.mock here: the jest moduleNameMapper resolves the
// barrel require — and this file's direct requires of the mock file (the
// dbService grabs at the bottom) — to src/__tests__/__mocks__/shared-lib.js,
// which re-exports the REAL canonical isExpectedAbsence and hasNotFoundStatus.
// NOT everything routes to the mock: the mapper's first entry carves the
// tracing helpers (tracing-background/tracing-baggage/pii-span-processor) out
// to the real files. An inline factory here duplicated the mock file's
// surface and could drift from it — the same drift class DW-433/#1163 just
// fixed (wave 8's hand-mirrored fixture).

// Mock fs
jest.mock('fs', () => ({
  // The real fs carries ReadStream; `destroy` (compression's response-close
  // path, reached since compression 1.8.2) does `stream instanceof
  // fs.ReadStream`, and a mock without the class throws "Right-hand side of
  // 'instanceof' is not an object". The class is never instantiated here —
  // a response is not an fs read stream — so the mock stays faithful.
  ReadStream: class ReadStream {},
  promises: {
    writeFile: jest.fn(),
    stat: jest.fn(),
    unlink: jest.fn(),
    access: jest.fn()
  }
}));

// Mock langdetect
jest.mock('langdetect', () => ({
  detectOne: jest.fn()
}));

// Mock pdf-parse
jest.mock('pdf-parse', () => jest.fn());

// Mock mammoth
jest.mock('mammoth', () => ({
  extractRawText: jest.fn()
}));

// Mock mime-types
jest.mock('mime-types', () => ({
  lookup: jest.fn()
}));

// Mock fileUtils
jest.mock('../../../utils/fileUtils', () => ({
  generateUniqueFileId: jest.fn(),
  ensureDirectoryExists: jest.fn(),
  getFileHash: jest.fn()
}));

// Mock securityService
jest.mock('../../../services/securityService', () => ({
  scanBuffer: jest.fn(),
  scanFile: jest.fn()
}));

// Mock metadataService
jest.mock('../../../services/metadataService', () => ({
  addMetadata: jest.fn(),
  getMetadataById: jest.fn(),
  deleteMetadata: jest.fn(),
  updateMetadata: jest.fn()
}));

// Mock appConfig
jest.mock('../../../config/appConfig', () => ({
  upload: {
    uploadDir: 'uploads',
    allowedMimeTypes: [
      'application/pdf',
      'text/plain',
      'text/html',
      'text/markdown',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    ],
    allowedExtensions: ['.pdf', '.txt', '.html', '.md', '.docx'],
    maxFileSize: 52428800,
    bundleMaxBodyMb: 100
  },
  virusScanning: false,
  crawler: { maxPages: 100 },
  clamscan: {}
}));

const fs = require('fs').promises;
const langdetect = require('langdetect');
const pdf = require('pdf-parse');
const mammoth = require('mammoth');
const mime = require('mime-types');
const fileUtils = require('../../../utils/fileUtils');
const securityService = require('../../../services/securityService');
const metadataService = require('../../../services/metadataService');
const fileService = require('../../../services/fileService');

describe('fileService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Default: fs.access returns rejected promise (file doesn't exist)
    // Prevents "Cannot read properties of undefined (reading 'then')" in error cleanup
    fs.access.mockRejectedValue(new Error('not found'));
  });

  describe('uploadFile', () => {
    const mockFileData = {
      originalname: 'test.pdf',
      mimetype: 'application/pdf',
      size: 1024,
      buffer: Buffer.from('fake pdf content')
    };

    it('should upload a PDF file successfully', async () => {
      mime.lookup.mockReturnValue('application/pdf');
      fileUtils.generateUniqueFileId.mockReturnValue('file-test123');
      fileUtils.ensureDirectoryExists.mockResolvedValue();
      fileUtils.getFileHash.mockResolvedValue('hash123');
      fs.writeFile.mockResolvedValue();
      fs.stat.mockResolvedValue({ birthtime: new Date('2025-01-01') });
      pdf.mockResolvedValue({ text: 'This is an English document for testing language detection' });
      langdetect.detectOne.mockReturnValue('en');
      metadataService.addMetadata.mockResolvedValue({});

      const result = await fileService.uploadFile(mockFileData, { labels: [], author: 'Test' });

      expect(result.file_name).toBe('test.pdf');
      expect(result.file_type).toBe('application/pdf');
      expect(result.file_size).toBe(1024);
      expect(result.dataprep.status).toBe('Pending');
      expect(fs.writeFile).toHaveBeenCalled();
      expect(metadataService.addMetadata).toHaveBeenCalled();
    });

    it('should reject files with wrong language', async () => {
      mime.lookup.mockReturnValue('application/pdf');
      pdf.mockResolvedValue({ text: 'Este es un documento en espanol para probar' });
      langdetect.detectOne.mockReturnValue('es');

      await expect(fileService.uploadFile(mockFileData)).rejects.toThrow('documents are supported for ingestion');
    });

    it('should reject disallowed file types', async () => {
      mime.lookup.mockReturnValue('application/exe');
      fileUtils.generateUniqueFileId.mockReturnValue('file-test123');

      await expect(
        fileService.uploadFile({
          originalname: 'malware.exe',
          mimetype: 'application/exe',
          size: 100,
          buffer: Buffer.from('exe')
        })
      ).rejects.toThrow('not allowed');
    });

    it('should reject files exceeding size limit', async () => {
      mime.lookup.mockReturnValue('application/pdf');
      pdf.mockResolvedValue({ text: 'This is an English text that is long enough for language detection' });
      langdetect.detectOne.mockReturnValue('en');
      fileUtils.generateUniqueFileId.mockReturnValue('file-test123');

      await expect(
        fileService.uploadFile({
          originalname: 'huge.pdf',
          mimetype: 'application/pdf',
          size: 99999999999,
          buffer: Buffer.from('x')
        })
      ).rejects.toThrow('exceeds maximum');
    });

    it('should detect virus and reject file', async () => {
      const appConfig = require('../../../config/appConfig');
      const origVirusScanning = appConfig.virusScanning;
      appConfig.virusScanning = true;
      try {
        mime.lookup.mockReturnValue('application/pdf');
        pdf.mockResolvedValue({ text: 'This is an English text that is long enough for language detection' });
        langdetect.detectOne.mockReturnValue('en');
        fileUtils.generateUniqueFileId.mockReturnValue('file-test123');
        fileUtils.ensureDirectoryExists.mockResolvedValue();
        securityService.scanFile.mockResolvedValue({ isInfected: true, viruses: ['EICAR'] });

        await expect(fileService.uploadFile(mockFileData, { labels: [] })).rejects.toThrow('virus');

        expect(fs.writeFile).not.toHaveBeenCalled();
      } finally {
        appConfig.virusScanning = origVirusScanning;
      }
    });

    it('should clean up file on metadata add failure', async () => {
      mime.lookup.mockReturnValue('application/pdf');
      pdf.mockResolvedValue({ text: 'English text for detection test' });
      langdetect.detectOne.mockReturnValue('en');
      fileUtils.generateUniqueFileId.mockReturnValue('file-test123');
      fileUtils.ensureDirectoryExists.mockResolvedValue();
      fileUtils.getFileHash.mockResolvedValue('hash');
      fs.writeFile.mockResolvedValue();
      fs.stat.mockResolvedValue({ birthtime: new Date() });
      metadataService.addMetadata.mockRejectedValue(new Error('DB error'));
      fs.unlink.mockResolvedValue();

      const result = await fileService.uploadFile(mockFileData, { labels: [] });
      // Code catches the metadata error, cleans up, and returns the record
      expect(fs.unlink).toHaveBeenCalled();
      expect(result.file_id).toBe('file-test123');
    });

    it('should upload file successfully when virus scanning is enabled and file is clean', async () => {
      const appConfig = require('../../../config/appConfig');
      const origVirusScanning = appConfig.virusScanning;
      appConfig.virusScanning = true;
      try {
        mime.lookup.mockReturnValue('application/pdf');
        fileUtils.generateUniqueFileId.mockReturnValue('file-clean123');
        fileUtils.ensureDirectoryExists.mockResolvedValue();
        fileUtils.getFileHash.mockResolvedValue('hash456');
        fs.writeFile.mockResolvedValue();
        fs.stat.mockResolvedValue({ birthtime: new Date('2025-01-01') });
        pdf.mockResolvedValue({ text: 'This is an English document for testing language detection' });
        langdetect.detectOne.mockReturnValue('en');
        securityService.scanFile.mockResolvedValue({ isInfected: false, viruses: [] });
        metadataService.addMetadata.mockResolvedValue({});

        const result = await fileService.uploadFile(mockFileData, { labels: [], author: 'Test' });

        expect(securityService.scanFile).toHaveBeenCalled();
        expect(result.file_name).toBe('test.pdf');
        expect(result.dataprep.status).toBe('Pending');
      } finally {
        appConfig.virusScanning = origVirusScanning;
      }
    });

    it('should skip language detection for non-ingestion types', async () => {
      const appConfig = require('../../../config/appConfig');
      appConfig.upload.allowedMimeTypes.push('application/zip');
      appConfig.upload.allowedExtensions.push('.zip');
      try {
        mime.lookup.mockReturnValue('application/zip');
        fileUtils.generateUniqueFileId.mockReturnValue('file-test123');
        fileUtils.ensureDirectoryExists.mockResolvedValue();
        fileUtils.getFileHash.mockResolvedValue('hash');
        fs.writeFile.mockResolvedValue();
        fs.stat.mockResolvedValue({ birthtime: new Date() });
        metadataService.addMetadata.mockResolvedValue({});

        await fileService.uploadFile(
          {
            originalname: 'archive.zip',
            mimetype: 'application/zip',
            size: 500,
            buffer: Buffer.from('zip')
          },
          { labels: [] }
        );

        expect(langdetect.detectOne).not.toHaveBeenCalled();
      } finally {
        appConfig.upload.allowedMimeTypes.pop();
        appConfig.upload.allowedExtensions.pop();
      }
    });
  });

  describe('getFiles', () => {
    it('should return paginated file list', async () => {
      const mockFiles = [{ file_id: '1', file_name: 'a.pdf' }];
      const mockCursor = { all: jest.fn().mockResolvedValue(mockFiles) };
      const mockCountCursor = { next: jest.fn().mockResolvedValue(1) };
      const mockDb = {
        query: jest.fn().mockResolvedValueOnce(mockCursor).mockResolvedValueOnce(mockCountCursor)
      };

      fileService.getDb = jest.fn().mockResolvedValue(mockDb);

      const result = await fileService.getFiles({ page: 1, limit: 10 });

      expect(result.files).toEqual(mockFiles);
      expect(result.pagination.totalFiles).toBe(1);
      expect(result.pagination.currentPage).toBe(1);
    });

    it('should apply filters when provided', async () => {
      const mockCursor = { all: jest.fn().mockResolvedValue([]) };
      const mockCountCursor = { next: jest.fn().mockResolvedValue(0) };
      const mockDb = {
        query: jest.fn().mockResolvedValueOnce(mockCursor).mockResolvedValueOnce(mockCountCursor)
      };

      fileService.getDb = jest.fn().mockResolvedValue(mockDb);

      await fileService.getFiles({ page: 1, limit: 10, language: 'en', search: 'test' });

      const query = mockDb.query.mock.calls[0][0];
      expect(query).toContain('file.language == @language');
      expect(query).toContain('CONTAINS(LOWER(file.file_name)');
    });

    // The OKF ingest worker resolves the repo's CURRENT bundle with
    // `GET /api/files?repo_id=..&is_bundle=true&limit=1` — one row, so the
    // ORDER of this query is load-bearing: the newest bundle must come
    // first, or the worker drives the state machine and the ingestion-log
    // mirror of the FIRST bundle the repo ever had. Pinned here, in the
    // component that owns the query.
    it('sorts by file_id DESC so the newest bundle comes first (is_bundle + limit=1 lookup)', async () => {
      const mockCursor = { all: jest.fn().mockResolvedValue([]) };
      const mockCountCursor = { next: jest.fn().mockResolvedValue(0) };
      const mockDb = {
        query: jest.fn().mockResolvedValueOnce(mockCursor).mockResolvedValueOnce(mockCountCursor)
      };

      fileService.getDb = jest.fn().mockResolvedValue(mockDb);

      await fileService.getFiles({ page: 1, limit: 1, repo_id: 'repo-1', is_bundle: true });

      const query = mockDb.query.mock.calls[0][0];
      expect(query).toContain('file.is_bundle == true');
      expect(query).toContain('file.repo_id == @repo_id');
      expect(query).toContain('SORT file.file_id DESC');
      expect(query).toContain('LIMIT 0, 1');
      // The filter's VALUE must be bound: an unbound @repo_id silently
      // matches nothing (or everything, depending on the driver).
      expect(mockDb.query.mock.calls[0][1]).toMatchObject({ repo_id: 'repo-1' });
    });

    // The symmetric branch: `is_bundle=false` must EXCLUDE the bundle zips
    // (and the legacy docs without the field) — the admin Documents list
    // depends on it, and a bundle rendered there carries a Delete affordance
    // the server refuses.
    it('excludes bundle zips (and legacy docs without the field) when is_bundle is false', async () => {
      const mockCursor = { all: jest.fn().mockResolvedValue([]) };
      const mockCountCursor = { next: jest.fn().mockResolvedValue(0) };
      const mockDb = {
        query: jest.fn().mockResolvedValueOnce(mockCursor).mockResolvedValueOnce(mockCountCursor)
      };

      fileService.getDb = jest.fn().mockResolvedValue(mockDb);

      await fileService.getFiles({ page: 1, limit: 10, is_bundle: false });

      const query = mockDb.query.mock.calls[0][0];
      expect(query).toContain('(file.is_bundle == false OR file.is_bundle == null)');
    });

    // The default list (no is_bundle parameter) must stay BUNDLE-INCLUSIVE:
    // absent is not false. The Studio's source dialog relies on it (it
    // strips the bundles client-side), so the strict `is_bundle === false`
    // comparison is load-bearing — a weakened predicate (!is_bundle)
    // silently drops the bundles from the default list.
    it('the DEFAULT list stays bundle-inclusive (absent is_bundle is not false)', async () => {
      const mockCursor = { all: jest.fn().mockResolvedValue([]) };
      const mockCountCursor = { next: jest.fn().mockResolvedValue(0) };
      const mockDb = {
        query: jest.fn().mockResolvedValueOnce(mockCursor).mockResolvedValueOnce(mockCountCursor)
      };

      fileService.getDb = jest.fn().mockResolvedValue(mockDb);

      await fileService.getFiles({ page: 1, limit: 10 });

      expect(mockDb.query.mock.calls[0][0]).not.toContain('file.is_bundle');
    });
  });

  // Story 3.10 T1 (D1): every file knows its origin — the wizard's source
  // picker can search/filter crawls vs uploads without filename archaeology.
  describe('origin stamps + source filter (3.10 T1)', () => {
    const crawlHappyPathMocks = () => {
      mime.lookup.mockReturnValue('application/pdf');
      fileUtils.generateUniqueFileId.mockReturnValue('file-crawl1');
      fileUtils.ensureDirectoryExists.mockResolvedValue();
      fileUtils.getFileHash.mockResolvedValue('hash123');
      fs.writeFile.mockResolvedValue();
      fs.stat.mockResolvedValue({ birthtime: new Date('2025-01-01') });
      pdf.mockResolvedValue({ text: 'This is an English document for testing language detection' });
      langdetect.detectOne.mockReturnValue('en');
      metadataService.addMetadata.mockResolvedValue({});
    };

    it('uploadFile stamps a user upload as source=upload with no crawl session', async () => {
      crawlHappyPathMocks();

      const result = await fileService.uploadFile(
        { originalname: 'test.pdf', mimetype: 'application/pdf', size: 1024, buffer: Buffer.from('x') },
        { labels: [], author: 'Test' }
      );

      expect(result.source).toBe('upload');
      expect(result.crawl_session_id).toBeNull();
      const saved = metadataService.addMetadata.mock.calls[0][1];
      expect(saved.source).toBe('upload');
      expect(saved.crawl_session_id).toBeNull();
    });

    it('uploadFile stamps crawler-origin files as source=crawl with a session id', async () => {
      crawlHappyPathMocks();

      const result = await fileService.uploadFile(
        {
          originalname: 'naat.digital_full_crawl.md',
          mimetype: 'text/markdown',
          size: 2048,
          buffer: Buffer.from('# page')
        },
        {
          labels: [],
          author: 'crawler',
          sourceUrl: 'https://naat.digital',
          crawlDate: new Date().toISOString(),
          language: 'en'
        }
      );

      expect(result.source).toBe('crawl');
      expect(result.crawl_session_id).toBe('file-crawl1');
      const saved = metadataService.addMetadata.mock.calls[0][1];
      expect(saved.source).toBe('crawl');
      expect(saved.crawl_session_id).toBe('file-crawl1');
      expect(saved.source_url).toBe('https://naat.digital');
    });

    it('scheduleSiteCrawl stub is born tagged: source=crawl, session, seed URL', async () => {
      fileUtils.generateUniqueFileId.mockReturnValue('file-site1');
      const saved = {};
      const collection = jest.fn(() => ({
        save: jest.fn(async (doc) => {
          Object.assign(saved, doc);
        })
      }));
      fileService.getDb = jest.fn().mockResolvedValue({ collection });

      const stub = await fileService.scheduleSiteCrawl('https://naat.digital', 2, {});

      expect(stub.source).toBe('crawl');
      expect(stub.crawl_session_id).toBe('file-site1');
      expect(stub.source_url).toBe('https://naat.digital');
      expect(collection).toHaveBeenCalledWith('files');
      expect(collection).toHaveBeenCalledWith('crawl_job');
    });

    it('getFiles filters by source=crawl (strict match)', async () => {
      const mockCursor = { all: jest.fn().mockResolvedValue([]) };
      const mockCountCursor = { next: jest.fn().mockResolvedValue(0) };
      const mockDb = {
        query: jest.fn().mockResolvedValueOnce(mockCursor).mockResolvedValueOnce(mockCountCursor)
      };
      fileService.getDb = jest.fn().mockResolvedValue(mockDb);

      await fileService.getFiles({ page: 1, limit: 10, source: 'crawl' });

      const query = mockDb.query.mock.calls[0][0];
      expect(query).toContain('file.source == @source');
      expect(query).not.toContain('file.source == null');
    });

    it('getFiles source=upload tolerates pre-stamp legacy docs (source==null)', async () => {
      const mockCursor = { all: jest.fn().mockResolvedValue([]) };
      const mockCountCursor = { next: jest.fn().mockResolvedValue(0) };
      const mockDb = {
        query: jest.fn().mockResolvedValueOnce(mockCursor).mockResolvedValueOnce(mockCountCursor)
      };
      fileService.getDb = jest.fn().mockResolvedValue(mockDb);

      await fileService.getFiles({ page: 1, limit: 10, source: 'upload' });

      const query = mockDb.query.mock.calls[0][0];
      expect(query).toContain('file.source == @source OR file.source == null');
    });
  });

  describe('deleteFile', () => {
    it('should delete file and metadata successfully', async () => {
      const file = {
        file_id: 'file-123',
        file_name: 'test.pdf',
        storage_path: './uploads/file-123.pdf'
      };
      metadataService.getMetadataById.mockResolvedValue(file);
      metadataService.deleteMetadata.mockResolvedValue(true);
      fs.access.mockResolvedValue();

      const mockCursor = { next: jest.fn(), all: jest.fn().mockResolvedValue([]) };
      const mockDb = { query: jest.fn().mockResolvedValue(mockCursor) };
      fileService.getDb = jest.fn().mockResolvedValue(mockDb);

      fs.unlink.mockResolvedValue();

      const result = await fileService.deleteFile('file-123');
      expect(result).toBe(true);
      expect(fs.unlink).toHaveBeenCalledWith('./uploads/file-123.pdf');
    });

    it('refuses a still-serving document with a mapped 409 (#78744)', async () => {
      // The serving guard mirrors the frontend blockedSelection list —
      // 'ingested with warnings' IS serving (round-10 review, !622).
      metadataService.getMetadataById.mockResolvedValue({
        file_id: 'file-123',
        file_name: 'test.pdf',
        storage_path: './uploads/file-123.pdf',
        dataprep: { status: 'Ingested with Warnings' }
      });
      // _terminateActiveCrawl runs BEFORE the guard — give it the same sane
      // db stub the happy-path test uses.
      const guardCursor = { next: jest.fn(), all: jest.fn().mockResolvedValue([]) };
      fileService.getDb = jest.fn().mockResolvedValue({ query: jest.fn().mockResolvedValue(guardCursor) });
      let thrown = null;
      try {
        await fileService.deleteFile('file-123');
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeTruthy();
      expect(thrown.statusCode).toBe(409);
      expect(thrown.message).toContain('still serving');
      expect(metadataService.deleteMetadata).not.toHaveBeenCalled();
    });

    it('should throw when file record not found', async () => {
      metadataService.getMetadataById.mockResolvedValue(null);

      await expect(fileService.deleteFile('nonexistent')).rejects.toThrow('not found');
    });

    it('kills and confirms a Crawling job before deleting', async () => {
      jest.useFakeTimers();
      const file = { file_id: 'file-123', file_name: 'test.pdf', storage_path: './uploads/file-123.pdf' };
      metadataService.getMetadataById.mockResolvedValue(file);
      metadataService.deleteMetadata.mockResolvedValue(true);
      fs.access.mockResolvedValue();
      fs.unlink.mockResolvedValue();

      const jobCursor = { all: jest.fn().mockResolvedValue([{ _key: 'k1', status: 'Crawling' }]) };
      const document = jest
        .fn()
        .mockResolvedValueOnce({ status: 'Crawling' })
        .mockResolvedValueOnce({ status: 'Killed' });
      const mockDb = {
        query: jest.fn().mockResolvedValue(jobCursor),
        collection: jest.fn().mockReturnValue({ document })
      };
      fileService.getDb = jest.fn().mockResolvedValue(mockDb);
      const killSpy = jest.spyOn(fileService, 'killCrawlTask').mockResolvedValue();

      const pending = fileService.deleteFile('file-123');
      await jest.advanceTimersByTimeAsync(1000);
      await pending;
      expect(fileService.killCrawlTask).toHaveBeenCalledWith('file-123');
      expect(metadataService.deleteMetadata).toHaveBeenCalledWith('file-123');
      killSpy.mockRestore();
      jest.useRealTimers();
    });

    it('refuses delete while the kill is unconfirmed (timeout)', async () => {
      jest.useFakeTimers();
      const file = { file_id: 'file-123', file_name: 'test.pdf', storage_path: './uploads/file-123.pdf' };
      metadataService.getMetadataById.mockResolvedValue(file);
      const jobCursor = { all: jest.fn().mockResolvedValue([{ _key: 'k1', status: 'Crawling' }]) };
      const mockDb = {
        query: jest.fn().mockResolvedValue(jobCursor),
        collection: jest.fn().mockReturnValue({
          document: jest.fn().mockResolvedValue({ status: 'Crawling' })
        })
      };
      fileService.getDb = jest.fn().mockResolvedValue(mockDb);
      const killSpy = jest.spyOn(fileService, 'killCrawlTask').mockResolvedValue();

      const pending = expect(fileService.deleteFile('file-123')).rejects.toThrow('still stopping');
      await jest.advanceTimersByTimeAsync(31000);
      await pending;
      expect(metadataService.deleteMetadata).not.toHaveBeenCalled();
      killSpy.mockRestore();
      jest.useRealTimers();
    });

    it('removes a Pending job without kill-waiting', async () => {
      const file = { file_id: 'file-123', file_name: 'test.pdf', storage_path: './uploads/file-123.pdf' };
      metadataService.getMetadataById.mockResolvedValue(file);
      metadataService.deleteMetadata.mockResolvedValue(true);
      fs.access.mockResolvedValue();
      fs.unlink.mockResolvedValue();

      const jobCursor = { all: jest.fn().mockResolvedValue([{ _key: 'k2', status: 'Pending' }]) };
      const mockDb = { query: jest.fn().mockResolvedValue(jobCursor) };
      fileService.getDb = jest.fn().mockResolvedValue(mockDb);
      const killSpy = jest.spyOn(fileService, 'killCrawlTask').mockResolvedValue();

      await fileService.deleteFile('file-123');
      const removePendingQuery = mockDb.query.mock.calls
        .map((c) => c[0])
        .find((q) => q.includes("status == 'Pending' REMOVE"));
      expect(removePendingQuery).toBeDefined();
      expect(fileService.killCrawlTask).not.toHaveBeenCalled();
      expect(metadataService.deleteMetadata).toHaveBeenCalledWith('file-123');
      killSpy.mockRestore();
      jest.useRealTimers();
    });

    it('_waitCrawlStopped: deleted job doc counts as stopped', async () => {
      const mockDb = {
        collection: jest.fn().mockReturnValue({
          document: jest.fn().mockRejectedValue(Object.assign(new Error('document not found'), { statusCode: 404 }))
        })
      };
      fileService.getDb = jest.fn().mockResolvedValue(mockDb);

      await expect(fileService._waitCrawlStopped('k1')).resolves.toBe(true);
    });

    it('_waitCrawlStopped: an arangojs driver error shaped {code: 404} (no statusCode) counts as absence', async () => {
      // arangojs exposes the HTTP status as .code on DRIVER errors (shared-lib's
      // own measurement) — the statusCode-only arm classified that shape as a
      // real fault and rethrew a routine "job already gone" as a
      // delete-blocking error (review 2026-10-29).
      const mockDb = {
        collection: jest.fn().mockReturnValue({
          document: jest.fn().mockRejectedValue(Object.assign(new Error('document not found'), { code: 404 }))
        })
      };
      fileService.getDb = jest.fn().mockResolvedValue(mockDb);

      await expect(fileService._waitCrawlStopped('k1')).resolves.toBe(true);
    });

    it('_waitCrawlStopped: a missing collection (1203) is a real fault — rethrown, NOT absence', async () => {
      // The old loose /not found/i message test classified this as "job gone"
      // and let the delete proceed over a broken database. Canonical
      // isExpectedAbsence treats any errorNum other than 1202/1204 as a
      // real fault (review 2026-10-29 round 3; mirrors crawlWorker.js).
      const mockDb = {
        collection: jest.fn().mockReturnValue({
          document: jest
            .fn()
            .mockRejectedValue(Object.assign(new Error('collection or view not found'), { errorNum: 1203 }))
        })
      };
      fileService.getDb = jest.fn().mockResolvedValue(mockDb);

      await expect(fileService._waitCrawlStopped('k1')).rejects.toThrow('collection or view not found');
    });

    it('_waitCrawlStopped: the ArangoDB 3.12 simple-API miss (errorNum 404 + "no match") counts as absence', async () => {
      // The 3.12 server answers a firstExample miss with errorNum 404 and the
      // server's own 'no match' message (live-reproduced 2026-11-02). This
      // case could not be pinned before DW-433/#1163: the hand-mirrored test
      // fixture had already drifted behind the canonical and lacked the arm.
      const mockDb = {
        collection: jest.fn().mockReturnValue({
          document: jest.fn().mockRejectedValue(Object.assign(new Error('no match'), { errorNum: 404, code: 404 }))
        })
      };
      fileService.getDb = jest.fn().mockResolvedValue(mockDb);

      await expect(fileService._waitCrawlStopped('k1')).resolves.toBe(true);
    });

    it('_waitCrawlStopped: errorNum 404 WITHOUT the no-match message stays a fault', async () => {
      // 404 alone is what route/collection faults echo; only the server's own
      // 'no match' message upgrades it to expected absence.
      const mockDb = {
        collection: jest.fn().mockReturnValue({
          document: jest
            .fn()
            .mockRejectedValue(
              Object.assign(new Error('collection or view not found: name: x'), { errorNum: 404, code: 404 })
            )
        })
      };
      fileService.getDb = jest.fn().mockResolvedValue(mockDb);

      await expect(fileService._waitCrawlStopped('k1')).rejects.toThrow('collection or view not found');
    });

    it('_waitCrawlStopped: a loose "route not found" message is NOT absence — rethrown', async () => {
      // No errorNum, no statusCode: the exact-message rule ('no match' only)
      // keeps gateway route-not-found out of the absence classifier (review
      // 2026-10-29 round 3).
      const mockDb = {
        collection: jest.fn().mockReturnValue({
          document: jest.fn().mockRejectedValue(new Error('gateway returned not found'))
        })
      };
      fileService.getDb = jest.fn().mockResolvedValue(mockDb);

      await expect(fileService._waitCrawlStopped('k1')).rejects.toThrow('gateway returned not found');
    });
  });

  describe('searchFiles', () => {
    it('should search files by query', async () => {
      const results = [{ file_id: '1', file_name: 'report.pdf' }];
      const mockCursor = { all: jest.fn().mockResolvedValue(results) };
      const mockDb = { query: jest.fn().mockResolvedValue(mockCursor) };

      fileService.getDb = jest.fn().mockResolvedValue(mockDb);

      const found = await fileService.searchFiles('report');
      expect(found).toEqual(results);
      const query = mockDb.query.mock.calls[0][0];
      expect(query).toContain('CONTAINS(LOWER(file.file_name)');
    });

    it('should filter by mimeType when provided', async () => {
      const mockCursor = { all: jest.fn().mockResolvedValue([]) };
      const mockDb = { query: jest.fn().mockResolvedValue(mockCursor) };

      fileService.getDb = jest.fn().mockResolvedValue(mockDb);

      await fileService.searchFiles('test', { mimeType: 'application/pdf' });
      const bindVars = mockDb.query.mock.calls[0][1];
      expect(bindVars.mimeType).toBe('application/pdf');
    });
  });

  describe('getFileStats', () => {
    it('should return file statistics', async () => {
      const stats = { totalFiles: 10, totalSize: 5000, filesByType: [] };
      const mockCursor = { next: jest.fn().mockResolvedValue(stats) };
      const mockDb = { query: jest.fn().mockResolvedValue(mockCursor) };

      fileService.getDb = jest.fn().mockResolvedValue(mockDb);

      const result = await fileService.getFileStats();
      expect(result).toEqual(stats);
    });
  });

  describe('scheduleSiteCrawl', () => {
    it('should create file stub and crawl job', async () => {
      const mockSave = jest.fn().mockResolvedValue({});
      const mockDb = { collection: jest.fn().mockReturnValue({ save: mockSave }) };

      fileService.getDb = jest.fn().mockResolvedValue(mockDb);
      fileUtils.generateUniqueFileId.mockReturnValue('file-crawl1');

      const result = await fileService.scheduleSiteCrawl('https://example.com', 3, { followExternalLinks: true });

      expect(result.file_id).toBe('file-crawl1');
      expect(result.file_type).toBe('text/markdown');
      expect(mockSave).toHaveBeenCalledTimes(2); // file record + crawl job
    });
  });

  describe('getCrawlJobByFileId', () => {
    it('should return crawl job for given file ID', async () => {
      const job = { file_id: 'file-1', status: 'Succeeded' };
      const mockCursor = { next: jest.fn().mockResolvedValue(job) };
      const mockDb = { query: jest.fn().mockResolvedValue(mockCursor) };

      fileService.getDb = jest.fn().mockResolvedValue(mockDb);

      const result = await fileService.getCrawlJobByFileId('file-1');
      expect(result).toEqual(job);
    });
  });

  describe('addIngestionLog / getIngestionLogs', () => {
    it('should add an ingestion log entry', async () => {
      const mockResult = { new: { file_id: 'f1', level: 'INFO', message: 'test' } };
      const mockSave = jest.fn().mockResolvedValue(mockResult);
      const mockDb = {
        collection: jest.fn().mockReturnValue({
          save: mockSave,
          // integrity pre-check: the target file exists
          firstExample: jest.fn().mockResolvedValue({ file_id: 'f1' })
        })
      };

      fileService.getDb = jest.fn().mockResolvedValue(mockDb);

      const result = await fileService.addIngestionLog('f1', { level: 'INFO', stage: 'test', message: 'test' });
      expect(result).toEqual(mockResult.new);
    });

    it('should accept an ingestion log for a concept key (no files doc — content-only chunking)', async () => {
      // OKF concepts have NO files doc by design; their logs key on the
      // concept_id. addIngestionLog must NOT require a files doc (the
      // existence check 500'd every per-stage write — live-caught 2026-08-23).
      const mockResult = { new: { file_id: 'some_concept', level: 'INFO', message: 'x' } };
      const mockSave = jest.fn().mockResolvedValue(mockResult);
      const mockDb = { collection: jest.fn().mockReturnValue({ save: mockSave }) };

      fileService.getDb = jest.fn().mockResolvedValue(mockDb);

      const result = await fileService.addIngestionLog('some_concept', {
        level: 'INFO',
        stage: 'Chunking',
        message: 'x'
      });
      expect(result).toEqual(mockResult.new);
      expect(mockSave).toHaveBeenCalled();
    });

    it('should get ingestion logs for a file', async () => {
      const logs = [{ file_id: 'f1', message: 'log1' }];
      const mockCursor = { all: jest.fn().mockResolvedValue(logs) };
      const mockDb = { query: jest.fn().mockResolvedValue(mockCursor) };

      fileService.getDb = jest.fn().mockResolvedValue(mockDb);

      const result = await fileService.getIngestionLogs('f1');
      expect(result).toEqual(logs);
    });
  });

  describe('_extractText', () => {
    it('should extract text from PDF', async () => {
      pdf.mockResolvedValue({ text: 'PDF content here' });
      const result = await fileService._extractText(Buffer.from('pdf'), 'application/pdf');
      expect(result).toBe('PDF content here');
    });

    it('should extract text from DOCX via mammoth', async () => {
      mammoth.extractRawText.mockResolvedValue({ value: 'DOCX content' });
      const result = await fileService._extractText(
        Buffer.from('docx'),
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      );
      expect(result).toBe('DOCX content');
    });

    it('should extract plain text', async () => {
      const result = await fileService._extractText(Buffer.from('plain text content'), 'text/plain');
      expect(result).toBe('plain text content');
    });

    it('should strip HTML tags from text/html', async () => {
      const html = '<html><body><style>.x{}</style><script>alert(1)</script><p>Hello world</p></body></html>';
      const result = await fileService._extractText(Buffer.from(html), 'text/html');
      expect(result).not.toContain('<style>');
      expect(result).not.toContain('<script>');
      expect(result).not.toContain('<p>');
      expect(result).toContain('Hello world');
    });

    it('should return empty string for unsupported types', async () => {
      const result = await fileService._extractText(Buffer.from('data'), 'image/png');
      expect(result).toBe('');
    });

    it('should return empty string on extraction error', async () => {
      pdf.mockRejectedValue(new Error('corrupt PDF'));
      const result = await fileService._extractText(Buffer.from('bad'), 'application/pdf');
      expect(result).toBe('');
    });
  });

  describe('_detectLanguage', () => {
    it('should detect language from text', () => {
      langdetect.detectOne.mockReturnValue('en');
      const result = fileService._detectLanguage('This is a longer English text that should be detected properly');
      expect(result).toBe('en');
    });

    it('should return null for short text', () => {
      const result = fileService._detectLanguage('Hi');
      expect(result).toBeNull();
    });

    it('should return null for empty text', () => {
      const result = fileService._detectLanguage('');
      expect(result).toBeNull();
    });

    it('should return null when detection fails', () => {
      langdetect.detectOne.mockImplementation(() => {
        throw new Error('no features');
      });
      const result = fileService._detectLanguage('Some random text that is long enough but has no features');
      expect(result).toBeNull();
    });
  });

  describe('getCrawlMetrics', () => {
    it('should return metrics for a file ID', async () => {
      const metrics = { file_id: 'file-1', total_pages: 10, succeeded: 8, failed: 2 };
      const mockCursor = { next: jest.fn().mockResolvedValue(metrics) };
      const mockDb = { query: jest.fn().mockResolvedValue(mockCursor) };

      fileService.getDb = jest.fn().mockResolvedValue(mockDb);

      const result = await fileService.getCrawlMetrics('file-1');
      expect(result).toEqual(metrics);
      expect(mockDb.query).toHaveBeenCalledWith(expect.stringContaining('FOR m IN crawl_metrics'), {
        fileId: 'file-1'
      });
    });

    it('should return null when no metrics exist', async () => {
      const mockCursor = { next: jest.fn().mockResolvedValue(null) };
      const mockDb = { query: jest.fn().mockResolvedValue(mockCursor) };

      fileService.getDb = jest.fn().mockResolvedValue(mockDb);

      const result = await fileService.getCrawlMetrics('file-1');
      expect(result).toBeNull();
    });
  });

  describe('updateCrawlMetrics', () => {
    it('should upsert crawl metrics', async () => {
      const mockCursor = {};
      const mockDb = { query: jest.fn().mockResolvedValue(mockCursor) };

      fileService.getDb = jest.fn().mockResolvedValue(mockDb);

      const metrics = { total_pages: 20, succeeded: 18, failed: 2 };
      await fileService.updateCrawlMetrics('file-1', metrics);

      expect(mockDb.query).toHaveBeenCalledWith(expect.stringContaining('UPSERT { file_id: @fileId }'), {
        fileId: 'file-1',
        metrics
      });
    });

    it('should include timestamp in query', async () => {
      const mockCursor = {};
      const mockDb = { query: jest.fn().mockResolvedValue(mockCursor) };

      fileService.getDb = jest.fn().mockResolvedValue(mockDb);

      await fileService.updateCrawlMetrics('file-1', { total_pages: 5 });

      const query = mockDb.query.mock.calls[0][0];
      expect(query).toContain('DATE_ISO8601(DATE_NOW())');
    });
  });

  describe('addCrawlLog', () => {
    it('should save a log entry', async () => {
      const mockSave = jest.fn().mockResolvedValue({});
      const mockDb = { collection: jest.fn().mockReturnValue({ save: mockSave }) };

      fileService.getDb = jest.fn().mockResolvedValue(mockDb);

      await fileService.addCrawlLog('file-1', 'INFO', 'crawling', 'Page 1 crawled');

      expect(mockDb.collection).toHaveBeenCalledWith('crawl_log');
      expect(mockSave).toHaveBeenCalledWith(
        expect.objectContaining({
          file_id: 'file-1',
          level: 'INFO',
          stage: 'crawling',
          message: 'Page 1 crawled',
          timestamp: expect.any(String)
        })
      );
    });

    it('should include ISO timestamp', async () => {
      const mockSave = jest.fn().mockResolvedValue({});
      const mockDb = { collection: jest.fn().mockReturnValue({ save: mockSave }) };

      fileService.getDb = jest.fn().mockResolvedValue(mockDb);

      await fileService.addCrawlLog('file-1', 'ERROR', 'extraction', 'Failed to extract');

      const savedLog = mockSave.mock.calls[0][0];
      expect(savedLog.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    });
  });

  describe('getCrawlLogs', () => {
    it('should return logs sorted by timestamp', async () => {
      const logs = [
        { file_id: 'file-1', timestamp: '2025-01-01T10:00:00Z', level: 'INFO', message: 'Started' },
        { file_id: 'file-1', timestamp: '2025-01-01T10:01:00Z', level: 'INFO', message: 'Finished' }
      ];
      const mockCursor = { all: jest.fn().mockResolvedValue(logs) };
      const mockDb = { query: jest.fn().mockResolvedValue(mockCursor) };

      fileService.getDb = jest.fn().mockResolvedValue(mockDb);

      const result = await fileService.getCrawlLogs('file-1');
      expect(result).toEqual(logs);
      expect(mockDb.query).toHaveBeenCalledWith(expect.stringContaining('SORT log.timestamp ASC'), {
        fileId: 'file-1'
      });
    });

    it('should return empty array when no logs exist', async () => {
      const mockCursor = { all: jest.fn().mockResolvedValue([]) };
      const mockDb = { query: jest.fn().mockResolvedValue(mockCursor) };

      fileService.getDb = jest.fn().mockResolvedValue(mockDb);

      const result = await fileService.getCrawlLogs('file-1');
      expect(result).toEqual([]);
    });
  });

  describe('killCrawlTask', () => {
    it('should set kill_requested flag', async () => {
      const mockCursor = {};
      const mockDb = { query: jest.fn().mockResolvedValue(mockCursor) };

      fileService.getDb = jest.fn().mockResolvedValue(mockDb);

      await fileService.killCrawlTask('file-1');

      expect(mockDb.query).toHaveBeenCalledWith(expect.stringContaining('UPDATE job WITH { kill_requested: true }'), {
        fileId: 'file-1'
      });
    });

    it('should filter by fileId', async () => {
      const mockCursor = {};
      const mockDb = { query: jest.fn().mockResolvedValue(mockCursor) };

      fileService.getDb = jest.fn().mockResolvedValue(mockDb);

      await fileService.killCrawlTask('file-123');

      const bindVars = mockDb.query.mock.calls[0][1];
      expect(bindVars.fileId).toBe('file-123');
    });
  });

  // ROUND 23 (review 81273): the #80943 idempotency lookup's load-bearing
  // AQL parts are pinned HERE — the route test (bundleIngest.test.js) mocks
  // fileService wholesale and proves only the controller's decision. The
  // pins: the is_bundle filter (without it a NON-bundle zip sharing
  // repo_id+bundle_version is reused as 'the bundle'), and the sort on
  // uploaded_date — the field the writers actually set (81380: the old
  // uploaded_at sort was a no-op, newest-wins fell back to _key order and
  // could hand back the OLDER zip).
  describe('findBundleByRepoVersion', () => {
    it('filters on is_bundle, sorts on the written timestamp field, binds both params', async () => {
      const doc = {
        file_id: 'fb-18',
        file_name: 'demo.zip',
        bundle_version: 18,
        uploaded_date: '2026-11-01T00:00:00Z'
      };
      const mockCursor = { all: jest.fn().mockResolvedValue([doc]) };
      const mockDb = {
        query: jest.fn().mockResolvedValue(mockCursor),
        collection: jest.fn().mockReturnValue({ ensureIndex: jest.fn().mockResolvedValue({}) })
      };
      const { dbService } = require('../../__mocks__/shared-lib');
      dbService.getConnection.mockResolvedValue(mockDb);

      const found = await fileService.findBundleByRepoVersion('repo-1', 18);
      // #2457: the lookup index is the migrate tier's - the service
      // creates no schema at runtime (a least-privilege credential could
      // not create an index anyway).
      expect(mockDb.collection).not.toHaveBeenCalled();

      const aql = mockDb.query.mock.calls[0][0];
      expect(aql).toContain('f.is_bundle == true');
      expect(aql).toContain('SORT f.uploaded_date DESC');
      expect(aql).not.toContain('uploaded_at');
      // ROUND 28 (review — ingest-bundle collision): the reuse lookup must
      // only ever match PUBLISH-EXPORT bundles — a user-import doc under the
      // same (repo_id, bundle_version) must be invisible to it, or a later
      // publish retry adopts the user's zip (the substitution class the
      // controller-side guard scoping fixed, re-entered through this lookup).
      expect(aql).toContain("f.source == 'publish-export'");
      expect(mockDb.query.mock.calls[0][1]).toEqual({ repoId: 'repo-1', v: 18 });
      expect(found.file_id).toBe('fb-18');
      expect(found.stored_at).toBe('2026-11-01T00:00:00Z');
      // The lookup index (review 81260) is no longer ensured here (#2457).
    });

    it('returns null when no bundle doc matches', async () => {
      const mockCursor = { all: jest.fn().mockResolvedValue([]) };
      const mockDb = {
        query: jest.fn().mockResolvedValue(mockCursor),
        collection: jest.fn().mockReturnValue({ ensureIndex: jest.fn().mockResolvedValue({}) })
      };
      const { dbService } = require('../../__mocks__/shared-lib');
      dbService.getConnection.mockResolvedValue(mockDb);

      expect(await fileService.findBundleByRepoVersion('repo-1', 99)).toBeNull();
    });
  });
});
