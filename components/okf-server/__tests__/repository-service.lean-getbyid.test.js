// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// #2340 — the LEAN getById mode: the head-suite/head-test pre-flights and
// the explain/run polls re-verify repos whose ONLY observed contract is the
// throw/exists+authz verdict, yet each call paid the full envelope (the
// indexing-pending count, the conformance metrics COLLECT over all concept
// rows, the pii document-references AQL). The lean mode skips the
// enrichment; the authority above it is untouched. This file is the mode's
// contract: what lean skips, what it keeps, and the inversion pin that
// keeps the poll family on it.
const path = require('path');
const fs = require('fs');

jest.mock('../shared-lib/db-connection-service', () => {
  const mockDb = require('./mocks/arango-mock').createMockDb();
  return { getConnection: jest.fn(() => Promise.resolve(mockDb)), __mockDb: mockDb };
});
// the enrichment seams — SPIES: the whole point is whether lean calls them
jest.mock('../src/domain/conformance/service', () => {
  const real = jest.requireActual('../src/domain/conformance/service');
  return {
    HARD_ERROR_CODES: real.HARD_ERROR_CODES,
    createConformanceService: () => ({
      getRepoMetrics: jest.fn(() => Promise.resolve({ total: 3, conformance_issues: [] }))
    })
  };
});
jest.mock('../src/domain/pii/service', () => {
  const real = jest.requireActual('../src/domain/pii/service');
  return {
    subtractAccepted: real.subtractAccepted,
    createPiiService: () => ({
      getRepoDocumentReferences: jest.fn(() => Promise.resolve([{ doc_id: 'd1' }]))
    })
  };
});

const dbService = require('../shared-lib/db-connection-service');
const db = dbService.__mockDb;
const repoService = require('../src/host/composition').repoService;
const conformanceService = require('../src/host/composition').conformanceService;
const piiService = require('../src/host/composition').piiService;

const ACTOR = { sub: 'steward-1', name: 'Steward', source_ip: '127.0.0.1' };

// create MINTS the id (a uuid) — the authz set must carry the REAL id,
// the anti-enumeration predicate is set membership on it
async function seedLeanRepo() {
  const created = await repoService.create({ name: 'Lean Fixture', domain: 'gov', source: { kind: 'manual' } }, ACTOR);
  return { created, authz: new Set([created.repo_id]) };
}

beforeEach(() => {
  db._stores.okf_repositories = {};
  db._stores.okf_repos = {};
  conformanceService.getRepoMetrics.mockClear();
  piiService.getRepoDocumentReferences.mockClear();
});

describe('#2340 — the lean getById mode', () => {
  test('FULL mode still enriches: metrics + document_references ride the response', async () => {
    const { created, authz } = await seedLeanRepo();
    const repo = await repoService.getById(created.repo_id, { authz });
    expect(conformanceService.getRepoMetrics).toHaveBeenCalledTimes(1);
    expect(piiService.getRepoDocumentReferences).toHaveBeenCalledTimes(1);
    expect(repo.metrics).toEqual({ total: 3, conformance_issues: [] });
    expect(repo.document_references).toEqual([{ doc_id: 'd1' }]);
  });

  test('LEAN mode skips the enrichment — the spies stay cold', async () => {
    const { created, authz } = await seedLeanRepo();
    const repo = await repoService.getById(created.repo_id, { authz, lean: true });
    expect(conformanceService.getRepoMetrics).not.toHaveBeenCalled();
    expect(piiService.getRepoDocumentReferences).not.toHaveBeenCalled();
    expect(repo.metrics).toBeUndefined();
    expect(repo.document_references).toBeUndefined();
    // the DOC-carried fields the name/head readers depend on are all there
    expect(repo.repo_id).toBe(created.repo_id);
    expect(repo.name).toBe('Lean Fixture');
    expect(repo.domain).toBe('gov');
    expect(repo.lifecycle_state).toBeDefined();
  });

  test('the authority is byte-equal in lean: same 404s, anti-enumeration intact', async () => {
    const { created, authz } = await seedLeanRepo();
    const expect404 = (p) => p.rejects.toMatchObject({ code: 'REPO_NOT_FOUND', status: 404 });
    await expect404(expect(repoService.getById('nope', { authz, lean: true })));
    await expect404(expect(repoService.getById(created.repo_id, { authz: new Set(['other']), lean: true })));
    await expect404(expect(repoService.getById(created.repo_id, { authz, domain: 'other-domain', lean: true })));
    // the happy path BEFORE the remove — the doc must exist to resolve
    await expect(repoService.getById(created.repo_id, { authz, domain: 'gov', lean: true })).resolves.toMatchObject({
      repo_id: created.repo_id
    });
    await repoService.remove(created.repo_id, ACTOR);
    await expect404(expect(repoService.getById(created.repo_id, { authz, lean: true })));
  });

  test('the poll family stays lean: no un-lean getById call remains in the two services', () => {
    // every getById call in head-suite-service / head-test-service is a
    // pre-flight or a doc-field read — the enrichment is the controllers'
    // product (the editor response). The pin reads ZERO un-lean sites so a
    // future site added without the mode re-pays the envelope and the pin
    // says so.
    // D5b: head-suite's wiring dissolved onto the composition barrel —
    // D5c: head-test's wiring followed, so the pin reads the domain factory.
    for (const f of ['src/host/composition.js', 'src/domain/head-test/service.js']) {
      const src = fs.readFileSync(path.join(__dirname, '../', f), 'utf8');
      const unLean = src.match(/getById\((?:[^()]|\([^)]*\))*\{(?![^}]*lean)[^}]*\}/g) || [];
      expect(unLean.filter((s) => !/lean/.test(s))).toEqual([]);
    }
  });
});
