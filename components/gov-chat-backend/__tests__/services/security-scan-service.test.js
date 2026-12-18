'use strict';

require('../setup-env');

jest.mock('dotenv', () => ({ config: jest.fn() }));

jest.mock(
  '../../shared-lib',
  () => ({
    logger: {
      info: jest.fn(),
      error: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn()
    }
  }),
  { virtual: true }
);

const mockFs = {
  readFile: jest.fn(),
  stat: jest.fn(),
  mkdir: jest.fn(),
  writeFile: jest.fn(),
  readdir: jest.fn(),
  access: jest.fn()
};

jest.mock('fs', () => ({
  promises: mockFs
}));

jest.mock('luxon', () => ({
  DateTime: {
    now: jest.fn().mockReturnValue({
      toISO: jest.fn().mockReturnValue('2026-05-26T10:00:00.000Z'),
      toFormat: jest.fn().mockReturnValue('2026-05-26'),
      minus: jest.fn().mockReturnValue({
        toFormat: jest.fn().mockReturnValue('2026-05-16'),
        toISO: jest.fn().mockReturnValue('2026-05-16T10:00:00.000Z')
      }),
      diff: jest.fn().mockReturnValue({ hours: 0.5 })
    }),
    fromFormat: jest.fn().mockReturnValue({
      isValid: true,
      toISO: jest.fn().mockReturnValue('2026-05-26T10:00:00.000Z')
    }),
    fromISO: jest.fn().mockReturnValue({
      isValid: true,
      toISO: jest.fn().mockReturnValue('2026-05-26T10:00:00.000Z')
    }),
    fromJSDate: jest.fn().mockReturnValue({
      isValid: true,
      toISO: jest.fn().mockReturnValue('2026-05-26T10:00:00.000Z')
    })
  }
}));

const mockAxios = jest.fn();
mockAxios.get = jest.fn();
jest.mock('axios', () => mockAxios);

jest.mock('../../src/host/config', () => ({
  api: {
    baseUrl: 'http://localhost:3000/api',
    healthEndpoint: '/health',
    endpoints: ['/api/users', '/api/logs']
  }
}));

jest.mock('child_process', () => ({
  exec: jest.fn()
}));

jest.mock('worker_threads', () => ({
  Worker: jest.fn().mockImplementation(() => ({
    on: jest.fn(),
    postMessage: jest.fn()
  })),
  isMainThread: true,
  parentPort: null,
  workerData: null
}));

jest.mock('os', () => ({
  cpus: jest.fn().mockReturnValue([{ model: 'Test CPU' }])
}));

const securityScanService = require('../../src/host/admin/security-scan-service');
// The composition root injects the connector in production; the suite
// injects the real adapter here (its axios dependency is mocked above).
securityScanService.setHttpProbe(require('../../src/adapters/self-probe/http-client'));

describe('SecurityScanService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAxios.get.mockReset();
    mockAxios.mockReset();
  });

  describe('checkCachedResults', () => {
    it('should return null when no cached results file exists', async () => {
      mockFs.stat.mockRejectedValueOnce(new Error('ENOENT'));
      const result = await securityScanService.checkCachedResults();
      expect(result).toBeNull();
    });

    it('should return cached results when file is recent', async () => {
      const cachedData = {
        vulnerabilityDetails: {
          critical: [{ type: 'breach' }],
          medium: [],
          low: []
        }
      };
      mockFs.stat.mockResolvedValueOnce({ mtime: new Date() });
      mockFs.readFile.mockResolvedValueOnce(JSON.stringify(cachedData));
      const result = await securityScanService.checkCachedResults();
      expect(result.vulnerabilityDetails.critical).toHaveLength(1);
    });

    it('should return null when cached results are stale (> 1 hour)', async () => {
      const oldDate = new Date();
      oldDate.setHours(oldDate.getHours() - 2);
      mockFs.stat.mockResolvedValueOnce({ mtime: oldDate });
      const result = await securityScanService.checkCachedResults();
      expect(result).toBeNull();
    });
  });

  describe('saveScanResults', () => {
    it('should save results to file', async () => {
      const results = { status: 'completed', vulnerabilities: { critical: 0, medium: 0, low: 0 } };
      mockFs.mkdir.mockResolvedValueOnce(undefined);
      mockFs.writeFile.mockResolvedValueOnce(undefined);
      await securityScanService.saveScanResults(results);
      expect(mockFs.writeFile).toHaveBeenCalled();
    });

    it('should throw on write error', async () => {
      mockFs.mkdir.mockResolvedValueOnce(undefined);
      mockFs.writeFile.mockRejectedValueOnce(new Error('Disk full'));
      await expect(securityScanService.saveScanResults({ status: 'completed' })).rejects.toThrow('Disk full');
    });
  });

  describe('getLastScanDetails', () => {
    it('should return saved scan details', async () => {
      const scanData = {
        lastScan: '2026-05-26T10:00:00.000Z',
        vulnerabilities: { critical: 1, medium: 2, low: 3 }
      };
      mockFs.readFile.mockResolvedValueOnce(JSON.stringify(scanData));
      const result = await securityScanService.getLastScanDetails();
      expect(result.lastScan).toBe('2026-05-26T10:00:00.000Z');
    });

    it('should return defaults when no previous scan', async () => {
      mockFs.readFile.mockRejectedValueOnce(new Error('ENOENT'));
      const result = await securityScanService.getLastScanDetails();
      expect(result.lastScan).toBe('Never');
      expect(result.vulnerabilities.critical).toBe(0);
    });
  });

  describe('checkSecurityHeaders', () => {
    it('should detect missing security headers', async () => {
      mockAxios.get.mockResolvedValueOnce({
        headers: {}
      });
      const result = await securityScanService.checkSecurityHeaders();
      expect(result.length).toBeGreaterThan(0);
      const types = result.map((r) => r.type);
      expect(types).toContain('content_security_policy_header_missing');
      expect(types).toContain('strict_transport_security_header_missing');
    });

    it('should return empty when all headers present', async () => {
      mockAxios.get.mockResolvedValueOnce({
        headers: {
          'content-security-policy': "default-src 'self'",
          'strict-transport-security': 'max-age=31536000',
          'x-content-type-options': 'nosniff',
          'x-frame-options': 'SAMEORIGIN',
          'referrer-policy': 'no-referrer'
        }
      });
      const result = await securityScanService.checkSecurityHeaders();
      expect(result).toEqual([]);
    });

    it('should return empty on request error', async () => {
      mockAxios.get.mockRejectedValueOnce(new Error('Connection refused'));
      const result = await securityScanService.checkSecurityHeaders();
      expect(result).toEqual([]);
    });
  });

  describe('checkServerLeakage', () => {
    it('should detect X-Powered-By header leakage', async () => {
      mockAxios.get.mockResolvedValueOnce({
        headers: {
          'x-powered-by': 'Express'
        }
      });
      const result = await securityScanService.checkServerLeakage();
      expect(result.length).toBeGreaterThan(0);
      expect(result[0].type).toBe('server_leaks_x_powered_by');
    });

    it('should detect server version leakage', async () => {
      mockAxios.get.mockResolvedValueOnce({
        headers: {
          server: 'nginx/1.24.0'
        }
      });
      const result = await securityScanService.checkServerLeakage();
      expect(result.some((r) => r.type === 'server_leaks_version')).toBe(true);
    });

    it('should return empty when no leakage detected', async () => {
      mockAxios.get.mockResolvedValueOnce({
        headers: {
          server: 'nginx'
        }
      });
      const result = await securityScanService.checkServerLeakage();
      expect(result).toEqual([]);
    });

    it('should return empty on error', async () => {
      mockAxios.get.mockRejectedValueOnce(new Error('Timeout'));
      const result = await securityScanService.checkServerLeakage();
      expect(result).toEqual([]);
    });
  });

  describe('checkCorsConfiguration', () => {
    it('should detect wildcard CORS', async () => {
      mockAxios.mockResolvedValueOnce({
        headers: {
          'access-control-allow-origin': '*'
        }
      });
      const result = await securityScanService.checkCorsConfiguration();
      expect(result.length).toBeGreaterThan(0);
      expect(result[0].type).toBe('cross_domain_misconfiguration');
    });

    it('should return empty when CORS is restrictive', async () => {
      mockAxios.mockResolvedValueOnce({
        headers: {
          'access-control-allow-origin': 'https://trusted.domain.com'
        }
      });
      const result = await securityScanService.checkCorsConfiguration();
      expect(result).toEqual([]);
    });

    it('should return empty on error', async () => {
      mockAxios.mockRejectedValueOnce(new Error('Timeout'));
      const result = await securityScanService.checkCorsConfiguration();
      expect(result).toEqual([]);
    });
  });

  describe('checkHiddenFiles', () => {
    it('should detect accessible hidden files', async () => {
      mockAxios.get
        .mockResolvedValueOnce({ status: 200 })
        .mockResolvedValueOnce({ status: 404 })
        .mockResolvedValueOnce({ status: 404 })
        .mockResolvedValueOnce({ status: 404 })
        .mockResolvedValueOnce({ status: 404 })
        .mockResolvedValueOnce({ status: 404 })
        .mockResolvedValueOnce({ status: 404 });

      const result = await securityScanService.checkHiddenFiles();
      expect(result.length).toBeGreaterThan(0);
      expect(result[0].type).toBe('hidden_file_found');
    });

    it('should detect unusual response codes as potential findings', async () => {
      const err = new Error('Forbidden');
      err.response = { status: 403 };
      mockAxios.get
        .mockRejectedValueOnce(err)
        .mockResolvedValueOnce({ status: 404 })
        .mockResolvedValueOnce({ status: 404 })
        .mockResolvedValueOnce({ status: 404 })
        .mockResolvedValueOnce({ status: 404 })
        .mockResolvedValueOnce({ status: 404 })
        .mockResolvedValueOnce({ status: 404 });

      const result = await securityScanService.checkHiddenFiles();
      expect(result.some((r) => r.type === 'potential_hidden_file')).toBe(true);
    });

    it('should return empty when all hidden files return 404', async () => {
      const err404 = new Error('Not found');
      err404.response = { status: 404 };
      mockAxios.get
        .mockRejectedValueOnce(err404)
        .mockRejectedValueOnce(err404)
        .mockRejectedValueOnce(err404)
        .mockRejectedValueOnce(err404)
        .mockRejectedValueOnce(err404)
        .mockRejectedValueOnce(err404)
        .mockRejectedValueOnce(err404);

      const result = await securityScanService.checkHiddenFiles();
      expect(result).toEqual([]);
    });
  });

  describe('checkTimestampDisclosure', () => {
    it('should detect Unix timestamps in responses', async () => {
      mockAxios.get
        .mockResolvedValueOnce({ data: { created: 1716710400 } })
        .mockResolvedValueOnce({ data: { safe: 'value' } });

      const result = await securityScanService.checkTimestampDisclosure();
      expect(result.length).toBeGreaterThan(0);
      expect(result[0].type).toBe('timestamp_disclosure');
    });

    it('should return empty when no timestamps found', async () => {
      mockAxios.get
        .mockResolvedValueOnce({ data: { safe: 'value' } })
        .mockResolvedValueOnce({ data: { name: 'test' } });

      const result = await securityScanService.checkTimestampDisclosure();
      expect(result).toEqual([]);
    });

    it('should skip endpoints that fail', async () => {
      mockAxios.get.mockRejectedValueOnce(new Error('Not found')).mockResolvedValueOnce({ data: { safe: 'value' } });

      const result = await securityScanService.checkTimestampDisclosure();
      expect(result).toEqual([]);
    });
  });

  describe('removeDuplicateLogEntries', () => {
    it('should remove duplicate entries by timestamp and message', () => {
      const entries = [
        { timestamp: '2026-05-26T10:00:00Z', message: 'Error A' },
        { timestamp: '2026-05-26T10:00:00Z', message: 'Error A' },
        { timestamp: '2026-05-26T10:01:00Z', message: 'Error B' }
      ];
      const result = securityScanService.removeDuplicateLogEntries(entries);
      expect(result).toHaveLength(2);
    });

    it('should sort entries by timestamp', () => {
      const entries = [
        { timestamp: '2026-05-26T10:01:00Z', message: 'B' },
        { timestamp: '2026-05-26T10:00:00Z', message: 'A' }
      ];
      const result = securityScanService.removeDuplicateLogEntries(entries);
      expect(result[0].message).toBe('A');
      expect(result[1].message).toBe('B');
    });
  });

  describe('deduplicateVulnerabilities', () => {
    it('should deduplicate by type, service, matchedTerm, and timestamp', () => {
      const vulns = {
        critical: [
          { type: 'attack', service: 'http', matchedTerm: 'SQLi', timestamp: '2026-05-26T10:00:00Z' },
          { type: 'attack', service: 'http', matchedTerm: 'SQLi', timestamp: '2026-05-26T10:00:00Z' }
        ],
        medium: [],
        low: []
      };
      const result = securityScanService.deduplicateVulnerabilities(vulns);
      expect(result.critical).toHaveLength(1);
    });
  });

  describe('generateRecommendations', () => {
    it('should generate login recommendations', () => {
      const loginIssues = {
        count: 5,
        details: [{ message: 'login attempt from disabled account' }]
      };
      const result = securityScanService.generateRecommendations(
        loginIssues,
        { count: 0, details: [] },
        { critical: [], medium: [], low: [] }
      );
      expect(result.some((r) => r.title === 'Improve Authentication Security')).toBe(true);
    });

    it('should generate disabled account recommendation', () => {
      const loginIssues = {
        count: 2,
        details: [{ message: 'Account is disabled' }]
      };
      const result = securityScanService.generateRecommendations(
        loginIssues,
        { count: 0, details: [] },
        { critical: [], medium: [], low: [] }
      );
      expect(result.some((r) => r.title === 'Review Disabled Accounts')).toBe(true);
    });

    it('should generate critical vulnerability recommendation', () => {
      const result = securityScanService.generateRecommendations(
        { count: 0, details: [] },
        { count: 0, details: [] },
        { critical: [{ type: 'breach' }], medium: [], low: [] }
      );
      expect(result.some((r) => r.title === 'Fix Critical Server Errors')).toBe(true);
    });

    it('should generate database recommendation', () => {
      const result = securityScanService.generateRecommendations(
        { count: 0, details: [] },
        { count: 0, details: [] },
        { critical: [], medium: [{ type: 'db_error' }], low: [] }
      );
      expect(result.some((r) => r.title === 'Resolve Database Issues')).toBe(true);
    });

    it('should generate CORS recommendation', () => {
      const result = securityScanService.generateRecommendations(
        { count: 0, details: [] },
        { count: 0, details: [] },
        { critical: [], medium: [{ type: 'cross_domain_misconfiguration' }], low: [] }
      );
      expect(result.some((r) => r.title === 'Fix CORS Configuration')).toBe(true);
    });

    it('generates no IP-blocking recommendation — the pattern is retired (#582)', () => {
      // The ip_reputation system is gone; a hypothetical ip_blocked finding
      // must not resurrect the "Review IP Blocking Events" recommendation.
      const result = securityScanService.generateRecommendations(
        { count: 0, details: [] },
        { count: 0, details: [] },
        { critical: [], medium: [{ type: 'ip_blocked' }], low: [] }
      );
      expect(result.some((r) => r.title === 'Review IP Blocking Events')).toBe(false);
    });

    it('should generate 401 recommendation', () => {
      const result = securityScanService.generateRecommendations(
        { count: 0, details: [] },
        { count: 0, details: [] },
        { critical: [], medium: [{ type: 'auth_failure_401' }], low: [] }
      );
      expect(result.some((r) => r.title === 'Address Unauthorized Access Attempts')).toBe(true);
    });

    it('should generate JWT recommendation', () => {
      const result = securityScanService.generateRecommendations(
        { count: 0, details: [] },
        { count: 0, details: [] },
        { critical: [], medium: [{ type: 'jwt_issue' }], low: [] }
      );
      expect(result.some((r) => r.title === 'Fix Authentication Token Issues')).toBe(true);
    });

    it('should generate sensitive file access recommendation', () => {
      const result = securityScanService.generateRecommendations(
        { count: 0, details: [] },
        { count: 0, details: [] },
        { critical: [], medium: [{ type: 'sensitive_file_access' }], low: [] }
      );
      expect(result.some((r) => r.title === 'Secure Sensitive File Access')).toBe(true);
    });

    it('should generate header recommendation', () => {
      const result = securityScanService.generateRecommendations(
        { count: 0, details: [] },
        { count: 0, details: [] },
        { critical: [], medium: [{ type: 'missing_header' }], low: [] }
      );
      expect(result.some((r) => r.title === 'Implement Security Headers')).toBe(true);
    });

    it('should generate leakage recommendation', () => {
      const result = securityScanService.generateRecommendations(
        { count: 0, details: [] },
        { count: 0, details: [] },
        { critical: [], medium: [{ type: 'server_leaks_version' }], low: [] }
      );
      expect(result.some((r) => r.title === 'Prevent Information Leakage')).toBe(true);
    });

    it('should generate low severity recommendations', () => {
      const result = securityScanService.generateRecommendations(
        { count: 0, details: [] },
        { count: 0, details: [] },
        {
          critical: [],
          medium: [],
          low: [
            { type: 'non_critical_file_access' },
            { type: 'not_found_404' },
            { type: 'registration_failure' },
            { type: 'log_limit_exceeded' }
          ]
        }
      );
      expect(result.some((r) => r.title === 'Review Non-Critical File Access')).toBe(true);
      expect(result.some((r) => r.title === 'Fix Missing Resources')).toBe(true);
      expect(result.some((r) => r.title === 'Monitor Registration Attempts')).toBe(true);
      expect(result.some((r) => r.title === 'Optimize Log Processing')).toBe(true);
    });

    it('should always include regular maintenance recommendation', () => {
      const result = securityScanService.generateRecommendations(
        { count: 0, details: [] },
        { count: 0, details: [] },
        { critical: [], medium: [], low: [] }
      );
      expect(result.some((r) => r.title === 'Regular Security Maintenance')).toBe(true);
    });
  });

  describe('scanForVulnerabilities', () => {
    it('should detect missing security headers via HTTP', async () => {
      mockAxios.get.mockResolvedValueOnce({
        headers: {}
      });
      const result = await securityScanService.scanForVulnerabilities();
      expect(result.medium.length).toBeGreaterThan(0);
    });

    it('should return empty on HTTP error', async () => {
      mockAxios.get.mockRejectedValueOnce(new Error('Connection refused'));
      const result = await securityScanService.scanForVulnerabilities();
      expect(result.critical).toEqual([]);
      expect(result.medium).toEqual([]);
      expect(result.low).toEqual([]);
    });
  });

  describe('loginIssues', () => {
    it('should return empty results when logsService.searchLogs returns no logs', async () => {
      const mockLogsService = {
        searchLogs: jest.fn().mockResolvedValue({ logs: [] })
      };
      const result = await securityScanService.loginIssues(mockLogsService);
      expect(result.loginIssues.count).toBe(0);
      expect(result.suspiciousActivities.count).toBe(0);
    });

    it('should categorize login and suspicious issues', async () => {
      const mockLogsService = {
        searchLogs: jest.fn().mockResolvedValue({
          logs: [
            { message: 'Failed login attempt', level: 'ERROR', date: '2026-05-26', time: '10:00:00', service: 'auth' },
            {
              message: 'Suspicious brute force detected',
              level: 'WARN',
              date: '2026-05-26',
              time: '10:01:00',
              service: 'system'
            },
            { message: 'Normal operation', level: 'INFO', date: '2026-05-26', time: '10:02:00', service: 'system' }
          ]
        })
      };
      const result = await securityScanService.loginIssues(mockLogsService);
      expect(result.loginIssues.count).toBe(1);
      expect(result.suspiciousActivities.count).toBe(1);
    });

    it('should throw when logsService is null', async () => {
      await expect(securityScanService.loginIssues(null)).rejects.toThrow('LogsService is required');
    });

    it('should handle searchLogs error gracefully', async () => {
      const mockLogsService = {
        searchLogs: jest.fn().mockRejectedValue(new Error('Search error'))
      };
      const result = await securityScanService.loginIssues(mockLogsService);
      expect(result.loginIssues.count).toBe(0);
      expect(result.suspiciousActivities.count).toBe(0);
    });
  });

  describe('checkLogsForIssues', () => {
    it('should return cached results when available', async () => {
      const cachedData = {
        vulnerabilityDetails: {
          critical: [{ type: 'cached' }],
          medium: [],
          low: []
        }
      };
      mockFs.stat.mockResolvedValueOnce({ mtime: new Date() });
      mockFs.readFile.mockResolvedValueOnce(JSON.stringify(cachedData));

      const result = await securityScanService.checkLogsForIssues({});
      expect(result.critical).toHaveLength(1);
    });
  });

  describe('runSecurityScan', () => {
    it('should throw when logsService is null', async () => {
      await expect(securityScanService.runSecurityScan(null)).rejects.toThrow('LogsService is required');
    });

    it('should run full scan and return results', async () => {
      // processLogsInParallel jumps straight to _processLogsViaVL
      // (file-mode + ADMIN_LOGS_SOURCE=file were dropped in T8) —
      // mock the VL client path so the scan completes without
      // attempting a real VL connection.
      const mockLogsService = {
        _getVlClient: jest.fn().mockResolvedValue({
          query: jest.fn().mockResolvedValue([]),
          hits: jest.fn().mockResolvedValue({})
        })
      };
      const result = await securityScanService.runSecurityScan(mockLogsService);
      expect(result.status).toBe('completed');
      expect(result.scanTime).toBeDefined();
      expect(result.vulnerabilities).toBeDefined();
      expect(result.failedLoginDetails).toEqual([]);
      expect(result.suspiciousDetails).toEqual([]);
    });

    it('should save scan results after completion', async () => {
      const mockLogsService = {};
      await securityScanService.runSecurityScan(mockLogsService);
      expect(mockFs.mkdir).toHaveBeenCalled();
      expect(mockFs.writeFile).toHaveBeenCalled();
    });

    it('should propagate errors from processLogsInParallel', async () => {
      // The per-pattern query catch swallows PER-PATTERN errors so one
      // bad pattern doesn't kill the whole scan — exercise the throw
      // path via _getVlClient failure (which is outside the per-pattern
      // try).
      const mockLogsService = {
        _getVlClient: jest.fn().mockRejectedValue(new Error('Log service down'))
      };
      await expect(securityScanService.runSecurityScan(mockLogsService)).rejects.toThrow('Log service down');
    });

    it('aborts the scan on a mid-scan VL outage instead of reporting a partial result', async () => {
      // The client resolves, then every query fails: VL went away after
      // the health probe. Swallowing this produced an empty finding set
      // and `skipped: false`, which the caller renders as
      // `status: 'completed'` — a clean scan that queried nothing.
      const { VlUnavailableError } = require('../../src/host/admin/logs-service');
      const outage = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
      const mockLogsService = {
        _getVlClient: jest.fn().mockResolvedValue({ query: jest.fn().mockRejectedValue(outage) })
      };

      await expect(securityScanService.runSecurityScan(mockLogsService)).rejects.toBeInstanceOf(VlUnavailableError);
      await expect(securityScanService.runSecurityScan(mockLogsService)).rejects.toMatchObject({
        statusCode: 503,
        body: expect.objectContaining({ error: 'vl_unreachable' })
      });
    });

    it('aborts on a 5xx from VL mid-scan', async () => {
      const { VlUnavailableError } = require('../../src/host/admin/logs-service');
      const upstream = Object.assign(new Error('upstream failure'), { response: { status: 502 } });
      const mockLogsService = {
        _getVlClient: jest.fn().mockResolvedValue({ query: jest.fn().mockRejectedValue(upstream) })
      };

      await expect(securityScanService.runSecurityScan(mockLogsService)).rejects.toBeInstanceOf(VlUnavailableError);
    });

    it('still tolerates a single non-VL query failure and completes', async () => {
      // A malformed pattern or a one-off adapter hiccup must not abort
      // the whole scan — only a VL outage is fatal.
      const mockQuery = jest.fn().mockRejectedValue(new Error('unsupported LogSQL construct'));
      const mockLogsService = {
        _getVlClient: jest.fn().mockResolvedValue({ query: mockQuery })
      };

      const result = await securityScanService.runSecurityScan(mockLogsService);
      expect(result.status).toBe('completed');
      expect(result.vulnerabilities.critical).toBe(0);
    });

    it('should wrap _getVlClient ECONNREFUSED in VlUnavailableError (503 contract)', async () => {
      // Round-5 F3: processLogsInParallel now pipes the raw client
      // error through LogsService._vlOrThrow so the typed 503 +
      // {error:'vl_unreachable', message} envelope reaches admin-routes.js
      // (the inline catch at admin-routes.js:272 reads err.statusCode +
      // err.body verbatim). Without this conversion, VL outage would
      // surface as 500 generic — defeating the F4 typed-error contract.
      const { VlUnavailableError } = require('../../src/host/admin/logs-service');
      const err = Object.assign(new Error('connect ECONNREFUSED'), {
        code: 'ECONNREFUSED'
      });
      const mockLogsService = {
        _getVlClient: jest.fn().mockRejectedValue(err)
      };
      await expect(securityScanService.runSecurityScan(mockLogsService)).rejects.toBeInstanceOf(VlUnavailableError);
      await expect(securityScanService.runSecurityScan(mockLogsService)).rejects.toMatchObject({
        statusCode: 503,
        body: expect.objectContaining({ error: 'vl_unreachable' })
      });
    });
  });

  describe('processLogsInParallel', () => {
    it('should return empty results when no log files found', async () => {
      const mockLogsService = {};
      const result = await securityScanService.processLogsInParallel(mockLogsService);
      expect(result.vulnerabilities.critical).toEqual([]);
      expect(result.vulnerabilities.medium).toEqual([]);
      expect(result.vulnerabilities.low).toEqual([]);
      expect(result.failedLogins).toEqual([]);
      expect(result.suspiciousActivities).toEqual([]);
    });

    it('returns explicit skipped signal when descriptors are synthetic (VL mode)', async () => {
      // Mock with no _getVlClient → adapter falls through to the
      // 'vl_mode_no_client' branch (the LogSQL scan needs a client).
      const mockLogsService = {};

      const result = await securityScanService.processLogsInParallel(mockLogsService);
      expect(result.skipped).toBe(true);
      expect(result.reason).toBe('vl_mode_no_client');
      expect(result.vulnerabilities.critical).toEqual([]);
      expect(result.vulnerabilities.medium).toEqual([]);
      expect(result.vulnerabilities.low).toEqual([]);
      expect(result.failedLogins).toEqual([]);
      expect(result.suspiciousActivities).toEqual([]);

      const scanResult = await securityScanService.runSecurityScan(mockLogsService);
      expect(scanResult.skipped).toBe(true);
      expect(scanResult.reason).toBe('vl_mode_no_client');
      expect(scanResult.status).toBe('skipped');
      expect(scanResult.message).toMatch(/vl_mode_no_client/);
    });

    it('runs LogSQL-based scan when descriptors are synthetic and VL client is available', async () => {
      const mockQuery = jest
        .fn()
        .mockResolvedValue([{ _time: '2026-05-26T10:00:00Z', _msg: '{"message":"SQL injection attempt blocked"}' }]);
      const mockLogsService = {
        _getVlClient: jest.fn().mockResolvedValue({ query: mockQuery })
      };

      const result = await securityScanService.processLogsInParallel(mockLogsService);
      // The LogSQL scan must surface the row, not skip it silently.
      // "SQL injection" is a bare phrase, so it lands in pattern
      // matches rather than the critical bucket — the scan envelope
      // always reports `skipped: false` because the scan ACTUALLY ran
      // (vs. the no-client early-return path).
      expect(result.skipped).toBe(false);
      expect(result.reason).toBeNull();
      expect(result.patternMatches.length).toBeGreaterThanOrEqual(1);
      expect(result.patternMatches.some((m) => m.pattern === 'SQL injection')).toBe(true);
      expect(mockQuery).toHaveBeenCalled();
    });

    // Tests for the file-mode path (processFile + fs paths + isGzipValid)
    // were removed — the file-mode code path is dead in production
    // (T8 contract: VL is the only source). See security-scan-service.js
    // for the simplification.
  });

  // A VL mock that honours `limit`/`offset` the way the server does:
  // it returns the slice of `rows` starting at `offset`.
  const pagedClient = (rowsFor) => {
    const calls = [];
    const query = jest.fn().mockImplementation(async ({ q, offset = 0, limit }) => {
      calls.push({ q, offset, limit });
      const rows = rowsFor(q) || [];
      return rows.slice(offset, offset + limit);
    });
    return { query, calls };
  };

  describe('VL scan pagination', () => {
    // The brute-force pattern's clause is exactly `_msg:~"brute force"`
    // (regex /brute force/i has a single literal), which lets the mock
    // route full pages to that pattern alone — the other 12 patterns and
    // the suspicious-term clause (which also contains the literal) get
    // empty results.
    const BF_CLAUSE = '_msg:~"brute force"';

    // The melt adapter normalizes a VL row to `timestamp` (ISO string) +
    // `message` — the production row shape the scan reads.
    const bfRow = (i) => ({
      timestamp: new Date(Date.UTC(2026, 4, 26, 9, 59, 0, 0) + i).toISOString(),
      message: 'brute force attempt detected'
    });

    it('counts matches beyond the first 1000 rows by paging with offset', async () => {
      const rows = Array.from({ length: 1005 }, (_, i) => bfRow(i));
      const { query, calls } = pagedClient((q) => (q === BF_CLAUSE ? rows : []));

      const result = await securityScanService.processLogsInParallel({
        _getVlClient: jest.fn().mockResolvedValue({ query })
      });

      // Each page asks for the next VL_SCAN_PAGE_SIZE rows by INDEX,
      // not by rows received: the adapter can drop a malformed JSONL
      // line, and advancing by rows received there would shift every
      // following page. The walk ends at the first empty page.
      expect(calls.filter((c) => c.q === BF_CLAUSE)).toEqual([
        { q: BF_CLAUSE, offset: 0, limit: 1000 },
        { q: BF_CLAUSE, offset: 1000, limit: 1000 },
        { q: BF_CLAUSE, offset: 2000, limit: 1000 }
      ]);
      const bruteForce = result.vulnerabilities.medium.find((v) => v.type === 'brute_force');
      expect(bruteForce.instanceCount).toBe(1005);
    });

    it('stops paging at the first empty page', async () => {
      const rows = Array.from({ length: 3 }, (_, i) => bfRow(i));
      const { query, calls } = pagedClient((q) => (q === BF_CLAUSE ? rows : []));

      const result = await securityScanService.processLogsInParallel({
        _getVlClient: jest.fn().mockResolvedValue({ query })
      });

      // 3 rows make page 1 short; the fetcher cannot trust a short page
      // (a dropped JSONL line also shortens pages), so it confirms the
      // end with one more query at the next page offset.
      expect(calls.filter((c) => c.q === BF_CLAUSE)).toEqual([
        { q: BF_CLAUSE, offset: 0, limit: 1000 },
        { q: BF_CLAUSE, offset: 1000, limit: 1000 }
      ]);
      const bruteForce = result.vulnerabilities.medium.find((v) => v.type === 'brute_force');
      expect(bruteForce.instanceCount).toBe(3);
    });

    it('stops at the page cap with a warning instead of undercounting in silence', async () => {
      // The match set never exhausts: every page comes back full, so the
      // fetcher must stop at VL_SCAN_MAX_PAGES and say so.
      const rows = Array.from({ length: 100000 }, (_, i) => bfRow(i));
      const { query, calls } = pagedClient((q) => (q === BF_CLAUSE ? rows : []));

      const result = await securityScanService.processLogsInParallel({
        _getVlClient: jest.fn().mockResolvedValue({ query })
      });

      // 20 full pages, then the walk stops and says the result is
      // capped — warning even though a stats query might have shown
      // "exactly 20,000": a count can race the ingestion view and hide
      // real truncation, and a silent undercount is the bug this fix
      // removes.
      expect(calls.filter((c) => c.q === BF_CLAUSE)).toEqual(
        Array.from({ length: 20 }, (_, p) => ({ q: BF_CLAUSE, offset: p * 1000, limit: 1000 }))
      );
      const bruteForce = result.vulnerabilities.medium.find((v) => v.type === 'brute_force');
      expect(bruteForce.instanceCount).toBe(20000);
      const { logger } = require('../../shared-lib');
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/page cap/));
    });

    it('warns when the match set ends exactly at the page cap', async () => {
      // 20 full pages and nothing beyond: the result is complete, but
      // the walk cannot know that without a stats query that can race
      // ingestion — so reaching the cap always warns (conservative).
      const rows = Array.from({ length: 20000 }, (_, i) => bfRow(i));
      const { query } = pagedClient((q) => (q === BF_CLAUSE ? rows : []));

      const result = await securityScanService.processLogsInParallel({
        _getVlClient: jest.fn().mockResolvedValue({ query })
      });

      const bruteForce = result.vulnerabilities.medium.find((v) => v.type === 'brute_force');
      expect(bruteForce.instanceCount).toBe(20000);
      const { logger } = require('../../shared-lib');
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/page cap/));
    });

    it('caps the failed-login and suspicious detail lists while keeping counts exact', async () => {
      // 1,500 brute-force rows: instanceCount must reflect all of them,
      // but the suspicious-activity detail list stays at the 1,000-entry
      // cap (it is persisted whole and returned verbatim by the admin
      // route). The suspicious-term clause also contains the brute-force
      // literal, so routing by substring feeds both consumers.
      const rows = Array.from({ length: 1500 }, (_, i) => bfRow(i));
      const { query } = pagedClient((q) => (q.includes('_msg:~"brute force"') ? rows : []));

      const result = await securityScanService.processLogsInParallel({
        _getVlClient: jest.fn().mockResolvedValue({ query })
      });

      const bruteForce = result.vulnerabilities.medium.find((v) => v.type === 'brute_force');
      expect(bruteForce.instanceCount).toBe(1500);
      expect(result.suspiciousActivities).toHaveLength(1000);
    });

    it('paginates the suspicious-term scan the same way', async () => {
      // Unique per-row timestamps — removeDuplicateLogEntries keys
      // suspicious entries on timestamp, so identical rows would
      // collapse to one.
      const xssRow = (i) => ({
        timestamp: new Date(Date.UTC(2026, 4, 26, 9, 59, 0, 0) + i).toISOString(),
        message: 'XSS attempt detected'
      });
      const rows = Array.from({ length: 1002 }, (_, i) => xssRow(i));
      // The attack_attempt pattern's clause (vulnerability loop) and the
      // suspicious-term clause both contain the XSS literal; both must
      // see the full paged set (1002 rows).
      const { query } = pagedClient((q) => (q.includes('_msg:~"XSS"') ? rows : []));

      const result = await securityScanService.processLogsInParallel({
        _getVlClient: jest.fn().mockResolvedValue({ query })
      });

      // The detail list is capped at 1,000 entries even though the
      // pattern matched all 1,002 rows (occurrences below).
      expect(result.suspiciousActivities).toHaveLength(1000);
      const attack = result.patternMatches.find((m) => m.type === 'attack_attempt');
      expect(attack.occurrences).toBe(1002);
    });
  });

  describe('bare-phrase patterns are reported as pattern matches, not severities', () => {
    // Real line, verbatim from `docker logs prd-grafana-1`:
    //   logger=settings t=2026-09-25T08:13:01.983348506Z level=info
    //   msg="Config overridden from Environment variable"
    //   var="GF_SECURITY_CSRF_TRUSTED_ORIGINS=https://localhost:8443"
    // Grafana logs in logfmt, so the Winston-JSON envelope unwrap does
    // not apply and the config-variable name reaches the regex verbatim.
    const GRAFANA_CSRF_LINE =
      'logger=settings t=2026-09-25T08:13:01.983348506Z level=info ' +
      'msg="Config overridden from Environment variable" ' +
      'var="GF_SECURITY_CSRF_TRUSTED_ORIGINS=https://localhost:8443"';

    const scanWith = async (message) => {
      const { query } = pagedClient(() => [
        { _time: '2026-09-25T08:13:01.983348506Z', _msg: message, service: 'grafana' }
      ]);
      return securityScanService.processLogsInParallel({
        _getVlClient: jest.fn().mockResolvedValue({ query })
      });
    };

    it('keeps a Grafana config line out of the critical bucket', async () => {
      const result = await scanWith(GRAFANA_CSRF_LINE);
      expect(result.vulnerabilities.critical).toEqual([]);
      expect(result.vulnerabilities.medium).toEqual([]);
      expect(result.vulnerabilities.low).toEqual([]);
    });

    it('reports it as a pattern match carrying the term and the real line', async () => {
      const result = await scanWith(GRAFANA_CSRF_LINE);
      expect(result.patternMatches).toHaveLength(1);
      const match = result.patternMatches[0];
      expect(match.type).toBe('attack_attempt');
      expect(match.pattern).toBe('CSRF');
      expect(match.occurrences).toBe(1);
      expect(match.sample).toBe(GRAFANA_CSRF_LINE);
      expect(match.service).toBe('grafana');
    });

    it('names the term that matched, not the longest alternative', async () => {
      const result = await scanWith('Possible XSS attempt in query parameter');
      expect(result.patternMatches[0].pattern).toBe('XSS');
    });

    it('names SQL injection when SQL injection is what matched', async () => {
      const result = await scanWith('SQL injection attempt blocked');
      expect(result.patternMatches[0].pattern).toBe('SQL injection');
    });

    it('keeps an expired-session "invalid token" out of the critical bucket', async () => {
      // Same bare-phrase class as CSRF: an ordinary auth error, not an
      // attack. It was severity `critical`.
      const result = await scanWith('Request failed: invalid token');
      expect(result.vulnerabilities.critical).toEqual([]);
      const match = result.patternMatches.find((m) => m.type === 'token_issue');
      expect(match).toBeDefined();
      expect(match.pattern).toBe('invalid token');
    });

    it('keeps "not authorized" out of the medium bucket', async () => {
      const result = await scanWith('user not authorized for this resource');
      expect(result.vulnerabilities.medium).toEqual([]);
      expect(result.patternMatches.some((m) => m.type === 'unauthorized_access')).toBe(true);
    });

    it('still gives a real attack signature a severity', async () => {
      // Command injection is not a bare phrase: the regex pins attack
      // syntax, so a hit keeps its critical bucket.
      const result = await scanWith("execSync('sleep 5')");
      const crit = result.vulnerabilities.critical.find((v) => v.type === 'command_injection');
      expect(crit).toBeDefined();
      expect(crit.severity).toBe('critical');
    });

    it('still gives a blocked sensitive-file access its severity', async () => {
      const result = await scanWith('Blocked access to sensitive path: /api/.env');
      const med = result.vulnerabilities.medium.find((v) => v.type === 'sensitive_file_access');
      expect(med).toBeDefined();
    });

    it('labels the suspicious-activity entry with the term that matched, not the longest alternative', async () => {
      // The suspicious regex is one alternation over several attack
      // families; every entry used to report the longest of them, so a
      // brute-force line was filed as "command injection". The reported
      // term keeps the casing of the log line it came from. (The retired
      // `ip blocked` alternative left the alternation with #582.)
      const result = await scanWith('brute force suspected on login');
      const entry = result.suspiciousActivities.find((a) => a.pattern === 'brute force');
      expect(entry).toBeDefined();
    });

    it('no longer carries the retired ip_blocked vulnerability pattern (#582)', async () => {
      // The pattern row, its recommendation handler and the middleware's
      // "IP Blocked" log source are all gone — the scan must neither match
      // the old line nor report it as a vulnerability type.
      const result = await scanWith('IP Blocked due to suspicious activity');
      expect(result.vulnerabilities.medium.find((v) => v.type === 'ip_blocked')).toBeUndefined();
      expect(result.suspiciousActivities.some((a) => a.pattern === 'IP blocked')).toBe(false);
    });
  });

  describe('checkFailedLogins', () => {
    it('should return cached failed logins when available', async () => {
      const cachedData = {
        failedLoginDetails: [{ timestamp: '2026-05-26', message: 'Failed login' }],
        vulnerabilityDetails: { critical: [], medium: [], low: [] }
      };
      mockFs.stat.mockResolvedValueOnce({ mtime: new Date() });
      mockFs.readFile.mockResolvedValueOnce(JSON.stringify(cachedData));

      const result = await securityScanService.checkFailedLogins({});
      expect(result).toHaveLength(1);
    });
  });

  describe('checkSuspiciousActivities', () => {
    it('should return cached suspicious activities when available', async () => {
      const cachedData = {
        suspiciousDetails: [{ timestamp: '2026-05-26', message: 'Suspicious activity' }],
        vulnerabilityDetails: { critical: [], medium: [], low: [] }
      };
      mockFs.stat.mockResolvedValueOnce({ mtime: new Date() });
      mockFs.readFile.mockResolvedValueOnce(JSON.stringify(cachedData));

      const result = await securityScanService.checkSuspiciousActivities({});
      expect(result).toHaveLength(1);
    });
  });
});
