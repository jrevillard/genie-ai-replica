'use strict';

// The pii domain seam tests (MR 4pi of the hexagonal carry-over, #2711).
// Only factory-introduced contracts live here: the full store-port
// assertion, the injected crypto/env/registry boundaries, the pure
// suppression + span-locating rules the remediation flow leans on, and
// the adapter's awaited-cursor/firstExample shapes. The behavioural
// suite (pii-service.test.js) drives the real hexagon at the legacy
// path and stays untouched.

const { createPiiService } = require('../../src/domain/pii/service');
const domain = require('../../src/domain/pii/service');
const { createPiiStore } = require('../../src/adapters/arangodb/pii-store');

const nodeCrypto = require('node:crypto');

const PORT_OPS = [
  'findConceptRow',
  'upsertConceptRow',
  'updateConceptRow',
  'getRepoDoc',
  'updateRepoDoc',
  'listFlaggedConcepts',
  'countFlaggedConcepts',
  'countConceptsByState',
  'getFileDoc',
  'listRepoFileIds',
  'listFilesByStamp',
  'listConceptIds',
  'ensureScanRuns',
  'saveScanRun',
  'getScanRun',
  'replaceScanRun',
  'updateScanRunProgress',
  'sweepRunningScans',
  'saveScanClaim',
  'getScanClaim',
  'stealScanClaim',
  'releaseScanClaim',
  'sweepScanClaims',
  'startScanHeartbeat'
];

function fakeLogger() {
  return { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
}
const withSpan = async (name, fn) => fn({ setAttribute: jest.fn() });

function makeDeps(over) {
  return Object.assign(
    {
      store: Object.assign({}, ...PORT_OPS.map((op) => ({ [op]: jest.fn(async () => []) }))),
      createHash: (...a) => nodeCrypto.createHash(...a),
      randomUUID: () => nodeCrypto.randomUUID(),
      recordOp: jest.fn(),
      piiClient: { scan: jest.fn(async () => ({ state: 'ok', results: [] })) },
      ackCurrency: { countRepoPiiHits: jest.fn(async () => 0) },
      auditService: { writeAudit: jest.fn(async () => null) },
      conceptMeta: () => ({ patchConceptFields: jest.fn(), getConceptMeta: jest.fn() }),
      bulkPiiJobs: { create: jest.fn((state) => ({ job_id: 'bp_test', ...state })), get: jest.fn() },
      authedAxiosGet: jest.fn(async () => ({ data: { data: { base64: Buffer.from('x').toString('base64') } } })),
      docRepoUrl: () => 'http://docrepo.test',
      withSpan,
      logger: fakeLogger(),
      env: process.env,
      runLease: require('../../src/host/http/lib/run-lease')
    },
    over
  );
}

describe('the factory asserts the full store port', () => {
  test('a missing op refuses the build', () => {
    const deps = makeDeps();
    delete deps.store.countConceptsByState;
    expect(() => createPiiService(deps)).toThrow(/countConceptsByState/);
  });
  test('the real build carries the store aliases + the module pures', () => {
    const svc = createPiiService(makeDeps());
    for (const name of [
      'upsertPiiState',
      'scanConcept',
      'inspectConcept',
      'beginRepoConceptScan',
      'getRepoConceptScan',
      'assertPiiClean',
      'findingsSignature',
      'conceptRetryPauseMs'
    ]) {
      expect(typeof svc[name]).toBe('function');
    }
    for (const name of [
      'flattenFrontmatter',
      'countByType',
      'subtractAccepted',
      'locateSpan',
      'spliceFrontmatter',
      'getDocumentReference',
      'piiError'
    ]) {
      expect(typeof domain[name]).toBe('function');
    }
  });
});

describe('the injected boundaries', () => {
  test('findingsSignature rides the injected createHash (sha1 of fm + body)', () => {
    const svc = createPiiService(makeDeps());
    const k1 = svc.findingsSignature('a\nb', 'body');
    expect(k1).toBe(
      nodeCrypto
        .createHash('sha1')
        .update('a\nb' + ' ' + 'body')
        .digest('hex')
    );
    expect(svc.findingsSignature('a\nb', 'body')).toBe(k1);
    expect(svc.findingsSignature('a\nb', 'other')).not.toBe(k1);
  });
  test('the retry pause reads the env AT CALL time', () => {
    const env = {};
    const svc = createPiiService(makeDeps({ env }));
    expect(svc.conceptRetryPauseMs()).toBe(8000); // default
    env.PII_CONCEPT_RETRY_PAUSE_MS = '50';
    expect(svc.conceptRetryPauseMs()).toBe(50); // per-test mutation visible
    delete env.PII_CONCEPT_RETRY_PAUSE_MS;
  });
  test('the tally-guard tunables default 0.5 / 20 and follow the env', () => {
    const env = {};
    const svc = createPiiService(makeDeps({ env }));
    expect(svc.hitRatioClamp()).toBe(0.5);
    expect(svc.clampMinScanned()).toBe(20);
    env.PII_SCAN_HIT_RATIO_CLAMP = '0.3';
    env.PII_SCAN_CLAMP_MIN_SCANNED = '5';
    expect(svc.hitRatioClamp()).toBe(0.3);
    expect(svc.clampMinScanned()).toBe(5);
    env.PII_SCAN_HIT_RATIO_CLAMP = 'junk';
    expect(svc.hitRatioClamp()).toBe(0.5); // junk degrades to default
    delete env.PII_SCAN_HIT_RATIO_CLAMP;
    delete env.PII_SCAN_CLAMP_MIN_SCANNED;
  });
});

describe('subtractAccepted (the suppression rules)', () => {
  const svc = createPiiService(makeDeps());
  const occ = [
    { where: 'body', type: 'PHONE', excerpt: { hit: '555-1234' } },
    { where: 'body', type: 'EMAIL', excerpt: { hit: 'a@b.c' } }
  ];
  test('no accepts → occurrences pass through', () => {
    expect(svc.subtractAccepted(occ, [], 'sig')).toEqual(occ);
    expect(svc.subtractAccepted(occ, null, 'sig')).toEqual(occ);
  });
  test('a per-item accept suppresses exactly its (where, type, text) triple', () => {
    const accepted = [{ action: 'accept', where: 'body', type: 'PHONE', before: '555-1234' }];
    const out = svc.subtractAccepted(occ, accepted, 'sig');
    expect(out).toHaveLength(1);
    expect(out[0].type).toBe('EMAIL');
  });
  test('ACCEPT_ALL_FINDINGS with a MATCHING pin suppresses everything', () => {
    const accepted = [{ action: 'accept_all_findings', accepted_sig: 'sig' }];
    expect(svc.subtractAccepted(occ, accepted, 'sig')).toEqual([]);
  });
  test('a LEGACY whole-concept entry (no pin) suppresses nothing — re-accept required', () => {
    const accepted = [{ action: 'accept_all_findings' }];
    expect(svc.subtractAccepted(occ, accepted, 'sig')).toEqual(occ);
  });
  test('an EDITED whole-concept entry (stale pin) suppresses nothing', () => {
    const accepted = [{ action: 'accept_all_findings', accepted_sig: 'old-sig' }];
    expect(svc.subtractAccepted(occ, accepted, 'sig')).toEqual(occ);
  });
  test('accept_repo is inert: the isSuppressingAccept FILTER excludes it, subtractAccepted never sees it', () => {
    expect(svc.isSuppressingAccept({ action: 'accept_repo' })).toBe(false);
    // the call sites pre-filter with isSuppressingAccept — mimicking that:
    const accepted = [{ action: 'accept_repo', where: 'body', type: 'PHONE', before: '555-1234' }].filter(
      svc.isSuppressingAccept
    );
    expect(svc.subtractAccepted(occ, accepted, 'sig')).toEqual(occ); // nothing suppressed
  });
});

describe('operativeVoidedWildcard (#2516)', () => {
  const svc = createPiiService(makeDeps());
  test('null when every whole-concept accept is operative (pinned + matching)', () => {
    const accepted = [{ action: 'accept_all_findings', accepted_sig: 'sig' }];
    expect(svc.operativeVoidedWildcard(accepted, 'sig')).toBeNull();
  });
  test('the LAST non-operative entry wins (the steward latest intent)', () => {
    const accepted = [
      { action: 'accept_all_findings' }, // legacy void
      { action: 'accept_all_findings', accepted_sig: 'stale' } // edited void
    ];
    const v = svc.operativeVoidedWildcard(accepted, 'sig');
    expect(v.accepted_sig).toBe('stale');
  });
});

describe('locateSpan (the no-scan span validator)', () => {
  const svc = createPiiService(makeDeps());
  const fm = { title: 'Report 2026', tags: ['x'] };
  const body = 'call 555-1234 now';
  test('exact offsets win', () => {
    const s = svc.locateSpan(fm, body, { where: 'body', start: 5, end: 13, hit: '555-1234', type: 'PHONE' });
    expect(s).toEqual({ where: 'body', type: 'PHONE', start: 5, end: 13 });
  });
  test('a unique text match absorbs pre-selection edits', () => {
    const s = svc.locateSpan(fm, body, { hit: '555-1234' });
    expect(s.start).toBe(5);
    expect(s.end).toBe(13);
  });
  test('ambiguous text → null (caller 409)', () => {
    expect(svc.locateSpan(fm, 'aa aa', { hit: 'aa' })).toBeNull();
  });
  test('missing text → null', () => {
    expect(svc.locateSpan(fm, body, { hit: 'gone' })).toBeNull();
  });
  test('frontmatter selections search the FLATTENED fm', () => {
    const s = svc.locateSpan(fm, body, { where: 'frontmatter', hit: 'Report 2026', type: 'DATE' });
    expect(s.where).toBe('frontmatter');
    expect(s.start).toBe(0);
  });
  test('an empty hit → null', () => {
    expect(svc.locateSpan(fm, body, { hit: '' })).toBeNull();
  });
});

describe('frontmatter splices preserve document structure', () => {
  const svc = createPiiService(makeDeps());
  test('the edit lands in the OWNING value, not the flattened string', () => {
    const fm = { meta: { phone: 'call 555-1234 now' }, title: 'T' };
    // the flattened text is 'call 555-1234 now' + '\n' + 'T'
    const occ = { start: 5, end: 13 }; // '555-1234'
    const next = svc.spliceFrontmatter(fm, occ, 'REDACTED', '555-1234');
    expect(next.meta.phone).toBe('call REDACTED now');
    expect(next.title).toBe('T');
    expect(fm.meta.phone).toBe('call 555-1234 now'); // the root is untouched
  });
  test('array entries splice by index path', () => {
    const fm = { contacts: ['555-1234', 'x'] };
    const next = svc.spliceFrontmatter(fm, { start: 0, end: 8 }, 'REDACTED', '555-1234');
    expect(next.contacts[0]).toBe('REDACTED');
    expect(next.contacts[1]).toBe('x');
  });
  test('a shape-changed segment → null (caller 409)', () => {
    const fm = { phone: '555-9999' };
    expect(svc.spliceFrontmatter(fm, { start: 0, end: 8 }, 'R', '555-1234')).toBeNull();
  });
});

describe('buildScanError + sanitize (the fail-reason record)', () => {
  const svc = createPiiService(makeDeps());
  test('an Error carries class from code/name and its message', () => {
    const e = new Error('connect ECONNREFUSED');
    e.code = 'ECONNREFUSED';
    const r = svc.buildScanError(e);
    expect(r).toMatchObject({ error_class: 'ECONNREFUSED', message: 'connect ECONNREFUSED' });
    expect(r.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
  test('a bare class token + no message → the default text', () => {
    expect(svc.buildScanError('HTTP_503')).toEqual(
      expect.objectContaining({ error_class: 'HTTP_503', message: 'PII scan failed (HTTP_503)' })
    );
  });
  test('sanitize collapses whitespace, caps at 200, nulls empty', () => {
    expect(svc.sanitizeScanErrorText('  a\n\n b  ')).toBe('a b');
    expect(svc.sanitizeScanErrorText('x'.repeat(500))).toHaveLength(200);
    expect(svc.sanitizeScanErrorText('   ')).toBeNull();
  });
});

describe('the pure support surface', () => {
  const svc = createPiiService(makeDeps());
  test('flattenFrontmatter walks nesting, skips nulls, caps depth', () => {
    expect(svc.flattenFrontmatter({ a: 'x', b: [1, { c: 'y' }], d: null })).toEqual(['x', '1', 'y']);
    const deep = { l1: { l2: { l3: { l4: { l5: { l6: { l7: 'too-deep' } } } } } } };
    expect(svc.flattenFrontmatter(deep)).toEqual([]);
  });
  test('getDocumentReference rides the existing doc-repo endpoints; null guards empty', () => {
    expect(svc.getDocumentReference('f1')).toEqual({
      file_id: 'f1',
      view_url: '/api/files/f1/view',
      download_url: '/api/files/f1/download'
    });
    expect(svc.getDocumentReference('')).toBeNull();
  });
  test('piiError shapes code+status on a real Error', () => {
    const e = svc.piiError('PII_OCCURRENCE_STALE', 'stale', 409);
    expect(e).toBeInstanceOf(Error);
    expect(e.code).toBe('PII_OCCURRENCE_STALE');
    expect(e.status).toBe(409);
  });
});

describe('the arangodb adapter', () => {
  function fakeDb() {
    const collections = {};
    const col = (name) =>
      (collections[name] ||= {
        firstExample: jest.fn(async (_q) => {
          throw Object.assign(new Error('no match'), { errorNum: 404 });
        }),
        update: jest.fn(async () => 1),
        save: jest.fn(async () => 1),
        document: jest.fn(async () => {
          throw Object.assign(new Error('no match'), { errorNum: 404 });
        }),
        replace: jest.fn(async () => 1),
        indexes: jest.fn(async () => [{ fields: ['repo_id'] }, { fields: ['created_at'] }])
      });
    return {
      collection: (n) => col(n),
      query: jest.fn(async () => ({ all: async () => [{ state: 'hit', n: 2 }] })),
      listCollections: async () => [{ name: 'okf_concepts_meta' }],
      createCollection: jest.fn(async () => 1)
    };
  }
  test('asserts the port and answers the awaited-cursor shape', async () => {
    const db = fakeDb();
    const store = createPiiStore({ getDb: async () => db, aql: (strings, ...vals) => ({ strings, vals }) });
    for (const op of PORT_OPS) expect(typeof store[op]).toBe('function');
    expect(await store.countConceptsByState('r1')).toEqual([{ state: 'hit', n: 2 }]);
    expect(await store.ensureScanRuns()).toBe(true);
  });
  test('ensureScanRuns tolerates the create race (1207) and rethrows anything else', async () => {
    const race = fakeDb();
    race.listCollections = async () => []; // the scan collection absent
    race.createCollection = jest.fn(async () => {
      throw { errorNum: 1207, message: 'duplicate name' };
    });
    const store = createPiiStore({ getDb: async () => race, aql: (s, ...v) => ({ s, v }) });
    await expect(store.ensureScanRuns()).resolves.toBe(true);

    const broken = fakeDb();
    broken.listCollections = async () => [];
    broken.createCollection = jest.fn(async () => {
      throw { errorNum: 1205, message: 'locked' };
    });
    const store2 = createPiiStore({ getDb: async () => broken, aql: (s, ...v) => ({ s, v }) });
    await expect(store2.ensureScanRuns()).rejects.toMatchObject({ errorNum: 1205 });
  });
  test('findConceptRow treats a not-found as null and guards falsy ids', async () => {
    const db = fakeDb();
    const store = createPiiStore({ getDb: async () => db, aql: (s, ...v) => ({ s, v }) });
    expect(await store.findConceptRow('r1', 'c1')).toBeNull();
    await expect(store.findConceptRow('r1', '')).rejects.toThrow(/requires repo_id and concept_id/);
    await expect(store.findConceptRow('', 'c1')).rejects.toThrow(/requires repo_id and concept_id/);
  });
  test('upsertConceptRow: update path → "updated"; create path → "created"', async () => {
    const db = fakeDb();
    const store = createPiiStore({ getDb: async () => db, aql: (s, ...v) => ({ s, v }) });
    db.collection('okf_concepts_meta').firstExample.mockResolvedValueOnce({ _key: 'm1' });
    expect(await store.upsertConceptRow('r1', 'c1', { pii_state: 'clean' })).toBe('updated');
    expect(await store.upsertConceptRow('r1', 'c2', { pii_state: 'clean' })).toBe('created');
    const saved = db.collection('okf_concepts_meta').save.mock.calls[0][0];
    expect(saved).toMatchObject({ repo_id: 'r1', concept_id: 'c2', pii_state: 'clean' });
  });
  test('upsertConceptRow: a 1210 race retries as an update', async () => {
    const db = fakeDb();
    const store = createPiiStore({ getDb: async () => db, aql: (s, ...v) => ({ s, v }) });
    const col = db.collection('okf_concepts_meta');
    col.firstExample
      .mockResolvedValueOnce(null) // first find: absent
      .mockResolvedValueOnce({ _key: 'm2' }); // the race re-find
    col.save.mockRejectedValueOnce(Object.assign(new Error('unique'), { errorNum: 1210 }));
    expect(await store.upsertConceptRow('r1', 'c3', { pii_state: 'clean' })).toBe('updated');
    expect(col.update).toHaveBeenCalledWith('m2', { pii_state: 'clean' });
  });
  test('getRepoDoc nulls a not-found repo', async () => {
    const db = fakeDb();
    const store = createPiiStore({ getDb: async () => db, aql: (s, ...v) => ({ s, v }) });
    expect(await store.getRepoDoc('gone')).toBeNull();
  });
});

describe('the detached scan-run lifecycle', () => {
  test('a second begin for the same repo refuses 409 with the live key', async () => {
    const store = Object.assign({}, ...PORT_OPS.map((op) => ({ [op]: jest.fn(async () => []) })));
    store.getScanRun = jest.fn(async (k) => ({ _key: k, repo_id: 'r1', status: 'running' }));
    const svc = createPiiService(makeDeps({ store }));
    const first = await svc.beginRepoConceptScan('r1');
    expect(first.scan_key).toMatch(/^p\d+-/);
    await expect(svc.beginRepoConceptScan('r1')).rejects.toMatchObject({
      code: 'PII_SCAN_IN_FLIGHT',
      status: 409,
      details: { scan_key: first.scan_key }
    });
  });
  test('a failed placeholder save releases the lock before rethrowing', async () => {
    const store = Object.assign({}, ...PORT_OPS.map((op) => ({ [op]: jest.fn(async () => []) })));
    store.saveScanRun = jest.fn(async () => {
      throw new Error('db down');
    });
    const svc = createPiiService(makeDeps({ store }));
    await expect(svc.beginRepoConceptScan('r1')).rejects.toThrow('db down');
    // the lock is gone: a fresh begin gets past the in-flight guard
    store.saveScanRun = jest.fn(async () => undefined);
    const ok = await svc.beginRepoConceptScan('r1');
    expect(ok.scan_key).toMatch(/^p\d+-/);
  });
  test('getRepoConceptScan reaps an orphaned running doc honestly', async () => {
    const store = Object.assign({}, ...PORT_OPS.map((op) => ({ [op]: jest.fn(async () => []) })));
    store.getScanRun = jest.fn(async (k) => ({ _key: k, repo_id: 'r1', status: 'running' }));
    const svc = createPiiService(makeDeps({ store }));
    const out = await svc.getRepoConceptScan('r1', 'p1');
    expect(out.status).toBe('failed');
    expect(out.error).toMatchObject({ code: 'PII_SCAN_INTERRUPTED' });
    expect(store.replaceScanRun).toHaveBeenCalled();
  });
});
