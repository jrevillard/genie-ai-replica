'use strict';

require('../setup-env');

jest.mock('dotenv', () => ({ config: jest.fn() }));

jest.mock('../../shared-lib', () => require('../mocks/shared-lib'), { virtual: true });

jest.mock('arangojs', () => ({
  aql: (strings, ...values) => ({ _aql: true, strings, values })
}));

// VictoriaLogsClient is lazily required from '../shared-lib/melt' the
// first time AdminDashboardService needs yesterday's log/error counts.
// Mock the whole seam so we never reach the network in tests.
const mockVlClient = {
  hits: jest.fn().mockResolvedValue({}),
  query: jest.fn().mockResolvedValue([])
};
jest.mock(
  '../../shared-lib/melt',
  () => ({
    VictoriaLogsClient: jest.fn().mockImplementation(() => mockVlClient)
  }),
  { virtual: true }
);

const mockFs = {
  readFile: jest.fn(),
  access: jest.fn(),
  mkdir: jest.fn(),
  rename: jest.fn(),
  readdir: jest.fn(),
  writeFile: jest.fn(),
  stat: jest.fn(),
  statfs: jest.fn(),
  open: jest.fn(),
  unlink: jest.fn()
};

const mockFsStandard = {
  createWriteStream: jest.fn(),
  createReadStream: jest.fn()
};

jest.mock('fs', () => ({
  promises: mockFs,
  constants: { R_OK: 4 },
  createWriteStream: mockFsStandard.createWriteStream,
  createReadStream: mockFsStandard.createReadStream
}));

jest.mock('os', () => ({
  uptime: jest.fn().mockReturnValue(2592000),
  cpus: jest.fn().mockReturnValue([{ model: 'Test CPU' }]),
  totalmem: jest.fn().mockReturnValue(16 * 1024 * 1024 * 1024),
  freemem: jest.fn().mockReturnValue(8 * 1024 * 1024 * 1024),
  loadavg: jest.fn().mockReturnValue([1.5]),
  type: jest.fn().mockReturnValue('Linux'),
  platform: jest.fn().mockReturnValue('linux'),
  release: jest.fn().mockReturnValue('5.15.0')
}));

jest.mock('../../src/domain/security/path-sanitizer', () => ({
  isValidDateStr: jest.fn()
}));

function createMockCursor(results) {
  // The streaming backup consumes cursors via `for await...of` — provide
  // the real async surface.
  let i = 0;
  return {
    next: jest.fn().mockResolvedValue(results.length > 0 ? results[0] : null),
    all: jest.fn().mockResolvedValue(results),
    [Symbol.asyncIterator]() {
      return {
        next: async () => (i < results.length ? { value: results[i++], done: false } : { value: undefined, done: true })
      };
    }
  };
}

// The real driver figures() shape (ArangoDB 3.12): count at the TOP level,
// byte sizes under figures.figures — NO "alive" field anywhere (an inner
// alive once pinned a deterministic count=0, issue #1761).
function makeFigures(count, documentsSize) {
  return { count, figures: { documentsSize } };
}

function createMockCollection(figures) {
  return {
    all: jest.fn().mockResolvedValue(createMockCursor([])),
    figures: jest.fn().mockResolvedValue(figures || makeFigures(0, 0)),
    name: 'testCollection'
  };
}

let adminDashboardService;
let mockDb;

beforeEach(() => {
  jest.clearAllMocks();

  mockDb = {
    collection: jest.fn().mockImplementation(() => createMockCollection()),
    collections: jest.fn().mockResolvedValue([]),
    query: jest.fn()
  };

  const { dbService } = require('../../shared-lib');
  dbService.getConnection.mockResolvedValue(mockDb);

  jest.isolateModules(() => {
    adminDashboardService = require('../../src/host/admin/admin-dashboard-service');
    // The composition root injects the connectors in production; the suite
    // injects the real adapters here, over the mock db.
    adminDashboardService.setConnectors({
      collectionUsage: require('../../src/adapters/arangodb/collection-usage').createCollectionUsage({
        getDb: () => mockDb
      }),
      activeUsers: require('../../src/adapters/arangodb/active-users').createActiveUsers({ getDb: () => mockDb }),
      userDirectory: require('../../src/adapters/arangodb/user-directory').createUserDirectory({ getDb: () => mockDb }),
      analyticsStore: require('../../src/adapters/arangodb/analytics-store').createAnalyticsStore({
        getDb: () => mockDb
      }),
      logReader: require('../../src/adapters/victorialogs/log-reader')
    });
  });
  adminDashboardService.initialized = false;
});

it('gives two polls of one period the same identity', () => {
  const first = adminDashboardService._periodStart(new Date('2026-03-05T10:00:00Z'), 'monthly');
  const second = adminDashboardService._periodStart(new Date('2026-03-20T23:00:00Z'), 'monthly');
  const nextMonth = adminDashboardService._periodStart(new Date('2026-04-01T00:00:00Z'), 'monthly');

  expect(first).toBe(second);
  expect(nextMonth).not.toBe(first);
  expect(adminDashboardService._periodStart(new Date('2026-03-05T10:00:00Z'), 'daily')).toBe(
    '2026-03-05T00:00:00.000Z'
  );
});
describe('AdminDashboardService', () => {
  describe('init', () => {
    it('should initialize database connection', async () => {
      await adminDashboardService.init();
      expect(adminDashboardService.db).toBe(mockDb);
      expect(adminDashboardService.initialized).toBe(true);
    });

    it('should skip re-initialization', async () => {
      adminDashboardService.initialized = true;
      await adminDashboardService.init();
      const { dbService } = require('../../shared-lib');
      expect(dbService.getConnection).not.toHaveBeenCalled();
    });

    it('should throw on DB connection failure', async () => {
      const { dbService } = require('../../shared-lib');
      dbService.getConnection.mockRejectedValueOnce(new Error('DB down'));
      jest.isolateModules(() => {
        adminDashboardService = require('../../src/host/admin/admin-dashboard-service');
      });
      adminDashboardService.initialized = false;
      await expect(adminDashboardService.init()).rejects.toThrow('DB down');
    });
  });

  describe('setLogsService / setSecurityScanService', () => {
    it('should set logs service', () => {
      const mockLogsService = { searchLogs: jest.fn() };
      adminDashboardService.setLogsService(mockLogsService);
      expect(adminDashboardService.logsService).toBe(mockLogsService);
    });

    it('should set security scan service', () => {
      const mockScanService = { checkLogsForIssues: jest.fn() };
      adminDashboardService.setSecurityScanService(mockScanService);
      expect(adminDashboardService.securityScanService).toBe(mockScanService);
    });
  });

  describe('checkDatabaseHealth', () => {
    beforeEach(async () => {
      await adminDashboardService.init();
    });

    it('should return true when DB responds', async () => {
      mockDb.query.mockResolvedValueOnce(createMockCursor([1]));
      const result = await adminDashboardService.checkDatabaseHealth();
      expect(result).toBe(true);
    });

    it('should return false when DB fails', async () => {
      mockDb.query.mockRejectedValueOnce(new Error('Connection lost'));
      const result = await adminDashboardService.checkDatabaseHealth();
      expect(result).toBe(false);
    });

    it('should throw when not initialized', async () => {
      adminDashboardService.db = null;
      await expect(adminDashboardService.checkDatabaseHealth()).rejects.toThrow('Database not initialized');
    });
  });

  describe('getDatabaseStats', () => {
    beforeEach(async () => {
      await adminDashboardService.init();
    });

    it('should return collection stats', async () => {
      // The driver's REAL shape (verified against ArangoDB 3.12 + arangojs
      // 8.8.1 types, issue #1761): count at the TOP level of figures(),
      // byte sizes under figures.figures. The flat {count, size} mock here
      // once pinned the "NaN GB" bug, and an inner "alive" count (which
      // does not exist on 3.12) would pin a deterministic count=0.
      const mockColl = createMockCollection({ count: 100, figures: { documentsSize: 5000 } });
      mockColl.name = 'users';
      mockDb.collections.mockResolvedValueOnce([mockColl]);

      const result = await adminDashboardService.getDatabaseStats();
      expect(result.totalTables).toBe(1);
      expect(result.collections).toHaveLength(1);
      expect(result.collections[0].name).toBe('users');
      expect(result.collections[0].count).toBe(100);
      expect(result.collections[0].size).toBe(5000);
      // Human-readable, never "NaN GB": 5000 bytes = 4.88 KB.
      expect(result.collections[0].sizeFormatted).toBe('4.88 KB');
      expect(result.databaseSize).toBe('4.88 KB');
    });

    it('defaults a missing count to 0 instead of undefined', async () => {
      const mockColl = createMockCollection({ figures: { documentsSize: 4096 } });
      mockColl.name = 'nocount';
      mockDb.collections.mockResolvedValueOnce([mockColl]);

      const result = await adminDashboardService.getDatabaseStats();
      expect(result.collections[0].count).toBe(0);
      expect(result.databaseSize).toBe('4 KB');
    });

    it('should throw when a collection reports garbage figures (never render NaN)', async () => {
      // Garbage fails at the SOURCE (readCollectionUsage names the
      // collection) — the payload fails, the card renders its error state,
      // never a confident "NaN GB" (issue #1761).
      const mockColl = createMockCollection(makeFigures(1, NaN));
      mockColl.name = 'weird';
      mockDb.collections.mockResolvedValueOnce([mockColl]);

      await expect(adminDashboardService.getDatabaseStats()).rejects.toThrow('invalid byte size');
    });

    it('should throw when not initialized', async () => {
      adminDashboardService.db = null;
      await expect(adminDashboardService.getDatabaseStats()).rejects.toThrow('Database not initialized');
    });

    it('should handle query errors', async () => {
      mockDb.collections.mockRejectedValueOnce(new Error('Query failed'));
      await expect(adminDashboardService.getDatabaseStats()).rejects.toThrow('Query failed');
    });
  });

  describe('getUserStats', () => {
    beforeEach(async () => {
      await adminDashboardService.init();
    });

    it('should return user statistics', async () => {
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([50]))
        .mockResolvedValueOnce(createMockCursor([10]))
        .mockResolvedValueOnce(createMockCursor([8]))
        .mockResolvedValueOnce(createMockCursor([5]))
        .mockResolvedValueOnce(
          createMockCursor([
            { _key: 'u1', loginName: 'user1', email: 'u@e.com', fullName: 'User One', roles: ['admin'] }
          ])
        );

      const result = await adminDashboardService.getUserStats();
      expect(result.totalUsers).toBe(50);
      expect(result.activeUsers).toBe(10);
      expect(result.monthlyActiveUsers).toBe(8);
      expect(result.newUsers).toBe(5);
      expect(result.users).toHaveLength(1);
    });

    it('#146: the MAU tile is the true 30-day count — never the stale-session arm', async () => {
      // The Users-Tab tile is labelled "Monthly Active Users (MAU)" but the
      // old query counted a 1-DAY window with an `OR s.active == true` arm
      // that swept in every session abandoned without logout — sessions
      // only flip inactive on an explicit endSession, so the count grew
      // without bound and the tile showed a number no month ever had.
      // The MAU contract is the getSystemHealth one: distinct users with a
      // session in the last 30 days, through the SAME active-users port.
      mockDb.query.mockResolvedValue(createMockCursor([8]));
      await adminDashboardService.getUserStats();

      const calls = mockDb.query.mock.calls;
      const texts = calls.map((c) => c[0]);
      // No arm counts an abandoned session, in either definition.
      expect(texts.some((q) => q.includes('active == true'))).toBe(false);
      // CAU keeps its 1-day window, on the session's own start time.
      expect(texts.some((q) => q.includes('DATE_SUBTRACT(DATE_NOW(), 1, "day")'))).toBe(true);
      // MAU is a rolling 30-day window bound as a parameter.
      const mauCall = calls.find((c) => c[1] && c[1].startDate);
      expect(mauCall).toBeTruthy();
      const ageDays = (Date.now() - new Date(mauCall[1].startDate).getTime()) / 86400000;
      expect(ageDays).toBeGreaterThan(29.9);
      expect(ageDays).toBeLessThan(30.1);
    });

    it('should throw when not initialized', async () => {
      adminDashboardService.db = null;
      await expect(adminDashboardService.getUserStats()).rejects.toThrow('Database not initialized');
    });
  });

  describe('searchUsers', () => {
    beforeEach(async () => {
      await adminDashboardService.init();
    });

    it('should search all fields by default', async () => {
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([1]))
        .mockResolvedValueOnce(
          createMockCursor([{ _key: 'u1', loginName: 'admin', email: 'a@e.com', fullName: 'Admin', roles: [] }])
        );

      const result = await adminDashboardService.searchUsers({ term: 'admin' });
      expect(result.total).toBe(1);
      expect(result.users).toHaveLength(1);
    });

    it('should search by name field', async () => {
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([1]))
        .mockResolvedValueOnce(
          createMockCursor([{ _key: 'u1', loginName: 'user', email: 'u@e.com', fullName: 'User', roles: [] }])
        );

      const result = await adminDashboardService.searchUsers({ term: 'User', field: 'name' });
      expect(result.users).toHaveLength(1);
    });

    it('should search by email field', async () => {
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([1]))
        .mockResolvedValueOnce(
          createMockCursor([{ _key: 'u1', loginName: 'user', email: 'u@e.com', fullName: 'User', roles: [] }])
        );

      const result = await adminDashboardService.searchUsers({ term: 'test@e.com', field: 'email' });
      expect(result.total).toBe(1);
    });

    it('should search by exactEmail field', async () => {
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([1]))
        .mockResolvedValueOnce(
          createMockCursor([{ _key: 'u1', loginName: 'user', email: 'u@e.com', fullName: 'User', roles: [] }])
        );

      const result = await adminDashboardService.searchUsers({ term: 'u@e.com', field: 'exactEmail' });
      expect(result.users).toHaveLength(1);
    });

    it('should search by role field', async () => {
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([2]))
        .mockResolvedValueOnce(
          createMockCursor([
            { _key: 'u1', loginName: 'admin1', email: 'a1@e.com', fullName: 'Admin One', roles: ['admin'] }
          ])
        );

      const result = await adminDashboardService.searchUsers({ term: 'admin', field: 'role' });
      expect(result.total).toBe(2);
    });

    it('should return all users when no search term', async () => {
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([3]))
        .mockResolvedValueOnce(
          createMockCursor([{ _key: 'u1', loginName: 'user1', email: 'u@e.com', fullName: 'User', roles: [] }])
        );

      const result = await adminDashboardService.searchUsers({ term: '' });
      expect(result.total).toBe(3);
    });

    it('should respect limit and offset', async () => {
      mockDb.query.mockResolvedValueOnce(createMockCursor([100])).mockResolvedValueOnce(createMockCursor([]));

      const result = await adminDashboardService.searchUsers({ limit: '10', offset: '20' });
      expect(result.limit).toBe(10);
      expect(result.offset).toBe(20);
    });

    it('should throw when not initialized', async () => {
      adminDashboardService.db = null;
      await expect(adminDashboardService.searchUsers()).rejects.toThrow('Database not initialized');
    });

    // ArangoDB (error 1552) rejects bind vars the query text does not
    // declare, and a declared var left unbound fails too (missing bind
    // value) — the mock enforces both directions like the real server.
    function strictArangoQuery(query, bindVars = {}) {
      const declared = new Set(Array.from(query.matchAll(/@([A-Za-z_][A-Za-z0-9_]*)/g), (m) => m[1]));
      for (const key of Object.keys(bindVars)) {
        if (!declared.has(key)) {
          const err = new Error(`bind parameter '${key}' was not declared in the query`);
          err.errorNum = 1552;
          return Promise.reject(err);
        }
      }
      for (const name of declared) {
        if (!(name in bindVars)) {
          const err = new Error(`bind parameter '@${name}' was declared in the query but not bound`);
          return Promise.reject(err);
        }
      }
      return Promise.resolve(createMockCursor([1]));
    }

    it('count query must not receive undeclared bind vars (no term)', async () => {
      mockDb.query.mockImplementation(strictArangoQuery);

      const result = await adminDashboardService.searchUsers({ term: '', field: 'all', limit: 20, offset: 0 });
      expect(result.total).toBe(1);
    });

    it('count query must not receive undeclared bind vars (with term)', async () => {
      mockDb.query.mockImplementation(strictArangoQuery);

      const result = await adminDashboardService.searchUsers({ term: 'admin', field: 'all', limit: 20, offset: 0 });
      expect(result.total).toBe(1);
    });

    it('defaults non-numeric raw limit/offset instead of binding NaN', async () => {
      mockDb.query.mockImplementation(strictArangoQuery);

      // admin-routes passes req.query verbatim; '' and 'abc' reach the
      // service as strings and must not become null bind vars.
      const result = await adminDashboardService.searchUsers({ term: '', field: 'all', limit: '', offset: 'abc' });

      expect(result.limit).toBe(20);
      expect(result.offset).toBe(0);
      const usersBindVars = mockDb.query.mock.calls[1][1];
      expect(usersBindVars).toEqual({ limit: 20, offset: 0 });
    });

    it('clamps oversized limit and echoes the clamped value', async () => {
      mockDb.query.mockImplementation(strictArangoQuery);

      const result = await adminDashboardService.searchUsers({ term: 'admin', field: 'all', limit: '999999' });

      expect(result.limit).toBe(1000);
      expect(mockDb.query.mock.calls[1][1].limit).toBe(1000);
    });

    it('preserves limit: 0 as zero rows, not the 20-row default', async () => {
      mockDb.query.mockImplementation(strictArangoQuery);

      // MR description claim: "keeps limit=0 meaningful (a caller asking for
      // zero rows)". parsePositiveInt with { min: 0 } must NOT fall through
      // to defaultValue when the input is the floor — a regression to
      // min: 1 would silently flip this contract.
      const result = await adminDashboardService.searchUsers({ term: '', field: 'all', limit: 0, offset: 0 });

      expect(result.limit).toBe(0);
      expect(mockDb.query.mock.calls[1][1].limit).toBe(0);
      // strictArangoQuery ignores the LIMIT clause, so a regression that
      // drops `LIMIT @offset, @limit` from the usersQuery would still pass
      // the bind-var assertions above. Source-inspect the query string so
      // the LIMIT form itself is enforced — survives identifier renames.
      const usersQueryText = mockDb.query.mock.calls[1][0];
      expect(usersQueryText).toMatch(/LIMIT\s+@offset,\s+@limit/);
    });

    it.each([
      ['100%', '%100\\%%', 'percent wildcard would match nearly every row'],
      ['a_b', '%a\\_b%', 'underscore wildcard would match any single char'],
      ['a\\b', '%a\\\\b%', 'backslash must be escaped first to not break \\% / \\_ pairs']
    ])('escapes LIKE wildcards in the search term: %s', async (input, expected, _why) => {
      mockDb.query.mockImplementation(strictArangoQuery);

      await adminDashboardService.searchUsers({ term: input, field: 'email' });

      expect(mockDb.query.mock.calls[1][1].term).toBe(expected);
    });
  });

  describe('getLogs', () => {
    let mockLogsService;
    const sampleLogs = [
      { date: '2026-05-26', time: '10:00:00', level: 'INFO', service: 'AuthService', message: 'User logged in' },
      { date: '2026-05-26', time: '10:01:00', level: 'ERROR', service: 'DatabaseService', message: 'Connection failed' }
    ];

    beforeEach(() => {
      // Story 5.4: getLogs delegates to LogsService.getLogsInRange; the
      // old fs.readFile + regex path is gone. Inject a stub here so each
      // test can program its return value (the legacy tests asserted on
      // a triple-bracket string fixture that no longer matches the
      // NDJSON producer).
      mockLogsService = {
        getLogsInRange: jest
          .fn()
          .mockResolvedValue({ logs: sampleLogs, total: sampleLogs.length, limit: 100, offset: 0 })
      };
      adminDashboardService.setLogsService(mockLogsService);
    });

    it('should read today logs by default', async () => {
      const result = await adminDashboardService.getLogs();
      expect(result.logs.length).toBeGreaterThan(0);
      expect(result).toHaveProperty('total');
      expect(result).toHaveProperty('limit', 100);
      expect(mockLogsService.getLogsInRange).toHaveBeenCalledWith(expect.objectContaining({ dateRange: 'today' }));
    });

    it('should filter by level', async () => {
      mockLogsService.getLogsInRange.mockResolvedValueOnce({
        logs: sampleLogs.filter((log) => log.level === 'ERROR'),
        total: 1,
        limit: 100,
        offset: 0
      });
      const result = await adminDashboardService.getLogs({ level: 'error' });
      expect(result.logs.every((log) => log.level === 'ERROR')).toBe(true);
    });

    it('should filter by service', async () => {
      mockLogsService.getLogsInRange.mockResolvedValueOnce({
        logs: sampleLogs.filter((log) => log.service.toLowerCase().includes('auth')),
        total: 1,
        limit: 100,
        offset: 0
      });
      const result = await adminDashboardService.getLogs({ service: 'auth' });
      expect(result.logs.every((log) => log.service.toLowerCase().includes('auth'))).toBe(true);
    });

    it('should handle yesterday dateRange', async () => {
      const result = await adminDashboardService.getLogs({ dateRange: 'yesterday' });
      expect(result).toHaveProperty('logs');
      expect(mockLogsService.getLogsInRange).toHaveBeenCalledWith(expect.objectContaining({ dateRange: 'yesterday' }));
    });

    it('should handle week dateRange', async () => {
      const result = await adminDashboardService.getLogs({ dateRange: 'week' });
      expect(result).toHaveProperty('logs');
      expect(mockLogsService.getLogsInRange).toHaveBeenCalledWith(expect.objectContaining({ dateRange: 'week' }));
    });

    it('should handle month dateRange', async () => {
      const result = await adminDashboardService.getLogs({ dateRange: 'month' });
      expect(result).toHaveProperty('logs');
      expect(mockLogsService.getLogsInRange).toHaveBeenCalledWith(expect.objectContaining({ dateRange: 'month' }));
    });

    it('should handle custom dateRange with valid dates', async () => {
      const { isValidDateStr } = require('../../src/domain/security/path-sanitizer');
      isValidDateStr.mockReturnValue(true);
      const result = await adminDashboardService.getLogs({
        dateRange: 'custom',
        startDate: '2026-05-20',
        endDate: '2026-05-26'
      });
      expect(result).toHaveProperty('logs');
      expect(mockLogsService.getLogsInRange).toHaveBeenCalledWith(
        expect.objectContaining({ dateRange: 'custom', startDate: '2026-05-20', endDate: '2026-05-26' })
      );
    });

    it('should return empty for invalid custom dates', async () => {
      // Story 5.4: the validation moved into LogsService, which returns an
      // empty envelope on invalid dates. AdminDashboardService just
      // forwards the call, so the mock is consulted.
      mockLogsService.getLogsInRange.mockResolvedValueOnce({
        logs: [],
        total: 0,
        limit: 100,
        offset: 0
      });
      const result = await adminDashboardService.getLogs({
        dateRange: 'custom',
        startDate: 'invalid',
        endDate: 'invalid'
      });
      expect(result.logs).toEqual([]);
      expect(result.total).toBe(0);
      expect(mockLogsService.getLogsInRange).toHaveBeenCalledWith(
        expect.objectContaining({ dateRange: 'custom', startDate: 'invalid', endDate: 'invalid' })
      );
    });

    it('should throw when logsService is not configured', async () => {
      adminDashboardService.logsService = null;
      await expect(adminDashboardService.getLogs({ dateRange: 'today' })).rejects.toThrow(
        'LogsService is not configured'
      );
    });

    it('should respect limit option', async () => {
      const manyLogs = Array(200).fill({
        date: '2026-05-26',
        time: '10:00:00',
        level: 'INFO',
        service: 'TestService',
        message: 'Message'
      });
      mockLogsService.getLogsInRange.mockResolvedValueOnce({
        logs: manyLogs.slice(0, 5),
        total: manyLogs.length,
        limit: 5,
        offset: 0
      });
      const result = await adminDashboardService.getLogs({ limit: 5 });
      expect(result.logs.length).toBeLessThanOrEqual(5);
      expect(mockLogsService.getLogsInRange).toHaveBeenCalledWith(expect.objectContaining({ limit: 5 }));
    });

    it('should propagate logsService errors', async () => {
      mockLogsService.getLogsInRange.mockRejectedValueOnce(new Error('VL timeout'));
      await expect(adminDashboardService.getLogs()).rejects.toThrow('VL timeout');
    });
  });

  describe('debugYesterdayLogs', () => {
    beforeEach(() => {
      mockVlClient.query.mockReset();
      mockVlClient.query.mockResolvedValue([]);
    });

    it('should return debug and error logs from yesterday via VictoriaLogs', async () => {
      // The seam hands back rows already reshaped by
      // `VictoriaLogsAdapter._normalizeRow()` — `{timestamp, message,
      // stream, fields, date, time, level, service}`. The raw VL keys
      // (`_time`, `_msg`, `severity_text`, `service.name`) are RESERVED
      // / nested under `fields`; `_time` is stripped outright and `time`
      // is the bare `HH:MM:SS` slice, which is not a parseable date.
      mockVlClient.query.mockResolvedValueOnce([
        {
          timestamp: '2026-05-25T10:00:00.000Z',
          date: '2026-05-25',
          time: '10:00:00',
          message: 'Debug message',
          level: 'DEBUG',
          service: 'genie-backend',
          fields: { severity_text: 'DEBUG', 'service.name': 'genie-backend' }
        },
        {
          timestamp: '2026-05-25T10:01:00.000Z',
          date: '2026-05-25',
          time: '10:01:00',
          message: 'Error message',
          level: 'ERROR',
          service: 'genie-backend',
          fields: { severity_text: 'ERROR', 'service.name': 'genie-backend' }
        },
        {
          timestamp: '2026-05-25T10:02:00.000Z',
          date: '2026-05-25',
          time: '10:02:00',
          message: 'Info message (filtered out by query)',
          level: 'INFO',
          service: 'genie-backend',
          fields: { severity_text: 'INFO', 'service.name': 'genie-backend' }
        }
      ]);
      const result = await adminDashboardService.debugYesterdayLogs();
      // INFO entry comes back from VL because the test isn't actually filtering
      // it out at the source — assert everything that came back is mapped.
      expect(result.total).toBe(3);
      expect(result.logs[0].level).toBe('DEBUG');
      expect(result.logs[1].level).toBe('ERROR');
      expect(result.logs[0].message).toBe('Debug message');
      expect(mockVlClient.query).toHaveBeenCalledWith(
        expect.objectContaining({
          q: expect.stringContaining('severity_text:(DEBUG OR ERROR)'),
          limit: 1000
        })
      );
    });

    it('queries the FULL fleet — the Compose-label names Python services carry under ENABLE_OBSERVABILITY=0 (#1151)', async () => {
      // With the OTel SDK off, no service.name is set at source and the
      // fluentd label forwards the COMPOSE BLOCK NAME (dataprep-arango-
      // service, retrieval-service). A debug query listing only
      // backend/genieai-* misses ~60% of the fleet exactly when diagnosing an
      // agent-side failure.
      await adminDashboardService.debugYesterdayLogs();
      const q = mockVlClient.query.mock.calls[0][0].q;
      // Per-family pins use the names the pipeline ACTUALLY stamps — the
      // Compose BLOCK names under ENABLE_OBSERVABILITY=0 (verified against
      // docker-compose.yaml): prefix-wildcards only where the block names
      // carry the prefix (dataprep-arango-*, vllm-*), EXACT names where they
      // do not (agent-service, retrieval-service, mock-scheduler, searxng,
      // translation and tei are bare block names — 'tei-*' matches
      // nothing). `translation` stays because the chart carries that template
      // on its legacyQuery rollback path until #3144.
      expect(q).toContain(' agent-service');
      expect(q).toContain(' retrieval-service');
      expect(q).toContain(' mock-scheduler');
      expect(q).toContain(' searxng');
      expect(q).toContain('dataprep-*');
      expect(q).toContain('vllm-*');
      expect(q).toContain(' tei');
      expect(q).toContain(' translation');
      expect(q).toContain('redis-cache');
      expect(q).toContain('clamav');
      expect(q).toContain('arango-vector-db');
      expect(q).toContain('okf-server');
      expect(q).not.toContain('chatqna-*');
      expect(q).not.toContain('retriever-*');
      expect(q).not.toContain(' reranker');
      expect(q).not.toContain(' embedding');
      expect(q).not.toContain(' textgen');
      expect(q).not.toContain(' guardrail');
    });

    it('marks the answer truncated when the response hits the limit cap (#1151)', async () => {
      const row = (n) => ({
        timestamp: '2026-05-25T10:00:00.000Z',
        date: '2026-05-25',
        time: '10:00:00',
        message: 'm' + n,
        level: 'DEBUG',
        service: 'genie-backend',
        fields: { severity_text: 'DEBUG', 'service.name': 'genie-backend' }
      });
      // VL returns at most  rows newest-first; a full page means the
      // day likely holds more rows than the answer shows.
      mockVlClient.query.mockResolvedValueOnce(Array.from({ length: 1000 }, (_, n) => row(n)));
      const result = await adminDashboardService.debugYesterdayLogs();
      expect(result.total).toBe(1000);
      expect(result.truncated).toBe(true);
    });

    it('wraps VL outage as VlUnavailableError (503, body vl_unreachable)', async () => {
      // VL outage from `debugYesterdayLogs` is funnelled through
      // `LogsService._vlOrThrow` so the global error middleware
      // renders the standard 503 + `{error: 'vl_unreachable', message}`
      // envelope — matching the other VL read paths. No `degraded`
      // envelope, no raw VL error reaching the route layer.
      const err = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9428'), { code: 'ECONNREFUSED' });
      mockVlClient.query.mockRejectedValueOnce(err);

      let captured;
      try {
        await adminDashboardService.debugYesterdayLogs();
      } catch (e) {
        captured = e;
      }
      expect(captured).toBeDefined();
      expect(captured.name).toBe('VlUnavailableError');
      expect(captured.statusCode).toBe(503);
      expect(captured.body.error).toBe('vl_unreachable');
      expect(captured.degraded).toBeUndefined();
    });

    it('wraps VL axios timeout (ECONNABORTED) as VlUnavailableError', async () => {
      const err = Object.assign(new Error('timeout of 30000ms exceeded'), { code: 'ECONNABORTED' });
      mockVlClient.query.mockRejectedValueOnce(err);

      let captured;
      try {
        await adminDashboardService.debugYesterdayLogs();
      } catch (e) {
        captured = e;
      }
      expect(captured.name).toBe('VlUnavailableError');
      expect(captured.statusCode).toBe(503);
    });

    it('propagates validation / programmer errors unchanged', async () => {
      // Non-VL errors must NOT be wrapped — the route layer keeps its
      // existing 400 / 500 semantics for those.
      const err = new TypeError('bad arg');
      mockVlClient.query.mockRejectedValueOnce(err);

      let captured;
      try {
        await adminDashboardService.debugYesterdayLogs();
      } catch (e) {
        captured = e;
      }
      expect(captured).toBe(err);
      expect(captured.name).not.toBe('VlUnavailableError');
    });

    it('should return empty when VL has no records for yesterday', async () => {
      mockVlClient.query.mockResolvedValueOnce([]);
      const result = await adminDashboardService.debugYesterdayLogs();
      expect(result.logs).toEqual([]);
      expect(result.total).toBe(0);
    });
  });

  describe('getSecurityMetrics', () => {
    it('should return security metrics with vulnerabilities', async () => {
      const mockScanService = {
        checkLogsForIssues: jest.fn().mockResolvedValue({
          critical: [{ type: 'breach', message: 'Security breach', timestamp: '2026-05-26T00:00:00Z' }],
          medium: [{ type: 'auth', message: 'Auth failure', timestamp: '2026-05-26T00:00:00Z' }],
          low: [{ type: 'failed_login', message: 'Failed login', timestamp: '2026-05-26T00:00:00Z' }]
        })
      };
      adminDashboardService.setSecurityScanService(mockScanService);
      adminDashboardService.logsService = {};

      const result = await adminDashboardService.getSecurityMetrics();
      expect(result.vulnerabilities.critical).toBe(1);
      expect(result.vulnerabilities.medium).toBe(1);
      expect(result.vulnerabilities.low).toBe(1);
      expect(result.failedLoginDetails).toHaveLength(1);
      expect(result.suspiciousDetails).toHaveLength(1);
    });

    it('should return safe defaults when securityScanService is not set', async () => {
      const result = await adminDashboardService.getSecurityMetrics();
      expect(result.lastScan).toBe('Never');
      expect(result.vulnerabilities.critical).toBe(0);
      expect(result.vulnerabilities.medium).toBe(0);
      expect(result.vulnerabilities.low).toBe(0);
    });

    it('should return safe defaults on error', async () => {
      const mockScanService = {
        checkLogsForIssues: jest.fn().mockRejectedValue(new Error('Scan failed'))
      };
      adminDashboardService.setSecurityScanService(mockScanService);
      adminDashboardService.logsService = {};

      const result = await adminDashboardService.getSecurityMetrics();
      expect(result.lastScan).toBe('Never');
      expect(result.vulnerabilities.critical).toBe(0);
    });
  });

  describe('runDiagnostics', () => {
    it('should return system info, disk space, and network checks', async () => {
      await adminDashboardService.init();
      mockDb.query.mockResolvedValueOnce(createMockCursor([1]));
      mockFs.statfs.mockResolvedValueOnce({
        blocks: 1000000,
        bsize: 4096,
        bavail: 500000
      });

      const result = await adminDashboardService.runDiagnostics();
      expect(result.systemInfo).toBeDefined();
      expect(result.systemInfo.os.type).toBe('Linux');
      expect(result.systemInfo.memory).toBeDefined();
      expect(result.systemInfo.cpu.cores).toBe(1);
      expect(result.diskSpace).toContain('Filesystem /');
      expect(result.networkChecks).toHaveLength(4);
    });

    it('should handle statfs error', async () => {
      await adminDashboardService.init();
      mockDb.query.mockResolvedValueOnce(createMockCursor([1]));
      mockFs.statfs.mockRejectedValueOnce(new Error('Not available'));
      const result = await adminDashboardService.runDiagnostics();
      expect(result.diskSpace).toBe('Unable to fetch disk space information');
    });

    it('should handle DB health check failure in diagnostics', async () => {
      await adminDashboardService.init();
      mockDb.query.mockRejectedValueOnce(new Error('DB down'));
      mockFs.statfs.mockResolvedValueOnce({
        blocks: 1000000,
        bsize: 4096,
        bavail: 500000
      });

      const result = await adminDashboardService.runDiagnostics();
      const dbCheck = result.networkChecks.find((c) => c.service === 'Database');
      expect(dbCheck.status).toBe('error');
    });
  });

  describe('backupDatabase', () => {
    let mockWriteStream;

    beforeEach(async () => {
      // The backup streams through a write stream — a real EventEmitter,
      // so drain/error listener registration behaves.
      const { EventEmitter } = require('events');
      mockWriteStream = Object.assign(new EventEmitter(), {
        write: jest.fn().mockReturnValue(true),
        end: jest.fn(function () {
          setImmediate(() => this.emit('finish'));
        })
      });
      mockFsStandard.createWriteStream.mockReturnValue(mockWriteStream);
      mockFs.mkdir.mockResolvedValue(undefined);
      mockFs.unlink.mockResolvedValue(undefined);

      await adminDashboardService.init();
    });

    it('should backup all collections, streaming valid JSON', async () => {
      // Issue #1762: the admin backup used to accumulate the ENTIRE
      // database into one object and stringify it whole — the same V8
      // string-cap failure that 500'd /database/backup on a 46,938-doc
      // collection.
      const mockColl = createMockCollection(makeFigures(10, 500));
      mockColl.name = 'users';
      mockColl.all = jest.fn().mockResolvedValue(createMockCursor([{ _key: 'u1' }]));
      mockDb.collections.mockResolvedValueOnce([mockColl]);

      const result = await adminDashboardService.backupDatabase();
      expect(result.status).toBe('success');
      expect(result.collections).toContain('users');
      expect(result.documentCount).toBe(1);

      // The streamed envelope must be parseable JSON.
      const joined = mockWriteStream.write.mock.calls.map((c) => c[0]).join('');
      const parsed = JSON.parse(joined);
      expect(parsed.users).toEqual([{ _key: 'u1' }]);
    });

    it('should throw when not initialized', async () => {
      adminDashboardService.db = null;
      await expect(adminDashboardService.backupDatabase()).rejects.toThrow('Database not initialized');
    });

    it('fails loudly (and cleans up) when a collection fails to export', async () => {
      // Semantics change with streaming: the old accumulate-then-write
      // model SKIPPED a failing collection and still reported success — a
      // silent partial backup claiming completeness. The streaming model
      // aborts, removes the partial file, and surfaces the error.
      const broken = createMockCollection(makeFigures(0, 0));
      broken.name = 'broken';
      broken.all.mockRejectedValueOnce(new Error('Cannot read'));
      mockDb.collections.mockResolvedValueOnce([broken]);

      await expect(adminDashboardService.backupDatabase()).rejects.toThrow('Cannot read');
      expect(mockFs.unlink).toHaveBeenCalledWith(expect.stringMatching(/backup-.*\.json$/));
    });
  });

  describe('optimizeDatabase', () => {
    beforeEach(async () => {
      await adminDashboardService.init();
    });

    it('should optimize all collections', async () => {
      const mockColl = createMockCollection(makeFigures(10, 500));
      mockColl.name = 'users';
      mockDb.collections.mockResolvedValueOnce([mockColl]);
      mockDb.query.mockResolvedValueOnce(createMockCursor([]));

      const result = await adminDashboardService.optimizeDatabase();
      expect(result.status).toBe('success');
      expect(result.timestamp).toBeDefined();
    });

    it('should throw when not initialized', async () => {
      adminDashboardService.db = null;
      await expect(adminDashboardService.optimizeDatabase()).rejects.toThrow('Database not initialized');
    });
  });

  describe('storeAnalyticsData', () => {
    beforeEach(async () => {
      await adminDashboardService.init();
    });

    it('writes an identified record in one atomic statement', async () => {
      mockDb.query.mockResolvedValueOnce(createMockCursor([{ updated: true, key: 'existing-1' }]));

      await adminDashboardService.storeAnalyticsData({
        period: 'daily',
        startDate: '2026-05-26T00:00:00Z'
      });

      expect(mockDb.query).toHaveBeenCalledTimes(1);
      const [query, binds] = mockDb.query.mock.calls[0];
      expect(query).toContain('UPSERT { period: @period, startDate: @startDate }');
      expect(binds).toMatchObject({ period: 'daily', startDate: '2026-05-26T00:00:00Z' });
    });

    it('appends a record with no identity', async () => {
      mockDb.query.mockResolvedValueOnce(createMockCursor([]));

      await adminDashboardService.storeAnalyticsData({ event: 'optimize', timestamp: 't' });

      expect(mockDb.query).toHaveBeenCalledTimes(1);
      expect(mockDb.query.mock.calls[0][0]).toContain('INSERT @data');
    });

    it('should handle errors silently', async () => {
      mockDb.query.mockRejectedValueOnce(new Error('DB error'));
      await expect(
        adminDashboardService.storeAnalyticsData({ period: 'daily', startDate: '2026-05-26' })
      ).resolves.toBeUndefined();
    });

    it('should throw when not initialized', async () => {
      adminDashboardService.db = null;
      await expect(adminDashboardService.storeAnalyticsData({ period: 'daily' })).rejects.toThrow(
        'Database not initialized'
      );
    });
  });

  describe('formatTimeAgo', () => {
    it('should return Today for same day', () => {
      const today = new Date();
      expect(adminDashboardService.formatTimeAgo(today)).toBe('Today');
    });

    it('should return 1 day ago', () => {
      const yesterday = new Date();
      yesterday.setDate(yesterday.getDate() - 1);
      expect(adminDashboardService.formatTimeAgo(yesterday)).toBe('1 day ago');
    });

    it('should return N days ago', () => {
      const fiveDaysAgo = new Date();
      fiveDaysAgo.setDate(fiveDaysAgo.getDate() - 5);
      expect(adminDashboardService.formatTimeAgo(fiveDaysAgo)).toBe('5 days ago');
    });
  });

  describe('getLogsSummary', () => {
    it('should delegate to logsService', async () => {
      const mockLogsService = {
        getLogsSummary: jest.fn().mockResolvedValue({ errors: [], warnings: [], date: '2026-05-26' })
      };
      adminDashboardService.setLogsService(mockLogsService);
      const result = await adminDashboardService.getLogsSummary({ date: '2026-05-26' });
      expect(mockLogsService.getLogsSummary).toHaveBeenCalledWith({ date: '2026-05-26' });
      expect(result.errors).toEqual([]);
    });
  });

  describe('searchLogs', () => {
    it('should delegate to logsService', async () => {
      const mockLogsService = {
        searchLogs: jest.fn().mockResolvedValue({ logs: [], total: 0 })
      };
      adminDashboardService.setLogsService(mockLogsService);
      const result = await adminDashboardService.searchLogs({ term: 'error' });
      expect(mockLogsService.searchLogs).toHaveBeenCalledWith({ term: 'error' });
      expect(result.logs).toEqual([]);
    });

    it('should throw when logsService not set', async () => {
      await expect(adminDashboardService.searchLogs()).rejects.toThrow('LogsService not initialized');
    });

    it('should propagate logsService errors', async () => {
      const mockLogsService = {
        searchLogs: jest.fn().mockRejectedValue(new Error('Search failed'))
      };
      adminDashboardService.setLogsService(mockLogsService);
      await expect(adminDashboardService.searchLogs()).rejects.toThrow('Search failed');
    });
  });

  describe('refreshResourceUsage', () => {
    it('should return resource usage object', async () => {
      const result = await adminDashboardService.refreshResourceUsage();
      expect(result).toHaveProperty('cpu');
      expect(result).toHaveProperty('memory');
      expect(result).toHaveProperty('storage');
      expect(result).toHaveProperty('network');
    });
  });

  describe('getSystemHealth', () => {
    beforeEach(async () => {
      await adminDashboardService.init();
    });

    it('should throw when not initialized', async () => {
      adminDashboardService.db = null;
      await expect(adminDashboardService.getSystemHealth()).rejects.toThrow('Database not initialized');
    });

    it('should return health metrics and trends', async () => {
      const logContent = '[INFO] normal log\n[ERROR] error log\n';
      mockFs.readFile.mockResolvedValueOnce(logContent);

      // Query order: the parallel reads (MAU now, monthly snapshot, previous
      // MAU, query stats, last month's query stats) then the two upserts.
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([2]))
        .mockResolvedValueOnce(createMockCursor([{ uptime: 99.5, errorRate: 2.5 }]))
        .mockResolvedValueOnce(createMockCursor([1]))
        .mockResolvedValueOnce(createMockCursor([{ avgTime: 150, count: 10 }]))
        .mockResolvedValueOnce(createMockCursor([{ avgTime: 100, count: 5 }]))
        .mockResolvedValueOnce(createMockCursor([{ updated: true, key: 'm1' }]))
        .mockResolvedValueOnce(createMockCursor([{ updated: true, key: 'd1' }]));

      mockFs.statfs.mockResolvedValueOnce({
        blocks: 1000000,
        bsize: 4096,
        bavail: 500000
      });

      const result = await adminDashboardService.getSystemHealth();
      expect(result.metrics).toBeDefined();
      expect(result.metrics.systemUptime).toBeDefined();
      expect(result.metrics.avgResponseTime).toBe(150);
      expect(result.metrics.monthlyActiveUsers).toBe(2);
      expect(result.trends).toBeDefined();
      expect(result.trends.activeUsers).toBe(100);
      // ((150 - 100) / 100) * 100, both windows read in milliseconds.
      expect(result.trends.responseTime).toBe(50);
      expect(result.trends.errorRate).toBe(-2.5);
      expect(result.resourceUsage).toBeDefined();
      expect(result.healthServices).toHaveLength(6);
    });

    it('reads the previous month once for both the uptime and error-rate trends', async () => {
      // Per query, a plausible cursor: a number for the MAU aggregates, the
      // snapshot for the monthly read, an upsert answer for the writes.
      mockDb.query.mockImplementation((query) => {
        if (query.includes("a.period == 'monthly'")) {
          return Promise.resolve(createMockCursor([{ uptime: 99.5, errorRate: 2.5 }]));
        }
        if (query.includes('UPSERT')) return Promise.resolve(createMockCursor([{ updated: true, key: 'k' }]));
        return Promise.resolve(createMockCursor([1]));
      });
      mockFs.statfs.mockResolvedValueOnce({ blocks: 1000000, bsize: 4096, bavail: 500000 });

      const result = await adminDashboardService.getSystemHealth();

      // One monthly-snapshot read, not the old pair of identical queries.
      const snapshotQueries = mockDb.query.mock.calls.filter(([query]) => query.includes("a.period == 'monthly'"));
      expect(snapshotQueries).toHaveLength(1);
      // And the numbers are real, not NaN from an object fed to a MAU read.
      expect(Number.isNaN(result.trends.activeUsers)).toBe(false);
    });

    it('computes the MAU trend from the previous 30-day window', async () => {
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([4])) // MAU now: the aggregate's number
        .mockResolvedValueOnce(createMockCursor([{ uptime: 99, errorRate: 1 }])) // monthly snapshot
        .mockResolvedValueOnce(createMockCursor([2])) // MAU previous window
        .mockResolvedValueOnce(createMockCursor([{ avgTime: 100, count: 5 }]))
        .mockResolvedValueOnce(createMockCursor([{ avgTime: 100, count: 5 }]))
        .mockResolvedValueOnce(createMockCursor([{ updated: true, key: 'm1' }])) // monthly upsert
        .mockResolvedValueOnce(createMockCursor([{ updated: true, key: 'd1' }])); // daily upsert

      mockFs.statfs.mockResolvedValueOnce({
        blocks: 1000000,
        bsize: 4096,
        bavail: 500000
      });

      const result = await adminDashboardService.getSystemHealth();
      expect(result.metrics.monthlyActiveUsers).toBe(4);
      expect(result.trends.activeUsers).toBe(100);

      // The windows are chained, not swapped: the current one starts where the
      // previous one ends, and the current one has an open upper bound.
      const [, current] = mockDb.query.mock.calls[0];
      const [, previous] = mockDb.query.mock.calls[2];
      expect(current.endDate).toBeNull();
      expect(current.startDate).toBe(previous.endDate);
      expect(previous.startDate < current.startDate).toBe(true);
    });

    it('should handle log file read errors', async () => {
      mockFs.readFile.mockRejectedValueOnce(new Error('ENOENT'));

      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // MAU now
        .mockResolvedValueOnce(createMockCursor([])) // monthly snapshot
        .mockResolvedValueOnce(createMockCursor([])) // MAU previous
        .mockResolvedValueOnce(createMockCursor([{ avgTime: 0, count: 0 }])) // query stats
        .mockResolvedValueOnce(createMockCursor([])) // last month's query stats
        .mockResolvedValueOnce(createMockCursor([])) // the monthly upsert
        .mockResolvedValueOnce(createMockCursor([])); // the daily upsert

      mockFs.statfs.mockResolvedValueOnce({
        blocks: 1000000,
        bsize: 4096,
        bavail: 500000
      });

      const result = await adminDashboardService.getSystemHealth();
      expect(result.metrics.errorRate).toBe(0);
    });
  });

  describe('getLogs - error paths', () => {
    let errorMockLogsService;

    beforeEach(() => {
      // Story 5.4: getLogs delegates to LogsService. The legacy error-path
      // tests for malformed lines / missing files / empty content are now
      // expressed as the corresponding LogsService failure modes; the
      // admin-dashboard error envelope is whatever LogsService returns.
      errorMockLogsService = { getLogsInRange: jest.fn() };
      adminDashboardService.setLogsService(errorMockLogsService);
    });

    it('should handle missing log file', async () => {
      errorMockLogsService.getLogsInRange.mockRejectedValueOnce(
        Object.assign(new Error('ENOENT: log file not found'), { code: 'ENOENT' })
      );
      await expect(adminDashboardService.getLogs()).rejects.toThrow('ENOENT: log file not found');
    });

    it('should handle malformed log lines', async () => {
      errorMockLogsService.getLogsInRange.mockResolvedValueOnce({
        logs: [],
        total: 0,
        limit: 100,
        offset: 0
      });
      const result = await adminDashboardService.getLogs();
      expect(result.logs).toBeDefined();
      expect(result.logs).toEqual([]);
    });

    it('should handle empty log file', async () => {
      errorMockLogsService.getLogsInRange.mockResolvedValueOnce({
        logs: [],
        total: 0,
        limit: 100,
        offset: 0
      });
      const result = await adminDashboardService.getLogs();
      expect(result.logs).toEqual([]);
    });

    it('should handle log file read errors', async () => {
      errorMockLogsService.getLogsInRange.mockRejectedValueOnce(new Error('Permission denied'));
      await expect(adminDashboardService.getLogs()).rejects.toThrow('Permission denied');
    });
  });

  describe('searchUsers', () => {
    beforeEach(async () => {
      await adminDashboardService.init();
    });

    it('should throw when not initialized', async () => {
      adminDashboardService.db = null;
      await expect(adminDashboardService.searchUsers({ term: 'test' })).rejects.toThrow('Database not initialized');
      await adminDashboardService.init();
    });

    it('should search users by name', async () => {
      mockDb.query
        .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(5) })
        .mockResolvedValueOnce({ all: jest.fn().mockResolvedValue([{ _key: 'u1', loginName: 'test' }]) });
      const result = await adminDashboardService.searchUsers({ term: 'john', field: 'name' });
      expect(result.users).toHaveLength(1);
    });

    it('should search users by email', async () => {
      mockDb.query
        .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(2) })
        .mockResolvedValueOnce({ all: jest.fn().mockResolvedValue([{ _key: 'u2', email: 'john@test.com' }]) });
      const result = await adminDashboardService.searchUsers({ term: 'john', field: 'email' });
      expect(result.users).toHaveLength(1);
    });

    it('should search users by exact email', async () => {
      mockDb.query
        .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(1) })
        .mockResolvedValueOnce({ all: jest.fn().mockResolvedValue([{ _key: 'u3', email: 'john@test.com' }]) });
      const result = await adminDashboardService.searchUsers({ term: 'john@test.com', field: 'exactEmail' });
      expect(result.users).toHaveLength(1);
    });

    it('should search users by role', async () => {
      mockDb.query
        .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(1) })
        .mockResolvedValueOnce({ all: jest.fn().mockResolvedValue([{ _key: 'u4' }]) });
      const result = await adminDashboardService.searchUsers({ term: 'admin', field: 'role' });
      expect(result.users).toHaveLength(1);
    });

    it('should search all fields by default', async () => {
      mockDb.query
        .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(3) })
        .mockResolvedValueOnce({ all: jest.fn().mockResolvedValue([{ _key: 'u5' }, { _key: 'u6' }]) });
      const result = await adminDashboardService.searchUsers({ term: 'john' });
      expect(result.users).toHaveLength(2);
    });

    it('should handle empty term', async () => {
      mockDb.query
        .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(10) })
        .mockResolvedValueOnce({ all: jest.fn().mockResolvedValue(Array(10).fill({ _key: 'u' })) });
      const result = await adminDashboardService.searchUsers({});
      expect(result.total).toBe(10);
    });

    it('should handle query errors', async () => {
      mockDb.query.mockRejectedValue(new Error('Query failed'));
      await expect(adminDashboardService.searchUsers({ term: 'test' })).rejects.toThrow('Query failed');
    });
  });

  describe('searchLogs', () => {
    it('should throw when logsService not set', async () => {
      await expect(adminDashboardService.searchLogs({ term: 'error' })).rejects.toThrow('LogsService not initialized');
    });

    it('should delegate to logsService', async () => {
      const mockLogsService = { searchLogs: jest.fn().mockResolvedValue({ logs: [{ msg: 'found' }] }) };
      adminDashboardService.setLogsService(mockLogsService);
      const result = await adminDashboardService.searchLogs({ term: 'error' });
      expect(result.logs).toHaveLength(1);
      expect(mockLogsService.searchLogs).toHaveBeenCalledWith({ term: 'error' });
    });

    it('should propagate logsService errors', async () => {
      const mockLogsService = { searchLogs: jest.fn().mockRejectedValue(new Error('Log search failed')) };
      adminDashboardService.setLogsService(mockLogsService);
      await expect(adminDashboardService.searchLogs({ term: 'error' })).rejects.toThrow('Log search failed');
    });
  });

  describe('getSecurityMetrics', () => {
    it('should throw when securityScanService not set', async () => {
      await adminDashboardService.init();
      const result = await adminDashboardService.getSecurityMetrics();
      expect(result.lastScan).toBe('Never');
    });

    it('should return vulnerability counts', async () => {
      const mockScanService = {
        checkLogsForIssues: jest.fn().mockResolvedValue({
          critical: [{ type: 'suspicious' }],
          medium: [{ type: 'medium' }],
          low: [{ type: 'failed_login' }]
        })
      };
      adminDashboardService.setSecurityScanService(mockScanService);
      adminDashboardService.setLogsService({ getLogFilePaths: jest.fn().mockResolvedValue([]) });
      const result = await adminDashboardService.getSecurityMetrics();
      expect(result.vulnerabilities.critical).toBe(1);
      expect(result.vulnerabilities.medium).toBe(1);
      expect(result.vulnerabilities.low).toBe(1);
    });
  });

  describe('runDiagnostics', () => {
    beforeEach(async () => {
      await adminDashboardService.init();
    });

    it('should return system info with disk stats', async () => {
      mockDb.query.mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(1) });
      mockFs.statfs.mockResolvedValueOnce({ blocks: 1000000, bsize: 4096, bavail: 500000 });
      const result = await adminDashboardService.runDiagnostics();
      expect(result.systemInfo.os).toBeDefined();
      expect(result.systemInfo.memory).toBeDefined();
      expect(result.systemInfo.cpu).toBeDefined();
      expect(result.diskSpace).toContain('total');
      expect(result.networkChecks).toHaveLength(4);
    });

    it('should handle disk stats failure', async () => {
      mockFs.statfs.mockRejectedValueOnce(new Error('statfs failed'));
      const result = await adminDashboardService.runDiagnostics();
      expect(result.diskSpace).toBe('Unable to fetch disk space information');
    });
  });

  describe('ResourceUsageMonitor', () => {
    it('should return CPU usage', async () => {
      const result = await adminDashboardService.resourceUsageMonitor.getCpuUsage();
      expect(typeof result).toBe('number');
    });

    it('should return memory usage', async () => {
      const result = await adminDashboardService.resourceUsageMonitor.getMemoryUsage();
      expect(typeof result).toBe('number');
    });

    it('should return storage usage', async () => {
      mockFs.statfs.mockResolvedValueOnce({ blocks: 1000, bavail: 200 });
      const result = await adminDashboardService.resourceUsageMonitor.getStorageUsage();
      expect(typeof result).toBe('number');
    });

    it('should return fallback storage on error', async () => {
      mockFs.statfs.mockRejectedValueOnce(new Error('fs error'));
      const result = await adminDashboardService.resourceUsageMonitor.getStorageUsage();
      expect(result).toBe(50);
    });

    it('should return network usage from /proc/net/dev', async () => {
      mockFs.readFile.mockResolvedValueOnce('eth0: 1000 0 0 0 500 0 0 0 0 0\nlo: 100 0 0 0 50 0 0 0 0 0');
      const result = await adminDashboardService.resourceUsageMonitor.getNetworkUsage();
      expect(typeof result).toBe('number');
    });

    it('should return 0 when /proc/net/dev unavailable', async () => {
      mockFs.readFile.mockRejectedValueOnce(new Error('ENOENT'));
      const result = await adminDashboardService.resourceUsageMonitor.getNetworkUsage();
      expect(result).toBe(0);
    });

    it('should return resource usage with cache', async () => {
      mockFs.statfs.mockResolvedValueOnce({ blocks: 1000, bavail: 500 });
      const result = await adminDashboardService.resourceUsageMonitor.getResourceUsage();
      expect(result).toBeDefined();
      expect(result.cpu).toBeDefined();
      expect(result.memory).toBeDefined();
    });
  });
});

// ---------------------------------------------------------------------------
// Yesterday window alignment
// ---------------------------------------------------------------------------
// Four code paths resolve "yesterday": the log list, the search dialog,
// the dashboard error-rate tile and the two debugYesterdayLogs endpoints.
// They all have to land on the SAME window, or the count an operator reads
// off the tile describes a different set of rows than the list beside it.
// This is host-timezone sensitive — production containers run UTC and hide
// the split, so the assertion here is the only guard for a UTC+2 dev box.
describe('_yesterdayRange agrees with the LogsService window', () => {
  const logsService = require('../../src/host/admin/logs-service');

  it('resolves yesterday to the local calendar day, like the log list', () => {
    const { start, end } = adminDashboardService._yesterdayRange();
    expect(start).toBe(logsService._defaultStartIso('yesterday'));
    expect(end).toBe(logsService._defaultEndIso('yesterday'));
  });

  it('starts at local midnight and ends at the last ms of that same local day', () => {
    const { start, end } = adminDashboardService._yesterdayRange();
    const startLocal = new Date(start);
    const endLocal = new Date(end);
    expect(startLocal.getHours()).toBe(0);
    expect(startLocal.getMinutes()).toBe(0);
    expect(endLocal.getHours()).toBe(23);
    expect(endLocal.getMinutes()).toBe(59);
    expect(endLocal.getSeconds()).toBe(59);
    expect(endLocal.getMilliseconds()).toBe(999);
  });

  it('covers one calendar day — the same day the start falls on', () => {
    const { start, end } = adminDashboardService._yesterdayRange();
    const startDate = new Date(start);
    const endDate = new Date(end);
    expect(endDate.getDate()).toBe(startDate.getDate());
    expect(endDate.getMonth()).toBe(startDate.getMonth());
    expect(endDate.getFullYear()).toBe(startDate.getFullYear());
  });

  it('is yesterday, not today', () => {
    const { start } = adminDashboardService._yesterdayRange();
    const startDate = new Date(start);
    const today = new Date();
    // Use Date subtraction that handles month roll-over correctly.
    // `today.getDate() - 1` returns 0 on the 1st of the month — a classic
    // off-by-one that only fails on month boundaries (the test was green
    // every day except the 1st). Surfaced in CI on 2026-10-01; production
    // code is correct, the test assertion was wrong.
    const yesterday = new Date(today);
    yesterday.setDate(today.getDate() - 1);
    expect(startDate.getDate()).toBe(yesterday.getDate());
    expect(startDate.getMonth()).toBe(yesterday.getMonth());
    expect(startDate.getFullYear()).toBe(yesterday.getFullYear());
  });
});

// ---------------------------------------------------------------------------
// A trend with nothing to compare against is null, not zero
// ---------------------------------------------------------------------------
// `errorRate` was made nullable (null = "not computable"), but the trend
// ternary fell back to 0, so the payload carried `trends.errorRate: 0` and
// the panel rendered a green "→ 0.00% from last month" next to the dash on
// the value tile — telling the operator "unchanged" about a day nobody
// measured. The same gap applied to the other three trends whenever the
// previous period has no record.
describe('trends are null when they cannot be computed', () => {
  beforeEach(async () => {
    mockDb.query.mockResolvedValue(createMockCursor([]));
    await adminDashboardService.init();
  });

  const health = () => adminDashboardService.getSystemHealth();

  it('never sends NaN for a trend', async () => {
    // No analytics records exist in this fixture, so every trend is
    // uncomputable — exactly the fresh-install case.
    mockDb.query.mockResolvedValue(createMockCursor([]));
    const result = await health();
    expect(JSON.stringify(result.trends)).not.toContain('NaN');
  });

  it('leaves each trend null rather than defaulting it to zero', async () => {
    mockDb.query.mockResolvedValue(createMockCursor([]));
    const result = await health();
    for (const key of ['uptime', 'responseTime', 'errorRate', 'activeUsers']) {
      const value = result.trends[key];
      // Either not computable (null) or a real number — never NaN, and
      // never a hardcoded 0 standing in for "no comparison available".
      expect(value === null || typeof value === 'number').toBe(true);
      expect(Number.isNaN(value)).toBe(false);
      expect(value).not.toBe(0);
    }
  });

  it('keeps the frontend branch reachable: a null trend renders nothing', () => {
    // Mirrors the panel's `trend()` guard — a null/undefined/NaN value
    // yields null so the trend block is not rendered at all.
    const trend = (value) => {
      if (value === null || value === undefined || Number.isNaN(Number(value))) return null;
      return Number(value);
    };
    expect(trend(null)).toBeNull();
    expect(trend(undefined)).toBeNull();
    expect(trend(NaN)).toBeNull();
    expect(trend(-3.5)).toBe(-3.5);
  });
});
