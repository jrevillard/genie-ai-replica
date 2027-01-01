'use strict';

require('../setup-env');

// Tracker for fs operations — referenced by mock factory (Jest allows mock-prefixed vars)
const mockFsTracker = {
  rmCalls: [],
  existsResults: true,
  rmImplementation: null
};

// Mock fs BEFORE requiring service — constructor uses it
jest.mock('fs', () => ({
  ...jest.requireActual('fs'),
  mkdirSync: jest.fn(),
  writeFileSync: jest.fn(),
  unlinkSync: jest.fn(),
  existsSync: jest.fn().mockImplementation(() => mockFsTracker.existsResults),
  readdirSync: jest.fn().mockReturnValue([]),
  promises: {
    mkdir: jest.fn().mockResolvedValue(undefined),
    writeFile: jest.fn().mockResolvedValue(undefined),
    readFile: jest.fn().mockResolvedValue(Buffer.from('filecontent')),
    rm: jest.fn().mockImplementation((...args) => {
      mockFsTracker.rmCalls.push(args);
      if (mockFsTracker.rmImplementation) {
        return mockFsTracker.rmImplementation(...args);
      }
      // Like the real fs without force: a missing path rejects ENOENT.
      if (!mockFsTracker.existsResults) {
        return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      }
      return Promise.resolve();
    })
  }
}));

jest.mock('path', () => ({
  ...jest.requireActual('path'),
  join: jest.fn((...parts) => parts.join('/')),
  extname: jest.fn((name) => {
    const dot = name.lastIndexOf('.');
    return dot >= 0 ? name.substring(dot) : '';
  })
}));

jest.mock(
  '../../shared-lib',
  () => ({
    logger: {
      info: jest.fn(),
      error: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn()
    },
    dbService: { getConnection: jest.fn() }
  }),
  { virtual: true }
);

jest.mock('arangojs', () => ({
  aql: (strings, ...values) => ({ _aql: true, strings, values })
}));

jest.mock('../../src/domain/security/path-sanitizer', () => ({
  sanitizePath: jest.fn((base, name) => `${base}/${name}`)
}));

// The chat purge is the reset's second post-commit cleanup (#1473); the
// chat-history service is a separate singleton with its own suite.
jest.mock('../../src/host/chat/history/chat-history-service', () => ({
  purgeChatData: jest.fn().mockResolvedValue({ conversations: 0, messages: 0, folders: 0, queries: 0, edges: 0 })
}));

function createMockCollection() {
  return {
    save: jest.fn(),
    update: jest.fn().mockImplementation(async (_id, data, opts) => {
      if (opts && opts.returnNew) {
        return { new: { _key: _id, ...data } };
      }
      return { _key: _id, ...data };
    }),
    document: jest.fn().mockResolvedValue({
      _key: 'user-1',
      email: 'user@example.com',
      firstName: 'John',
      lastName: 'Doe',
      createdAt: '2026-01-01T00:00:00.000Z'
    }),
    remove: jest.fn(),
    replace: jest.fn().mockResolvedValue({ _key: 'user-1' })
  };
}

let userProfileService;
let mockDb;
let mockUsers;
let isolatedChatHistoryService;

beforeEach(() => {
  jest.clearAllMocks();
  mockFsTracker.rmCalls = [];
  mockFsTracker.existsResults = true;
  mockFsTracker.rmImplementation = null;

  mockUsers = createMockCollection();

  mockDb = {
    collection: jest.fn().mockImplementation((name) => {
      if (name === 'users') return mockUsers;
      return createMockCollection();
    }),
    query: jest.fn()
  };

  const { dbService } = require('../../shared-lib');
  dbService.getConnection.mockResolvedValue(mockDb);

  jest.isolateModules(() => {
    userProfileService = require('../../src/host/identity/user-profile-service');
    // The same isolation gives the service ITS chat-history singleton —
    // capture that instance so the purge assertions see the calls the
    // service actually makes.
    isolatedChatHistoryService = require('../../src/host/chat/history/chat-history-service');
    // The composition root injects the connectors in production; the suite
    // injects the real adapters here, over the mock db.
    userProfileService.setConnectors({
      fileStore: require('../../src/adapters/local-fs/file-store').createFileStore({
        uploadDir: userProfileService.uploadDir,
        logger: require('../../shared-lib').logger
      }),
      profileStore: require('../../src/adapters/arangodb/user-profile-store').createUserProfileStore({
        getDb: () => mockDb
      })
    });
  });
  userProfileService.initialized = false;
});

describe('UserProfileService', () => {
  beforeEach(async () => {
    await userProfileService.init();
  });

  describe('init', () => {
    it('should initialize users collection', async () => {
      expect(mockDb.collection).toHaveBeenCalledWith('users');
      expect(userProfileService.initialized).toBe(true);
    });

    it('should skip re-initialization', async () => {
      userProfileService.initialized = true;
      await userProfileService.init();
      const { dbService: ds } = require('../../shared-lib');
      expect(ds.getConnection).toHaveBeenCalledTimes(1);
    });

    it('should throw on DB failure', async () => {
      const { dbService: ds } = require('../../shared-lib');
      ds.getConnection.mockRejectedValueOnce(new Error('DB down'));
      jest.isolateModules(() => {
        userProfileService = require('../../src/host/identity/user-profile-service');
      });
      userProfileService.initialized = false;
      await expect(userProfileService.init()).rejects.toThrow('DB down');
    });
  });

  describe('getUserProfile', () => {
    it('should return user document', async () => {
      const result = await userProfileService.getUserProfile('user-1');
      expect(mockUsers.document).toHaveBeenCalledWith('user-1');
      expect(result._key).toBe('user-1');
    });

    it('should merge customSettings into top level', async () => {
      mockUsers.document.mockResolvedValueOnce({
        _key: 'user-1',
        email: 'user@example.com',
        customSettings: { muslimPreferences: { halalOnly: true } }
      });
      const result = await userProfileService.getUserProfile('user-1');
      expect(result.muslimPreferences).toEqual({ halalOnly: true });
    });

    it('should propagate DB errors', async () => {
      mockUsers.document.mockRejectedValueOnce(new Error('Not found'));
      await expect(userProfileService.getUserProfile('invalid')).rejects.toThrow('Not found');
    });
  });

  describe('userExists', () => {
    it('should return true when user exists', async () => {
      const result = await userProfileService.userExists('user-1');
      expect(result).toBe(true);
    });

    it('should return false on 404', async () => {
      const error = new Error('Not found');
      error.code = 404;
      mockUsers.document.mockRejectedValueOnce(error);
      const result = await userProfileService.userExists('missing');
      expect(result).toBe(false);
    });

    it('should throw on non-404 errors', async () => {
      mockUsers.document.mockRejectedValueOnce(new Error('DB down'));
      await expect(userProfileService.userExists('user-1')).rejects.toThrow('DB down');
    });
  });

  describe('updateUserProfile', () => {
    it('should parse JSON string profileData', async () => {
      mockUsers.document.mockResolvedValueOnce({ _key: 'user-1', email: 'test@test.com' });
      mockUsers.document.mockResolvedValueOnce({ _key: 'user-1', phone: '123' });
      await userProfileService.updateUserProfile('user-1', '{"phone": "123"}');
      expect(mockUsers.update).toHaveBeenCalled();
    });

    it('should default to empty object on invalid JSON', async () => {
      mockUsers.document.mockResolvedValueOnce({ _key: 'user-1', email: 'test@test.com' });
      mockUsers.document.mockResolvedValueOnce({ _key: 'user-1' });
      await userProfileService.updateUserProfile('user-1', 'not json');
      expect(mockUsers.update).toHaveBeenCalled();
    });

    it('should throw NotFoundError when user does not exist', async () => {
      const error = new Error('Not found');
      error.code = 404;
      mockUsers.document.mockRejectedValueOnce(error);
      await expect(userProfileService.updateUserProfile('missing', { phone: '123' })).rejects.toThrow('not found');
    });
  });

  describe('protected field stripping', () => {
    it('should strip JIT_PROTECTED_FIELDS from profileData', async () => {
      mockUsers.document.mockResolvedValueOnce({ _key: 'user-1', email: 'test@test.com' });
      mockUsers.document.mockResolvedValueOnce({ _key: 'user-1' });
      await userProfileService.updateUserProfile('user-1', {
        email: 'new@test.com',
        firstName: 'New',
        phone: '123'
      });
      const updateCall = mockUsers.update.mock.calls[0];
      expect(updateCall[1].email).toBeUndefined();
      expect(updateCall[1].firstName).toBeUndefined();
      expect(updateCall[1].phone).toBe('123');
      expect(Object.prototype.hasOwnProperty.call(updateCall[1], 'email')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(updateCall[1], 'firstName')).toBe(false);
    });

    it('should strip the GDPR audit markers from profile writes', async () => {
      // A self-service write of erased_key/deletedAt/erasedAt would defeat the
      // tombstone (provisioning matches the digest exactly — a junk value makes
      // the next login miss it and re-provision an erased identity) and forge
      // the soft-delete audit trail. They are system-owned, never writable.
      mockUsers.document.mockResolvedValueOnce({ _key: 'user-1', email: 'test@test.com' });
      mockUsers.document.mockResolvedValueOnce({ _key: 'user-1' });
      await userProfileService.updateUserProfile('user-1', {
        erased_key: 'attacker-supplied',
        deletedAt: '2026-01-01T00:00:00.000Z',
        erasedAt: '2026-01-01T00:00:00.000Z',
        nickname: 'harmless'
      });
      const updateCall = mockUsers.update.mock.calls[0];
      expect(updateCall[1].erased_key).toBeUndefined();
      expect(updateCall[1].deletedAt).toBeUndefined();
      expect(updateCall[1].erasedAt).toBeUndefined();
      expect(updateCall[1].nickname).toBe('harmless');
    });
  });

  describe('storeFile', () => {
    it('should write file from buffer and return URL', async () => {
      const file = { originalname: 'photo.jpg', buffer: Buffer.from('imgdata') };
      const result = await userProfileService.storeFile(file, 'user-1', 'personalIdentification-photo');
      expect(result).toContain('/Uploads/user-1/personalIdentification-photo-');
      expect(result).toMatch(/\.jpg$/);
    });

    it('should return null on error', async () => {
      const file = { originalname: 'bad.txt', buffer: null, path: null };
      const result = await userProfileService.storeFile(file, 'user-1', 'test');
      expect(result).toBeNull();
    });
  });

  describe('deleteUserFiles', () => {
    it('should remove user directory when it exists', async () => {
      await userProfileService.deleteUserFiles('user-1');
      expect(mockFsTracker.rmCalls.length).toBe(1);
      expect(mockFsTracker.rmCalls[0][0]).toContain('Uploads/user-1');
      expect(mockFsTracker.rmCalls[0][1]).toEqual({ recursive: true });
    });

    it('should do nothing when directory does not exist', async () => {
      mockFsTracker.rmCalls.length = 0;
      mockFsTracker.existsResults = false;
      await userProfileService.deleteUserFiles('user-1');
      // Without force, the rm is attempted once and answers ENOENT: the port
      // reports removed:false and the service logs no deletion.
      expect(mockFsTracker.rmCalls.length).toBe(1);
      // The positive fact: the no-directory branch is taken (a negative-only
      // assertion would pass vacuously on a renamed event).
      const { debug, info } = require('../../shared-lib').logger;
      expect(debug).toHaveBeenCalledWith('UserProfileService.no_user_directory_found', { userKey: 'user-1' });
      expect(info).not.toHaveBeenCalledWith('UserProfileService.user_directory_deleted', expect.anything());
    });
  });

  describe('resetUserData', () => {
    // resetUserData performs ONE server-side query: the preserve set is
    // computed inside the database (KEEP on the live document) and the
    // REPLACE is atomic with the read — the read→modify→write race window
    // of the old snapshot-then-replace implementation is gone.
    const mockQueryResult = (preservedCount) => ({ all: async () => [preservedCount] });

    // The server-side preserve set, as resetUserData binds it into the query
    const boundPreserveList = () => {
      const [boundQuery] = mockDb.query.mock.calls[0];
      return boundQuery.values.find((v) => Array.isArray(v));
    };

    // Reset with the standard queue and return the bound preserve list
    const resetAndCapture = async () => {
      mockDb.query.mockResolvedValueOnce(mockQueryResult(12));
      await userProfileService.resetUserData('user-1');
      return boundPreserveList();
    };

    it('should reset the document with a single server-side preserve query', async () => {
      mockDb.query.mockResolvedValueOnce(mockQueryResult(12));
      const result = await userProfileService.resetUserData('user-1');
      expect(result.success).toBe(true);
      expect(result.fieldsPreserved).toBe(12);
      expect(mockDb.query).toHaveBeenCalledTimes(1);

      const [boundQuery] = mockDb.query.mock.calls[0];
      const text = boundQuery.strings.join(' ? ');
      // Atomic: the read (KEEP of the live document) and the write (REPLACE)
      // happen in one query — no snapshot is taken client-side.
      expect(text).toContain('REPLACE u WITH');
      expect(text).toContain('KEEP(u,');
      expect(boundQuery.values).toContain('user-1');
    });

    it('should preserve the identity fields the provisioning UPSERT matches on', async () => {
      const preserveList = await resetAndCapture();
      // Identity fields survive — the provisioning UPSERT matches on iss_sub,
      // the legacy migration matches on email. Losing either INSERTs a husk doc.
      expect(preserveList).toEqual(expect.arrayContaining(['iss_sub', 'sub', 'iss', 'email', 'name']));
      expect(preserveList).toEqual(
        expect.arrayContaining(['emailVerified', 'roles', 'active', 'deleted', 'createdAt'])
      );
      // Client preference fields are preserved too (#1454): PUT /api/me stores
      // them top-level on the document and the mobile client reverts its
      // toggles and language if the reset drops them. The list below is an
      // independent hand-copy — dropping a field from USER_PREFERENCE_FIELDS
      // turns this test red instead of silently reverting a client pref.
      // Which of these fields the STORED document actually carries is decided
      // server-side by KEEP (absent fields are simply not carried over).
      expect(preserveList).toEqual(
        expect.arrayContaining(['theme', 'fontSize', 'language', 'emailUpdates', 'soundNotifications'])
      );
    });

    it('should preserve the soft-delete and GDPR audit markers', async () => {
      const preserveList = await resetAndCapture();
      expect(preserveList).toEqual(expect.arrayContaining(['deleted', 'deletedAt', 'erasedAt', 'erased_key']));
    });

    it('should preserve the exact system-owned set (nothing more, nothing less)', async () => {
      // The expected list below is an INDEPENDENT hand-copy of the preserve
      // set: production derives from SYSTEM_PRESERVED_FIELDS, so a field
      // dropped from the constant (the #1432 tombstone-loss class) turns this
      // test red instead of comparing the constant against itself, and a
      // field added beyond the constant would survive a reset it must not.
      // Limit: the query itself is exercised through the mock — its AQL text
      // and bind structure are rendered with the REAL arangojs tag in
      // reset-preserve-aql.test.js; full database semantics (KEEP/MERGE/
      // REPLACE against a live ArangoDB) are covered only by the manual E2E
      // phases (docs/e2e-tests/).
      const preserveList = await resetAndCapture();

      const expectedPreserved = [
        'email',
        'firstName',
        'lastName',
        'username',
        'name',
        'roles',
        'enabled',
        'disabled',
        'active',
        'deleted',
        'iss',
        'iss_sub',
        'sub',
        'createdAt',
        'emailVerified',
        'pendingEmailChange',
        'deletedAt',
        'erasedAt',
        'erased_key',
        // Client preference fields (#1454) — the user's look-and-feel,
        // preserved by the reset like the system-owned set above.
        'theme',
        'fontSize',
        'language',
        'emailUpdates',
        'soundNotifications'
      ];
      expect([...preserveList].sort()).toEqual(expectedPreserved.sort());
      // The preserve set is read from the STORED document server-side (the
      // KEEP loop variable), never from a client-facing profile read.
      const text = mockDb.query.mock.calls[0][0].strings.join(' ? ');
      expect(text).toContain('KEEP(u,');
    });

    it('should not carry updatedAt over from the stored document (bumped server-side)', async () => {
      await resetAndCapture();

      const preserveList = boundPreserveList();
      expect(preserveList).not.toContain('updatedAt');
      const text = mockDb.query.mock.calls[0][0].strings.join(' ? ');
      expect(text).toContain('updatedAt');
    });

    it('should throw NotFoundError when the reset query matches no document', async () => {
      mockDb.query.mockResolvedValueOnce({ all: async () => [] });
      await expect(userProfileService.resetUserData('missing')).rejects.toMatchObject({ name: 'NotFoundError' });
      expect(mockFsTracker.rmCalls.length).toBe(0);
    });

    it('should not log an expected 404 as an error with stack', async () => {
      // A missing user is an ordinary 404 — logging it error-grade with a
      // stack on every occurrence trains alerting noise.
      const { logger } = require('../../shared-lib');
      mockDb.query.mockResolvedValueOnce({ all: async () => [] });

      await expect(userProfileService.resetUserData('missing')).rejects.toMatchObject({ name: 'NotFoundError' });

      expect(logger.error).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalled();
    });

    it('grades a real reset failure as an error with its stack', async () => {
      const { logger } = require('../../shared-lib');
      mockDb.query.mockRejectedValueOnce(new Error('connection lost'));

      await expect(userProfileService.resetUserData('u1')).rejects.toThrow('connection lost');

      expect(logger.error).toHaveBeenCalledWith(
        'UserProfileService.reset_user_data_failed',
        expect.objectContaining({ error: 'connection lost', stack: expect.any(String) })
      );
    });

    it('should not delete user files and rethrow when the reset query fails', async () => {
      mockDb.query.mockRejectedValueOnce(new Error('query fail'));

      await expect(userProfileService.resetUserData('user-1')).rejects.toThrow('query fail');
      expect(mockFsTracker.rmCalls.length).toBe(0);
    });

    it('should still succeed when user file deletion fails after the reset write', async () => {
      // The reset is applied once the document write commits; a leftover
      // uploads directory (rm EACCES/EBUSY) must not answer 500 for a
      // reset that already happened — but the caller must be told.
      mockDb.query.mockResolvedValueOnce(mockQueryResult(12));
      mockFsTracker.rmImplementation = () => Promise.reject(new Error('EACCES: permission denied'));

      const result = await userProfileService.resetUserData('user-1');
      expect(result.success).toBe(true);
      expect(result.filesDeletionFailed).toBe(true);
      expect(mockFsTracker.rmCalls.length).toBe(1);
    });

    it('should not report filesDeletionFailed when user files are deleted cleanly', async () => {
      mockDb.query.mockResolvedValueOnce(mockQueryResult(12));

      const result = await userProfileService.resetUserData('user-1');
      expect(result.success).toBe(true);
      expect(result.filesDeletionFailed).toBeFalsy();
    });

    // #1473: the reset purges the server-side chat history too — the purge
    // runs after the document write committed, with the caller's user key
    // and iss_sub, and a purge failure never fails the committed reset.
    it('purges the chat history with the user key and iss_sub after the reset commits', async () => {
      const chatHistoryService = isolatedChatHistoryService;
      mockDb.query.mockResolvedValueOnce(mockQueryResult(12));

      const result = await userProfileService.resetUserData('user-1', 'iss:sub-1');

      expect(chatHistoryService.purgeChatData).toHaveBeenCalledWith('user-1', 'iss:sub-1');
      expect(result.chatDeletionFailed).toBe(false);
    });

    it('reports a chat purge failure through the flag, not a rejection', async () => {
      const chatHistoryService = isolatedChatHistoryService;
      chatHistoryService.purgeChatData.mockRejectedValueOnce(new Error('transaction deadlock'));
      mockDb.query.mockResolvedValueOnce(mockQueryResult(12));

      const result = await userProfileService.resetUserData('user-1', 'iss:sub-1');

      expect(result.success).toBe(true);
      expect(result.chatDeletionFailed).toBe(true);
    });
  });

  describe('process', () => {
    it('should copy profileData fields and return processedData', async () => {
      const profileData = {
        personalIdentification: { fullName: 'Test' },
        customSection: { data: 'value' },
        email: 'test@test.com'
      };
      const result = await userProfileService.process('user-1', profileData, null);
      expect(result.personalIdentification).toEqual({ fullName: 'Test' });
      expect(result.customSection).toEqual({ data: 'value' });
      expect(result.customSettings).toBeDefined();
    });

    it('should parse string profileData as JSON', async () => {
      const result = await userProfileService.process(
        'user-1',
        '{"personalIdentification": {"fullName": "Test"}}',
        null
      );
      expect(result.personalIdentification.fullName).toBe('Test');
    });

    it('should default to empty object on invalid JSON string', async () => {
      const result = await userProfileService.process('user-1', 'not-valid-json', null);
      expect(result).toBeDefined();
    });

    it('should skip _key field', async () => {
      const result = await userProfileService.process('user-1', { _key: 'user-1', name: 'Test' }, null);
      expect(result._key).toBeUndefined();
    });

    it('should handle file uploads as array', async () => {
      const file = { fieldname: 'personalIdentification-photo', originalname: 'photo.jpg', buffer: Buffer.from('img') };
      const profileData = { personalIdentification: {} };
      const result = await userProfileService.process('user-1', profileData, [file]);
      expect(result.personalIdentification.photoUrl).toBeDefined();
    });

    it('should handle file uploads as object', async () => {
      const file = { fieldname: 'healthMedical-report', originalname: 'report.pdf', buffer: Buffer.from('pdf') };
      const profileData = { healthMedical: {} };
      const result = await userProfileService.process('user-1', profileData, { file1: file });
      expect(result.healthMedical.reportUrl).toBeDefined();
    });

    it('should skip files that do not match section prefix', async () => {
      const file = { fieldname: 'wrongSection-photo', originalname: 'photo.jpg', buffer: Buffer.from('img') };
      const profileData = { personalIdentification: {} };
      const result = await userProfileService.process('user-1', profileData, [file]);
      expect(result.personalIdentification.photoUrl).toBeUndefined();
    });

    it('should aggregate custom/unknown object sections into customSettings', async () => {
      const profileData = {
        customAppData: { setting1: true },
        anotherCustom: { value: 42 },
        email: 'test@test.com'
      };
      const result = await userProfileService.process('user-1', profileData, null);
      expect(result.customSettings.customAppData).toEqual({ setting1: true });
      expect(result.customSettings.anotherCustom).toEqual({ value: 42 });
    });

    it('should not include null or non-object values in customSettings', async () => {
      const profileData = {
        stringField: 'hello',
        numberField: 42,
        nullField: null
      };
      const result = await userProfileService.process('user-1', profileData, null);
      // customSettings only set when non-empty; string/number/null are skipped
      expect(result.customSettings).toBeUndefined();
    });

    it('should not include customSettings key itself in customSettings', async () => {
      const profileData = {
        customSettings: { existing: true }
      };
      const result = await userProfileService.process('user-1', profileData, null);
      // Step 2 copies customSettings to processedData; Step 5 skips because empty customSettings
      // So processedData.customSettings retains the original from copy
      expect(result.customSettings).toEqual({ existing: true });
    });

    it('should skip empty sections in file processing', async () => {
      const file = { fieldname: 'employment-doc', originalname: 'doc.pdf', buffer: Buffer.from('pdf') };
      const profileData = {};
      const result = await userProfileService.process('user-1', profileData, [file]);
      expect(result.employment).toBeUndefined();
    });

    it('should skip filename parts that do not match section-name pattern', async () => {
      const file = { fieldname: 'photo', originalname: 'photo.jpg', buffer: Buffer.from('img') };
      const profileData = { personalIdentification: {} };
      const result = await userProfileService.process('user-1', profileData, [file]);
      expect(result.personalIdentification.photoUrl).toBeUndefined();
    });

    it('should continue on storeFile error', async () => {
      const badFile = { fieldname: 'addressResidency-proof', originalname: null, buffer: null, path: null };
      const profileData = { addressResidency: {} };
      const result = await userProfileService.process('user-1', profileData, [badFile]);
      expect(result.addressResidency).toBeDefined();
      expect(result.addressResidency.proofUrl).toBeUndefined();
    });
  });

  describe('process - string profileData', () => {
    it('should parse string profileData as JSON', async () => {
      const result = await userProfileService.process('user-1', '{"customField": "value"}', {});
      expect(result.customField).toBe('value');
    });

    it('should default to empty object on unparseable string', async () => {
      const result = await userProfileService.process('user-1', 'not-json', {});
      expect(result).toBeDefined();
    });
  });

  describe('process - files as object', () => {
    it('should handle files as object with values', async () => {
      const file = { fieldname: 'personalIdentification-name', originalname: 'doc.pdf', buffer: Buffer.from('x') };
      const profileData = { personalIdentification: {} };
      const result = await userProfileService.process('user-1', profileData, { f: file });
      expect(result.personalIdentification).toBeDefined();
    });

    it('should handle files as empty object', async () => {
      const profileData = { testField: 'value' };
      const result = await userProfileService.process('user-1', profileData, {});
      expect(result.testField).toBe('value');
    });
  });
});
