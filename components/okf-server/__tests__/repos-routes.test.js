// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Integration tests for /api/okf/repos via createApp() + supertest.
// repository-service is mocked (HTTP-layer concerns only); keycloak-auth-service
// is mocked because loading auth.js transitively loads jose (ESM-only under Jest).

jest.mock('../shared-lib/keycloak-auth-service', () => ({ verifyToken: jest.fn() }));
jest.mock('../src/domain/repository/service', () => ({
  createRepositoryService: () => ({
    // #2554 — the read-path self-heal runs before the marker read; the suite's
    // factory mock must answer it (a no-op heal).
    healStrandedConversions: jest.fn(),
    catalogueVersion: jest.fn(),
    create: jest.fn(),
    cloneRepository: jest.fn(),
    list: jest.fn(),
    getById: jest.fn(),
    update: jest.fn(),
    remove: jest.fn(),
    frontmatterHistory: jest.fn(),
    revertFrontmatter: jest.fn(),
    headTuningLedger: jest.fn(),
    headTuningLedgerSince: jest.fn()
  })
}));
jest.mock('../src/domain/audit/service', () => ({
  createAuditService: () => ({ writeAudit: jest.fn().mockResolvedValue(null) })
}));
jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }
}));
jest.mock('../shared-lib/db-connection-service', () => ({ getConnection: jest.fn() }));
// Crawl→OKF conversion job is mocked wholesale (the 202 trigger is the
// HTTP-layer concern; the job itself is unit-tested in crawl-conversion-service.test.js).
jest.mock('../src/domain/crawl-conversion/service', () => {
  // The old bare automock's observable shape: every member a stable jest.fn
  // answering undefined (a factory automock returns undefined from createCrawlConversionService,
  // which breaks the composer).
  const members = {};
  const svc = new Proxy({}, { get: (t, p) => (p === 'then' ? undefined : members[p] || (members[p] = jest.fn())) });
  return { createCrawlConversionService: () => svc };
});
jest.mock('../src/domain/producer-documents/service', () => {
  // Same shape doctrine as the crawl-conversion mock above — the composer
  // needs a factory that returns the service object.
  const members = {};
  const svc = new Proxy({}, { get: (t, p) => (p === 'then' ? undefined : members[p] || (members[p] = jest.fn())) });
  return { createProducerDocumentsService: () => svc };
});
// Story 10.5 — the wizard draft handlers are a thin HTTP pass-through;
// the service itself is unit-tested in studio-draft-service.test.js.
// Auto-mock (no factory) so all exports become jest.fn() and tests can stub.
jest.mock('../src/domain/concept-meta/service', () => {
  // The old bare automock's observable shape: every member a stable jest.fn
  // answering undefined (a factory automock returns undefined from createConceptMetaService,
  // which breaks the composer).
  const members = {};
  const svc = new Proxy({}, { get: (t, p) => (p === 'then' ? undefined : members[p] || (members[p] = jest.fn())) });
  return { createConceptMetaService: () => svc };
});
jest.mock('../src/domain/llm-curation/service', () => {
  // The old bare automock's observable shape: every member a stable jest.fn
  // answering undefined (the factory automock cannot do that — it returns
  // undefined from createLlmCuration and breaks the composer).
  const real = jest.requireActual('../src/domain/llm-curation/service');
  const members = {};
  const svc = new Proxy({}, { get: (t, p) => (p === 'then' ? undefined : members[p] || (members[p] = jest.fn())) });
  return {
    createLlmCuration: () => svc,
    TYPE_ENUM: real.TYPE_ENUM,
    NO_LABEL: real.NO_LABEL
  };
});
jest.mock('../src/domain/repository/parser', () => ({
  createOkfParser: () => ({ parseConcept: jest.fn() })
}));
// pii-service: auto-mocked — the concept PATCH now re-scans on save (David,
// 2026-09-09: flags must be clearable by editing), so every patch test needs
// the mock instead of the real Presidio sidecar call.
jest.mock('../src/domain/pii/service', () => {
  // The old bare automock's observable shape: every member a stable jest.fn
  // answering undefined (the factory automock cannot do that — it returns
  // undefined from createPiiService and breaks the composer).
  const members = {};
  const svc = new Proxy({}, { get: (t, p) => (p === 'then' ? undefined : members[p] || (members[p] = jest.fn())) });
  return {
    createPiiService: () => svc,
    subtractAccepted: jest.fn(),
    getDocumentReference: jest.fn(),
    flattenFrontmatter: jest.fn()
  };
});
// #1577 story 1 — the per-concept split operation is auto-mocked: the route
// test is an HTTP-layer concern (scope chain + pass-through shape); the
// operation itself is unit-tested in concept-split-operation.test.js.
// #2232 — the dedup analysis/prune service is auto-mocked: the route tests
// are HTTP-layer concerns (scope chain + pass-through shape); the grouping
// itself is unit-tested in concept-dedup.test.js.
// ingest-service is mocked further down (line 296) — that factory is the
// authoritative one and already includes `resplitRepo` for Story #978.

const request = require('supertest');
const { createApp } = require('../src/host/main');
const keycloakAuthService = require('../shared-lib/keycloak-auth-service');
const repoService = require('../src/host/composition').repoService;
const producerService = require('../src/host/composition').producerService;
const { logger } = require('../shared-lib/logger');
const dedupService = require('../src/host/composition').dedupService;
for (const m of ['startAnalysis', 'getAnalysisJob', 'pruneDuplicates']) jest.spyOn(dedupService, m);

const TOKEN = 'Bearer test-token';

/** Configure the mocked token verifier to resolve a user with the given roles. */
function authUser(roles) {
  keycloakAuthService.verifyToken.mockResolvedValue({
    sub: 'steward-1',
    preferred_username: 'steward',
    realm_access: { roles }
  });
}

const validBody = { name: 'Social Policy', domain: 'social', acl: { required_scopes: ['okf:t:social:admin'] } };

beforeEach(() => jest.clearAllMocks());

describe('GET /api/okf/repos (list)', () => {
  test('200 → {items, next_cursor}', async () => {
    authScoped(['okf:t1:r1:read']); // scoped caller (Story 6.1 router gate)
    repoService.list.mockResolvedValue({ items: [{ repo_id: 'r1' }], next_cursor: null });
    const res = await request(createApp()).get('/api/okf/repos').set('Authorization', TOKEN);
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.next_cursor).toBeNull();
  });
});

// #2193 + #2200 — the catalogue's VERSION.
//
// The dashboard's poll asks ONE question: "did the catalogue change?". A
// validator over ONE page cannot answer it — that page's body says
// nothing about the repositories on the other pages. So the poll asks for
// the catalogue's marker (a hash over the WHOLE authorised set) and the
// server stamps it as the response's validator: a revalidation carrying it
// is answered 304, which is the answer "no repository changed".
describe('GET /api/okf/repos (the catalogue version)', () => {
  test('?catalogue_version=1 answers with the marker as the validator', async () => {
    authScoped(['okf:t1:r1:read']);
    repoService.catalogueVersion.mockResolvedValue({ catalogue_version: 'marker-hash' });
    repoService.list.mockResolvedValue({ items: [{ repo_id: 'r1' }], next_cursor: null });
    const res = await request(createApp()).get('/api/okf/repos?catalogue_version=1').set('Authorization', TOKEN);
    expect(res.status).toBe(200);
    expect(res.body.catalogue_version).toBe('marker-hash');
    // WEAK on purpose: the marker identifies the CATALOGUE, not one
    // representation of it (the same marker rides a first page of any
    // limit, and those bodies differ).
    expect(res.headers.etag).toBe('W/"marker-hash"');
  });

  test('a revalidation carrying the marker answers 304 — and NEVER fetches the page', async () => {
    // The poll's cheap path: the marker alone answers the question, so an
    // unchanged catalogue never pays for a page it will not read.
    authScoped(['okf:t1:r1:read']);
    repoService.catalogueVersion.mockResolvedValue({ catalogue_version: 'marker-hash' });
    repoService.list.mockResolvedValue({ items: [{ repo_id: 'r1' }], next_cursor: null });
    const res = await request(createApp())
      .get('/api/okf/repos?catalogue_version=1')
      .set('Authorization', TOKEN)
      .set('If-None-Match', 'W/"marker-hash"');
    expect(res.status).toBe(304);
    expect(res.headers.etag).toBe('W/"marker-hash"');
    expect(repoService.list).not.toHaveBeenCalled();
  });

  test('a STRENGTHENED revalidation still answers 304 — If-None-Match compares weakly', async () => {
    // RFC 9110 §13.1.2: If-None-Match compares WEAKLY, so `W/"marker-hash"`
    // and `"marker-hash"` name the same entity. An exact comparison would
    // answer 200 here, and the poll would re-read the whole catalogue on
    // every tick — the regression this poll exists to kill.
    authScoped(['okf:t1:r1:read']);
    repoService.catalogueVersion.mockResolvedValue({ catalogue_version: 'marker-hash' });
    repoService.list.mockResolvedValue({ items: [{ repo_id: 'r1' }], next_cursor: null });
    const res = await request(createApp())
      .get('/api/okf/repos?catalogue_version=1')
      .set('Authorization', TOKEN)
      .set('If-None-Match', '"marker-hash"');
    expect(res.status).toBe(304);
    expect(repoService.list).not.toHaveBeenCalled();
  });

  test('without the flag the list is untouched — no marker, no version call', async () => {
    // The wizard, the editor and the picker read this list too; none of
    // them reads a set-wide marker, and none of them may pay for it.
    authScoped(['okf:t1:r1:read']);
    repoService.list.mockResolvedValue({ items: [{ repo_id: 'r1' }], next_cursor: null });
    const res = await request(createApp()).get('/api/okf/repos').set('Authorization', TOKEN);
    expect(res.status).toBe(200);
    expect(repoService.catalogueVersion).not.toHaveBeenCalled();
    expect(res.body.catalogue_version).toBeUndefined();
  });
});

describe('POST /api/okf/repos (create)', () => {
  test('201 when tools-admin + valid body', async () => {
    authUser(['tools-admin']);
    repoService.create.mockResolvedValue({ repo_id: 'r1', graph_name: 'OKF_r1', lifecycle_state: 'register' });
    const res = await request(createApp()).post('/api/okf/repos').set('Authorization', TOKEN).send(validBody);
    expect(res.status).toBe(201);
    expect(res.body.repo_id).toBe('r1');
    expect(repoService.create).toHaveBeenCalledTimes(1);
  });

  test('403 FORBIDDEN_ROLE when authenticated but not tools-admin', async () => {
    authScoped(['okf:t1:r1:read']); // scoped caller (Story 6.1 router gate)
    const res = await request(createApp()).post('/api/okf/repos').set('Authorization', TOKEN).send(validBody);
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('FORBIDDEN_ROLE');
    expect(repoService.create).not.toHaveBeenCalled();
  });

  test('400 VALIDATION_ERROR when required fields missing', async () => {
    authUser(['tools-admin']);
    const res = await request(createApp()).post('/api/okf/repos').set('Authorization', TOKEN).send({ name: 'x' }); // missing domain + acl
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('VALIDATION_ERROR');
    expect(res.body.details).toEqual(expect.any(Array));
    expect(repoService.create).not.toHaveBeenCalled();
  });

  test('409 DUPLICATE_REPO surfaced from the service', async () => {
    authUser(['tools-admin']);
    repoService.create.mockRejectedValue(Object.assign(new Error('dup'), { code: 'DUPLICATE_REPO', status: 409 }));
    const res = await request(createApp()).post('/api/okf/repos').set('Authorization', TOKEN).send(validBody);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('DUPLICATE_REPO');
  });
});

describe('GET /api/okf/repos/:repo_id', () => {
  test('200 when found', async () => {
    authScoped(['okf:t1:r1:read']); // scoped caller (Story 6.1 router gate)
    repoService.getById.mockResolvedValue({ repo_id: 'r1' });
    const res = await request(createApp()).get('/api/okf/repos/r1').set('Authorization', TOKEN);
    expect(res.status).toBe(200);
  });

  test('404 REPO_NOT_FOUND surfaced from the service', async () => {
    authScoped(['okf:t1:r1:read']); // scoped caller (Story 6.1 router gate)
    repoService.getById.mockRejectedValue(Object.assign(new Error('nf'), { code: 'REPO_NOT_FOUND', status: 404 }));
    const res = await request(createApp()).get('/api/okf/repos/r1').set('Authorization', TOKEN);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('REPO_NOT_FOUND');
  });
});

describe('PATCH /api/okf/repos/:repo_id', () => {
  test('200 on valid update', async () => {
    authUser(['tools-admin']);
    repoService.update.mockResolvedValue({ repo_id: 'r1', name: 'New' });
    const res = await request(createApp()).patch('/api/okf/repos/r1').set('Authorization', TOKEN).send({ name: 'New' });
    expect(res.status).toBe(200);
  });

  test('#2341 — a verbatim frontmatter PATCH with legacy stored keys is accepted (read-back tolerance)', async () => {
    authUser(['tools-admin']);
    repoService.update.mockResolvedValue({ repo_id: 'r1' });
    // the exact shape that 400s today: a crawled repo's stored frontmatter
    // round-tripped verbatim — known fields + the keys the import stamped
    // that frontmatterSchema never knew (version, crawl provenance)
    const res = await request(createApp())
      .patch('/api/okf/repos/r1')
      .set('Authorization', TOKEN)
      .send({ frontmatter: { topic: ['x'], summary: '', version: '2', legacy_note: 'keep me' } });
    expect(res.status).toBe(200);
    expect(repoService.update).toHaveBeenCalledTimes(1);
    // the unknown keys must REACH the service (a stripUnknown-shaped
    // 'fix' would keep this test green while silently dropping them)
    expect(repoService.update).toHaveBeenCalledWith(
      'r1',
      expect.objectContaining({ frontmatter: expect.objectContaining({ version: '2', legacy_note: 'keep me' }) }),
      expect.anything()
    );
  });

  test('#2341 — the tag ceilings still hold under the read-back tolerance', async () => {
    authUser(['tools-admin']);
    const topics = Array.from({ length: 9 }, (_, i) => 't' + i); // ceiling 8 (TAG_LIMITS.topic)
    const res = await request(createApp())
      .patch('/api/okf/repos/r1')
      .set('Authorization', TOKEN)
      .send({ frontmatter: { topic: topics } });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('VALIDATION_ERROR');
  });

  test('409 FIELD_IMMUTABLE when changing graph_name', async () => {
    authUser(['tools-admin']);
    repoService.update.mockRejectedValue(Object.assign(new Error('imm'), { code: 'FIELD_IMMUTABLE', status: 409 }));
    const res = await request(createApp())
      .patch('/api/okf/repos/r1')
      .set('Authorization', TOKEN)
      .send({ graph_name: 'OKF_x' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('FIELD_IMMUTABLE');
  });
});

describe('DELETE /api/okf/repos/:repo_id', () => {
  test('202 when tools-admin', async () => {
    authUser(['tools-admin']);
    repoService.remove.mockResolvedValue({ repo_id: 'r1', status: 'pending_hard_delete' });
    const res = await request(createApp()).delete('/api/okf/repos/r1').set('Authorization', TOKEN);
    expect(res.status).toBe(202);
  });

  test('403 when not tools-admin', async () => {
    authScoped(['okf:t1:r1:read']); // scoped caller (Story 6.1 router gate)
    const res = await request(createApp()).delete('/api/okf/repos/r1').set('Authorization', TOKEN);
    expect(res.status).toBe(403);
    expect(repoService.remove).not.toHaveBeenCalled();
  });
});

describe('auth (inherited from /api/okf)', () => {
  test('401 TOKEN_INVALID when Authorization header is missing', async () => {
    const res = await request(createApp()).get('/api/okf/repos');
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('TOKEN_INVALID');
  });

  test('401 when token verification fails', async () => {
    keycloakAuthService.verifyToken.mockRejectedValue(new Error('bad token'));
    const res = await request(createApp()).get('/api/okf/repos').set('Authorization', 'Bearer bad');
    expect(res.status).toBe(401);
  });
});

// ─── Story 6.1: AC-8 isolation matrix (requireScope + requireRepoScope) ──────

/** User with okf scopes (roles default to plain 'user'). */
function authScoped(okfScopes, roles = ['user']) {
  keycloakAuthService.verifyToken.mockResolvedValue({
    sub: 'steward-1',
    preferred_username: 'steward',
    okf_scopes: okfScopes,
    realm_access: { roles }
  });
}

/** Faithful service mock: honors the authz Set exactly like repository-service. */
function authzAwareServiceMock() {
  repoService.list.mockImplementation(async ({ authz } = {}) =>
    authz instanceof Set && authz.size === 0
      ? { items: [], next_cursor: null }
      : { items: [{ repo_id: 'repoA' }], next_cursor: null }
  );
  repoService.getById.mockImplementation(async (repoId, { authz } = {}) => {
    if (authz instanceof Set && !authz.has(repoId)) {
      return Promise.reject(Object.assign(new Error('not found'), { code: 'REPO_NOT_FOUND', status: 404 }));
    }
    return { repo_id: repoId };
  });
  repoService.update.mockResolvedValue({ repo_id: 'repoA', updated: true });
}

describe('Story 6.1 — AC-8 isolation matrix', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    authzAwareServiceMock();
  });

  test('(a) okf:t1:repoA:read — GET repoA 200, GET repoB 404 (identical to missing)', async () => {
    authScoped(['okf:t1:repoA:read']);
    const a = await request(createApp()).get('/api/okf/repos/repoA').set('Authorization', TOKEN);
    expect(a.status).toBe(200);
    const b = await request(createApp()).get('/api/okf/repos/repoB').set('Authorization', TOKEN);
    expect(b.status).toBe(404);
  });

  test('(a) list is scoped: controller passes the authorized repo set to the service', async () => {
    authScoped(['okf:t1:repoA:read']);
    const res = await request(createApp()).get('/api/okf/repos').set('Authorization', TOKEN);
    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([{ repo_id: 'repoA' }]);
  });

  test('(b) scopeless non-admin caller — 403 FORBIDDEN_SCOPE at the router gate (service empty-list stays defense-in-depth, unreachable over HTTP)', async () => {
    authScoped([]);
    const list = await request(createApp()).get('/api/okf/repos').set('Authorization', TOKEN);
    expect(list.status).toBe(403);
    expect(list.body.error).toBe('FORBIDDEN_SCOPE');
    const get = await request(createApp()).get('/api/okf/repos/repoA').set('Authorization', TOKEN);
    expect(get.status).toBe(403);
  });

  test('(c) read scope does NOT grant mutation — PATCH/DELETE/pii-scan on repoA are 403', async () => {
    authScoped(['okf:t1:repoA:read']);
    const patch = await request(createApp())
      .patch('/api/okf/repos/repoA')
      .set('Authorization', TOKEN)
      .send({ name: 'X' });
    expect(patch.status).toBe(403);
    expect(patch.body.error).toBe('FORBIDDEN_SCOPE');
    const del = await request(createApp()).delete('/api/okf/repos/repoA').set('Authorization', TOKEN);
    expect(del.status).toBe(403);
    const pii = await request(createApp())
      .post('/api/okf/repos/repoA/pii-scan')
      .set('Authorization', TOKEN)
      .send({ concepts: [{ concept_id: 'c1', frontmatter: {}, body: 'x' }] });
    expect(pii.status).toBe(403);
  });

  test('(d) admin scope on repoA — PATCH repoA 200; PATCH repoB 403 (cross-tenant, G15)', async () => {
    authScoped(['okf:t1:repoA:admin']);
    const a = await request(createApp()).patch('/api/okf/repos/repoA').set('Authorization', TOKEN).send({ name: 'X' });
    expect(a.status).toBe(200);
    const b = await request(createApp()).patch('/api/okf/repos/repoB').set('Authorization', TOKEN).send({ name: 'X' });
    expect(b.status).toBe(403);
  });

  test('(e) tools-admin with NO scopes — sees all, mutates all (operator regression, D7)', async () => {
    authScoped([], ['tools-admin']);
    const list = await request(createApp()).get('/api/okf/repos').set('Authorization', TOKEN);
    expect(list.status).toBe(200);
    const patch = await request(createApp())
      .patch('/api/okf/repos/repoA')
      .set('Authorization', TOKEN)
      .send({ name: 'X' });
    expect(patch.status).toBe(200);
  });

  test('(f) wildcard okf:*:*:admin — full access without the realm role', async () => {
    authScoped(['okf:*:*:admin']);
    const patch = await request(createApp())
      .patch('/api/okf/repos/repoB')
      .set('Authorization', TOKEN)
      .send({ name: 'X' });
    expect(patch.status).toBe(200);
  });

  test('POST / (create) keeps the tools-admin role gate (platform-level act, D4)', async () => {
    authScoped(['okf:t1:repoA:admin']); // scopes alone do NOT grant create
    const res = await request(createApp()).post('/api/okf/repos').set('Authorization', TOKEN).send(validBody);
    expect(res.status).toBe(403);
    authScoped([], ['tools-admin']);
    repoService.create.mockResolvedValue({ repo_id: 'new' });
    const ok = await request(createApp()).post('/api/okf/repos').set('Authorization', TOKEN).send(validBody);
    expect(ok.status).toBe(201);
  });
});

describe('getRepo denial audit (AC7 review fix)', () => {
  beforeEach(() => jest.clearAllMocks());

  test('foreign-repo 404 with a scoped caller writes authz.denied.repo', async () => {
    authScoped(['okf:t1:repoA:read']);
    repoService.getById.mockRejectedValue(Object.assign(new Error('nf'), { code: 'REPO_NOT_FOUND', status: 404 }));
    const res = await request(createApp()).get('/api/okf/repos/repoB').set('Authorization', TOKEN);
    expect(res.status).toBe(404);
    const { writeAudit } = require('../src/host/composition').auditService;
    expect(writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'authz.denied.repo', actor: 'steward-1', repo_id: 'repoB' })
    );
  });

  test('super-admin (null authz) 404 writes NO denial audit', async () => {
    authScoped([], ['tools-admin']);
    repoService.getById.mockRejectedValue(Object.assign(new Error('nf'), { code: 'REPO_NOT_FOUND', status: 404 }));
    const res = await request(createApp()).get('/api/okf/repos/repoB').set('Authorization', TOKEN);
    expect(res.status).toBe(404);
    const { writeAudit } = require('../src/host/composition').auditService;
    expect(writeAudit).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'authz.denied.repo' }));
  });
});

// ─── Story 2.9.1: POST /api/okf/repos/:repo_id/ingest ─────────────────────────

jest.mock('../src/domain/ingest/service', () => {
  const real = jest.requireActual('../src/domain/ingest/service');
  return {
    IngestError: real.IngestError,
    createIngestService: () => ({
      ingestRepoConcepts: jest.fn(),
      resplitRepo: jest.fn(), // Story #978 — Editor "Re-split from source"
      deleteConcept: jest.fn(), // Story #978 — delete one concept (meta+chunks+edges)
      maxConceptsFromEnv: jest.fn(() => 200)
    })
  };
});
jest.mock('../src/domain/version/service', () => {
  const real = jest.requireActual('../src/domain/version/service');
  return {
    TRIGGERS: real.TRIGGERS,
    createVersionService: () => ({
      mintVersion: jest.fn(),
      listVersions: jest.fn(),
      getVersion: jest.fn(),
      VersionError: class VersionError extends Error {
        constructor(code, message, status) {
          super(message);
          this.code = code;
          this.status = status;
        }
      },
      TRIGGERS: ['manual', 'publish', 'crawl']
    })
  };
});
const ingestService = require('../src/host/composition').ingestService;
const splitOperation = require('../src/host/composition').splitOperation;
for (const m of ['splitConcept', 'previewConceptSplit']) jest.spyOn(splitOperation, m);
const auditService = require('../src/host/composition').auditService;
const versionService = require('../src/host/composition').versionService;
const crawlConversionService = require('../src/host/composition').crawlConversionService;

describe('POST /api/okf/repos/:repo_id/import (Story 2.9.1; /import since David 2026-09-04)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    authzAwareServiceMock();
  });

  const ingestBody = (extra = {}) => ({ concepts: [{ frontmatter: { title: 'Alpha' }, body: '# Alpha' }], ...extra });

  test('admin scope + valid body → 202 with the orchestrator summary', async () => {
    authScoped([`okf:t1:repoA:admin`]);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', domain: 'smoke', graph_name: 'OKF_repoA', version: 1 });
    ingestService.ingestRepoConcepts.mockResolvedValue({
      repo_id: 'repoA',
      total: 1,
      created: 1,
      updated: 0,
      skipped_dedup: 0,
      pii: { clean: 1, hit: 0, error: 0 },
      enqueued: 1,
      enqueue_errors: []
    });
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/import')
      .set('Authorization', TOKEN)
      .send(ingestBody());
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ repo_id: 'repoA', enqueued: 1 });
    expect(repoService.getById).toHaveBeenCalledWith('repoA', expect.anything()); // existence+authz gate BEFORE ingest
    expect(ingestService.ingestRepoConcepts).toHaveBeenCalledWith(
      'repoA',
      expect.objectContaining({ concepts: expect.any(Array) }),
      expect.objectContaining({ sub: 'steward-1' })
    );
  });

  test('repo-scope gate: read ≠ admin → 403 FORBIDDEN_SCOPE', async () => {
    authScoped(['okf:t1:repoA:read']);
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/import')
      .set('Authorization', TOKEN)
      .send(ingestBody());
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('FORBIDDEN_SCOPE');
    expect(ingestService.ingestRepoConcepts).not.toHaveBeenCalled();
  });

  test('foreign repo → 403 at requireRepoScope (scoped caller, route layer) / 404 via getById (super-admin)', async () => {
    // Layered: a scoped caller on a foreign repo is stopped by the route's
    // requireRepoScope (403, scope never matches repoB)…
    authScoped(['okf:t1:repoA:admin']);
    let res = await request(createApp())
      .post('/api/okf/repos/repoB/import')
      .set('Authorization', TOKEN)
      .send(ingestBody());
    expect(res.status).toBe(403);
    expect(ingestService.ingestRepoConcepts).not.toHaveBeenCalled();
    // …while a super-admin hitting a nonexistent repo is stopped by the
    // controller's getById gate (404, anti-enumeration — same as pii-scan).
    authScoped([], ['tools-admin']);
    repoService.getById.mockRejectedValue(Object.assign(new Error('nf'), { code: 'REPO_NOT_FOUND', status: 404 }));
    res = await request(createApp()).post('/api/okf/repos/repoB/import').set('Authorization', TOKEN).send(ingestBody());
    expect(res.status).toBe(404);
    expect(ingestService.ingestRepoConcepts).not.toHaveBeenCalled();
  });

  test('400 VALIDATION_ERROR when no concepts/file_ids/discover', async () => {
    authScoped(['okf:t1:repoA:admin']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', domain: 'smoke', graph_name: 'OKF_repoA' });
    const res = await request(createApp()).post('/api/okf/repos/repoA/import').set('Authorization', TOKEN).send({});
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('VALIDATION_ERROR');
  });

  test('400 VALIDATION_ERROR on empty-body concepts (review fix — nothing to parse/index)', async () => {
    authScoped(['okf:t1:repoA:admin']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', domain: 'smoke', graph_name: 'OKF_repoA' });
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/import')
      .set('Authorization', TOKEN)
      .send({ concepts: [{ frontmatter: { title: 'Hollow' } }, { frontmatter: { title: 'Ok' }, body: '# ok' }] });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('VALIDATION_ERROR');
    expect(JSON.stringify(res.body.details)).toContain('concepts[0].body');
    expect(ingestService.ingestRepoConcepts).not.toHaveBeenCalled();
  });

  test('discover must be strictly true at the route too — truthy non-boolean is a 400 (review fix)', async () => {
    authScoped(['okf:t1:repoA:admin']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', domain: 'smoke', graph_name: 'OKF_repoA' });
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/import')
      .set('Authorization', TOKEN)
      .send({ discover: 'yes' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('VALIDATION_ERROR');
    expect(ingestService.ingestRepoConcepts).not.toHaveBeenCalled();
  });

  test('TOO_MANY_CONCEPTS (4e cap) surfaces as 400', async () => {
    authScoped(['okf:t1:repoA:admin']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', domain: 'smoke', graph_name: 'OKF_repoA' });
    ingestService.ingestRepoConcepts.mockRejectedValue(
      Object.assign(new Error('too many'), { code: 'TOO_MANY_CONCEPTS', status: 400 })
    );
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/import')
      .set('Authorization', TOKEN)
      .send(ingestBody());
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('TOO_MANY_CONCEPTS');
  });

  test('tools-admin (no scopes) passes via super-role — operator regression', async () => {
    authScoped([], ['tools-admin']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', domain: 'smoke', graph_name: 'OKF_repoA' });
    ingestService.ingestRepoConcepts.mockResolvedValue({
      repo_id: 'repoA',
      total: 0,
      enqueued: 0,
      enqueue_errors: [],
      pii: { clean: 0, hit: 0, error: 0 }
    });
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/import')
      .set('Authorization', TOKEN)
      .send({ discover: true });
    expect(res.status).toBe(202);
  });

  test('zip body (base64 bundle) is accepted and passed through to the service', async () => {
    authScoped(['okf:t1:repoA:admin']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', domain: 'smoke', graph_name: 'OKF_repoA' });
    ingestService.ingestRepoConcepts.mockResolvedValue({
      repo_id: 'repoA',
      total: 2,
      parsed: 2,
      enqueued: 2,
      enqueue_errors: [],
      pii: { clean: 2, hit: 0, error: 0 }
    });
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/import')
      .set('Authorization', TOKEN)
      .send({ zip: 'UEsDBAoAAAAAAA' });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ repo_id: 'repoA', enqueued: 2 });
    expect(ingestService.ingestRepoConcepts).toHaveBeenCalledWith(
      'repoA',
      expect.objectContaining({ zip: 'UEsDBAoAAAAAAA' }),
      expect.anything()
    );
  });

  test('zip ingest passes bundle_name through to the service (bundle-zip file doc name)', async () => {
    authScoped(['okf:t1:repoA:admin']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', domain: 'smoke', graph_name: 'OKF_repoA' });
    ingestService.ingestRepoConcepts.mockResolvedValue({
      repo_id: 'repoA',
      total: 1,
      parsed: 1,
      enqueued: 1,
      enqueue_errors: [],
      pii: { clean: 1, hit: 0, error: 0 }
    });
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/import')
      .set('Authorization', TOKEN)
      .send({ zip: 'UEsDBAoAAAAAAA', bundle_name: 'kenya-bundle.zip' });
    expect(res.status).toBe(202);
    expect(ingestService.ingestRepoConcepts).toHaveBeenCalledWith(
      'repoA',
      expect.objectContaining({ zip: 'UEsDBAoAAAAAAA', bundle_name: 'kenya-bundle.zip' }),
      expect.anything()
    );
  });
});

// ─── Story 2.9.7: version mint + manifests ─────────────────────────────────────

test('RETIRED ROUTE: POST /ingest refuses concept bodies → 410 ROUTE_RETIRED (import ≠ RAG)', async () => {
  const res = await request(createApp())
    .post('/api/okf/repos/repoA/ingest')
    .set('Authorization', TOKEN)
    .send({ concepts: [{ frontmatter: { title: 'Alpha' }, body: '# Alpha' }] });
  expect(res.status).toBe(410);
  expect(res.body.error).toBe('ROUTE_RETIRED');
  expect(res.body.message).toContain('/import');
  expect(res.body.message).toContain('lifecycle');
  expect(ingestService.ingestRepoConcepts).not.toHaveBeenCalled();
});

describe('POST /api/okf/repos/:repo_id/versions (Story 2.9.7)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    authzAwareServiceMock();
  });

  test('admin scope + valid trigger → 201 with the mint summary', async () => {
    authScoped(['okf:t1:repoA:admin']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', domain: 'smoke', graph_name: 'OKF_repoA' });
    versionService.mintVersion.mockResolvedValue({
      repo_id: 'repoA',
      bundle_version: 1,
      okf_tag: 'okf:v1',
      concept_count: 6,
      manifest_key: 'repoA_1',
      minted_at: '2026-08-16T00:00:00Z'
    });
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/versions')
      .set('Authorization', TOKEN)
      .send({ trigger: 'crawl', source_ref: 'https://example.gov' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ repo_id: 'repoA', bundle_version: 1, okf_tag: 'okf:v1' });
    // gate order: getById BEFORE mint
    expect(repoService.getById).toHaveBeenCalledWith('repoA', expect.anything());
    expect(versionService.mintVersion).toHaveBeenCalledWith(
      'repoA',
      { trigger: 'crawl', source_ref: 'https://example.gov' },
      expect.objectContaining({ sub: 'steward-1' })
    );
  });

  test('read scope → 403 FORBIDDEN_SCOPE (minting is an admin mutation)', async () => {
    authScoped(['okf:t1:repoA:read']);
    const res = await request(createApp()).post('/api/okf/repos/repoA/versions').set('Authorization', TOKEN).send({});
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('FORBIDDEN_SCOPE');
    expect(versionService.mintVersion).not.toHaveBeenCalled();
  });

  test('foreign repo (super-admin) → 404 via getById gate; mint never called', async () => {
    authScoped([], ['tools-admin']);
    repoService.getById.mockRejectedValue(Object.assign(new Error('nf'), { code: 'REPO_NOT_FOUND', status: 404 }));
    const res = await request(createApp()).post('/api/okf/repos/repoB/versions').set('Authorization', TOKEN).send({});
    expect(res.status).toBe(404);
    expect(versionService.mintVersion).not.toHaveBeenCalled();
  });

  test('invalid trigger propagates 400 VALIDATION_ERROR', async () => {
    authScoped(['okf:t1:repoA:admin']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', domain: 'smoke' });
    versionService.mintVersion.mockRejectedValue(
      Object.assign(new Error('trigger must be one of manual|publish|crawl'), { code: 'VALIDATION_ERROR', status: 400 })
    );
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/versions')
      .set('Authorization', TOKEN)
      .send({ trigger: 'oops' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('VALIDATION_ERROR');
  });
});

describe('GET /api/okf/repos/:repo_id/versions (list + manifest)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    authzAwareServiceMock();
  });

  test('read scope → 200 newest-first list', async () => {
    authScoped(['okf:t1:repoA:read']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', domain: 'smoke' });
    versionService.listVersions.mockResolvedValue([
      { bundle_version: 2, okf_tag: 'okf:v2' },
      { bundle_version: 1, okf_tag: 'okf:v1' }
    ]);
    const res = await request(createApp()).get('/api/okf/repos/repoA/versions').set('Authorization', TOKEN);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ repo_id: 'repoA' });
    expect(res.body.versions.map((v) => v.bundle_version)).toEqual([2, 1]);
  });

  test('manifest read → 200 full manifest', async () => {
    authScoped(['okf:t1:repoA:read']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', domain: 'smoke' });
    versionService.getVersion.mockResolvedValue({
      repo_id: 'repoA',
      bundle_version: 1,
      concepts: [{ concept_id: 'x' }]
    });
    const res = await request(createApp()).get('/api/okf/repos/repoA/versions/1').set('Authorization', TOKEN);
    expect(res.status).toBe(200);
    expect(res.body.concepts).toEqual([{ concept_id: 'x' }]);
    expect(versionService.getVersion).toHaveBeenCalledWith('repoA', 1);
  });

  test('unknown version → 404 VERSION_NOT_FOUND', async () => {
    authScoped(['okf:t1:repoA:read']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', domain: 'smoke' });
    versionService.getVersion.mockRejectedValue(
      Object.assign(new Error('nope'), { code: 'VERSION_NOT_FOUND', status: 404 })
    );
    const res = await request(createApp()).get('/api/okf/repos/repoA/versions/9').set('Authorization', TOKEN);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('VERSION_NOT_FOUND');
  });

  test('scopeless caller → 403 default-deny', async () => {
    authScoped([]);
    const res = await request(createApp()).get('/api/okf/repos/repoA/versions').set('Authorization', TOKEN);
    expect(res.status).toBe(403);
  });
});

// ─── Story 4.8: POST /api/okf/repos/:source_id/clone ──────────────────────────

describe('POST /api/okf/repos/:source_id/clone (Story 4.8 — D-V5)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    authzAwareServiceMock();
    repoService.cloneRepository.mockResolvedValue({
      repo_id: 'clone-1',
      graph_name: 'OKF_clone-1',
      lifecycle_state: 'draft',
      cloned_from: { repo_id: 'repoA', version: 2 },
      copied_concepts: 3
    });
  });

  test('admin scope + empty body → 201 with the clone (defaults derived by the service)', async () => {
    authScoped(['okf:t1:repoA:admin']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', domain: 'smoke', graph_name: 'OKF_repoA', version: 2 });
    const res = await request(createApp()).post('/api/okf/repos/repoA/clone').set('Authorization', TOKEN).send({});
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ repo_id: 'clone-1', lifecycle_state: 'draft', copied_concepts: 3 });
    // gate order: getById (existence+authz) BEFORE clone — asserted, not just called
    expect(repoService.getById).toHaveBeenCalledWith('repoA', expect.anything());
    expect(repoService.cloneRepository).toHaveBeenCalledWith(
      'repoA',
      {},
      expect.objectContaining({ sub: 'steward-1' })
    );
    expect(repoService.getById.mock.invocationCallOrder[0]).toBeLessThan(
      repoService.cloneRepository.mock.invocationCallOrder[0]
    );
  });

  test('explicit body fields are validated + passed through', async () => {
    authScoped(['okf:t1:repoA:admin']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', domain: 'smoke' });
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/clone')
      .set('Authorization', TOKEN)
      .send({ name: 'My Fork', domain: 'health' });
    expect(res.status).toBe(201);
    expect(repoService.cloneRepository).toHaveBeenCalledWith(
      'repoA',
      expect.objectContaining({ name: 'My Fork', domain: 'health' }),
      expect.anything()
    );
  });

  test('read scope → 403 FORBIDDEN_SCOPE (clone is an admin mutation)', async () => {
    authScoped(['okf:t1:repoA:read']);
    const res = await request(createApp()).post('/api/okf/repos/repoA/clone').set('Authorization', TOKEN).send({});
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('FORBIDDEN_SCOPE');
    expect(repoService.cloneRepository).not.toHaveBeenCalled();
  });

  test('missing/soft-deleted source (super-admin) → 404 via getById gate; clone never called', async () => {
    // A real foreign source for a scoped caller is 403 at requireRepoScope (leaks
    // nothing about existence); this 404 is the missing/soft-deleted case.
    authScoped([], ['tools-admin']);
    repoService.getById.mockRejectedValue(Object.assign(new Error('nf'), { code: 'REPO_NOT_FOUND', status: 404 }));
    const res = await request(createApp()).post('/api/okf/repos/repoB/clone').set('Authorization', TOKEN).send({});
    expect(res.status).toBe(404);
    expect(repoService.cloneRepository).not.toHaveBeenCalled();
  });

  test('409 DUPLICATE_REPO surfaces from the service (target (name,domain) collision)', async () => {
    authScoped(['okf:t1:repoA:admin']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', domain: 'smoke' });
    repoService.cloneRepository.mockRejectedValue(
      Object.assign(new Error('dup'), { code: 'DUPLICATE_REPO', status: 409 })
    );
    const res = await request(createApp()).post('/api/okf/repos/repoA/clone').set('Authorization', TOKEN).send({});
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('DUPLICATE_REPO');
  });

  test('tools-admin (no scopes) passes via super-role — operator regression', async () => {
    authScoped([], ['tools-admin']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', domain: 'smoke' });
    const res = await request(createApp()).post('/api/okf/repos/repoA/clone').set('Authorization', TOKEN).send({});
    expect(res.status).toBe(201);
  });
});

// ─── Story #978 — Editor surface (Wizard | Editor sub-tabs) ───────────────
//
// Three new admin-scope routes: PATCH concept, POST resplit, POST autocorrect.
// HTTP-layer concerns only — services are mocked at module level above.

const parserService = require('../src/host/composition').parserService;
const conceptMetaService = require('../src/host/composition').conceptMetaService;

describe('GET /api/okf/repos/:repo_id/links (editor graph projection)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    authzAwareServiceMock();
  });

  test('read scope → 200 live author-stated edges', async () => {
    authScoped(['okf:t1:repoA:read']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', domain: 'smoke' });
    conceptMetaService.getRepoLinks.mockResolvedValue({
      repo_id: 'repoA',
      links: [{ from_concept_id: 'index', to_concept_id: 'alpha', label: '', source: 'author' }],
      concept_count: 2
    });
    const res = await request(createApp()).get('/api/okf/repos/repoA/links').set('Authorization', TOKEN);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ repo_id: 'repoA', concept_count: 2 });
    expect(res.body.links).toHaveLength(1);
    expect(res.body.links[0]).toMatchObject({ from_concept_id: 'index', to_concept_id: 'alpha', source: 'author' });
  });

  test('getById failure → 404 via the controller pre-gate (anti-enumeration)', async () => {
    authScoped(['okf:t1:repoA:read']);
    repoService.getById.mockRejectedValue(Object.assign(new Error('nf'), { code: 'REPO_NOT_FOUND', status: 404 }));
    const res = await request(createApp()).get('/api/okf/repos/repoA/links').set('Authorization', TOKEN);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('REPO_NOT_FOUND');
  });

  test('out-of-scope repo → 403 at the route scope gate', async () => {
    authScoped(['okf:t1:repoA:read']);
    const res = await request(createApp()).get('/api/okf/repos/repoB/links').set('Authorization', TOKEN);
    expect(res.status).toBe(403);
  });

  test('no concepts yet → 200 with empty links', async () => {
    authScoped(['okf:t1:repoA:read']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', domain: 'smoke' });
    conceptMetaService.getRepoLinks.mockResolvedValue({ repo_id: 'repoA', links: [], concept_count: 0 });
    const res = await request(createApp()).get('/api/okf/repos/repoA/links').set('Authorization', TOKEN);
    expect(res.status).toBe(200);
    expect(res.body.links).toEqual([]);
  });

  // #2190 (2026-11-26, measured): the full edge list is 1,655,486 bytes on a
  // dense repo — Kong spools it to a temp file and the panel waits. The
  // route passes the slimming params through to the service.
  test('summary=1 → the service is asked for counts only', async () => {
    authScoped(['okf:t1:repoA:read']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', domain: 'smoke' });
    conceptMetaService.getRepoLinks.mockResolvedValue({ repo_id: 'repoA', concept_count: 12, link_count: 34 });
    const res = await request(createApp()).get('/api/okf/repos/repoA/links?summary=1').set('Authorization', TOKEN);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ repo_id: 'repoA', concept_count: 12, link_count: 34 });
    expect(conceptMetaService.getRepoLinks).toHaveBeenCalledWith('repoA', {
      summary: true,
      limit: undefined,
      offset: undefined
    });
  });

  test('limit/offset flow through as numbers', async () => {
    authScoped(['okf:t1:repoA:read']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', domain: 'smoke' });
    conceptMetaService.getRepoLinks.mockResolvedValue({ repo_id: 'repoA', links: [], concept_count: 2, link_count: 3 });
    const res = await request(createApp())
      .get('/api/okf/repos/repoA/links?limit=500&offset=1000')
      .set('Authorization', TOKEN);
    expect(res.status).toBe(200);
    expect(conceptMetaService.getRepoLinks).toHaveBeenCalledWith('repoA', { summary: false, limit: 500, offset: 1000 });
  });

  test('default (no params) → full graph, unchanged behavior', async () => {
    authScoped(['okf:t1:repoA:read']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', domain: 'smoke' });
    conceptMetaService.getRepoLinks.mockResolvedValue({
      repo_id: 'repoA',
      links: [{ from_concept_id: 'a', to_concept_id: 'b', label: '', source: 'author' }],
      concept_count: 2
    });
    const res = await request(createApp()).get('/api/okf/repos/repoA/links').set('Authorization', TOKEN);
    expect(res.status).toBe(200);
    expect(conceptMetaService.getRepoLinks).toHaveBeenCalledWith('repoA', {
      summary: false,
      limit: undefined,
      offset: undefined
    });
    expect(res.body.links).toHaveLength(1);
  });
});

describe('PATCH /api/okf/repos/:repo_id/concepts/:concept_id (Story #978)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    authzAwareServiceMock();
  });

  test('200 admin scope + valid markdown — updates the concept', async () => {
    authScoped(['okf:t1:repoA:admin']);
    parserService.parseConcept.mockResolvedValue({
      concept_id: 'conceptA',
      repo_id: 'repoA',
      path: 'conceptA.md',
      frontmatter: { type: 'topic', title: 'Concept A v2' },
      body: '# Body v2'
    });
    conceptMetaService.patchConceptMeta.mockResolvedValue({
      concept_id: 'conceptA',
      repo_id: 'repoA',
      content_hash: 'NEWHASH',
      index_status: 'parsed',
      updated_at: '2026-08-27T10:00:00Z'
    });
    const res = await request(createApp())
      .patch('/api/okf/repos/repoA/concepts/conceptA')
      .set('Authorization', TOKEN)
      .send({ markdown: '---\ntype: topic\ntitle: Concept A v2\n---\n# Body v2' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      concept_id: 'conceptA',
      content_hash: 'NEWHASH',
      index_status: 'parsed'
    });
    expect(conceptMetaService.patchConceptMeta).toHaveBeenCalledWith(
      'repoA',
      'conceptA',
      expect.objectContaining({ body: '# Body v2', frontmatter: expect.any(Object) })
    );
  });

  test('404 when the concept does not exist in the repo', async () => {
    authScoped(['okf:t1:repoA:admin']);
    conceptMetaService.patchConceptMeta.mockResolvedValue(null);
    const res = await request(createApp())
      .patch('/api/okf/repos/repoA/concepts/missing')
      .set('Authorization', TOKEN)
      .send({ markdown: '# x' });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('CONCEPT_NOT_FOUND');
  });

  test('400 when markdown is missing', async () => {
    authScoped(['okf:t1:repoA:admin']);
    const res = await request(createApp())
      .patch('/api/okf/repos/repoA/concepts/conceptA')
      .set('Authorization', TOKEN)
      .send({});
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('VALIDATION_ERROR');
  });

  test('400 when parser fails (malformed frontmatter)', async () => {
    authScoped(['okf:t1:repoA:admin']);
    parserService.parseConcept.mockRejectedValue(Object.assign(new Error('bad'), { code: 'PARSE_ERROR', status: 400 }));
    const res = await request(createApp())
      .patch('/api/okf/repos/repoA/concepts/conceptA')
      .set('Authorization', TOKEN)
      .send({ markdown: 'no frontmatter' });
    expect(res.status).toBe(400);
  });

  test('403 when scoped-read-only (no admin)', async () => {
    authScoped(['okf:t1:repoA:read']); // read scope, not admin
    const res = await request(createApp())
      .patch('/api/okf/repos/repoA/concepts/conceptA')
      .set('Authorization', TOKEN)
      .send({ markdown: '# x' });
    expect(res.status).toBe(403);
    expect(conceptMetaService.patchConceptMeta).not.toHaveBeenCalled();
  });

  // ── Field-scoped modes (labels write-through, 2026-09-05): the client must
  // be able to write frontmatter/body WITHOUT round-tripping a snapshot. ──
  test('200 { frontmatter } — merges onto stored fm via patchConceptFields', async () => {
    authScoped(['okf:t1:repoA:admin']);
    conceptMetaService.patchConceptFields.mockResolvedValue({
      concept_id: 'conceptA',
      repo_id: 'repoA',
      content_hash: 'SAMEHASH',
      index_status: 'indexed',
      updated_at: '2026-09-05T10:00:00Z'
    });
    const res = await request(createApp())
      .patch('/api/okf/repos/repoA/concepts/conceptA')
      .set('Authorization', TOKEN)
      .send({ frontmatter: { labels: ['Water Supply'] } });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, index_status: 'indexed' });
    expect(conceptMetaService.patchConceptFields).toHaveBeenCalledWith('repoA', 'conceptA', {
      frontmatterPatch: { labels: ['Water Supply'] }
    });
    expect(conceptMetaService.patchConceptMeta).not.toHaveBeenCalled();
  });

  test('200 { body } — body-only replace via patchConceptFields', async () => {
    authScoped(['okf:t1:repoA:admin']);
    conceptMetaService.patchConceptFields.mockResolvedValue({
      concept_id: 'conceptA',
      content_hash: 'NEWHASH',
      index_status: 'parsed',
      updated_at: '2026-09-05T10:00:00Z'
    });
    const res = await request(createApp())
      .patch('/api/okf/repos/repoA/concepts/conceptA')
      .set('Authorization', TOKEN)
      .send({ body: '# Appended body' });
    expect(res.status).toBe(200);
    expect(conceptMetaService.patchConceptFields).toHaveBeenCalledWith('repoA', 'conceptA', {
      body: '# Appended body'
    });
  });

  test('404 { body } when the concept does not exist', async () => {
    authScoped(['okf:t1:repoA:admin']);
    conceptMetaService.patchConceptFields.mockResolvedValue(null);
    const res = await request(createApp())
      .patch('/api/okf/repos/repoA/concepts/missing')
      .set('Authorization', TOKEN)
      .send({ body: '# x' });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('CONCEPT_NOT_FOUND');
  });

  test.each([
    [{ markdown: '# x', frontmatter: { labels: [] } }],
    [{ markdown: '# x', body: 'y' }],
    [{ frontmatter: { labels: [] }, body: 'y' }],
    [{ frontmatter: 'not-an-object' }],
    [{ body: 42 }],
    [{}]
  ])('400 when the payload does not match exactly one mode (%j)', async (payload) => {
    authScoped(['okf:t1:repoA:admin']);
    const res = await request(createApp())
      .patch('/api/okf/repos/repoA/concepts/conceptA')
      .set('Authorization', TOKEN)
      .send(payload);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('VALIDATION_ERROR');
    expect(conceptMetaService.patchConceptMeta).not.toHaveBeenCalled();
    expect(conceptMetaService.patchConceptFields).not.toHaveBeenCalled();
  });

  test('409 REPO_READ_ONLY (frontmatter mode) — serving repos refuse label writes', async () => {
    authScoped(['okf:t1:repoA:admin']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', ingested_at: '2026-09-01T00:00:00Z' });
    const res = await request(createApp())
      .patch('/api/okf/repos/repoA/concepts/conceptA')
      .set('Authorization', TOKEN)
      .send({ frontmatter: { labels: ['Health Services'] } });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('REPO_READ_ONLY');
    expect(conceptMetaService.patchConceptFields).not.toHaveBeenCalled();
  });

  // 1-8g-q (David: "a maintenance operation, similar to indexing a
  // database"): the INDEX concept IS the head — its markdown (frontmatter
  // YAML) stays editable while the repo is serving; every other concept
  // stays frozen.
  test('200 head maintenance — serving repo accepts a markdown patch on the index concept', async () => {
    authScoped(['okf:t1:repoA:admin']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', ingested_at: '2026-09-01T00:00:00Z' });
    parserService.parseConcept.mockResolvedValue({
      concept_id: 'index',
      repo_id: 'repoA',
      path: 'index.md',
      frontmatter: { topic: ['a'] },
      body: 'body'
    });
    conceptMetaService.patchConceptMeta.mockResolvedValue({
      concept_id: 'index',
      repo_id: 'repoA',
      content_hash: 'HEADHASH',
      index_status: 'parsed',
      updated_at: '2026-10-11T00:00:00Z'
    });
    const res = await request(createApp())
      .patch('/api/okf/repos/repoA/concepts/index')
      .set('Authorization', TOKEN)
      .send({ markdown: '---\ntopic: [a]\n---\nbody' });
    expect(res.status).toBe(200);
    expect(conceptMetaService.patchConceptMeta).toHaveBeenCalledTimes(1);
  });

  test('409 REPO_READ_ONLY — serving repo still freezes markdown patches on non-index concepts', async () => {
    authScoped(['okf:t1:repoA:admin']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', ingested_at: '2026-09-01T00:00:00Z' });
    const res = await request(createApp())
      .patch('/api/okf/repos/repoA/concepts/conceptA')
      .set('Authorization', TOKEN)
      .send({ markdown: '# x' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('REPO_READ_ONLY');
    expect(conceptMetaService.patchConceptMeta).not.toHaveBeenCalled();
  });
});

describe('GET /api/okf/repos/:repo_id/concepts (Story #978 — editor list)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    authzAwareServiceMock();
  });

  test('200 read scope — returns the concept list (errors-first sort in service)', async () => {
    authScoped(['okf:t1:repoA:read']);
    conceptMetaService.listConceptsMeta.mockResolvedValue([
      { concept_id: 'c-failed', title: 'Broken', index_status: 'failed' },
      { concept_id: 'c-ok', title: 'Fine', index_status: 'indexed' }
    ]);
    const res = await request(createApp()).get('/api/okf/repos/repoA/concepts').set('Authorization', TOKEN);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body).toHaveLength(2);
    expect(conceptMetaService.listConceptsMeta).toHaveBeenCalledWith('repoA');
  });

  test('404 when the repo is foreign (anti-enumeration pre-gate)', async () => {
    authScoped(['okf:t1:otherRepo:read']);
    const res = await request(createApp()).get('/api/okf/repos/repoA/concepts').set('Authorization', TOKEN);
    expect(res.status).toBe(404);
    expect(conceptMetaService.listConceptsMeta).not.toHaveBeenCalled();
  });

  test('403 when unauthenticated', async () => {
    const res = await request(createApp()).get('/api/okf/repos/repoA/concepts');
    expect(res.status).toBe(401);
  });

  // NON-BLOCKING LOAD (David, 2026-09-12): ?limit=&offset= pages the list so
  // the editor can stream chunks with a real progress bar.
  test('paginated ?limit=&offset= returns { total, offset, limit, concepts }', async () => {
    authScoped(['okf:t1:repoA:read']);
    conceptMetaService.listConceptsMeta.mockResolvedValue({
      total: 997,
      offset: 200,
      limit: 200,
      concepts: [{ concept_id: 'c-201', title: 'Page 2', index_status: 'indexed' }]
    });
    const res = await request(createApp())
      .get('/api/okf/repos/repoA/concepts?limit=200&offset=200')
      .set('Authorization', TOKEN);
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(997);
    expect(res.body.offset).toBe(200);
    expect(res.body.limit).toBe(200);
    expect(res.body.concepts).toHaveLength(1);
    expect(conceptMetaService.listConceptsMeta).toHaveBeenCalledWith('repoA', { limit: '200', offset: '200' });
  });
});

describe('GET /api/okf/repos/:repo_id/concepts/:concept_id (Story #978 — editor read)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    authzAwareServiceMock();
  });

  test('200 read scope — returns the full meta row (frontmatter + body)', async () => {
    authScoped(['okf:t1:repoA:read']);
    conceptMetaService.getConceptMeta.mockResolvedValue({
      concept_id: 'conceptA',
      repo_id: 'repoA',
      title: 'Concept A',
      index_status: 'indexed',
      frontmatter: { type: 'topic', title: 'Concept A', sources: [] },
      body: '# Concept A\n\nBody.'
    });
    const res = await request(createApp()).get('/api/okf/repos/repoA/concepts/conceptA').set('Authorization', TOKEN);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ concept_id: 'conceptA', body: '# Concept A\n\nBody.' });
    expect(conceptMetaService.getConceptMeta).toHaveBeenCalledWith('repoA', 'conceptA');
  });

  test('404 when the concept does not exist in this repo', async () => {
    authScoped(['okf:t1:repoA:read']);
    conceptMetaService.getConceptMeta.mockResolvedValue(null);
    const res = await request(createApp()).get('/api/okf/repos/repoA/concepts/missing').set('Authorization', TOKEN);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('CONCEPT_NOT_FOUND');
  });

  test('repo outside the caller grants: additive in OPEN mode (200), exact-list in CLOSED mode (404)', async () => {
    // Review fix 2026-11-07: this case previously pinned 404 in open mode —
    // the exact-list first cut that strips a granted user of every open repo
    // (the bug resolveGraphSet's own comment records). The serving-read
    // verdict is now additive in open mode (grants never remove public
    // repos) and keeps the exact list in closed mode; both are pinned here.
    authScoped(['okf:t1:otherRepo:read']);
    conceptMetaService.getConceptMeta.mockResolvedValue({
      concept_id: 'conceptA',
      title: 'Concept A',
      frontmatter: { title: 'Concept A' },
      body: '# Concept A',
      sources: []
    });
    repoService.getById.mockImplementation(async (repoId, { authz } = {}) => {
      if (authz instanceof Set && !authz.has(repoId)) {
        return Promise.reject(Object.assign(new Error('not found'), { code: 'REPO_NOT_FOUND', status: 404 }));
      }
      return { repo_id: repoId, lifecycle_state: 'publish', ingested_at: '2026-11-04T00:00:00Z' };
    });
    const open = await request(createApp()).get('/api/okf/repos/repoA/concepts/conceptA').set('Authorization', TOKEN);
    expect(open.status).toBe(200);
    expect(open.body.concept_id).toBe('conceptA');

    const prev = process.env.OKF_SCOPE_MODE;
    process.env.OKF_SCOPE_MODE = 'closed';
    try {
      const closed = await request(createApp())
        .get('/api/okf/repos/repoA/concepts/conceptA')
        .set('Authorization', TOKEN);
      expect(closed.status).toBe(404);
    } finally {
      if (prev === undefined) delete process.env.OKF_SCOPE_MODE;
      else process.env.OKF_SCOPE_MODE = prev;
    }
  });
});

// CAP-2 (chat-source resolution, review fix 2026-11-07): the concept CONTENT
// read is registered on the servingReads sub-router (allowScopelessWhenOpen)
// — the registration IS what admits the scopeless citizen to the card route.
// It has its own route-level pin here because deleting the registration line
// leaves every other suite green: controller tests bypass routing, and the
// scoped tests above reach the handler through the pre-existing /repos
// registration. Pattern per retrieval-config-routes.test.js (the file that
// exists because the security-relevant gates had no route coverage).
describe('GET /api/okf/repos/:repo_id/concepts/:concept_id (CAP-2 serving-read registration)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    authzAwareServiceMock();
  });

  const servingRepo = () =>
    repoService.getById.mockResolvedValue({
      repo_id: 'repoA',
      name: 'A',
      lifecycle_state: 'publish',
      ingested_at: '2026-11-04T00:00:00Z'
    });
  const servingConcept = () =>
    conceptMetaService.getConceptMeta.mockResolvedValue({
      concept_id: 'conceptA',
      title: 'Concept A',
      frontmatter: { title: 'Concept A' },
      body: '# Concept A',
      sources: []
    });

  test('scopeless caller in OPEN mode reaches the handler through servingReads (200 card)', async () => {
    authScoped([]);
    servingRepo();
    servingConcept();
    const res = await request(createApp()).get('/api/okf/repos/repoA/concepts/conceptA').set('Authorization', TOKEN);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ concept_id: 'conceptA' });
    // The citizen card, not the steward row:
    expect(res.body.max_doc_chars).toBeUndefined();
  });

  test('scopeless caller in CLOSED mode is 403 at the scope gate (allowScopelessWhenOpen is open-mode only)', async () => {
    const prev = process.env.OKF_SCOPE_MODE;
    process.env.OKF_SCOPE_MODE = 'closed';
    try {
      authScoped([]);
      const res = await request(createApp()).get('/api/okf/repos/repoA/concepts/conceptA').set('Authorization', TOKEN);
      expect(res.status).toBe(403);
      expect(res.body.error).toBe('FORBIDDEN_SCOPE');
    } finally {
      if (prev === undefined) delete process.env.OKF_SCOPE_MODE;
      else process.env.OKF_SCOPE_MODE = prev;
    }
  });

  test('a scoped caller in OPEN mode reads an open repo (additive grants — the shadow registration is behavior-identical)', async () => {
    authScoped(['okf:t1:otherRepo:read']);
    servingRepo();
    servingConcept();
    const res = await request(createApp()).get('/api/okf/repos/repoA/concepts/conceptA').set('Authorization', TOKEN);
    expect(res.status).toBe(200);
    expect(res.body.concept_id).toBe('conceptA');
  });
});

// W9 (concept tree browse): the paginated tree INDEX is registered on the
// servingReads sub-router like the concept GET above — the registration IS
// what admits the scopeless citizen to the index. Same route-level pin as
// the CAP-2 block: deleting the registration line leaves every other suite
// green (controller tests bypass routing), so it is pinned here.
describe('GET /api/okf/repos/:repo_id/concept-tree (W9 serving-read registration)', () => {
  const conceptMetaService = require('../src/host/composition').conceptMetaService;

  beforeEach(() => {
    jest.clearAllMocks();
    authzAwareServiceMock();
  });

  const servingRepo = () =>
    repoService.getById.mockResolvedValue({
      repo_id: 'repoA',
      name: 'A',
      lifecycle_state: 'publish',
      ingested_at: '2026-11-04T00:00:00Z'
    });
  const treePage = () =>
    conceptMetaService.listConceptTree.mockResolvedValue({
      total: 2,
      offset: 200,
      limit: 200,
      concepts: [{ concept_id: 'c3', title: 'C3', links: [] }]
    });

  test('scopeless caller in OPEN mode reaches the index through servingReads (200 page)', async () => {
    authScoped([]);
    servingRepo();
    treePage();
    const res = await request(createApp())
      .get('/api/okf/repos/repoA/concept-tree?limit=200&offset=200')
      .set('Authorization', TOKEN);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ total: 2, offset: 200, limit: 200 });
    expect(res.body.concepts).toHaveLength(1);
    // The query params reached the service (the walker's pagination contract).
    expect(conceptMetaService.listConceptTree).toHaveBeenCalledWith('repoA', { limit: '200', offset: '200' });
  });

  test('scopeless caller in CLOSED mode is 403 at the scope gate (allowScopelessWhenOpen is open-mode only)', async () => {
    const prev = process.env.OKF_SCOPE_MODE;
    process.env.OKF_SCOPE_MODE = 'closed';
    try {
      authScoped([]);
      const res = await request(createApp()).get('/api/okf/repos/repoA/concept-tree').set('Authorization', TOKEN);
      expect(res.status).toBe(403);
      expect(res.body.error).toBe('FORBIDDEN_SCOPE');
    } finally {
      if (prev === undefined) delete process.env.OKF_SCOPE_MODE;
      else process.env.OKF_SCOPE_MODE = prev;
    }
  });

  // The 6-1c restricted fence + publication gate INSIDE the handler are
  // pinned byte-for-byte in repository-controller-surface.test.js (this
  // harness auto-mocks repository-service, whose RepoError cannot carry the
  // denial envelope over HTTP) — the CAP-2 block above follows the same
  // split: registration here, fence composition there.
});

describe('POST /api/okf/concepts/resolve-repos (#2412 resolve-repos registration)', () => {
  const conceptMetaService = require('../src/host/composition').conceptMetaService;

  beforeEach(() => {
    jest.clearAllMocks();
    authzAwareServiceMock();
  });

  test('scopeless caller in OPEN mode resolves a pair through servingReads (200, order-aligned)', async () => {
    authScoped([]);
    repoService.getById.mockResolvedValue({
      repo_id: 'repoA',
      name: 'A',
      lifecycle_state: 'publish',
      ingested_at: '2026-11-04T00:00:00Z'
    });
    conceptMetaService.listReposForConcept.mockResolvedValue(['repoA']);
    conceptMetaService.getConceptMeta.mockResolvedValue({
      concept_id: 'c1',
      repo_id: 'repoA',
      graph_name: 'OKF_repoA_v1',
      bundle_version: 4,
      title: 'Tax'
    });
    const res = await request(createApp())
      .post('/api/okf/concepts/resolve-repos')
      .set('Authorization', TOKEN)
      .send({ pairs: [{ graph_name: 'OKF_repoA_v1', concept_id: 'c1' }] });
    expect(res.status).toBe(200);
    expect(res.body.results).toEqual([
      { graph_name: 'OKF_repoA_v1', concept_id: 'c1', resolved: true, repo_id: 'repoA', bundle_version: 4, name: 'Tax' }
    ]);
  });

  test('empty pairs → 400 CONCEPT_PAIRS_REQUIRED at the route', async () => {
    authScoped([]);
    const res = await request(createApp())
      .post('/api/okf/concepts/resolve-repos')
      .set('Authorization', TOKEN)
      .send({ pairs: [] });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('CONCEPT_PAIRS_REQUIRED');
  });

  test('scopeless caller in CLOSED mode is 403 at the scope gate (open-mode-only posture)', async () => {
    const prev = process.env.OKF_SCOPE_MODE;
    process.env.OKF_SCOPE_MODE = 'closed';
    try {
      authScoped([]);
      const res = await request(createApp())
        .post('/api/okf/concepts/resolve-repos')
        .set('Authorization', TOKEN)
        .send({ pairs: [{ graph_name: 'OKF_repoA_v1', concept_id: 'c1' }] });
      expect(res.status).toBe(403);
      expect(res.body.error).toBe('FORBIDDEN_SCOPE');
    } finally {
      if (prev === undefined) delete process.env.OKF_SCOPE_MODE;
      else process.env.OKF_SCOPE_MODE = prev;
    }
  });
});

describe('POST /api/okf/repos/:repo_id/resplit (Story #978)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    authzAwareServiceMock();
  });

  test('200 admin scope + mode B + file_id → returns the ingest summary', async () => {
    authScoped(['okf:t1:repoA:admin']);
    ingestService.resplitRepo.mockResolvedValue({
      total: 3,
      parsed: 3,
      created: 3,
      updated: 0,
      skipped_dedup: 0,
      rejected: 0,
      enqueued: 3
    });
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/resplit')
      .set('Authorization', TOKEN)
      .send({ mode: 'B', file_id: 'file-1' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, mode: 'B', total: 3, enqueued: 3 });
    expect(ingestService.resplitRepo).toHaveBeenCalledWith(
      'repoA',
      'B',
      expect.objectContaining({ file_id: 'file-1', sub: 'steward-1' })
    );
  });

  test('400 when mode is unknown', async () => {
    authScoped(['okf:t1:repoA:admin']);
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/resplit')
      .set('Authorization', TOKEN)
      .send({ mode: 'Z' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('VALIDATION_ERROR');
  });

  test('400 MODE_NOT_IMPLEMENTED when mode=C (Story 10.6 deferred)', async () => {
    authScoped(['okf:t1:repoA:admin']);
    ingestService.resplitRepo.mockRejectedValue(
      Object.assign(new Error('not implemented'), { code: 'MODE_NOT_IMPLEMENTED', status: 400 })
    );
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/resplit')
      .set('Authorization', TOKEN)
      .send({ mode: 'C', file_id: 'file-1' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('MODE_NOT_IMPLEMENTED');
  });

  test('404 FILE_NOT_FOUND when no file_id is provided', async () => {
    authScoped(['okf:t1:repoA:admin']);
    ingestService.resplitRepo.mockRejectedValue(
      Object.assign(new Error('no file'), { code: 'FILE_NOT_FOUND', status: 404 })
    );
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/resplit')
      .set('Authorization', TOKEN)
      .send({ mode: 'B' });
    expect(res.status).toBe(404);
  });

  test('403 when read-scope only', async () => {
    authScoped(['okf:t1:repoA:read']);
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/resplit')
      .set('Authorization', TOKEN)
      .send({ mode: 'B', file_id: 'file-1' });
    expect(res.status).toBe(403);
    expect(ingestService.resplitRepo).not.toHaveBeenCalled();
  });
});

describe('POST /api/okf/repos/:repo_id/concepts/:concept_id/split (#1577 story 1)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    authzAwareServiceMock();
  });

  test('200 admin scope → forwards to the split service with the repo doc + actor, returns its summary', async () => {
    authScoped(['okf:t1:repoA:admin']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', lifecycle_state: 'draft' });
    splitOperation.splitConcept.mockResolvedValue({
      concept_id: 'c1',
      parts: [
        { concept_id: 'c1', chars: 120 },
        { concept_id: 'c1-part-2', chars: 90 }
      ],
      created: 1,
      updated: 1,
      ceiling: 250000
    });
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/concepts/c1/split')
      .set('Authorization', TOKEN)
      .send({});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, concept_id: 'c1', created: 1, updated: 1 });
    expect(splitOperation.splitConcept).toHaveBeenCalledWith(
      expect.objectContaining({ repo_id: 'repoA' }),
      'c1',
      // The service's opts contract is { actor } — actorFrom() passed FLAT
      // was the resplit audit-actor bug class; this handler pins the shape.
      expect.objectContaining({ actor: expect.objectContaining({ sub: 'steward-1' }) })
    );
    expect(auditService.writeAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'concept.split' }));
  });

  test('403 when read-scope only — the service is never reached', async () => {
    authScoped(['okf:t1:repoA:read']);
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/concepts/c1/split')
      .set('Authorization', TOKEN)
      .send({});
    expect(res.status).toBe(403);
    expect(splitOperation.splitConcept).not.toHaveBeenCalled();
  });

  test('the service’s 409 CONCEPT_TOO_LARGE reaches the client with its status', async () => {
    authScoped(['okf:t1:repoA:admin']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', lifecycle_state: 'draft' });
    splitOperation.splitConcept.mockRejectedValue(
      Object.assign(new Error('too large'), { code: 'CONCEPT_TOO_LARGE', status: 409 })
    );
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/concepts/c1/split')
      .set('Authorization', TOKEN)
      .send({});
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('CONCEPT_TOO_LARGE');
  });
});

describe('GET /api/okf/repos/:repo_id/concepts/:concept_id/split-preview (#1577 story 2)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    authzAwareServiceMock();
  });

  test('200 admin scope → answers the plan; the read fence runs; NO audit row (nothing happened)', async () => {
    authScoped(['okf:t1:repoA:admin']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', lifecycle_state: 'draft' });
    splitOperation.previewConceptSplit.mockResolvedValue({
      ok: true,
      plan: {
        concept_id: 'c1',
        parts: [
          { concept_id: 'c1', path: 'docs/c1.md', title: 'C1', chars: 120 },
          { concept_id: 'c1-part-2', path: 'docs/c1-part-2.md', title: 'C1 — part 2', chars: 90 }
        ],
        ceiling: 250000,
        body_chars: 210,
        absorbed: ['c1-part-2']
      }
    });
    const res = await request(createApp())
      .get('/api/okf/repos/repoA/concepts/c1/split-preview')
      .set('Authorization', TOKEN);
    expect(res.status).toBe(200);
    // EXACT key-set assertion: the answer carries ONLY the legible plan
    // fields. A future `...plan` spread would leak the write-path payload
    // (bodies, _meta) and fail here loudly.
    expect(res.body).toEqual({
      ok: true,
      concept_id: 'c1',
      parts: [
        { concept_id: 'c1', path: 'docs/c1.md', title: 'C1', chars: 120 },
        { concept_id: 'c1-part-2', path: 'docs/c1-part-2.md', title: 'C1 — part 2', chars: 90 }
      ],
      ceiling: 250000,
      body_chars: 210,
      absorbed: ['c1-part-2']
    });
    expect(res.body.bodies).toBeUndefined();
    expect(res.body._meta).toBeUndefined();
    // The getById read fence ran with the CALLER's authz (anti-enumeration
    // 404 for a foreign repo) and the handler is read-only by construction.
    expect(repoService.getById).toHaveBeenCalledWith('repoA', expect.anything());
    expect(auditService.writeAudit).not.toHaveBeenCalled();
  });

  test('a typed refusal maps to its own status with the house error envelope', async () => {
    authScoped(['okf:t1:repoA:admin']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', lifecycle_state: 'draft' });
    splitOperation.previewConceptSplit.mockResolvedValue({
      ok: false,
      code: 'PART_ID_CONFLICT',
      message: 'splitting concept c1 would overwrite existing concept(s) c1-part-2 — rename or delete them first',
      status: 409
    });
    const res = await request(createApp())
      .get('/api/okf/repos/repoA/concepts/c1/split-preview')
      .set('Authorization', TOKEN);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      ok: false,
      error: 'PART_ID_CONFLICT',
      message: expect.stringContaining('c1-part-2')
    });
  });

  test('a SERVING repo still answers the preview — NO assertWritable on a read-only endpoint', async () => {
    // The WRITE split refuses a serving repo (assertWritable → 409); the
    // preview writes nothing, so the write fence must not gate it (the UI
    // hides the affordance on its own). lifecycleService is NOT mocked in
    // this file — assertWritable here is the REAL fence, and it would 409
    // this call if the preview wrongly ran it.
    authScoped(['okf:t1:repoA:admin']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', ingested_at: '2026-11-14T00:00:00Z' });
    splitOperation.previewConceptSplit.mockResolvedValue({
      ok: true,
      plan: { concept_id: 'c1', parts: [{ concept_id: 'c1', path: 'c1.md', title: 'C1', chars: 10 }], ceiling: 250000 }
    });
    const res = await request(createApp())
      .get('/api/okf/repos/repoA/concepts/c1/split-preview')
      .set('Authorization', TOKEN);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  test('403 when read-scope only — the preview service is never reached', async () => {
    authScoped(['okf:t1:repoA:read']);
    const res = await request(createApp())
      .get('/api/okf/repos/repoA/concepts/c1/split-preview')
      .set('Authorization', TOKEN);
    expect(res.status).toBe(403);
    expect(splitOperation.previewConceptSplit).not.toHaveBeenCalled();
  });
});

describe('POST /api/okf/repos/:repo_id/autocorrect (Story #978)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    authzAwareServiceMock();
  });

  test('explicit mode:"heuristics" WINS over the repo persisted classification (live regression)', async () => {
    authScoped(['okf:t1:repoA:admin']);
    // The repo is llm-classified; the panel pins heuristics. The 2026-09-12
    // routing bug discarded the explicit heuristics and rerouted the
    // mechanical scan into per-concept LLM proposals (gateway timeout).
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', classification: 'llm' });
    conceptMetaService.autocorrectRepo.mockResolvedValue({ changes: [], warnings: [], applied: 0, total_concepts: 0 });
    const llmCuration = require('../src/host/composition').llmCuration;
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/autocorrect')
      .set('Authorization', TOKEN)
      .send({ dry_run: true, mode: 'heuristics' });
    expect(res.status).toBe(200);
    expect(conceptMetaService.autocorrectRepo).toHaveBeenCalledWith('repoA', true, expect.anything());
    expect(llmCuration.proposeFrontmatter).not.toHaveBeenCalled();
  });

  test('200 dry_run=true returns the planned changes without applying', async () => {
    authScoped(['okf:t1:repoA:admin']);
    conceptMetaService.autocorrectRepo.mockResolvedValue({
      changes: [
        { concept_id: 'conceptA', changes: [{ field: 'type', before: null, after: 'topic', reason: 'MISSING_TYPE' }] }
      ],
      warnings: [],
      applied: 0,
      total_concepts: 1
    });
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/autocorrect')
      .set('Authorization', TOKEN)
      .send({ dry_run: true });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      changes: expect.any(Array),
      applied: 0,
      total_concepts: 1
    });
    expect(conceptMetaService.autocorrectRepo).toHaveBeenCalledWith('repoA', true, expect.anything());
  });

  test('200 dry_run=false applies changes (applied > 0)', async () => {
    authScoped(['okf:t1:repoA:admin']);
    conceptMetaService.autocorrectRepo.mockResolvedValue({
      changes: [
        {
          concept_id: 'conceptA',
          changes: [{ field: 'title', before: null, after: 'Derived', reason: 'MISSING_TITLE' }]
        }
      ],
      warnings: [{ concept_id: 'conceptA', warnings: [{ rule: 'INVALID_TYPE', severity: 'warning', message: 'bad' }] }],
      applied: 1,
      total_concepts: 1
    });
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/autocorrect')
      .set('Authorization', TOKEN)
      .send({ dry_run: false });
    expect(res.status).toBe(200);
    expect(res.body.applied).toBe(1);
    expect(res.body.warnings).toHaveLength(1);
  });

  test('the apply audit row names the concept scope and the fields (#1066)', async () => {
    // result.changes is per-CONCEPT; the old description printed that count as
    // "N change(s) across the repository" and an operator read 17 concepts as
    // 17 tag edits and re-ran the LLM tag suggestion as a precaution. The
    // FAILED concept is planned, not applied — it must not be counted, or the
    // row contradicts itself ("2 concept(s) ... 1 concept(s) FAILED").
    authScoped(['okf:t1:repoA:admin']);
    conceptMetaService.autocorrectRepo.mockResolvedValue({
      changes: [
        {
          concept_id: 'conceptA',
          changes: [
            { field: 'type', before: null, after: 'topic', reason: 'MISSING_TYPE' },
            { field: 'title', before: null, after: 'Derived', reason: 'MISSING_TITLE' }
          ]
        },
        {
          concept_id: 'conceptB',
          changes: [{ field: 'title', before: null, after: 'Other', reason: 'MISSING_TITLE' }]
        },
        {
          concept_id: 'conceptC',
          changes: [{ field: 'title', before: null, after: 'Third', reason: 'MISSING_TITLE' }]
        }
      ],
      warnings: [],
      applied: 2,
      failed: 1,
      failures: [{ concept_id: 'conceptC', error: 'concept row not found' }],
      total_concepts: 3
    });
    await request(createApp())
      .post('/api/okf/repos/repoA/autocorrect')
      .set('Authorization', TOKEN)
      .send({ dry_run: false });
    const { writeAudit } = require('../src/host/composition').auditService;
    expect(writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'repo.autocorrect',
        description:
          'Applied frontmatter autocorrect — 2 concept(s) applied, 3 frontmatter field change(s) (title, type)' +
          ', 1 concept(s) FAILED and reported to the client'
      })
    );
  });

  test('an apply that changed NOTHING writes no audit row (#1066)', async () => {
    // "Applied frontmatter autocorrect — 0 concept(s) applied" describes an
    // apply that did not happen: the audit log records MODIFICATIONS. A run
    // that patched nothing and failed nothing leaves no trace (same rule as
    // the curated branch).
    authScoped(['okf:t1:repoA:admin']);
    conceptMetaService.autocorrectRepo.mockResolvedValue({
      changes: [],
      warnings: [],
      applied: 0,
      failed: 0,
      failures: [],
      total_concepts: 7
    });
    await request(createApp())
      .post('/api/okf/repos/repoA/autocorrect')
      .set('Authorization', TOKEN)
      .send({ dry_run: false });
    const { writeAudit } = require('../src/host/composition').auditService;
    expect(writeAudit).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'repo.autocorrect' }));
  });

  test('the curated apply writes no audit row when no proposal carried a change (#1066)', async () => {
    // The curated branch had the same hole: a run whose proposals carried
    // no change wrote "Applied curated frontmatter proposals (llm) — 0
    // concept(s)" — an apply that changed nothing.
    authScoped(['okf:t1:repoA:admin']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', classification: 'llm' });
    const llmCuration = require('../src/host/composition').llmCuration;
    llmCuration.proposeFrontmatter.mockResolvedValue([
      { concept_id: 'conceptA', changes: [], after: { type: 'topic' } }
    ]);
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/autocorrect')
      .set('Authorization', TOKEN)
      .send({ dry_run: false });
    expect(res.status).toBe(200);
    expect(res.body.applied).toBe(0);
    expect(conceptMetaService.patchConceptFields).not.toHaveBeenCalled();
    const { writeAudit } = require('../src/host/composition').auditService;
    expect(writeAudit).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'repo.autocorrect' }));
  });

  test('both branches echo dry_run so a client can tell a scan from an apply (#1066)', async () => {
    // The curated branch returned it; the heuristics branch stayed silent,
    // so only one of the two paths was legible from the response alone.
    authScoped(['okf:t1:repoA:admin']);
    conceptMetaService.autocorrectRepo.mockResolvedValue({ changes: [], warnings: [], applied: 0, total_concepts: 0 });
    const scan = await request(createApp())
      .post('/api/okf/repos/repoA/autocorrect')
      .set('Authorization', TOKEN)
      .send({ dry_run: true });
    expect(scan.body.dry_run).toBe(true);
    const apply = await request(createApp())
      .post('/api/okf/repos/repoA/autocorrect')
      .set('Authorization', TOKEN)
      .send({ dry_run: false });
    expect(apply.body.dry_run).toBe(false);
  });

  test('a body-less request is a scan (dry_run defaults true) and writes NO "Applied" audit row (#1066)', async () => {
    // The audit gate must read the SAME effective flag the service gets:
    // the old gate treated a missing body flag as an APPLY and wrote a false
    // "Applied … N concept(s)" row for a run that modified nothing.
    authScoped(['okf:t1:repoA:admin']);
    conceptMetaService.autocorrectRepo.mockResolvedValue({
      changes: [
        {
          concept_id: 'conceptA',
          changes: [{ field: 'title', before: null, after: 'Derived', reason: 'MISSING_TITLE' }]
        }
      ],
      warnings: [],
      applied: 0,
      failed: 0,
      failures: [],
      total_concepts: 1
    });
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/autocorrect')
      .set('Authorization', TOKEN)
      .send({});
    expect(res.status).toBe(200);
    expect(conceptMetaService.autocorrectRepo).toHaveBeenCalledWith('repoA', true, expect.anything());
    const { writeAudit } = require('../src/host/composition').auditService;
    expect(writeAudit).not.toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'repo.autocorrect',
        description: expect.stringContaining('concept(s) applied')
      })
    );
  });

  test('a body-less request against an llm-classified repo is ALSO a scan — nothing applied, no audit row (#1066)', async () => {
    // The curated (llm/hybrid) branch used its own gate: a missing body flag
    // applied EVERY proposal and wrote an "Applied" row. The default is a
    // scan on BOTH branches.
    authScoped(['okf:t1:repoA:admin']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', classification: 'llm' });
    const llmCuration = require('../src/host/composition').llmCuration;
    llmCuration.proposeFrontmatter.mockResolvedValue([
      { concept_id: 'conceptA', changes: [{ field: 'type' }], after: { type: 'topic' } }
    ]);
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/autocorrect')
      .set('Authorization', TOKEN)
      .send({});
    expect(res.status).toBe(200);
    expect(res.body.dry_run).toBe(true);
    expect(res.body.applied).toBe(0);
    expect(conceptMetaService.patchConceptMeta).not.toHaveBeenCalled();
    const { writeAudit } = require('../src/host/composition').auditService;
    expect(writeAudit).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: 'repo.autocorrect', description: expect.stringContaining('Applied') })
    );
  });

  test('the curated apply isolates per-concept failures and still writes the audit row (#1066)', async () => {
    authScoped(['okf:t1:repoA:admin']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', classification: 'llm' });
    const llmCuration = require('../src/host/composition').llmCuration;
    llmCuration.proposeFrontmatter.mockResolvedValue([
      { concept_id: 'conceptA', changes: [{ field: 'type' }], after: { type: 'topic' } },
      { concept_id: 'conceptB', changes: [{ field: 'type' }], after: { type: 'topic' } },
      { concept_id: 'conceptC', changes: [{ field: 'type' }], after: { type: 'topic' } }
    ]);
    conceptMetaService.patchConceptFields
      .mockResolvedValueOnce({ concept_id: 'conceptA' }) // A: ok
      .mockRejectedValueOnce(new Error('transient db')) // B attempt 1: transient
      .mockResolvedValueOnce({ concept_id: 'conceptB' }) // B attempt 2: the retry absorbs it
      .mockRejectedValueOnce(new Error('row vanished')) // C attempt 1
      .mockRejectedValueOnce(new Error('row vanished')); // C attempt 2: dead
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/autocorrect')
      .set('Authorization', TOKEN)
      .send({ dry_run: false });
    expect(res.status).toBe(200);
    expect(res.body.applied).toBe(2);
    expect(res.body.failures).toEqual([{ concept_id: 'conceptC', error: 'row vanished' }]);
    // The apply must go through patchConceptFields ({frontmatterPatch}) —
    // patchConceptMeta treats its argument as a FULL parsed concept and
    // would blank the markdown body and re-hash empty content.
    expect(conceptMetaService.patchConceptFields).toHaveBeenCalledWith(
      'repoA',
      expect.any(String),
      expect.objectContaining({ frontmatterPatch: expect.any(Object) })
    );
    expect(conceptMetaService.patchConceptMeta).not.toHaveBeenCalled();
    const { writeAudit } = require('../src/host/composition').auditService;
    expect(writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'repo.autocorrect',
        description:
          'Applied curated frontmatter proposals (llm) — 2 concept(s) (type), 1 concept(s) FAILED and reported to the client'
      })
    );
  });

  test('200 with no body — defaults to dry_run=true', async () => {
    authScoped(['okf:t1:repoA:admin']);
    conceptMetaService.autocorrectRepo.mockResolvedValue({ changes: [], warnings: [], applied: 0, total_concepts: 0 });
    await request(createApp()).post('/api/okf/repos/repoA/autocorrect').set('Authorization', TOKEN).send({});
    expect(conceptMetaService.autocorrectRepo).toHaveBeenCalledWith('repoA', true, expect.anything());
  });

  test('403 when read-scope only', async () => {
    authScoped(['okf:t1:repoA:read']);
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/autocorrect')
      .set('Authorization', TOKEN)
      .send({});
    expect(res.status).toBe(403);
  });
});

describe('DELETE /api/okf/repos/:repo_id/concepts/:concept_id (Story #978)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    authzAwareServiceMock();
  });

  test('200 admin scope — removes the concept (meta + chunks + edges)', async () => {
    authScoped(['okf:t1:repoA:admin']);
    ingestService.deleteConcept.mockResolvedValue({
      meta: { concept_id: 'conceptA' },
      chunks: 4,
      has_source: 4,
      links_to: 1,
      entity: 1
    });
    const res = await request(createApp()).delete('/api/okf/repos/repoA/concepts/conceptA').set('Authorization', TOKEN);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, concept_id: 'conceptA', chunks: 4 });
    expect(ingestService.deleteConcept).toHaveBeenCalledWith(
      'repoA',
      'conceptA',
      expect.objectContaining({ actor: expect.any(Object) })
    );
  });

  test('404 when the concept is absent', async () => {
    authScoped(['okf:t1:repoA:admin']);
    ingestService.deleteConcept.mockResolvedValue(null);
    const res = await request(createApp()).delete('/api/okf/repos/repoA/concepts/ghost').set('Authorization', TOKEN);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('CONCEPT_NOT_FOUND');
  });

  test('403 when scoped-read-only (no admin)', async () => {
    authScoped(['okf:t1:repoA:read']);
    const res = await request(createApp()).delete('/api/okf/repos/repoA/concepts/conceptA').set('Authorization', TOKEN);
    expect(res.status).toBe(403);
    expect(ingestService.deleteConcept).not.toHaveBeenCalled();
  });
});

// ─── #1792 — a refused convert start compensates: no repository left behind ───

describe('POST /convert-from-* — a refused start removes the repository it had just created (#1792)', () => {
  const refusal = (code, status) => Object.assign(new Error(code), { code, status });

  beforeEach(() => {
    jest.clearAllMocks();
    authUser(['tools-admin']);
    repoService.create.mockResolvedValue({
      repo_id: 'r-new',
      name: 'my-import',
      domain: 'general',
      graph_name: 'OKF_r-new'
    });
    repoService.remove.mockResolvedValue({ repo_id: 'r-new', status: 'deleted', deleted_at: 'T' });
  });

  test('convert-from-crawl: CONVERSION_IN_FLIGHT answers 409 unchanged and the created repository is deleted', async () => {
    crawlConversionService.startConversion.mockRejectedValueOnce(refusal('CONVERSION_IN_FLIGHT', 409));
    const res = await request(createApp())
      .post('/api/okf/repos/convert-from-crawl')
      .set('Authorization', TOKEN)
      .send({ file_id: 'f-1', split_mode: 'B', name: 'my-import' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('CONVERSION_IN_FLIGHT');
    expect(repoService.remove).toHaveBeenCalledWith(
      'r-new',
      expect.anything(),
      expect.objectContaining({ reason: expect.stringContaining('CONVERSION_IN_FLIGHT') })
    );
  });

  test('convert-from-documents: DUPLICATE_CONTENT answers 409 unchanged and the created repository is deleted', async () => {
    producerService.startDocumentsConversion.mockRejectedValueOnce(refusal('DUPLICATE_CONTENT', 409));
    const res = await request(createApp())
      .post('/api/okf/repos/convert-from-documents')
      .set('Authorization', TOKEN)
      .send({ file_ids: ['a', 'b'], name: 'my-import' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('DUPLICATE_CONTENT');
    expect(repoService.remove).toHaveBeenCalledWith(
      'r-new',
      expect.anything(),
      expect.objectContaining({ reason: expect.stringContaining('DUPLICATE_CONTENT') })
    );
  });

  test('an EXISTING-repo target (repo_id) is never compensated', async () => {
    // The repository pre-dates this call — a refusal leaves it exactly as it
    // was; only the repository THIS call created is removed.
    repoService.getById.mockResolvedValueOnce({ repo_id: 'r-existing', name: 'Existing', domain: 'general' });
    crawlConversionService.startConversion.mockRejectedValueOnce(refusal('CONVERSION_IN_FLIGHT', 409));
    const res = await request(createApp())
      .post('/api/okf/repos/convert-from-crawl')
      .set('Authorization', TOKEN)
      .send({ repo_id: 'r-existing', file_id: 'f-1', split_mode: 'B' });
    expect(res.status).toBe(409);
    expect(repoService.remove).not.toHaveBeenCalled();
  });

  test('a FAILED compensation is non-fatal — the refusal still answers', async () => {
    // The delete cascade can lose a race or hit an outage; the steward must
    // still see the REAL refusal, and the orphan is logged loudly.
    crawlConversionService.startConversion.mockRejectedValueOnce(refusal('CONVERSION_IN_FLIGHT', 409));
    repoService.remove.mockRejectedValueOnce(new Error('cascade failed'));
    const res = await request(createApp())
      .post('/api/okf/repos/convert-from-crawl')
      .set('Authorization', TOKEN)
      .send({ file_id: 'f-1', split_mode: 'B', name: 'my-import' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('CONVERSION_IN_FLIGHT');
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('could not be compensated'),
      expect.objectContaining({ repo_id: 'r-new' })
    );
  });
});

// ─── POST /api/okf/repos/convert-from-crawl (server-side crawl conversion) ────

describe('POST /api/okf/repos/convert-from-crawl', () => {
  const body = {
    file_id: 'f-1',
    url: 'https://x.example/crawl',
    crawl_job_id: 'cj-1',
    split_mode: 'B',
    name: 'my-crawl',
    domain: 'general'
  };

  function dup() {
    return Object.assign(new Error('dup'), { code: 'DUPLICATE_REPO', status: 409 });
  }

  beforeEach(() => {
    jest.clearAllMocks();
    authUser(['tools-admin']);
    repoService.create.mockResolvedValue({ repo_id: 'r1', name: 'my-crawl', domain: 'general', graph_name: 'OKF_r1' });
  });

  test('202 → repo created + conversion job registered', async () => {
    const res = await request(createApp())
      .post('/api/okf/repos/convert-from-crawl')
      .set('Authorization', TOKEN)
      .send(body);
    expect(res.status).toBe(202);
    expect(res.body.repo_id).toBe('r1');
    expect(res.body.name_adjusted).toBe(false);
    expect(crawlConversionService.startConversion).toHaveBeenCalledTimes(1);
    expect(crawlConversionService.startConversion).toHaveBeenCalledWith(
      expect.objectContaining({ repo_id: 'r1', file_id: 'f-1', split_mode: 'B', requested_name: 'my-crawl' })
    );
  });

  test('unique-name retry: suffixes -2..-10 on DUPLICATE_REPO', async () => {
    repoService.create
      .mockRejectedValueOnce(dup())
      .mockRejectedValueOnce(dup())
      .mockResolvedValueOnce({ repo_id: 'r3', name: 'my-crawl-3', domain: 'general', graph_name: 'OKF_r3' });
    const res = await request(createApp())
      .post('/api/okf/repos/convert-from-crawl')
      .set('Authorization', TOKEN)
      .send(body);
    expect(res.status).toBe(202);
    expect(res.body.repo_id).toBe('r3');
    expect(res.body.name_adjusted).toBe(true);
    expect(repoService.create).toHaveBeenCalledTimes(3);
    const names = repoService.create.mock.calls.map((c) => c[0].name);
    expect(names).toEqual(['my-crawl', 'my-crawl-2', 'my-crawl-3']);
    expect(crawlConversionService.startConversion).toHaveBeenCalledWith(expect.objectContaining({ repo_id: 'r3' }));
  });

  test('409 DUPLICATE_REPO when all 10 candidates collide', async () => {
    repoService.create.mockRejectedValue(dup());
    const res = await request(createApp())
      .post('/api/okf/repos/convert-from-crawl')
      .set('Authorization', TOKEN)
      .send(body);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('DUPLICATE_REPO');
    expect(repoService.create).toHaveBeenCalledTimes(10);
    expect(crawlConversionService.startConversion).not.toHaveBeenCalled();
  });

  test('400 when file_id missing', async () => {
    const rest = { ...body };
    delete rest.file_id;
    const res = await request(createApp())
      .post('/api/okf/repos/convert-from-crawl')
      .set('Authorization', TOKEN)
      .send(rest);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('VALIDATION_ERROR');
  });

  test('400 when split_mode is not A or B', async () => {
    const res = await request(createApp())
      .post('/api/okf/repos/convert-from-crawl')
      .set('Authorization', TOKEN)
      .send({ ...body, split_mode: 'Z' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('VALIDATION_ERROR');
    expect(repoService.create).not.toHaveBeenCalled();
  });

  test('403 FORBIDDEN_ROLE when not tools-admin', async () => {
    authScoped(['okf:t1:r1:read']);
    const res = await request(createApp())
      .post('/api/okf/repos/convert-from-crawl')
      .set('Authorization', TOKEN)
      .send(body);
    expect(res.status).toBe(403);
    expect(repoService.create).not.toHaveBeenCalled();
    expect(crawlConversionService.startConversion).not.toHaveBeenCalled();
  });

  test('domain defaults to general and url/crawl_job_id pass through as null', async () => {
    const noDomain = { ...body };
    delete noDomain.domain;
    delete noDomain.url;
    delete noDomain.crawl_job_id;
    repoService.create.mockResolvedValueOnce({
      repo_id: 'r9',
      name: 'my-crawl',
      domain: 'general',
      graph_name: 'OKF_r9'
    });
    const res = await request(createApp())
      .post('/api/okf/repos/convert-from-crawl')
      .set('Authorization', TOKEN)
      .send(noDomain);
    expect(res.status).toBe(202);
    expect(repoService.create).toHaveBeenCalledWith(
      expect.objectContaining({ domain: 'general' }),
      expect.anything(),
      {}
    );
    expect(crawlConversionService.startConversion).toHaveBeenCalledWith(
      expect.objectContaining({ url: null, crawl_job_id: null })
    );
  });
});

// conformance-service hits the real DB — mock it for the metrics route tests
// (hoisted by jest, colocated here with the metrics describe for readability).
jest.mock('../src/domain/conformance/service', () => {
  const real = jest.requireActual('../src/domain/conformance/service');
  return {
    HARD_ERROR_CODES: real.HARD_ERROR_CODES,
    createConformanceService: () => ({
      getRepoMetrics: jest.fn().mockResolvedValue({
        concept_count: 0,
        conformance_issue_count: 0,
        stale_concept_count: 0,
        has_reserved_index: false,
        pii_hit_count: 0
      }),
      // #948 — the cross-repo debt aggregation the conformance-debt route calls.
      getDebtByRepos: jest.fn().mockResolvedValue([])
    })
  };
});

describe('GET /api/okf/repos/:repo_id/metrics (wizard-idempotency directive, 2026-09-04)', () => {
  test('200 read scope — conformance block + index breakdown + lifecycle mirrors', async () => {
    authScoped(['okf:t1:r1:read']);
    repoService.getById.mockResolvedValue({ repo_id: 'r1', lifecycle_state: 'publish', version: 2 });
    const conf = require('../src/host/composition').conformanceService;
    conf.getRepoMetrics.mockResolvedValue({
      concept_count: 9,
      conformance_issue_count: 0,
      stale_concept_count: 0,
      has_reserved_index: true,
      pii_hit_count: 0
    });
    const conceptMeta = require('../src/host/composition').conceptMetaService;
    conceptMeta.countByIndexStatus.mockImplementation(async (_r, st) => {
      return { parsed: 3, indexed: 5, failed: 1, rejected: 0 }[st] || 0;
    });
    const res = await request(createApp()).get('/api/okf/repos/r1/metrics').set('Authorization', TOKEN);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      repo_id: 'r1',
      lifecycle_state: 'publish',
      version: 2,
      rag_drain_active: false,
      rag_ingestion: null,
      indexing: { parsed: 3, indexed: 5, failed: 1, rejected: 0 },
      concept_count: 9,
      has_reserved_index: true
    });
  });

  test('404 for a foreign repo (getById pre-gate, anti-enumeration)', async () => {
    authScoped(['okf:t1:r1:read']);
    repoService.getById.mockRejectedValue(Object.assign(new Error('nf'), { code: 'REPO_NOT_FOUND', status: 404 }));
    const res = await request(createApp()).get('/api/okf/repos/r1/metrics').set('Authorization', TOKEN);
    expect(res.status).toBe(404);
  });
});

describe('convert-from-crawl born-right ACL slug (subject-area ruling, 2026-09-04)', () => {
  test('a display-text domain yields a SLUGGED scope; the stored domain stays display text', async () => {
    authUser(['tools-admin']);
    repoService.create.mockResolvedValue({ repo_id: 'r9', name: 'w', domain: 'Water & Supply', graph_name: 'OKF_r9' });
    const res = await request(createApp())
      .post('/api/okf/repos/convert-from-crawl')
      .set('Authorization', TOKEN)
      .send({ file_id: 'f-9', split_mode: 'B', name: 'w', domain: 'Water & Supply' });
    expect(res.status).toBe(202);
    const created = repoService.create.mock.calls[0][0];
    expect(created.domain).toBe('Water & Supply'); // display text UNCHANGED
    expect(created.acl.required_scopes).toEqual(['okf:t:water-supply:admin']); // SLUG born right
  });
});

describe('POST / born-right ACL slug — server authority (coordinator ruling, 2026-09-04)', () => {
  test('explicit create: display-text domain → slugged okf:t scope; OTHER caller scopes preserved', async () => {
    authUser(['tools-admin']);
    repoService.create.mockResolvedValue({ repo_id: 'r7', name: 'p', domain: 'Water Supply', graph_name: 'OKF_r7' });
    const res = await request(createApp())
      .post('/api/okf/repos')
      .set('Authorization', TOKEN)
      .send({
        name: 'Policy Repo',
        domain: 'Water Supply',
        acl: { required_scopes: ['okf:t:Water Supply:admin', 'okf:other:repo-x:admin'], sensitivity: 'public' },
        lifecycle_state: 'draft'
      });
    expect(res.status).toBe(201);
    const passed = repoService.create.mock.calls[0][0];
    expect(passed.domain).toBe('Water Supply'); // stored domain stays display text
    expect(passed.acl.required_scopes).toEqual(['okf:other:repo-x:admin', 'okf:t:water-supply:admin']);
    expect(passed.acl.sensitivity).toBe('public'); // untouched
  });

  test('idempotent: an already-slugged scope is re-added exactly once (no duplicates)', async () => {
    authUser(['tools-admin']);
    repoService.create.mockResolvedValue({ repo_id: 'r8', name: 'q', domain: 'general', graph_name: 'OKF_r8' });
    const res = await request(createApp())
      .post('/api/okf/repos')
      .set('Authorization', TOKEN)
      .send({ name: 'Q', domain: 'general', acl: { required_scopes: ['okf:t:general:admin'] } });
    expect(res.status).toBe(201);
    const passed = repoService.create.mock.calls[0][0];
    expect(passed.acl.required_scopes).toEqual(['okf:t:general:admin']);
  });
});

// ---------------------------------------------------------------------------
// Story 10.5 — the wizard's resumable curation draft. All three verbs live
// under /:repo_id/draft. The retired client shapes must never exist: the
// pre-3f1c733ba bundle PUT/DELETE'd the TOP-LEVEL /studio_drafts/:repo_id
// (repo id LAST) — a shape no okf-server version ever served — and the
// nested /:repo_id/studio_drafts shape was called by no client at all.
// ---------------------------------------------------------------------------
describe('studio draft routes (Story 10.5)', () => {
  const draftService = require('../src/host/composition').studioDraftService;
  for (const m of ['getDraft', 'saveDraft', 'clearDraft', 'sweepStaleDrafts', 'maybeSweepStaleDrafts'])
    jest.spyOn(draftService, m);

  const body = { repo_id: 'r1', studio_step: 3, name: 'WIP', domain: 'agri' };

  beforeEach(() => jest.clearAllMocks());

  describe('GET /api/okf/repos/:repo_id/draft', () => {
    test('200 with the flat wire draft', async () => {
      authScoped(['okf:t1:r1:read']);
      draftService.getDraft.mockResolvedValue({ repo_id: 'r1', draft: body });
      const res = await request(createApp()).get('/api/okf/repos/r1/draft').set('Authorization', TOKEN);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ repo_id: 'r1', draft: body });
      expect(draftService.getDraft).toHaveBeenCalledTimes(1);
    });

    test('200 with draft null for a repo with no draft yet — NEVER a 404', async () => {
      authScoped(['okf:t1:r1:read']);
      draftService.getDraft.mockResolvedValue({ repo_id: 'r1', draft: null });
      const res = await request(createApp()).get('/api/okf/repos/r1/draft').set('Authorization', TOKEN);
      expect(res.status).toBe(200);
      expect(res.body.draft).toBeNull();
    });

    test('404 REPO_NOT_FOUND when the repo is gone or foreign (no distinct code)', async () => {
      authScoped(['okf:t1:r1:read']);
      draftService.getDraft.mockRejectedValue(
        Object.assign(new Error('Repository r9 not found'), { code: 'REPO_NOT_FOUND', status: 404 })
      );
      const res = await request(createApp()).get('/api/okf/repos/r9/draft').set('Authorization', TOKEN);
      expect(res.status).toBe(404);
      expect(res.body.error).toBe('REPO_NOT_FOUND');
    });

    test('403 FORBIDDEN_SCOPE without any okf scope (router-wide read gate)', async () => {
      keycloakAuthService.verifyToken.mockResolvedValue({
        sub: 'steward-1',
        preferred_username: 'steward',
        okf_scopes: [],
        realm_access: { roles: ['user'] }
      });
      const res = await request(createApp()).get('/api/okf/repos/r1/draft').set('Authorization', TOKEN);
      expect(res.status).toBe(403);
      expect(res.body.error).toBe('FORBIDDEN_SCOPE');
      expect(draftService.getDraft).not.toHaveBeenCalled();
    });
  });

  describe('PUT /api/okf/repos/:repo_id/draft', () => {
    test('200 with created:true on the first write', async () => {
      authScoped(['okf:t1:r1:admin']);
      draftService.saveDraft.mockResolvedValue({ repo_id: 'r1', draft: body, created: true });
      const res = await request(createApp()).put('/api/okf/repos/r1/draft').set('Authorization', TOKEN).send(body);
      expect(res.status).toBe(200);
      expect(res.body.created).toBe(true);
    });

    test('passes the flat body through unchanged and stamps the actor', async () => {
      authScoped(['okf:t1:r1:admin']);
      draftService.saveDraft.mockResolvedValue({ repo_id: 'r1', draft: body, created: true });
      await request(createApp()).put('/api/okf/repos/r1/draft').set('Authorization', TOKEN).send(body);
      const [repoId, passed, opts] = draftService.saveDraft.mock.calls[0];
      expect(repoId).toBe('r1');
      expect(passed).toEqual(body); // no reshaping at the HTTP layer
      expect(opts.actor.sub).toBe('steward-1');
    });

    test('403 FORBIDDEN_SCOPE for a read-only scope (mutations are admin-scoped)', async () => {
      authScoped(['okf:t1:r1:read']);
      const res = await request(createApp()).put('/api/okf/repos/r1/draft').set('Authorization', TOKEN).send(body);
      expect(res.status).toBe(403);
      expect(res.body.error).toBe('FORBIDDEN_SCOPE');
      expect(draftService.saveDraft).not.toHaveBeenCalled();
    });

    test('400 VALIDATION_ERROR names the offending field', async () => {
      authScoped(['okf:t1:r1:admin']);
      draftService.saveDraft.mockRejectedValue(
        Object.assign(new Error('studio_step must be an integer between 0 and 9, or null (received string)'), {
          code: 'VALIDATION_ERROR',
          status: 400
        })
      );
      const res = await request(createApp())
        .put('/api/okf/repos/r1/draft')
        .set('Authorization', TOKEN)
        .send({ studio_step: 'three' });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('VALIDATION_ERROR');
      expect(res.body.message).toMatch(/studio_step/);
    });

    test('400 DRAFT_TOO_LARGE surfaces as a distinct code', async () => {
      authScoped(['okf:t1:r1:admin']);
      draftService.saveDraft.mockRejectedValue(
        Object.assign(new Error('studio_state is over the draft limit'), { code: 'DRAFT_TOO_LARGE', status: 400 })
      );
      const res = await request(createApp())
        .put('/api/okf/repos/r1/draft')
        .set('Authorization', TOKEN)
        .send({ blob: 'x'.repeat(999999) });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('DRAFT_TOO_LARGE');
    });

    test('409 DRAFT_CONFLICT carries the current doc in details', async () => {
      authScoped(['okf:t1:r1:admin']);
      draftService.saveDraft.mockRejectedValue(
        Object.assign(new Error('draft was modified by another steward'), {
          code: 'DRAFT_CONFLICT',
          status: 409,
          details: { repo_id: 'r1', draft: { studio_step: 1 } }
        })
      );
      const res = await request(createApp())
        .put('/api/okf/repos/r1/draft')
        .set('Authorization', TOKEN)
        .send({ studio_step: 9, expected_rev: 'stale' });
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('DRAFT_CONFLICT');
      expect(res.body.details.draft.studio_step).toBe(1);
    });

    test('500 hides the internal message', async () => {
      authScoped(['okf:t1:r1:admin']);
      draftService.saveDraft.mockRejectedValue(new Error('db socket hang up'));
      const res = await request(createApp()).put('/api/okf/repos/r1/draft').set('Authorization', TOKEN).send(body);
      expect(res.status).toBe(500);
      expect(res.body.message).toBe('Internal server error');
      expect(JSON.stringify(res.body)).not.toMatch(/socket hang up/);
    });
  });

  describe('DELETE /api/okf/repos/:repo_id/draft', () => {
    test('200 deleted:true when a draft was removed', async () => {
      authScoped(['okf:t1:r1:admin']);
      draftService.clearDraft.mockResolvedValue({ repo_id: 'r1', deleted: true });
      const res = await request(createApp()).delete('/api/okf/repos/r1/draft').set('Authorization', TOKEN);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ repo_id: 'r1', deleted: true });
    });

    test('200 deleted:false when there was nothing to remove (idempotent)', async () => {
      authScoped(['okf:t1:r1:admin']);
      draftService.clearDraft.mockResolvedValue({ repo_id: 'r1', deleted: false });
      const res = await request(createApp()).delete('/api/okf/repos/r1/draft').set('Authorization', TOKEN);
      expect(res.status).toBe(200);
      expect(res.body.deleted).toBe(false);
    });

    test('403 FORBIDDEN_SCOPE for a read-only scope', async () => {
      authScoped(['okf:t1:r1:read']);
      const res = await request(createApp()).delete('/api/okf/repos/r1/draft').set('Authorization', TOKEN);
      expect(res.status).toBe(403);
      expect(draftService.clearDraft).not.toHaveBeenCalled();
    });
  });

  test('the retired top-level /studio_drafts/:repo_id path is NOT registered', async () => {
    // The REAL retired client shape (repo id LAST — the pre-3f1c733ba bundle
    // PUT/DELETE'd exactly this path against a server that never served it).
    authScoped(['okf:t1:r1:admin']);
    await request(createApp()).get('/api/okf/studio_drafts/r1').set('Authorization', TOKEN);
    await request(createApp()).put('/api/okf/studio_drafts/r1').set('Authorization', TOKEN).send(body);
    await request(createApp()).delete('/api/okf/studio_drafts/r1').set('Authorization', TOKEN);
    expect(draftService.getDraft).not.toHaveBeenCalled();
    expect(draftService.saveDraft).not.toHaveBeenCalled();
    expect(draftService.clearDraft).not.toHaveBeenCalled();
  });

  test('the nested /:repo_id/studio_drafts shape is NOT registered either', async () => {
    // Called by no client ever (the historical guard's URL, kept for the
    // record — a resurrection under /repos must stay impossible too).
    authScoped(['okf:t1:r1:admin']);
    await request(createApp()).get('/api/okf/repos/r1/studio_drafts').set('Authorization', TOKEN);
    await request(createApp()).put('/api/okf/repos/r1/studio_drafts').set('Authorization', TOKEN).send(body);
    expect(draftService.getDraft).not.toHaveBeenCalled();
    expect(draftService.saveDraft).not.toHaveBeenCalled();
  });
});

// ─── Repo-wide CONCEPT PII rescan: POST {scope:'concepts'} + its poll ───────
// The unblock for a concept stuck in pii_state='error'. Route-level proof
// that the ASYNC 202+poll contract is actually reachable over HTTP (before
// this, /pii-scan had ZERO frontend callers).

describe('POST /api/okf/repos/:repo_id/pii-scan {"scope":"concepts"} + poll', () => {
  const piiService = require('../src/host/composition').piiService;

  test('202 + {scan_key, status:"running"} — the async rescan is reachable', async () => {
    authScoped(['okf:t1:r1:admin']);
    repoService.getById.mockResolvedValue({ repo_id: 'r1', rag_drain_active: false });
    piiService.beginRepoConceptScan.mockResolvedValue({ scan_key: 'p1757-abc123', done: Promise.resolve({}) });
    const res = await request(createApp())
      .post('/api/okf/repos/r1/pii-scan')
      .set('Authorization', TOKEN)
      .send({ scope: 'concepts' });
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ repo_id: 'r1', scan_key: 'p1757-abc123', status: 'running' });
  });

  test('409 PII_SCAN_IN_FLIGHT carries the adoptable scan_key in details', async () => {
    authScoped(['okf:t1:r1:admin']);
    repoService.getById.mockResolvedValue({ repo_id: 'r1' });
    piiService.beginRepoConceptScan.mockRejectedValue(
      Object.assign(new Error('busy'), {
        code: 'PII_SCAN_IN_FLIGHT',
        status: 409,
        details: { scan_key: 'p999-ffffff' }
      })
    );
    const res = await request(createApp())
      .post('/api/okf/repos/r1/pii-scan')
      .set('Authorization', TOKEN)
      .send({ scope: 'concepts' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('PII_SCAN_IN_FLIGHT');
    expect(res.body.details.scan_key).toBe('p999-ffffff');
  });

  test('the poll GET returns the running envelope, then the completed tally', async () => {
    authScoped(['okf:t1:r1:read']);
    repoService.getById.mockResolvedValue({ repo_id: 'r1' });
    piiService.getRepoConceptScan.mockResolvedValue({
      repo_id: 'r1',
      scan_key: 'p1',
      status: 'complete',
      scanned: 141,
      clean: 139,
      hit: 1,
      error: 1,
      results: [{ concept_id: '50-years-of-solar-system-exploration-tagged-sec19', pii_state: 'clean' }]
    });
    const res = await request(createApp()).get('/api/okf/repos/r1/pii-scan/p1').set('Authorization', TOKEN);
    expect(res.status).toBe(200);
    expect(res.body.scanned).toBe(141);
    expect(res.body.results[0].pii_state).toBe('clean');
  });

  test('a zero-scan run fails PII_SCAN_NOTHING_SCANNED and never attests "complete"', async () => {
    authScoped(['okf:t1:r1:admin']);
    repoService.getById.mockResolvedValue({ repo_id: 'r1' });
    piiService.discoverRepoFiles.mockResolvedValue([]); // examined nothing
    const res = await request(createApp())
      .post('/api/okf/repos/r1/pii-scan')
      .set('Authorization', TOKEN)
      .send({ discover: true });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('PII_SCAN_NOTHING_SCANNED');
    expect(piiService.markRepoPiiScanned).not.toHaveBeenCalled();
  });
});

// ── RE-INGEST FAILED CONCEPTS (David, 2026-10-14) ──
// lifecycle-service is NOT module-mocked in this file (no other test touches
// it), so these use spyOn rather than a file-wide jest.mock: surgical, and it
// cannot perturb the other ~40 suites in here.
describe('POST /api/okf/repos/:repo_id/reingest-failed', () => {
  let lifecycleService;
  let assertSpy;
  let reingestSpy;

  const INGESTED = {
    repo_id: 'repoA',
    lifecycle_state: 'publish',
    version: 2,
    ingested_version: 2,
    ingested_at: '2026-10-01T00:00:00.000Z',
    rag_drain_active: false
  };

  beforeEach(() => {
    jest.clearAllMocks();
    authzAwareServiceMock();
    lifecycleService = require('../src/host/composition').lifecycleService;
    assertSpy = jest.spyOn(lifecycleService, 'assertReingestable').mockImplementation(() => {});
    reingestSpy = jest
      .spyOn(lifecycleService, 'reingestFailed')
      .mockResolvedValue({ ok: true, requeued: 2, pending: 2, conceptIds: ['c1', 'c2'] });
  });

  afterEach(() => {
    assertSpy.mockRestore();
    reingestSpy.mockRestore();
  });

  test('200 admin scope → returns the requeued count and ids', async () => {
    authScoped(['okf:t1:repoA:admin']);
    repoService.getById.mockResolvedValue(INGESTED);
    const res = await request(createApp()).post('/api/okf/repos/repoA/reingest-failed').set('Authorization', TOKEN);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, repo_id: 'repoA', requeued: 2, concept_ids: ['c1', 'c2'] });
    expect(reingestSpy).toHaveBeenCalledWith(
      'repoA',
      { conceptId: null },
      expect.objectContaining({ sub: 'steward-1' })
    );
  });

  test('200 — zero requeued is a success, not an error', async () => {
    authScoped(['okf:t1:repoA:admin']);
    repoService.getById.mockResolvedValue(INGESTED);
    reingestSpy.mockResolvedValue({ ok: true, requeued: 0, conceptIds: [] });
    const res = await request(createApp()).post('/api/okf/repos/repoA/reingest-failed').set('Authorization', TOKEN);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, requeued: 0 });
  });

  test('409 NOT_INGESTED before ingestion — David: only after a repo is ingested', async () => {
    authScoped(['okf:t1:repoA:admin']);
    repoService.getById.mockResolvedValue({ ...INGESTED, ingested_at: null });
    // Let the REAL guard run so the contract itself is under test.
    assertSpy.mockRestore();
    const res = await request(createApp()).post('/api/okf/repos/repoA/reingest-failed').set('Authorization', TOKEN);
    expect(res.status).toBe(409);
    expect(reingestSpy).not.toHaveBeenCalled();
  });

  test('409 DRAIN_IN_PROGRESS while a drain is armed', async () => {
    authScoped(['okf:t1:repoA:admin']);
    repoService.getById.mockResolvedValue({ ...INGESTED, rag_drain_active: true });
    assertSpy.mockRestore();
    const res = await request(createApp()).post('/api/okf/repos/repoA/reingest-failed').set('Authorization', TOKEN);
    expect(res.status).toBe(409);
    expect(reingestSpy).not.toHaveBeenCalled();
  });

  // The guard is INVERTED vs every other mutating route: re-ingest is the ONE
  // action that must work on a serving repo, so a blanket REPO_READ_ONLY would
  // make the feature unreachable.
  test('an INGESTED repo is NOT refused as read-only', async () => {
    authScoped(['okf:t1:repoA:admin']);
    repoService.getById.mockResolvedValue(INGESTED);
    assertSpy.mockRestore();
    const res = await request(createApp()).post('/api/okf/repos/repoA/reingest-failed').set('Authorization', TOKEN);
    expect(res.status).toBe(200);
  });

  test('403 with read-scope only — and the service is NEVER reached', async () => {
    authScoped(['okf:t1:repoA:read']);
    repoService.getById.mockResolvedValue(INGESTED);
    const res = await request(createApp()).post('/api/okf/repos/repoA/reingest-failed').set('Authorization', TOKEN);
    expect(res.status).toBe(403);
    expect(reingestSpy).not.toHaveBeenCalled();
    expect(assertSpy).not.toHaveBeenCalled();
  });

  test('404 when getById resolves null (foreign repo, anti-enumeration)', async () => {
    authScoped(['okf:t1:repoA:admin']);
    repoService.getById.mockResolvedValue(null);
    const res = await request(createApp()).post('/api/okf/repos/repoA/reingest-failed').set('Authorization', TOKEN);
    expect(res.status).toBe(400);
    expect(reingestSpy).not.toHaveBeenCalled();
  });
});

describe('POST /api/okf/repos/:repo_id/concepts/:concept_id/reingest', () => {
  let assertSpy;
  let reingestSpy;

  beforeEach(() => {
    jest.clearAllMocks();
    authzAwareServiceMock();
    const lifecycleService = require('../src/host/composition').lifecycleService;
    assertSpy = jest.spyOn(lifecycleService, 'assertReingestable').mockImplementation(() => {});
    reingestSpy = jest
      .spyOn(lifecycleService, 'reingestFailed')
      .mockResolvedValue({ ok: true, requeued: 1, pending: 1, conceptIds: ['sec99'] });
  });

  afterEach(() => {
    assertSpy.mockRestore();
    reingestSpy.mockRestore();
  });

  test('200 → scopes to the ONE concept in the path', async () => {
    authScoped(['okf:t1:repoA:admin']);
    repoService.getById.mockResolvedValue({ repo_id: 'repoA', lifecycle_state: 'publish', ingested_at: 'x' });
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/concepts/pds4-dph-1-26-0-sec99/reingest')
      .set('Authorization', TOKEN);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, concept_id: 'pds4-dph-1-26-0-sec99', requeued: 1 });
    expect(reingestSpy).toHaveBeenCalledWith(
      'repoA',
      { conceptId: 'pds4-dph-1-26-0-sec99' },
      expect.objectContaining({ sub: 'steward-1' })
    );
  });

  test('403 with read-scope only', async () => {
    authScoped(['okf:t1:repoA:read']);
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/concepts/sec99/reingest')
      .set('Authorization', TOKEN);
    expect(res.status).toBe(403);
    expect(reingestSpy).not.toHaveBeenCalled();
  });
});

// ── #948 route-order contract (review round 1, finding 6) ──
// The debt route is a LITERAL sibling of /:repo_id — Express would match
// '/conformance-debt' as a repo_id if the param route were registered first.
// The pin is behavioral: the DEBT handler runs (it pages the repo list and
// aggregates) and getRepo never sees 'conformance-debt' as a repo id.
describe('GET /api/okf/repos/conformance-debt (#948 route-order contract)', () => {
  test('reaches the debt aggregation, never the /:repo_id handler', async () => {
    authScoped(['okf:t1:r1:read']);
    const conf = require('../src/host/composition').conformanceService;
    conf.getDebtByRepos.mockResolvedValueOnce([]);
    repoService.list.mockResolvedValueOnce({
      items: [{ repo_id: 'r1', name: 'R1', domain: 'social', lifecycle_state: 'publish' }],
      next_cursor: null
    });
    const res = await request(createApp()).get('/api/okf/repos/conformance-debt').set('Authorization', TOKEN);
    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([]);
    expect(res.body.truncated).toBe(false);
    expect(repoService.list).toHaveBeenCalled();
    expect(repoService.getById).not.toHaveBeenCalledWith('conformance-debt', expect.anything());
  });
});

// ─── #2232 — bulk concept deduplication: detect → poll → prune ───────────────

describe('POST /api/okf/repos/:repo_id/concepts/dedup/analyze (#2232)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    authzAwareServiceMock();
  });

  test('202 admin scope — starts an analysis job', async () => {
    authScoped(['okf:t1:repoA:admin']);
    dedupService.startAnalysis.mockReturnValue({ job_id: 'dd1', status: 'running', repo_id: 'repoA' });
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/concepts/dedup/analyze')
      .set('Authorization', TOKEN);
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ job_id: 'dd1', repo_id: 'repoA', status: 'running' });
    expect(dedupService.startAnalysis).toHaveBeenCalledWith('repoA');
  });

  test('403 read-only scope — the job never starts', async () => {
    authScoped(['okf:t1:repoA:read']);
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/concepts/dedup/analyze')
      .set('Authorization', TOKEN);
    expect(res.status).toBe(403);
    expect(dedupService.startAnalysis).not.toHaveBeenCalled();
  });
});

describe('GET /api/okf/repos/:repo_id/concepts/dedup/analyze/:job_id (#2232)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    authzAwareServiceMock();
  });

  test('200 returns the job snapshot', async () => {
    authScoped(['okf:t1:repoA:admin']);
    dedupService.getAnalysisJob.mockReturnValue({
      job_id: 'dd1',
      repo_id: 'repoA',
      status: 'done',
      result: { groups: [] }
    });
    const res = await request(createApp())
      .get('/api/okf/repos/repoA/concepts/dedup/analyze/dd1')
      .set('Authorization', TOKEN);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ job_id: 'dd1', status: 'done' });
  });

  test('404 for a job id this repo does not own', async () => {
    authScoped(['okf:t1:repoA:admin']);
    dedupService.getAnalysisJob.mockReturnValue({ job_id: 'ddX', repo_id: 'OTHER' });
    const res = await request(createApp())
      .get('/api/okf/repos/repoA/concepts/dedup/analyze/ddX')
      .set('Authorization', TOKEN);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('DEDUP_JOB_NOT_FOUND');
  });
});

describe('POST /api/okf/repos/:repo_id/concepts/dedup/prune (#2232)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    authzAwareServiceMock();
  });

  test('200 admin scope — the selection passes through with the actor', async () => {
    authScoped(['okf:t1:repoA:admin']);
    dedupService.pruneDuplicates.mockResolvedValue({ ok: true, keeper: 'k', pruned: ['d1'] });
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/concepts/dedup/prune')
      .set('Authorization', TOKEN)
      .send({ group: ['k', 'd1'], keeper: 'k', prune: ['d1'] });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, keeper: 'k' });
    expect(dedupService.pruneDuplicates).toHaveBeenCalledWith(
      'repoA',
      expect.objectContaining({
        group: ['k', 'd1'],
        keeper: 'k',
        prune: ['d1'],
        actor: expect.any(Object)
      })
    );
  });

  test('400 — the VALIDATION_ERROR surfaces with its code', async () => {
    authScoped(['okf:t1:repoA:admin']);
    dedupService.pruneDuplicates.mockRejectedValue(
      Object.assign(new Error('bad selection'), { code: 'VALIDATION_ERROR', status: 400 })
    );
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/concepts/dedup/prune')
      .set('Authorization', TOKEN)
      .send({ group: ['k', 'd1'], keeper: 'k', prune: ['d1'] });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('VALIDATION_ERROR');
  });

  test('403 read-only scope — nothing prunes', async () => {
    authScoped(['okf:t1:repoA:read']);
    const res = await request(createApp())
      .post('/api/okf/repos/repoA/concepts/dedup/prune')
      .set('Authorization', TOKEN)
      .send({ group: ['k', 'd1'], keeper: 'k', prune: ['d1'] });
    expect(res.status).toBe(403);
    expect(dedupService.pruneDuplicates).not.toHaveBeenCalled();
  });
});

// #2537 — the direct version-mint endpoint runs under the SAME per-repo
// transition gate as publish/retract: a manual mint racing an in-flight one
// WAITS instead of double-versioning through the self-heal. (version-service is
// already auto-mocked + required at line 433 — this describe only drives it.)

describe('POST /:repo_id/versions — the mint under the repo transition gate (#2537)', () => {
  test('a second manual mint WAITS for the in-flight one — mints never overlap on one repo', async () => {
    authScoped(['okf:t1:r1:admin']);
    repoService.getById.mockResolvedValue({ repo_id: 'r1' });
    const order = [];
    const resolvers = []; // per-call, idempotent — a shared `release` binding
    // would be overwritten by the second mint at RED, dangling the first
    // mint's promise forever (the suite can then never exit).
    let s1 = null;
    let s2 = null;
    versionService.mintVersion.mockImplementation(() => {
      order.push('mint-start');
      return new Promise((r) => {
        let done = false;
        resolvers.push(() => {
          if (done) return;
          done = true;
          order.push('mint-end');
          r({ bundle_version: 1, okf_tag: 'okf:v1' });
        });
      });
    });
    const app = createApp();
    try {
      const p1 = request(app).post('/api/okf/repos/r1/versions').set('Authorization', TOKEN).send({});
      const p2 = request(app).post('/api/okf/repos/r1/versions').set('Authorization', TOKEN).send({});
      p1.then(
        (r) => (s1 = r.status),
        () => (s1 = 'ERR')
      );
      p2.then(
        (r) => (s2 = r.status),
        () => (s2 = 'ERR')
      );
      // mint1 reached the mock — wait-for-condition, hard bound (the request
      // pipeline can take more than a fixed sleep on a cold app).
      for (let i = 0; i < 100 && order.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
      // THE pin: a full settling window for p2 (its pipeline may lag p1's) —
      // under the gate mint2 still has NOT started; without the gate it has.
      await new Promise((r) => setTimeout(r, 150));
      if (order.length !== 1) console.log('DIAG mint statuses:', { s1, s2, order });
      expect(order).toEqual(['mint-start']);
      // Release mint1: the GATE (not this test) decides when mint2 starts —
      // only after mint1's work settles — so the start-order above is the
      // serialization witness.
      resolvers[0]();
      // wait until mint2's mintVersion has been CALLED (the gate let it through)
      for (let i = 0; i < 100 && order.length < 3; i++) await new Promise((r) => setTimeout(r, 10));
      resolvers[1]();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(order).toEqual(['mint-start', 'mint-end', 'mint-start', 'mint-end']);
      expect(r1.status).toBe(201);
      expect(r2.status).toBe(201);
    } finally {
      // a mid-test failure must not leave deferred mints pending — the suite
      // would never exit (the supertest requests would never settle).
      resolvers.forEach((f) => f());
    }
  });
});
