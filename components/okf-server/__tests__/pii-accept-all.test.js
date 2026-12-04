// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// #2245 — the whole-concept accept (accept_all_findings) is CONTENT-PINNED.
//
// Live case 2026-12-01: an accept_all_findings ledger entry written at 03:12
// suppressed a personal-data finding ADDED THE NEXT DAY. The editor save's
// real scan found the new EMAIL_ADDRESS (score 1.0, offsets proven in the
// persisted pii_findings cache) — and the wildcard subtracted it to nothing,
// leaving pii_state='clean' while the authoritative gate stayed blind.
//
// The accept decision covered the content AS REVIEWED. Content that changes
// afterwards is unreviewed and must re-flag (GDPR Art 5(1)(f)). The
// per-occurrence accept is value-pinned (where,type,before) and untouched.

jest.mock('../shared-lib/db-connection-service', () => {
  const mockDb = require('./mocks/arango-mock').createMockDb();
  return { getConnection: jest.fn(() => Promise.resolve(mockDb)), __mockDb: mockDb };
});
jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }
}));
jest.mock('../shared-lib/tracing', () => ({
  withSpan: jest.fn(async (name, fn) => fn({ setAttribute: jest.fn() }))
}));
jest.mock('../shared-lib/metrics', () => ({
  getMeter: () => ({ createCounter: () => ({ add: jest.fn() }) })
}));
jest.mock('../services/audit-service', () => ({ writeAudit: jest.fn(async () => ({})) }));

const nodeCrypto = require('crypto');
const mockSidecarPost = jest.fn();
jest.mock('axios', () => ({
  default: { get: jest.fn() },
  get: jest.fn(),
  post: jest.fn(),
  create: jest.fn(() => ({ post: mockSidecarPost }))
}));

const mockDb = require('../shared-lib/db-connection-service').__mockDb;
const piiService = require('../services/pii-service');
const ACTOR = { sub: 'steward-1', name: 'Steward One' };

const OCC = [
  { where: 'body', type: 'PERSON', start: 0, end: 5, score: 0.85 },
  { where: 'body', type: 'EMAIL_ADDRESS', start: 10, end: 30, score: 1 }
];

// The signature the production code pins at acceptance (findingsSignature of
// the flattened frontmatter + body).
function sig(fmText, body) {
  return nodeCrypto
    .createHash('sha1')
    .update(fmText + ' ' + String(body || ''))
    .digest('hex');
}

beforeEach(() => {
  mockDb._reset();
  jest.clearAllMocks();
});

describe('subtractAccepted — the whole-concept accept is content-pinned (#2245)', () => {
  test('suppresses every finding while the content is UNCHANGED since the acceptance', () => {
    const accepted = [{ action: 'accept_all_findings', accepted_sig: 'SIG' }];
    expect(piiService.subtractAccepted(OCC, accepted, 'SIG')).toEqual([]);
  });

  test('a finding added AFTER the acceptance re-flags — any content change voids the wildcard', () => {
    // The live defect: the wildcard's accepted_sig names the reviewed content;
    // today's scan runs on DIFFERENT content (the email was added).
    const accepted = [{ action: 'accept_all_findings', accepted_sig: 'OLD' }];
    const out = piiService.subtractAccepted(OCC, accepted, 'NEW');
    expect(out).toHaveLength(2);
    expect(out.map((o) => o.type)).toContain('EMAIL_ADDRESS');
  });

  test('a LEGACY wildcard (written before accepted_sig existed) no longer suppresses', () => {
    // Same precedent as inert accept_repo: a record that cannot prove WHAT it
    // reviewed must not mask findings forever. Re-accept; the new entry pins.
    const accepted = [{ action: 'accept_all_findings', type: null, where: null, before: null }];
    const out = piiService.subtractAccepted(OCC, accepted, 'ANY');
    expect(out).toHaveLength(2);
  });

  test('the voided wildcard does not weaken per-item value pins — those still suppress', () => {
    const accepted = [
      { action: 'accept_all_findings', accepted_sig: 'OLD' }, // voided by the edit
      { action: 'accept', where: 'body', type: 'EMAIL_ADDRESS', before: 'a@b.co' } // value-pinned, survives
    ];
    const occ = [OCC[0], { ...OCC[1], excerpt: { before: '', hit: 'a@b.co', after: '' } }];
    const out = piiService.subtractAccepted(occ, accepted, 'NEW');
    expect(out).toHaveLength(1);
    expect(out[0].type).toBe('PERSON');
  });
});

describe('scanConcept — an edited concept under a stale-sig wildcard re-flags (#2245)', () => {
  const sidecarRegions = (bodyHits) => ({
    data: {
      results: [
        { id: 'frontmatter', text: '', hits: [], counts_by_type: {} },
        { id: 'body', text: 'reach me at john@x.org', hits: bodyHits, counts_by_type: {} }
      ]
    }
  });

  test('the wildcard written for the OLD content does not suppress the NEW finding', async () => {
    await mockDb.collection('okf_concepts_meta').save({
      _key: 'c1',
      repo_id: 'repoA',
      concept_id: 'c1',
      frontmatter: { title: 'T' },
      body: 'reach me at john@x.org',
      pii_state: 'clean',
      pii_hits_summary: {},
      pii_resolutions: [{ id: 'pr_old', action: 'accept_all_findings', accepted_sig: sig('T', 'the old body') }]
    });
    mockSidecarPost.mockResolvedValue(sidecarRegions([{ type: 'EMAIL_ADDRESS', start: 12, end: 23, score: 1 }]));
    const r = await piiService.scanConcept('repoA', 'c1', { title: 'T' }, 'reach me at john@x.org');
    expect(r.pii_state).toBe('hit');
    expect(r.pii_hits_summary).toEqual({ EMAIL_ADDRESS: 1 });
  });

  test('the wildcard written for THIS content still suppresses everything', async () => {
    const body = 'reach me at john@x.org';
    await mockDb.collection('okf_concepts_meta').save({
      _key: 'c2',
      repo_id: 'repoA',
      concept_id: 'c2',
      frontmatter: { title: 'T' },
      body,
      pii_state: 'clean',
      pii_hits_summary: {},
      pii_resolutions: [{ id: 'pr_now', action: 'accept_all_findings', accepted_sig: sig('T', body) }]
    });
    mockSidecarPost.mockResolvedValue(sidecarRegions([{ type: 'EMAIL_ADDRESS', start: 12, end: 23, score: 1 }]));
    const r = await piiService.scanConcept('repoA', 'c2', { title: 'T' }, body);
    expect(r.pii_state).toBe('clean');
  });
});

describe('repoBulkAction accept — pins accepted_sig at acceptance (#2245)', () => {
  test('the ledger entry carries the signature of the content it reviewed', async () => {
    await mockDb.collection('okf_repositories').save({ _key: 'repoA', name: 'Repo A' });
    await mockDb.collection('okf_concepts_meta').save({
      _key: 'c1',
      repo_id: 'repoA',
      concept_id: 'c1',
      frontmatter: { title: 'c1' },
      body: 'Contact data for c1',
      pii_state: 'hit',
      pii_hits_summary: { PERSON: 2 },
      pii_resolutions: []
    });
    mockDb.query.mockResolvedValueOnce({
      all: async () => Object.values(mockDb._stores.okf_concepts_meta).filter((d) => d.pii_state === 'hit')
    });
    await piiService.repoBulkAction('repoA', { action: 'accept' }, ACTOR);
    const entry = mockDb._stores.okf_concepts_meta.c1.pii_resolutions.slice(-1)[0];
    expect(entry.action).toBe('accept_all_findings');
    expect(entry.accepted_sig).toBe(sig('c1', 'Contact data for c1'));
  });
});
