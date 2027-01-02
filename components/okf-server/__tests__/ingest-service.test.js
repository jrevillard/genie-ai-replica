// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Story 2.9.1 T4 — the write-side orchestrator (ADR-021 §2.3 steps 4a–4f).
// Red-green: FAILS before services/ingest-service.js exists; extended with the
// 2026-08-16 review-fix contracts (parse isolation, pre-read dedup, ACL strip,
// slug collisions, enqueue timeout, not_found, success flag, strict discover).

jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }
}));
jest.mock('../shared-lib/tracing', () => ({
  withSpan: jest.fn(async (name, fn) => fn({ setAttribute: jest.fn() }))
}));
jest.mock('../shared-lib/metrics', () => ({
  getMeter: () => ({ createCounter: () => ({ add: jest.fn() }) })
}));
jest.mock('../shared-lib/db-connection-service', () => {
  const mockDb = require('./mocks/arango-mock').createMockDb();
  return { getConnection: jest.fn(() => Promise.resolve(mockDb)), __mockDb: mockDb };
});
jest.mock('../src/domain/repository/parser', () => ({
  createOkfParser: () => ({
    parseConcept: jest.fn(async (markdown, ctx) => ({
      concept_id: ctx.path.replace(/.md$/, ''), // basename contract (2026-08-30)
      repo_id: ctx.repo_id,
      path: ctx.path,
      frontmatter: { title: 'T', type: 'service' },
      body: markdown,
      status: 'stable',
      sources: [],
      links: []
    }))
  }),
  ParseError: class ParseError extends Error {},
  deriveTrustTier: jest.fn(),
  conceptIdFromPath: jest.fn(),
  extractCitationsFromBody: jest.fn(),
  extractWikiLinks: jest.fn()
}));
jest.mock('../src/domain/conformance/service', () => ({
  createConformanceService: () => ({
    validateConcept: jest.fn(() => ({ issues: [], hardErrors: [], valid: true })),
    persistConformanceIssues: jest.fn(async () => undefined),
    isTypelessOnlyHardError: jest.requireActual('../src/domain/conformance/service').isTypelessOnlyHardError
  }),
  HARD_ERROR_CODES: []
}));
jest.mock('../src/domain/concept-meta/service', () => ({
  // Real contentHash is exported by the 2.9.2 writer; the mock is
  // body-dependent so the slug-collision tests are deterministic.
  createConceptMetaService: () => ({
    contentHash: jest.fn((body) => `H${String(body).length}`),
    getConceptMeta: jest.fn(async () => null),
    upsertConceptMeta: jest.fn(async (repo_id, parsed, opts) => ({
      action: 'created',
      doc: {
        repo_id,
        concept_id: parsed.concept_id,
        content_hash: `hash-${parsed.concept_id}`,
        index_status: 'parsed',
        ...opts
      }
    }))
  })
}));
jest.mock('../src/domain/pii/service', () => ({
  createPiiService: () => ({
    scanConcept: jest.fn(async (repo_id, concept_id) => ({
      repo_id,
      concept_id,
      pii_state: 'clean',
      pii_hits_summary: {}
    }))
  })
}));
jest.mock('../src/domain/service-token/client', () => ({
  createServiceTokenClient: () => ({
    authedAxios: { get: jest.fn(), post: jest.fn(async () => ({ status: 202, data: { file_id: 'file-x' } })) }
  })
}));
jest.mock('../src/domain/repository/service', () => ({
  createRepositoryService: () => ({
    getById: jest.fn(async (repo_id) => ({
      repo_id,
      domain: 'social',
      graph_name: `OKF_${repo_id}`,
      version: 3,
      okf_tag: 'okf:v3',
      lifecycle_state: 'register'
    })),
    ingestBundleMetadata: jest.fn(async () => ({ ok: true }))
  })
}));
jest.mock('../src/domain/audit/service', () => ({
  createAuditService: () => ({
    writeAudit: jest.fn().mockResolvedValue(null)
  })
}));
// The repo-level LLM curation pass — mocked so the async-curation test can
// gate it (the per-concept curation composes inside ingest-service itself
// and does not touch this module). The default mirrors the real service's
// mode rule (llm|hybrid pass through; anything else is heuristics) because
// the audit row nests the pass summary under its METHOD key.
jest.mock('../src/domain/llm-curation/service', () => ({
  createLlmCuration: () => ({
    curateRepoConcepts: jest.fn(async (repo, { classification } = {}) => ({
      method: classification === 'llm' || classification === 'hybrid' ? classification : 'heuristics',
      total: 0,
      curated: 0,
      pre_labelled: 0,
      labeled: 0,
      described: 0,
      typed: 0,
      fallbacks: 0
    }))
  })
}));

const matter = require('gray-matter');
const composition = require('../src/host/composition');
const ingestService = composition.ingestService;
const parserService = composition.parserService;
const conformanceService = composition.conformanceService;
const conceptMeta = composition.conceptMetaService;
const piiService = composition.piiService;
const repositoryService = composition.repositoryService;
const { logger } = require('../shared-lib/logger');

const { authedAxios } = composition.serviceToken;

const REPO = '11111111-2222-3333-4444-555555555555';
const ACTOR = { sub: 'steward-1', name: 'Steward', source_ip: '127.0.0.1' };
const conceptInput = (name, extra = {}) => ({ frontmatter: { title: name }, body: `# ${name}\nBody text.`, ...extra });

// The bundle doc-repo client, spied so the born-Ingested badge tests can
// observe the status flip (the composition memoizes the client — this is
// the dep the ingest service holds).
const docRepoClient = composition.docRepoClient;

describe('born-Ingested bundle badge (issue #1732)', () => {
  beforeEach(() => jest.clearAllMocks());
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function zipWith(concepts) {
    const AdmZip = require('adm-zip');
    const zip = new AdmZip();
    for (const c of concepts) zip.addFile(c.path, Buffer.from(c.body));
    return zip.toBuffer().toString('base64');
  }

  function storeBundle(fileId) {
    jest.spyOn(docRepoClient, 'ingestBundle').mockResolvedValue({ data: { file_id: fileId } });
    return jest.spyOn(docRepoClient, 'patchFileStatus');
  }

  test('a wholly FAILED import (every concept errored) does NOT stamp the bundle Ingested — it stays Pending with its error rows', async () => {
    // `enqueued === 0` alone also holds when EVERY concept failed — stamping
    // the bundle Ingested then lies (nothing was ever ingested) and the D1
    // gate loses the marker the stale-Pending reconcile reads at mint.
    const patchSpy = storeBundle('bundle-failed');
    parserService.parseConcept.mockRejectedValueOnce(new Error('bad frontmatter'));
    const summary = await ingestService.ingestRepoConcepts(
      REPO,
      { zip: zipWith([{ path: 'f1.md', body: '# A\nBody.' }]) },
      ACTOR
    );
    if (summary._curationDone) await summary._curationDone;

    expect(summary.enqueued).toBe(0);
    expect(summary.enqueue_errors.length).toBeGreaterThan(0);
    expect(summary.success).toBe(false);
    expect(patchSpy).not.toHaveBeenCalled();
  });

  test('the zip import threads its stored bundle_file_id onto every meta row (#1721)', async () => {
    // The mirror target identity: the import knows the file_id it stored
    // (summary.bundle_file_id) BEFORE the concepts are enqueued — the drain
    // must never re-resolve the repo's NEWEST bundle (a concurrent import of
    // the same repo would cross the mirrors).
    storeBundle('bundle-t17');
    const summary = await ingestService.ingestRepoConcepts(
      REPO,
      {
        zip: zipWith([
          { path: 'a.md', body: '# A\nBody.' },
          { path: 'b.md', body: '# B\nBody.' }
        ])
      },
      ACTOR
    );
    if (summary._curationDone) await summary._curationDone;

    expect(summary.enqueued).toBe(2);
    const optsList = conceptMeta.upsertConceptMeta.mock.calls.map((c) => c[2]);
    expect(optsList.length).toBe(2);
    for (const opts of optsList) expect(opts.bundle_file_id).toBe('bundle-t17');
  });

  test('a non-zip import (concepts[]) carries bundle_file_id null (legacy shape)', async () => {
    await ingestService.ingestRepoConcepts(REPO, { concepts: [conceptInput('NoZip')] }, ACTOR);
    const opts = conceptMeta.upsertConceptMeta.mock.calls[0][2];
    expect(opts.bundle_file_id).toBeNull();
  });

  test('an all-dedup-skipped import (nothing in flight, nothing failed) still stamps the bundle Ingested', async () => {
    // The 2026-08-30 brick: a re-import whose concepts were ALL dedup-skipped
    // has nothing in flight — the badge stays the intent; only the FAILED
    // shape is excluded.
    const patchSpy = storeBundle('bundle-dedup');
    conceptMeta.getConceptMeta.mockResolvedValueOnce({
      concept_id: 'dup',
      content_hash: 'MATCH',
      index_status: 'indexed'
    });
    conceptMeta.contentHash.mockReturnValueOnce('MATCH');
    const summary = await ingestService.ingestRepoConcepts(
      REPO,
      { zip: zipWith([{ path: 'f1.md', body: '# A\nBody.' }]) },
      ACTOR
    );
    if (summary._curationDone) await summary._curationDone;

    expect(summary.enqueued).toBe(0);
    expect(summary.enqueue_errors).toEqual([]);
    expect(summary.skipped_dedup).toBe(1);
    expect(patchSpy).toHaveBeenCalledWith('bundle-dedup', { dataprep: { status: 'Ingested' } }, expect.anything());
  });
});

describe('ingestService.ingestRepoConcepts (ADR-021 4a–4f)', () => {
  beforeEach(() => jest.clearAllMocks());

  test('happy path: per-concept sequence in order, 202-ready summary', async () => {
    const summary = await ingestService.ingestRepoConcepts(
      REPO,
      { concepts: [conceptInput('Alpha'), conceptInput('Beta')] },
      ACTOR
    );

    expect(summary).toMatchObject({
      repo_id: REPO,
      total: 2,
      parsed: 2,
      enqueued: 2,
      skipped_dedup: 0,
      pii: { clean: 2, hit: 0, error: 0 },
      enqueue_errors: [],
      not_found: [],
      success: true
    });
    // Order: parse → full upsert → validate+persist → scan → enqueue, per concept
    expect(parserService.parseConcept).toHaveBeenCalledTimes(2);
    expect(conceptMeta.upsertConceptMeta).toHaveBeenCalledTimes(2);
    expect(conformanceService.validateConcept).toHaveBeenCalledTimes(2);
    expect(conformanceService.persistConformanceIssues).toHaveBeenCalledTimes(2);
    expect(piiService.scanConcept).toHaveBeenCalledTimes(2);
    // Story 4.8-amend (content-only): NO doc-repo POST for a concept — the meta row
    // is the queue; the worker POSTs to dataprep directly.
    expect(authedAxios.post).not.toHaveBeenCalled();
  });

  test('4b FULL upsert happens BEFORE 4c conformance persist (the clobber-proof order)', async () => {
    await ingestService.ingestRepoConcepts(REPO, { concepts: [conceptInput('Order')] }, ACTOR);
    const upsertOrder = conceptMeta.upsertConceptMeta.mock.invocationCallOrder[0];
    const persistOrder = conformanceService.persistConformanceIssues.mock.invocationCallOrder[0];
    expect(upsertOrder).toBeLessThan(persistOrder);
    // Full input to the writer (has frontmatter AND body — NOT the minimal stub)
    const writerInput = conceptMeta.upsertConceptMeta.mock.calls[0][1];
    expect(writerInput.frontmatter).toBeDefined();
    expect(writerInput.body).toBeDefined();
  });

  test('derives ACL labels from the repo (t:domain r:repo d:domain — D-A), caller labels, then the minted okf:v tag (content-only: rides the meta row)', async () => {
    await ingestService.ingestRepoConcepts(
      REPO,
      { labels: ['Service Directory'], concepts: [conceptInput('Acl')] },
      ACTOR
    );
    // Story 4.8-amend: NO doc-repo POST for a concept — the labels + graph + version
    // ride the 4b meta upsert (ingest_labels) for the worker to POST to dataprep.
    expect(authedAxios.post).not.toHaveBeenCalled();
    const opts = conceptMeta.upsertConceptMeta.mock.calls[0][2];
    expect(opts.ingest_labels).toEqual([`t:social`, `r:${REPO}`, `d:social`, 'Service Directory', 'okf:v3']);
    expect(opts.bundle_version).toBe(3); // Story 2.9.7: version rides the meta row → chunk docs
  });

  test('ACL-prefixed AND caller okf:v tags are STRIPPED + warned (sole-injector invariant)', async () => {
    await ingestService.ingestRepoConcepts(
      REPO,
      {
        labels: ['t:evil', 'r:evil', 'd:evil', 'T:EVIL', 'okf:v99', 'Service Directory'],
        concepts: [conceptInput('Acl')]
      },
      ACTOR
    );
    const opts = conceptMeta.upsertConceptMeta.mock.calls[0][2];
    expect(opts.ingest_labels).toEqual([`t:social`, `r:${REPO}`, `d:social`, 'Service Directory', 'okf:v3']);
    expect(logger.warn).toHaveBeenCalledWith(
      'Caller-supplied ACL/version-tag labels stripped (sole-injector invariant)',
      expect.objectContaining({
        repo_id: REPO,
        stripped: expect.arrayContaining(['t:evil', 'r:evil', 'd:evil', 'T:EVIL', 'okf:v99'])
      })
    );
  });

  test('unminted repo (no version/okf_tag) → no tag in labels, bundle_version null (legacy shape)', async () => {
    const repoService = repositoryService;
    repoService.getById.mockResolvedValueOnce({
      repo_id: REPO,
      domain: 'social',
      graph_name: `OKF_${REPO}`,
      version: null,
      okf_tag: null
    });
    await ingestService.ingestRepoConcepts(REPO, { concepts: [conceptInput('NoV')] }, ACTOR);
    const opts = conceptMeta.upsertConceptMeta.mock.calls[0][2];
    expect(opts.ingest_labels).toEqual([`t:social`, `r:${REPO}`, `d:social`]);
    expect(opts.bundle_version).toBeNull();
  });

  test('threads bundle_version from repo.version (D-B) into the writer opts', async () => {
    await ingestService.ingestRepoConcepts(REPO, { concepts: [conceptInput('V')] }, ACTOR);
    const opts = conceptMeta.upsertConceptMeta.mock.calls[0][2];
    expect(opts.bundle_version).toBe(3);
  });

  test('dedup (4e): PRE-upsert doc with unchanged hash + index_status=indexed → enqueue SKIPPED (review fix)', async () => {
    // The stored (pre-upsert) doc: indexed with the hash the NEW body produces.
    conceptMeta.getConceptMeta.mockResolvedValueOnce({
      concept_id: 'dup',
      content_hash: 'MATCH',
      index_status: 'indexed'
    });
    conceptMeta.contentHash.mockImplementationOnce(() => 'MATCH'); // the only call in this test is the 4e compare
    const summary = await ingestService.ingestRepoConcepts(REPO, { concepts: [conceptInput('Dup')] }, ACTOR);
    expect(summary.skipped_dedup).toBe(1);
    expect(summary.enqueued).toBe(0);
    expect(authedAxios.post).not.toHaveBeenCalled();
    expect(conceptMeta.getConceptMeta).toHaveBeenCalledWith(REPO, 'dup');
  });

  test('dedup (4e): CHANGED hash on an indexed concept → still enqueues (re-index needed)', async () => {
    conceptMeta.getConceptMeta.mockResolvedValueOnce({
      concept_id: 'concepts/chg',
      content_hash: 'OLD-HASH',
      index_status: 'indexed'
    });
    const summary = await ingestService.ingestRepoConcepts(REPO, { concepts: [conceptInput('Chg')] }, ACTOR);
    expect(summary.skipped_dedup).toBe(0);
    expect(summary.enqueued).toBe(1);
  });

  test('re-ingest of a parsed (not indexed) concept still enqueues (dedup cannot fire pre-2.9.4)', async () => {
    conceptMeta.getConceptMeta.mockResolvedValueOnce({
      concept_id: 'concepts/re',
      content_hash: 'H22', // same as the new body's mock hash — but NOT indexed
      index_status: 'parsed'
    });
    const summary = await ingestService.ingestRepoConcepts(REPO, { concepts: [conceptInput('Re')] }, ACTOR);
    expect(summary.enqueued).toBe(1);
    expect(summary.skipped_dedup).toBe(0);
  });

  test('no pre-existing doc → no dedup read hazard (getConceptMeta null)', async () => {
    conceptMeta.getConceptMeta.mockResolvedValueOnce(null);
    const summary = await ingestService.ingestRepoConcepts(REPO, { concepts: [conceptInput('New')] }, ACTOR);
    expect(summary.enqueued).toBe(1);
    expect(summary.created).toBe(1);
  });

  test('per-concept isolation: a meta-upsert failure records the error, others proceed', async () => {
    conceptMeta.upsertConceptMeta.mockRejectedValueOnce(new Error('arango down'));
    const summary = await ingestService.ingestRepoConcepts(
      REPO,
      { concepts: [conceptInput('Bad'), conceptInput('Good')] },
      ACTOR
    );
    expect(summary.enqueued).toBe(1);
    expect(summary.enqueue_errors).toHaveLength(1);
    expect(summary.enqueue_errors[0].concept_id).toBe('bad');
    expect(summary.enqueue_errors[0].stage).toBe('meta_upsert');
  });

  test('4a parse isolation (review fix): a PARSE_ERROR records {stage:"parse"} and the request STAYS 202', async () => {
    const parseErr = Object.assign(new Error('Malformed frontmatter: bad yaml'), {
      code: 'PARSE_ERROR',
      status: 400
    });
    jest.spyOn(parserService, 'parseConcept').mockRejectedValueOnce(parseErr);
    const summary = await ingestService.ingestRepoConcepts(
      REPO,
      { concepts: [conceptInput('Broken'), conceptInput('Fine')] },
      ACTOR
    );
    expect(summary.total).toBe(2);
    expect(summary.parsed).toBe(1);
    expect(summary.enqueued).toBe(1);
    expect(summary.enqueue_errors).toEqual([
      { concept_id: 'broken.md', stage: 'parse', error: 'Malformed frontmatter: bad yaml' }
    ]);
    expect(summary.success).toBe(true); // partial, not total failure
  });

  test('PII fail-closed CONTINUES: an unexpected scan throw is isolated, not fatal', async () => {
    piiService.scanConcept.mockRejectedValueOnce(new Error('scan exploded'));
    const summary = await ingestService.ingestRepoConcepts(
      REPO,
      { concepts: [conceptInput('P'), conceptInput('Q')] },
      ACTOR
    );
    expect(summary.total).toBe(2);
    expect(summary.pii.error).toBe(1);
    expect(summary.enqueued).toBe(2); // the errored concept STILL enqueues (state recorded, publish gate blocks later)
  });

  test('audit row written (actor = sub string) — carries the per-bundle totals', async () => {
    const { writeAudit } = composition.auditService;
    await ingestService.ingestRepoConcepts(REPO, { concepts: [conceptInput('Aud')] }, ACTOR);
    expect(writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'repo.import',
        actor: 'steward-1',
        actor_name: ACTOR.name,
        repo_id: REPO,
        source_ip: '127.0.0.1',
        description: expect.stringContaining('Imported 1 concept(s)'),
        details: expect.objectContaining({
          total: 1,
          enqueued: 1,
          skipped_dedup: 0,
          rejected: 0,
          error_count: 0
        })
      })
    );
  });

  test('2-9-5 surfacing: last_ingest_summary written to the repo doc (capped errors)', async () => {
    const mockDb = require('../shared-lib/db-connection-service').__mockDb;
    const repoCol = mockDb.collection('okf_repositories');
    const realUpdate = repoCol.update.getMockImplementation();
    const updates = [];
    repoCol.update.mockImplementation(async (id, patch) => {
      updates.push({ id, patch });
      return realUpdate(id, patch);
    });
    // A partial ingest: one concept parses, one fails at 4a.
    parserService.parseConcept
      .mockResolvedValueOnce({
        concept_id: 'concepts/ok',
        repo_id: REPO,
        frontmatter: { title: 'T', type: 'service' },
        body: 'ok',
        links: []
      })
      .mockRejectedValueOnce(new Error('yaml explosion'));
    const summary = await ingestService.ingestRepoConcepts(
      REPO,
      { concepts: [conceptInput('Ok'), conceptInput('Bad')] },
      ACTOR
    );
    expect(summary.success).toBe(true); // partial 202 contract
    const surf = updates.find((u) => u.patch && u.patch.last_ingest_summary);
    expect(surf).toMatchObject({ id: REPO });
    expect(surf.patch.last_ingest_summary).toMatchObject({
      total: 2,
      parsed: 1,
      enqueued: 1,
      error_count: 1,
      errors: [{ concept_id: 'bad.md', stage: 'parse', error: 'yaml explosion' }]
    });
  });

  test('OKF_INGEST_MAX_CONCEPTS bound: above the cap → VALIDATION-style error', async () => {
    const tooMany = Array.from({ length: 3 }, (_, i) => conceptInput(`C${i}`));
    await expect(ingestService._ingestWithCap(REPO, { concepts: tooMany }, ACTOR, 2)).rejects.toMatchObject({
      code: 'TOO_MANY_CONCEPTS',
      status: 400
    });
  });

  test('file_ids mode: inputs fetched via discoverRepoFiles; missing ids surface in not_found (review fix)', async () => {
    piiService.discoverRepoFiles = jest.fn(async () => [
      { concept_id: 'f1', frontmatter: {}, body: '# x', file_id: 'f1' }
    ]);
    const summary = await ingestService.ingestRepoConcepts(REPO, { file_ids: ['f1', 'nope'] }, ACTOR);
    expect(summary.total).toBe(1);
    expect(summary.enqueued).toBe(1);
    expect(summary.not_found).toEqual(['nope']);
  });

  test('discover must be STRICTLY true — a truthy non-boolean is a 400 (review fix)', async () => {
    piiService.discoverRepoFiles = jest.fn(async () => []);
    await expect(ingestService.ingestRepoConcepts(REPO, { discover: 'yes' }, ACTOR)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      status: 400
    });
    expect(piiService.discoverRepoFiles).not.toHaveBeenCalled();
  });

  test('stored-file inputs ALWAYS go through parseConcept (dead skip-branch removed — review fix)', async () => {
    piiService.discoverRepoFiles = jest.fn(async () => [
      // Non-empty frontmatter + concept_id — the shape the deleted branch
      // trusted; it MUST still be re-parsed (frontmatter/links re-derived).
      { concept_id: 'f9', frontmatter: { title: 'Stored' }, body: '# stored body', file_id: 'f9' }
    ]);
    const summary = await ingestService.ingestRepoConcepts(REPO, { discover: true }, ACTOR);
    expect(parserService.parseConcept).toHaveBeenCalledTimes(1);
    const markdown = jest.spyOn(parserService, 'parseConcept').mock.calls[0][0];
    expect(markdown).toContain('# stored body');
    expect(summary.parsed).toBe(1);
    expect(summary.enqueued).toBe(1);
  });

  test('the bundle-zip store POST carries a 30s timeout (review fix)', async () => {
    const AdmZip = require('adm-zip');
    const zip = new AdmZip();
    zip.addFile('tmo.md', Buffer.from('# Tmo'));
    await ingestService.ingestRepoConcepts(REPO, { zip: zip.toBuffer().toString('base64') }, ACTOR);
    expect(authedAxios.post.mock.calls[0][2]).toEqual({ timeout: 30000 });
  });

  test('the bundle-zip doc lands BEFORE the first concept becomes claimable (issue #1709)', async () => {
    const AdmZip = require('adm-zip');
    const zip = new AdmZip();
    zip.addFile('c.md', Buffer.from('# C'));
    await ingestService.ingestRepoConcepts(REPO, { zip: zip.toBuffer().toString('base64') }, ACTOR);

    const bundleCall = authedAxios.post.mock.calls.findIndex((c) => String(c[0]).includes('ingest-bundle'));
    expect(bundleCall).toBeGreaterThanOrEqual(0);

    // A concept becomes claimable when its meta row turns 'parsed' — the
    // ingest worker drains it from that moment. dataprep's bundle-log mirror
    // resolves the repo's bundle by (repo_id, is_bundle=true) and CACHES the
    // first answer it gets, so a drain that starts before the bundle doc
    // exists resolves the PREVIOUS import's bundle and mirrors this run's
    // stage rows into it — the admin Ingestion Log of the current bundle
    // stays empty. The bundle doc must therefore land first.
    const bundleOrder = authedAxios.post.mock.invocationCallOrder[bundleCall];
    const firstClaimableOrder = conceptMeta.upsertConceptMeta.mock.invocationCallOrder[0];
    expect(bundleOrder).toBeLessThan(firstClaimableOrder);
  });

  test('the user-zip import declares source=user-import — it must never hit the doc-repo reuse guard (round 28)', async () => {
    const AdmZip = require('adm-zip');
    const zip = new AdmZip();
    zip.addFile('src.md', Buffer.from('# Src'));
    await ingestService.ingestRepoConcepts(REPO, { zip: zip.toBuffer().toString('base64') }, ACTOR);
    const body = authedAxios.post.mock.calls.find((c) => String(c[0]).includes('ingest-bundle'))[1];
    // ROUND 28 (review — ingest-bundle collision): a user-zip import stores
    // its OWN bytes even when the same (repo_id, bundle_version) already
    // holds the publish zip. Dropping this field would let the (unscoped)
    // guard silently substitute the publish zip for the user's bytes.
    expect(body.source).toBe('user-import');
    expect(body.is_bundle).toBe(true);
    expect(body.bundle_version).toBe(3); // repo.version rides along (D-B)
  });

  test('hard conformance error REJECTS the concept — recorded, never enqueued (Story 4.8-amend)', async () => {
    conformanceService.validateConcept.mockReturnValueOnce({
      issues: [{ code: 'MALFORMED_ACTOR', severity: 'error', message: 'Actor must be a non-empty string' }],
      hardErrors: [{ code: 'MALFORMED_ACTOR', severity: 'error' }],
      valid: false
    });
    const summary = await ingestService.ingestRepoConcepts(REPO, { concepts: [conceptInput('Bad')] }, ACTOR);
    expect(summary.rejected).toBe(1);
    expect(summary.enqueued).toBe(0);
    // The reject persists index_status='rejected' via the writer; no enqueue → no files doc.
    const rejectUpsert = conceptMeta.upsertConceptMeta.mock.calls.find(
      (c) => c[2] && c[2].patch && c[2].patch.index_status === 'rejected'
    );
    expect(rejectUpsert).toBeTruthy();
    expect(authedAxios.post).not.toHaveBeenCalled();
  });

  test('W3.2 (#3288, ADR D2): a TYPELESS .md (only MISSING_TYPE hard) SKIPS — never rejected, never enqueued', async () => {
    conformanceService.validateConcept.mockReturnValueOnce({
      issues: [{ code: 'MISSING_TYPE', severity: 'error', message: 'Concept is missing a non-empty "type" field' }],
      hardErrors: [{ code: 'MISSING_TYPE', severity: 'error' }],
      valid: false
    });
    const summary = await ingestService.ingestRepoConcepts(REPO, { concepts: [conceptInput('Readme')] }, ACTOR);
    expect(summary.skipped).toBe(1);
    expect(summary.rejected).toBe(0);
    expect(summary.enqueued).toBe(0);
    // the skip persists index_status='skipped' via the writer
    const skipUpsert = conceptMeta.upsertConceptMeta.mock.calls.find(
      (c) => c[2] && c[2].patch && c[2].patch.index_status === 'skipped'
    );
    expect(skipUpsert).toBeTruthy();
    // the persisted issue is REWRITTEN to warning severity — curator-visible,
    // but excluded from the severity-keyed publish-mint gate
    const persisted = conformanceService.persistConformanceIssues.mock.calls.at(-1)[2];
    expect(persisted[0]).toMatchObject({ code: 'MISSING_TYPE', severity: 'warning' });
    expect(authedAxios.post).not.toHaveBeenCalled();
    // the skipped row is STILL PII-SCANNED — an 'unknown' pii_state on a row
    // that passes the mint gate would 409 the first publish forever
    expect(piiService.scanConcept).toHaveBeenCalledWith(REPO, 'readme', expect.anything(), expect.anything());
  });

  test('W3.2: MISSING_TYPE + another hard error still REJECTS (the skip is the single-hard-error path)', async () => {
    conformanceService.validateConcept.mockReturnValueOnce({
      issues: [
        { code: 'MISSING_TYPE', severity: 'error' },
        { code: 'MALFORMED_ACTOR', severity: 'error' }
      ],
      hardErrors: [
        { code: 'MISSING_TYPE', severity: 'error' },
        { code: 'MALFORMED_ACTOR', severity: 'error' }
      ],
      valid: false
    });
    const summary = await ingestService.ingestRepoConcepts(REPO, { concepts: [conceptInput('Broken')] }, ACTOR);
    expect(summary.rejected).toBe(1);
    expect(summary.skipped).toBe(0);
  });

  test('warning-only conformance still enqueues (recorded, gated at publish)', async () => {
    conformanceService.validateConcept.mockReturnValueOnce({
      issues: [{ code: 'INVALID_STATUS_ENUM', severity: 'warning' }],
      hardErrors: [],
      valid: false
    });
    const summary = await ingestService.ingestRepoConcepts(REPO, { concepts: [conceptInput('Warn')] }, ACTOR);
    expect(summary.rejected).toBe(0);
    expect(summary.enqueued).toBe(1);
  });
});

describe('ingestService slug handling (review fix: collisions + non-Latin)', () => {
  beforeEach(() => jest.clearAllMocks());

  test('duplicate titles in one batch get content-hash suffixes — distinct concept_ids', async () => {
    const a = conceptInput('Same', { body: '# first body' });
    const b = conceptInput('Same', { body: '# second body, longer' });
    const summary = await ingestService.ingestRepoConcepts(REPO, { concepts: [a, b] }, ACTOR);
    expect(summary.total).toBe(2);
    const paths = parserService.parseConcept.mock.calls.map((c) => c[1].path);
    expect(paths[0]).toBe('same.md');
    expect(paths[1]).toMatch(/^same-H\d+\.md$/); // 'H' + body length (contentHash mock)
    expect(new Set(paths).size).toBe(2);
  });

  test('non-Latin title (empty slug) gets a concept-<hash8> slug, not a blanket "concept"', async () => {
    const summary = await ingestService.ingestRepoConcepts(REPO, { concepts: [conceptInput('中文')] }, ACTOR);
    expect(summary.parsed).toBe(1);
    const path = parserService.parseConcept.mock.calls[0][1].path;
    expect(path).toMatch(/^concept-H\d+\.md$/);
  });

  test('explicit path keeps its shape and still uniquifies on in-batch duplicates', async () => {
    const a = { path: 'guides/intro.md', body: '# one' };
    const b = { path: 'guides/intro.md', body: '# two!' };
    await ingestService.ingestRepoConcepts(REPO, { concepts: [a, b] }, ACTOR);
    const paths = parserService.parseConcept.mock.calls.map((c) => c[1].path);
    expect(paths[0]).toBe('guides/intro.md');
    expect(paths[1]).toMatch(/^guides\/intro-H\d+\.md$/);
  });
});

describe('ingestService.markdownFor (review fix: gray-matter serialization)', () => {
  test('colon-containing values round-trip through a real matter parse (the live-confirmed corruption)', () => {
    const md = ingestService.markdownFor({
      frontmatter: { description: 'Two issues: MISSING_TYPE (no type) and BAD_ACTOR_PREFIX.' },
      body: '# Title'
    });
    const parsed = matter(md);
    expect(parsed.data.description).toBe('Two issues: MISSING_TYPE (no type) and BAD_ACTOR_PREFIX.');
    expect(parsed.content.trim()).toBe('# Title');
  });

  test('empty frontmatter emits NO block — a stored file keeps its own frontmatter for 4a', () => {
    const stored = '---\ntitle: Kept\n---\n# Body';
    const md = ingestService.markdownFor({ frontmatter: {}, body: stored });
    expect(md).not.toContain('---\n{}');
    expect(matter(md).data.title).toBe('Kept');
  });

  test('arrays and nested objects serialize as valid YAML', () => {
    const md = ingestService.markdownFor({
      frontmatter: { tags: ['a', 'b'], generated: { by: 'human:steward', at: '2026-08-16T00:00:00Z' } },
      body: 'x'
    });
    const parsed = matter(md);
    expect(parsed.data.tags).toEqual(['a', 'b']);
    expect(parsed.data.generated).toEqual({ by: 'human:steward', at: '2026-08-16T00:00:00Z' });
  });
});

describe('ingestService.maxConceptsFromEnv (review fix: NaN-safe cap)', () => {
  afterEach(() => delete process.env.OKF_INGEST_MAX_CONCEPTS);

  test('unset → default 1000', () => {
    // 1000 since !1081. 200 fired TOO_MANY_CONCEPTS on ordinary large crawls:
    // the cap is checked AFTER the document-ceiling split, so Bali was 999
    // documents in and 1112 concepts out (89 split families) — an operator's
    // "documents I selected" is not the number the cap sees.
    delete process.env.OKF_INGEST_MAX_CONCEPTS;
    expect(ingestService.maxConceptsFromEnv()).toBe(1000);
  });
  test('valid number → that number', () => {
    process.env.OKF_INGEST_MAX_CONCEPTS = '50';
    expect(ingestService.maxConceptsFromEnv()).toBe(50);
  });
  test('garbage → default (never NaN — NaN comparisons are always false)', () => {
    process.env.OKF_INGEST_MAX_CONCEPTS = 'banana';
    expect(ingestService.maxConceptsFromEnv()).toBe(1000);
  });
  test('zero/negative → default (a nonsensical cap is not a cap)', () => {
    process.env.OKF_INGEST_MAX_CONCEPTS = '0';
    expect(ingestService.maxConceptsFromEnv()).toBe(1000);
  });
});

describe('ingestService bundle-zip intake (Story 2.9.5 contract, pulled forward)', () => {
  const AdmZip = require('adm-zip');
  const mdEntry = (name, title) => `---\ntitle: ${title}\ntype: service\n---\n\n# ${title}\n\nBody of ${title}.`;

  const zipB64 = (files) => {
    const zip = new AdmZip();
    for (const [name, content] of Object.entries(files)) zip.addFile(name, Buffer.from(content));
    return zip.toBuffer().toString('base64');
  };

  test('FOLDERED zip intake: concept ids are basenames, never folder paths (2026-08-30)', async () => {
    // A bundle stored under an internal folder (kenya-okf/concepts/*.md) used to
    // mint ids WITH slashes — dataprep could not save them (nested dirs) and the
    // concepts never drained, bricking publish. Folder structure is presentation.
    const b64 = zipB64({
      'kenya-okf/concepts/ecitizen-digital-payments.md': '# eCitizen\n\nbody',
      'kenya-okf/index.md': '# Kenya\n\nindex'
    });
    const summary = await ingestService.ingestRepoConcepts(REPO, { zip: b64 }, ACTOR);
    expect(summary.parsed).toBe(2);
    const ids = conceptMeta.upsertConceptMeta.mock.calls.map((c) => c[1].concept_id);
    expect(ids).toContain('ecitizen-digital-payments');
    expect(ids).toContain('index');
    expect(ids.some((id) => String(id).includes('/'))).toBe(false);
  });

  test('COLLIDING basenames across folders: second gets a hash suffix (never silently merged)', async () => {
    const b64 = zipB64({ 'v1/index.md': '# One', 'v2/index.md': '# Two' });
    const summary = await ingestService.ingestRepoConcepts(REPO, { zip: b64 }, ACTOR);
    expect(summary.parsed).toBe(2);
    const ids = conceptMeta.upsertConceptMeta.mock.calls.map((c) => c[1].concept_id);
    expect(ids.filter((id) => String(id).startsWith('index')).length).toBe(2);
  });

  beforeEach(() => jest.clearAllMocks());

  test('zip of .md concepts → one concept per entry, full markdown preserved for 4a', async () => {
    const b64 = zipB64({
      'index.md': mdEntry('index', 'Government Services KB'),
      'service_directory.md': mdEntry('service_directory', 'Service Directory')
    });
    const summary = await ingestService.ingestRepoConcepts(REPO, { zip: b64 }, ACTOR);
    expect(summary).toMatchObject({ total: 2, parsed: 2, enqueued: 2, enqueue_errors: [] });
    // Story 4.8-amend (content-only): NO doc-repo POST for a concept — the concepts
    // stay at index_status='parsed' for the worker; the ONLY doc-repo artifact is
    // the 4g bundle-zip store (is_bundle) — the zip itself as a file doc.
    const postCalls = authedAxios.post.mock.calls;
    expect(postCalls).toHaveLength(1); // only the bundle-zip store
    const bundleCall = postCalls[0];
    expect(bundleCall[1]).toMatchObject({
      is_bundle: true,
      // Born-right naming: the default mock repo (no name → slug 'repo',
      // version 3, register) builds content for v4.
      graph_name: 'OKF_repo_v4',
      bundle: b64,
      originalFileName: 'repo-bundle.zip'
    });
    // the parser receives the ENTRY'S OWN markdown (frontmatter intact, not re-serialized)
    const firstMarkdown = jest.spyOn(parserService, 'parseConcept').mock.calls[0][0];
    expect(firstMarkdown).toContain('title: Government Services KB');
    expect(firstMarkdown).toContain('# Government Services KB');
    // the concept bodies + labels are persisted on the meta row (4b) for the worker
    const opts = conceptMeta.upsertConceptMeta.mock.calls[0][2];
    expect(opts.ingest_labels).toBeDefined();
  });

  test('zip junk filtered: directories, __MACOSX/, dotfiles, non-.md entries ignored', async () => {
    const b64 = zipB64({
      'concepts/': '',
      'ok.md': mdEntry('ok', 'Ok'),
      '__MACOSX/junk.md': 'junk',
      '.DS_Store': 'junk',
      'image.png': 'junk',
      'notes.txt': 'junk'
    });
    const summary = await ingestService.ingestRepoConcepts(REPO, { zip: b64 }, ACTOR);
    expect(summary.total).toBe(1);
    expect(summary.enqueued).toBe(1);
  });

  test('W3.1 (#3288, SPEC §3.1): log.md is RESERVED at every level — never a concept, never an error', async () => {
    const b64 = zipB64({
      'log.md': '# Run log\n\nnot a concept',
      'docs/log.md': '# Run log',
      'deep/nested/log.md': '# Run log',
      'ok.md': mdEntry('ok', 'Ok')
    });
    const summary = await ingestService.ingestRepoConcepts(REPO, { zip: b64 }, ACTOR);
    expect(summary.total).toBe(1);
    const ids = conceptMeta.upsertConceptMeta.mock.calls.map((c) => c[1].concept_id);
    expect(ids).toEqual(['ok']);
    // no issue rows for the reserved file — it simply is not there
    expect(conformanceService.persistConformanceIssues.mock.calls.map((c) => c[1])).toEqual(['ok']);
  });

  test('W3.1: a zip of ONLY log.md is an empty bundle (VALIDATION_ERROR, not a silent success)', async () => {
    const b64 = zipB64({ 'log.md': '# log', 'sub/log.md': '# log' });
    await expect(ingestService.ingestRepoConcepts(REPO, { zip: b64 }, ACTOR)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR'
    });
  });

  test('zip with NO .md entries → 400 VALIDATION_ERROR', async () => {
    const b64 = zipB64({ 'a.png': 'x', 'b.txt': 'y' });
    await expect(ingestService.ingestRepoConcepts(REPO, { zip: b64 }, ACTOR)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      status: 400
    });
  });

  test('corrupt zip base64 → 400 BAD_ZIP', async () => {
    await expect(ingestService.ingestRepoConcepts(REPO, { zip: 'aGVsbG8=' }, ACTOR)).rejects.toMatchObject({
      code: 'BAD_ZIP',
      status: 400
    });
  });

  test('DUPLICATE .md entry paths are detected (input integrity — ambiguous bundle)', () => {
    // adm-zip's own writer dedups same-name adds, so crafted duplicates come
    // from FOREIGN zip tools' central directories — the guard is pure logic,
    // tested directly (the service rejects with VALIDATION_ERROR when it fires).
    expect(ingestService.findDuplicateEntryNames(['a.md', 'b.md', 'a.md', 'b.md', 'c.md'])).toEqual(['a.md', 'b.md']);
    expect(ingestService.findDuplicateEntryNames(['a.md', 'b.md'])).toEqual([]);
    expect(ingestService.findDuplicateEntryNames([])).toEqual([]);
  });

  test('zip above the entry cap → 400 TOO_MANY_CONCEPTS', async () => {
    const files = {};
    for (let i = 0; i < 3; i += 1) files[`c${i}.md`] = mdEntry(`c${i}`, `C${i}`);
    await expect(ingestService._ingestWithCap(REPO, { zip: zipB64(files) }, ACTOR, 2)).rejects.toMatchObject({
      code: 'TOO_MANY_CONCEPTS',
      status: 400
    });
  });

  test('zip above the decompressed-size cap → 400 ZIP_TOO_LARGE', async () => {
    process.env.OKF_INGEST_MAX_ZIP_BYTES = '10';
    try {
      const b64 = zipB64({ 'big.md': mdEntry('big', 'x'.repeat(200)) });
      await expect(ingestService.ingestRepoConcepts(REPO, { zip: b64 }, ACTOR)).rejects.toMatchObject({
        code: 'ZIP_TOO_LARGE',
        status: 400
      });
    } finally {
      delete process.env.OKF_INGEST_MAX_ZIP_BYTES;
    }
  });
});

describe('IMPORT CONCURRENCY (perf — David 2026-09-05: importing must be much faster)', () => {
  test('OKF_IMPORT_CONCURRENCY=2 imports every concept with an exact summary (parallel folds)', async () => {
    process.env.OKF_IMPORT_CONCURRENCY = '2';
    piiService.scanConcept.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve({ pii_state: 'clean' }), 20))
    );
    const concepts = ['Alpha', 'Beta', 'Gamma', 'Delta'].map((t) => conceptInput(t));
    const summary = await ingestService.ingestRepoConcepts(REPO, { concepts }, ACTOR);
    delete process.env.OKF_IMPORT_CONCURRENCY;
    expect(summary.total).toBe(4);
    expect(summary.parsed).toBe(4);
    expect(summary.created).toBe(4);
    expect(summary.enqueued).toBe(4);
    expect(summary.pii).toEqual({ clean: 4, hit: 0, error: 0 });
    expect(summary.enqueue_errors).toEqual([]);
  });

  test('default (unset) stays SEQUENTIAL — summary identical to the historical shape', async () => {
    piiService.scanConcept.mockResolvedValue({ pii_state: 'clean' });
    const summary = await ingestService.ingestRepoConcepts(
      REPO,
      { concepts: [conceptInput('One'), conceptInput('Two')] },
      ACTOR
    );
    expect(summary.total).toBe(2);
    expect(summary.enqueued).toBe(2);
  });
});

describe('TYPE INFERENCE contract (David 2026-09-05 — categorization at import)', () => {
  test('classification request types an UNTYPED concept through the pool (4b persists it)', async () => {
    conceptMeta.upsertConceptMeta.mockClear(); // my describe has no beforeEach — clear the accumulated calls
    parserService.parseConcept.mockImplementation(async (markdown, ctx) => ({
      concept_id: ctx.path.replace(/.md$/, ''),
      repo_id: ctx.repo_id,
      path: ctx.path,
      frontmatter: { title: 'Battle of Waterloo' }, // NO type — the placeholder class
      body: '# Battle of Waterloo\nThe battle ended the war in 1815.',
      sources: [],
      links: []
    }));
    await ingestService.ingestRepoConcepts(
      REPO,
      { concepts: [conceptInput('Waterloo')], classification: 'heuristics' },
      ACTOR
    );
    const written = conceptMeta.upsertConceptMeta.mock.calls[0][1];
    expect(written.frontmatter.type).toBe('event');
  });

  test('an AUTHORIAL type is replaced by the taxonomy verdict at import (David 2026-09-08)', async () => {
    conceptMeta.upsertConceptMeta.mockClear();
    parserService.parseConcept.mockImplementation(async (markdown, ctx) => ({
      concept_id: ctx.path.replace(/.md$/, ''),
      repo_id: ctx.repo_id,
      path: ctx.path,
      frontmatter: { title: 'Some Event', type: 'entity' },
      body: 'The war of 1883 founding treaty.',
      sources: [],
      links: []
    }));
    await ingestService.ingestRepoConcepts(
      REPO,
      { concepts: [conceptInput('Authored')], classification: 'llm' },
      ACTOR
    );
    const written = conceptMeta.upsertConceptMeta.mock.calls[0][1];
    // TYPE TAXONOMY: the type is ALWAYS topic|entity|process|event|source —
    // the content's verdict replaces the authorial label.
    expect(['topic', 'entity', 'process', 'event', 'source']).toContain(written.frontmatter.type);
  });
});

// ── D-G (#985): curation provenance — David's activity-log ruling ──
describe('ingestService curation provenance (D-G #985)', () => {
  beforeEach(() => jest.clearAllMocks());

  test('curation {method, resolved_by, label_source} is attached and sent to the meta upsert', async () => {
    jest.spyOn(parserService, 'parseConcept').mockImplementation(async (markdown, ctx) => ({
      concept_id: ctx.path.replace(/.md$/, ''),
      repo_id: ctx.repo_id,
      path: ctx.path,
      frontmatter: { title: 'Some Event' }, // no type -> heuristic classification runs
      body: 'The war of 1883 founding treaty.',
      sources: [],
      links: []
    }));
    await ingestService.ingestRepoConcepts(
      REPO,
      { concepts: [conceptInput('Evt')], classification: 'heuristics' },
      ACTOR
    );
    const written = conceptMeta.upsertConceptMeta.mock.calls[0][1];
    expect(written.curation).toMatchObject({
      method: 'heuristics',
      resolved_by: 'heuristics',
      label_source: 'none'
    });
  });

  test('the authorial type is REPLACED by the taxonomy verdict; authorial labels stay author-sourced (David 2026-09-08)', async () => {
    jest.spyOn(parserService, 'parseConcept').mockImplementation(async (markdown, ctx) => ({
      concept_id: ctx.path.replace(/.md$/, ''),
      repo_id: ctx.repo_id,
      path: ctx.path,
      frontmatter: { title: 'Some Event', type: 'entity', labels: ['t:9'] },
      body: 'The war of 1883 founding treaty.',
      sources: [],
      links: []
    }));
    await ingestService.ingestRepoConcepts(
      REPO,
      { concepts: [conceptInput('Authored')], classification: 'llm' },
      ACTOR
    );
    const written = conceptMeta.upsertConceptMeta.mock.calls[0][1];
    // TYPE TAXONOMY: the import-time engine classifies EVERY concept — the
    // old authorial 'entity' is replaced by the content's verdict.
    expect(['topic', 'entity', 'process', 'event', 'source']).toContain(written.frontmatter.type);
    expect(written.frontmatter.type).toBe('event'); // the war/treaty body classifies as event
    expect(written.curation).toMatchObject({
      method: 'llm', // the REQUESTED strategy is recorded
      label_source: 'author' // authorial LABELS are still author-sourced
    });
  });

  test('summary folds curation_counts and the audit row carries method + counts', async () => {
    jest.spyOn(parserService, 'parseConcept').mockImplementation(async (markdown, ctx) => ({
      concept_id: ctx.path.replace(/.md$/, ''),
      repo_id: ctx.repo_id,
      path: ctx.path,
      frontmatter: { title: 'X' }, // heuristics classify
      body: 'The war of 1883 founding treaty.',
      sources: [],
      links: []
    }));
    const { writeAudit } = composition.auditService;
    const summary = await ingestService.ingestRepoConcepts(
      REPO,
      { concepts: [conceptInput('A'), conceptInput('B')], classification: 'heuristics' },
      ACTOR
    );
    expect(summary.curation_counts).toEqual({ heuristics: 2 });
    const row = writeAudit.mock.calls.map((c) => c[0]).find((r) => r.action === 'repo.import');
    expect(row.details.curation.method).toBe('heuristics');
    expect(row.details.curation.counts).toEqual({ heuristics: 2 });
    expect(row.details.curation.heuristics).toMatchObject({ labeled: 0, fallbacks: 0 });
    expect(row.description).toContain('curation method: heuristics (heuristics=2)');
    expect(row.description).toContain('curation pass (heuristics): labeled=0');
  });

  test('no classification requested -> no curation, audit row unchanged in shape', async () => {
    jest.spyOn(parserService, 'parseConcept').mockImplementation(async (markdown, ctx) => ({
      concept_id: ctx.path.replace(/.md$/, ''),
      repo_id: ctx.repo_id,
      path: ctx.path,
      frontmatter: { title: 'X' },
      body: 'Body.',
      sources: [],
      links: []
    }));
    const { writeAudit } = composition.auditService;
    const summary = await ingestService.ingestRepoConcepts(REPO, { concepts: [conceptInput('C')] }, ACTOR);
    expect(summary.curation_counts).toEqual({});
    expect(conceptMeta.upsertConceptMeta.mock.calls[0][1].curation).toBeUndefined();
    const row = writeAudit.mock.calls.map((c) => c[0]).find((r) => r.action === 'repo.import');
    expect(row.details.curation.method).toBeNull();
    expect(row.description).not.toContain('curation method');
  });

  test('llm curation runs in the BACKGROUND: the 202 returns while the pass is still running (the 504, 2026-11-03)', async () => {
    // Live: a 344-concept zip took 2m07s of request time because the import
    // awaited the LLM curation pass — past the gateway timeout — while the
    // import itself had succeeded server-side long before. The response must
    // no longer wait: rows stored -> 202 with curation flagged `running`;
    // the pass continues detached and the caller can await its tail.
    const llmCuration = composition.llmCuration;
    let release;
    const gate = new Promise((r) => {
      release = r;
    });
    llmCuration.curateRepoConcepts.mockImplementation(() =>
      gate.then(() => ({ method: 'llm', total: 2, curated: 2, labeled: 2, described: 2, typed: 2, fallbacks: 0 }))
    );
    jest.spyOn(parserService, 'parseConcept').mockImplementation(async (markdown, ctx) => ({
      concept_id: ctx.path.replace(/.md$/, ''),
      repo_id: ctx.repo_id,
      path: ctx.path,
      frontmatter: { title: 'X' },
      body: 'Body.',
      sources: [],
      links: []
    }));
    const summary = await ingestService.ingestRepoConcepts(
      REPO,
      { concepts: [conceptInput('A'), conceptInput('B')], classification: 'llm' },
      ACTOR
    );
    // The response is FREE while the pass is still gated:
    expect(llmCuration.curateRepoConcepts).toHaveBeenCalled();
    expect(summary.success).toBe(true);
    expect(summary.curation).toEqual({ status: 'running', method: 'llm' });
    // The 202 body is JSON-safe — the tail promise never serializes into it.
    expect(JSON.parse(JSON.stringify(summary))._curationDone).toBeUndefined();
    const { writeAudit } = composition.auditService;
    const row = writeAudit.mock.calls.map((c) => c[0]).find((r) => r.action === 'repo.import');
    expect(row.description).toContain('RUNNING IN BACKGROUND');
    // The pass lands when its work does — the tail carries the real summary.
    release();
    await summary._curationDone;
    expect(summary.curation).toMatchObject({ method: 'llm', labeled: 2 });
  });

  test('async curation failure is fail-soft; the zip record close still rides the tail', async () => {
    // The pass is the fail-soft leg of the import (an LLM outage degrades
    // per-concept with fallback markers; a failed pass must not fail the
    // 202 — runImportCuration returns null and the audit row omits the pass
    // clause) — and the zip conversion record must STILL close after the
    // failed pass (2026-09-08 ordering: the card must not flip to completed
    // while labels are landing; a failed pass is a landed pass for ordering).
    // Review round 3 (MEDIUM): the close itself is ASSERTED below — a mutant
    // deleting `curationTail.then(closeZipRecord)` (the only writer of the
    // terminal `done` status on this path) turns this red, instead of leaving
    // every llm/hybrid zip import stuck on the Studio Building card forever.
    const llmCuration = composition.llmCuration;
    llmCuration.curateRepoConcepts.mockRejectedValueOnce(new Error('vLLM down'));
    const AdmZip = require('adm-zip');
    const zip = new AdmZip();
    zip.addFile('t1.md', Buffer.from('# T1\nBody.'));
    const summary = await ingestService.ingestRepoConcepts(
      REPO,
      { zip: zip.toBuffer().toString('base64'), classification: 'llm' },
      ACTOR
    );
    await summary._curationDone;
    const { writeAudit } = composition.auditService;
    const row = writeAudit.mock.calls.map((c) => c[0]).find((r) => r.action === 'repo.import');
    expect(row.description).not.toContain('RUNNING IN BACKGROUND'); // the pass landed (as null)
    expect(row.description).not.toContain('curation pass ('); // no pass summary to report
    expect(summary.success).toBe(true); // the import itself never fails on curation
    // THE CLOSE: the terminal conversion write carries a done/failed status —
    // the early writes on this path are 'adding'/'crawling'; ONLY the tail's
    // close writes the terminal state the Studio Building card waits for.
    const { __mockDb } = require('../shared-lib/db-connection-service');
    const terminal = __mockDb.query.mock.calls.filter(([text, bind]) => {
      if (typeof text !== 'string' || !text.includes('UPDATE doc WITH { conversion')) return false;
      // the progress MERGE writes carry the patch under `p`; the durable
      // close (the ownership-scoped one) carries it under `patch`
      const patch = (bind && bind.p) || (bind && bind.patch);
      return patch && (patch.status === 'done' || patch.status === 'failed');
    });
    expect(terminal.length).toBeGreaterThanOrEqual(1);
    const lastTerminalBind = terminal[terminal.length - 1][1];
    expect((lastTerminalBind.p || lastTerminalBind.patch).finished_at).toBeTruthy();
  });

  test('a tail REJECTION (contract drift) is logged, not crashed, and the close still lands', async () => {
    // runImportCuration is fail-soft by contract today — every awaited call
    // inside it is try/caught — so the drift is simulated at the envelope
    // itself: the pass's own non-fatal catch calls logger.warn, and THAT
    // warn throws, escaping the function. The tail catch must keep the
    // rejection loud (logger.error) WITHOUT an unhandled rejection crashing
    // okf-server under Node 22 (round 3), and the zip record close must
    // still land after the rejection so the Studio card clears.
    const llmCuration = composition.llmCuration;
    llmCuration.curateRepoConcepts.mockRejectedValueOnce(new Error('vLLM down'));
    const { logger } = require('../shared-lib/logger');
    const prevWarn = logger.warn.getMockImplementation();
    logger.warn.mockImplementation((msg) => {
      if (String(msg).includes('curation pass failed')) throw new Error('warn exploded');
    });
    try {
      const AdmZip = require('adm-zip');
      const zip = new AdmZip();
      zip.addFile('t3.md', Buffer.from('# T3\nBody.'));
      const summary = await ingestService.ingestRepoConcepts(
        REPO,
        { zip: zip.toBuffer().toString('base64'), classification: 'llm' },
        ACTOR
      );
      await summary._curationDone;
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('curation tail rejected'),
        expect.objectContaining({ repo_id: REPO })
      );
      // The close still lands after the rejection.
      const { __mockDb } = require('../shared-lib/db-connection-service');
      const terminal = __mockDb.query.mock.calls.filter(([text, bind]) => {
        if (typeof text !== 'string' || !text.includes('UPDATE doc WITH { conversion')) return false;
        const patch = (bind && bind.p) || (bind && bind.patch);
        return patch && (patch.status === 'done' || patch.status === 'failed');
      });
      expect(terminal.length).toBeGreaterThanOrEqual(1);
    } finally {
      logger.warn.mockImplementation(prevWarn);
    }
  });

  test('a FAILED zip record carries no summary — the ONE failed-record vocabulary', async () => {
    // The zip close writes the failed-record vocabulary: a failed record
    // carries no result, so the previous run's summary must not survive
    // beside the failure — the Studio would read "import failed" next to the
    // counts of a run that succeeded.
    const parseErr = Object.assign(new Error('Malformed frontmatter: bad yaml'), {
      code: 'PARSE_ERROR',
      status: 400
    });
    jest.spyOn(parserService, 'parseConcept').mockRejectedValueOnce(parseErr);
    const AdmZip = require('adm-zip');
    const zip = new AdmZip();
    zip.addFile('broken.md', Buffer.from('---\ntitle: Broken\n---\nbody'));
    const summary = await ingestService.ingestRepoConcepts(REPO, { zip: zip.toBuffer().toString('base64') }, ACTOR);
    if (summary._curationDone) await summary._curationDone;
    expect(summary.enqueue_errors.length).toBeGreaterThan(0);

    const { __mockDb } = require('../shared-lib/db-connection-service');
    const failed = __mockDb.query.mock.calls.filter(([text, bind]) => {
      if (typeof text !== 'string' || !text.includes('UPDATE doc WITH { conversion')) return false;
      const patch = (bind && bind.p) || (bind && bind.patch);
      return patch && patch.status === 'failed';
    });
    expect(failed.length).toBeGreaterThanOrEqual(1);
    const lastFailedBind = failed[failed.length - 1][1];
    expect(lastFailedBind.p || lastFailedBind.patch).toMatchObject({
      status: 'failed',
      stage: 'failed',
      code: 'CONVERSION_FAILED',
      summary: null
    });
  });

  test('every conversion write of the zip run carries the run token, and the close is the OWNERSHIP-scoped statement', async () => {
    // The record's started_at names the run that owns the shared slot: the
    // terminal close is scoped to it and the armed sweep matches it. A zip
    // write without the token would leave the slot owned by whichever
    // converting run overwrote it last — and this import's close would then
    // match nothing, while a converting run's close could land on the
    // import's live record (#2523's false failure).
    const AdmZip = require('adm-zip');
    const zip = new AdmZip();
    zip.addFile('t1.md', Buffer.from('# T1\nBody.'));
    const summary = await ingestService.ingestRepoConcepts(REPO, { zip: zip.toBuffer().toString('base64') }, ACTOR);
    if (summary._curationDone) await summary._curationDone;

    const { __mockDb } = require('../shared-lib/db-connection-service');
    const writes = __mockDb.query.mock.calls.filter(
      ([text]) => typeof text === 'string' && text.includes('UPDATE doc WITH { conversion')
    );
    // The MERGE writes carry the patch under `p`; the ownership-scoped close
    // carries it under `patch` and names the run's token in its filter.
    const merges = writes.filter(([, bind]) => bind && bind.p);
    expect(merges.length).toBeGreaterThanOrEqual(2); // the 'adding' write + a progress write
    const mergeTokens = new Set(merges.map(([, bind]) => bind.p.started_at));
    expect(mergeTokens.size).toBe(1); // ONE token for the whole import
    expect([...mergeTokens][0]).toBeTruthy();

    const closes = writes.filter(([text, bind]) => text.includes('RETURN 1') && bind && bind.patch);
    expect(closes.length).toBe(1); // the terminal close, and it is the ownership-scoped statement
    const closeBind = closes[0][1];
    expect(closeBind.startedAt).toBe([...mergeTokens][0]); // scoped to THIS import's token
  });

  test("the zip run's sweep-gate entry is taken once and released once — with ITS OWN handle", async () => {
    // The sweep's idle gate reads this registry: an entry taken without a
    // matching release blinds the gate (a whole-collection re-run could flip
    // a live import to failed), and a release without a matching begin — or
    // a release of the wrong import — STEALS that import's entry (the zip
    // path takes no reservation, so two imports on one repository are
    // allowed). The release is therefore handle-scoped: it removes exactly
    // the entry its import took, and a repeated release is a no-op.
    const crawlConversion = composition.crawlConversionService;
    const beginSpy = jest.spyOn(crawlConversion, 'beginZipRun');
    const endSpy = jest.spyOn(crawlConversion, 'endZipRun');
    try {
      const AdmZip = require('adm-zip');
      const zip = new AdmZip();
      zip.addFile('t1.md', Buffer.from('# T1\nBody.'));
      // The normal path: the close is synchronous, so the entry is released
      // before the call returns — with the handle the begin returned.
      await ingestService.ingestRepoConcepts(REPO, { zip: zip.toBuffer().toString('base64') }, ACTOR);
      expect(beginSpy).toHaveBeenCalledTimes(1);
      expect(endSpy).toHaveBeenCalledTimes(1);
      expect(endSpy).toHaveBeenCalledWith(beginSpy.mock.results[0].value);

      beginSpy.mockClear();
      endSpy.mockClear();
      // The async-curation path: the close rides the background tail, so the
      // entry must still be held after the call returned. The gate makes that
      // deterministic — the tail cannot land until the test releases it.
      const llmCuration = composition.llmCuration;
      let release;
      const gate = new Promise((r) => {
        release = r;
      });
      llmCuration.curateRepoConcepts.mockImplementation(() =>
        gate.then(() => ({ method: 'llm', total: 1, curated: 1, labeled: 1, described: 1, typed: 1, fallbacks: 0 }))
      );
      const zip2 = new AdmZip();
      zip2.addFile('t2.md', Buffer.from('# T2\nBody.'));
      const summary = await ingestService.ingestRepoConcepts(
        REPO,
        { zip: zip2.toBuffer().toString('base64'), classification: 'llm' },
        ACTOR
      );
      expect(beginSpy).toHaveBeenCalledTimes(1);
      expect(endSpy).not.toHaveBeenCalled(); // the tail is gated: the close has not run
      release();
      await summary._curationDone;
      await new Promise((resolve) => setImmediate(resolve)); // the tail's close chain
      expect(endSpy).toHaveBeenCalledTimes(1);
      expect(endSpy).toHaveBeenCalledWith(beginSpy.mock.results[0].value);

      beginSpy.mockClear();
      endSpy.mockClear();
      // A CORRUPT zip: the import dies before its close — the entry is still
      // released (a dead import must not keep the #2520 retry idle), and
      // with the same handle.
      await expect(ingestService.ingestRepoConcepts(REPO, { zip: 'not-a-zip-at-all' }, ACTOR)).rejects.toThrow();
      expect(beginSpy).toHaveBeenCalledTimes(1);
      expect(endSpy).toHaveBeenCalledTimes(1);
      expect(endSpy).toHaveBeenCalledWith(beginSpy.mock.results[0].value);
    } finally {
      beginSpy.mockRestore();
      endSpy.mockRestore();
    }
  });

  test('a zip conversion-record write failure is non-fatal (the import continues)', async () => {
    // zipConvWrite is best-effort dashboard state — a storage hiccup writing
    // it must degrade to a logged warning, never fail the import.
    const { __mockDb } = require('../shared-lib/db-connection-service');
    const prev = __mockDb.query.getMockImplementation();
    __mockDb.query.mockImplementation((...args) => {
      const text = typeof args[0] === 'string' ? args[0] : '';
      if (text.includes('conversion: MERGE')) return Promise.reject(new Error('disk full'));
      return prev(...args);
    });
    try {
      const AdmZip = require('adm-zip');
      const zip = new AdmZip();
      zip.addFile('t2.md', Buffer.from('# T2\nBody.'));
      const summary = await ingestService.ingestRepoConcepts(REPO, { zip: zip.toBuffer().toString('base64') }, ACTOR);
      expect(summary.success).toBe(true);
      const { logger } = require('../shared-lib/logger');
      expect(logger.warn).toHaveBeenCalledWith(
        'Zip conversion record write failed (non-fatal)',
        expect.objectContaining({ repo_id: REPO })
      );
    } finally {
      __mockDb.query.mockImplementation(prev);
    }
  });

  test('a bundle zip with duplicate entry names is refused with the names called out', async () => {
    // adm-zip's WRITER dedups (see the guard's comment), so the ambiguous
    // bundle must be hand-built: a minimal STORED zip whose central
    // directory carries the same entry name twice — the shape other zip
    // tools (python zipfile et al.) happily produce.
    const zlib = require('zlib');
    const name = Buffer.from('docs/dup.md', 'utf8');
    const data = Buffer.from('# Dup\nSame entry twice.', 'utf8');
    const crc = zlib.crc32(data) >>> 0;
    const local = (name, data, crc) => {
      const h = Buffer.alloc(30);
      h.writeUInt32LE(0x04034b50, 0);
      h.writeUInt16LE(20, 4);
      h.writeUInt16LE(0, 6);
      h.writeUInt16LE(0, 8); // stored
      h.writeUInt16LE(0, 10);
      h.writeUInt16LE(0, 12);
      h.writeUInt32LE(crc, 14);
      h.writeUInt32LE(data.length, 18);
      h.writeUInt32LE(data.length, 22);
      h.writeUInt16LE(name.length, 26);
      h.writeUInt16LE(0, 28);
      return Buffer.concat([h, name, data]);
    };
    const central = (name, data, crc, offset) => {
      const h = Buffer.alloc(46);
      h.writeUInt32LE(0x02014b50, 0);
      h.writeUInt16LE(20, 4);
      h.writeUInt16LE(20, 6);
      h.writeUInt16LE(0, 8);
      h.writeUInt16LE(0, 10);
      h.writeUInt16LE(0, 12);
      h.writeUInt16LE(0, 14);
      h.writeUInt32LE(crc, 16);
      h.writeUInt32LE(data.length, 20);
      h.writeUInt32LE(data.length, 24);
      h.writeUInt16LE(name.length, 28);
      h.writeUInt32LE(offset, 42);
      return Buffer.concat([h, name]);
    };
    const parts = [];
    const centrals = [];
    let offset = 0;
    for (let i = 0; i < 2; i += 1) {
      const l = local(name, data, crc);
      parts.push(l);
      centrals.push(central(name, data, crc, offset));
      offset += l.length;
    }
    const cdStart = offset;
    const cd = Buffer.concat(centrals);
    parts.push(cd);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(2, 8);
    eocd.writeUInt16LE(2, 10);
    eocd.writeUInt32LE(cd.length, 12);
    eocd.writeUInt32LE(cdStart, 16);
    parts.push(eocd);
    const b64 = Buffer.concat(parts).toString('base64');
    await expect(ingestService.ingestRepoConcepts(REPO, { zip: b64 }, ACTOR)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: expect.stringContaining('docs/dup.md')
    });
  });

  test('4c conformance-persist and 4e dedup pre-read failures are non-fatal per concept', async () => {
    // Per-concept isolation: a conformance persist outage and a pre-read
    // (dedup) outage each degrade that concept with a logged warning — the
    // row still parses, writes and enqueues.
    conformanceService.persistConformanceIssues.mockRejectedValueOnce(new Error('conformance store down'));
    conceptMeta.getConceptMeta.mockRejectedValueOnce(new Error('meta read down'));
    jest.spyOn(parserService, 'parseConcept').mockImplementation(async (markdown, ctx) => ({
      concept_id: ctx.path.replace(/.md$/, ''),
      repo_id: ctx.repo_id,
      path: ctx.path,
      frontmatter: { title: 'X' },
      body: 'Body.',
      sources: [],
      links: []
    }));
    const summary = await ingestService.ingestRepoConcepts(REPO, { concepts: [conceptInput('D')] }, ACTOR);
    expect(summary.success).toBe(true);
    expect(summary.enqueued).toBe(1);
    const { logger } = require('../shared-lib/logger');
    expect(logger.error).toHaveBeenCalledWith(
      'Import 4c conformance persist failed (non-fatal)',
      expect.objectContaining({ repo_id: REPO })
    );
    expect(logger.warn).toHaveBeenCalledWith(
      'Import 4e pre-read failed (dedup disabled for this concept)',
      expect.objectContaining({ repo_id: REPO })
    );
  });
});

describe('W4.1 intake carries the containing directory (ADR okf-046 #3288)', () => {
  test('a foldered zip entry keeps its §6 dir on the input AND on the persisted parsed doc', async () => {
    const AdmZip = require('adm-zip');
    const zip = new AdmZip();
    zip.addFile('sub/deep/a.md', Buffer.from('---\ntitle: A\ntype: topic\n---\n\n# A'));
    zip.addFile('root.md', Buffer.from('---\ntitle: Root\ntype: topic\n---\n\n# Root'));
    await ingestService.ingestRepoConcepts(REPO, { zip: zip.toBuffer().toString('base64') }, ACTOR);
    // two upserts, in zip order: sub/deep/a.md then root.md
    const dirs = conceptMeta.upsertConceptMeta.mock.calls.map((c) => c[1].dir);
    expect(dirs.slice(-2).sort()).toEqual(['', 'sub/deep']); // the mock accumulates across the file; zip entry order is the central directory's, not add order
  });

  test('concepts[] input derives dir from the authorial path before the slug flattens it', async () => {
    await ingestService.ingestRepoConcepts(
      REPO,
      { concepts: [{ path: 'tables/customers.md', frontmatter: { title: 'C', type: 'table' }, body: '# C' }] },
      ACTOR
    );
    expect(conceptMeta.upsertConceptMeta.mock.calls.at(-1)[1].dir).toBe('tables');
  });
});

describe('W4.1 review round — dir survives every input transformer', () => {
  test('the document-ceiling split propagates dir into every part', async () => {
    const AdmZip = require('adm-zip');
    const zip = new AdmZip();
    const big =
      '---\ntitle: Big\ntype: topic\n---\n\n' +
      Array.from({ length: 300 }, (_, i) => '## Section ' + i + '\n\n' + 'x'.repeat(1200)).join('\n\n'); // 360k chars of paragraphed body — past the 250k derived ceiling, splittable
    zip.addFile('sub/deep/big.md', Buffer.from(big));
    await ingestService.ingestRepoConcepts(REPO, { zip: zip.toBuffer().toString('base64') }, ACTOR);
    const calls = conceptMeta.upsertConceptMeta.mock.calls.map((c) => c[1].dir);
    const own = calls.filter((d) => d === 'sub/deep');
    expect(own.length).toBeGreaterThanOrEqual(2); // the split produced parts, all carrying the intake dir
  });
});

describe('W5.1 bundle metadata landing (SPEC §8.1, ADR okf-046 D3, #3288)', () => {
  beforeEach(() => {
    jest.clearAllMocks(); // my own per-test reset — this describe sits OUTSIDE the file's main block
    // The file-wide parser mock hardcodes frontmatter; these tests need the
    // REAL frontmatter lifted from the fixture (the file already imports gray-matter).
    jest.spyOn(parserService, 'parseConcept').mockImplementation(async (markdown, ctx) => {
      const m = matter(markdown);
      return {
        concept_id: ctx.path.replace(/.md$/, ''),
        repo_id: ctx.repo_id,
        path: ctx.path,
        frontmatter: m.data,
        body: markdown,
        status: 'stable',
        sources: [],
        links: []
      };
    });
  });

  test('a ROOT index.md frontmatter lands on the repo doc via ingestBundleMetadata', async () => {
    const AdmZip = require('adm-zip');
    const zip = new AdmZip();
    zip.addFile(
      'index.md',
      Buffer.from(
        '---\nokf_version: "0.3"\ntitle: Acme retail analytics\ndescription: Tables and metrics.\nlicense: CC-BY-4.0\ntype: index\n---\n\n# Acme'
      )
    );
    zip.addFile('a.md', Buffer.from('---\ntitle: A\ntype: topic\n---\n\n# A'));
    await ingestService.ingestRepoConcepts(REPO, { zip: zip.toBuffer().toString('base64') }, ACTOR);
    // VERBATIM frontmatter at the boundary — the §8.1 key picking happens in
    // the repository service, so the authorial value is never re-spelled here.
    expect(repositoryService.ingestBundleMetadata).toHaveBeenCalledWith(
      REPO,
      {
        okf_version: '0.3',
        title: 'Acme retail analytics',
        description: 'Tables and metrics.',
        license: 'CC-BY-4.0',
        type: 'index'
      },
      null
    );
  });

  test('a WRAPPED bundle root (kenya-okf/index.md) lands its metadata — the folder is a wrapper, not a section', async () => {
    const AdmZip = require('adm-zip');
    const zip = new AdmZip();
    // code-review round: the live Kenya class imports flattened, dir
    // 'kenya-okf' — the ROOT identity is concept_id 'index' (uniquifySlug
    // guarantees exactly ONE entry per import carries it), not dir ''.
    zip.addFile(
      'kenya-okf/index.md',
      Buffer.from('---\nokf_version: "0.3"\ntitle: Wrapped Root\ntype: index\n---\n\n# Root')
    );
    zip.addFile('kenya-okf/a.md', Buffer.from('---\ntitle: A\ntype: topic\n---\n\n# A'));
    await ingestService.ingestRepoConcepts(REPO, { zip: zip.toBuffer().toString('base64') }, ACTOR);
    expect(repositoryService.ingestBundleMetadata).toHaveBeenCalledWith(
      REPO,
      { okf_version: '0.3', title: 'Wrapped Root', type: 'index' },
      null
    );
  });

  test('TWO index.md entries: only the one whose concept_id stayed bare lands (the other is uniquified)', async () => {
    const AdmZip = require('adm-zip');
    const zip = new AdmZip();
    zip.addFile('sub/index.md', Buffer.from('---\nokf_version: "9.9"\ntitle: Section\ntype: index\n---\n\n# Section'));
    zip.addFile('index.md', Buffer.from('---\nokf_version: "0.3"\ntitle: Root\ntype: index\n---\n\n# Root'));
    await ingestService.ingestRepoConcepts(REPO, { zip: zip.toBuffer().toString('base64') }, ACTOR);
    // exactly one landing, carrying the ROOT's declaration (the section copy
    // becomes concept_id 'index-<hash>' and never lands)
    expect(repositoryService.ingestBundleMetadata).toHaveBeenCalledTimes(1);
    expect(repositoryService.ingestBundleMetadata).toHaveBeenCalledWith(
      REPO,
      expect.objectContaining({ okf_version: '0.3', title: 'Root' }),
      null
    );
  });

  test('a repositoryService failure stays fail-soft — the import still completes', async () => {
    jest.spyOn(repositoryService, 'ingestBundleMetadata').mockRejectedValueOnce(new Error('store down'));
    const AdmZip = require('adm-zip');
    const zip = new AdmZip();
    zip.addFile('index.md', Buffer.from('---\nokf_version: "0.3"\ntitle: T\ntype: index\n---\n\n# T'));
    const summary = await ingestService.ingestRepoConcepts(REPO, { zip: zip.toBuffer().toString('base64') }, ACTOR);
    expect(summary.created).toBe(1);
  });
});

describe('W5.1 index frontmatter merge (SPEC §8.1 MUST, #3288)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(parserService, 'parseConcept').mockImplementation(async (markdown, ctx) => {
      const m = matter(markdown);
      return {
        concept_id: ctx.path.replace(/.md$/, ''),
        repo_id: ctx.repo_id,
        path: ctx.path,
        frontmatter: m.data,
        body: markdown,
        status: 'stable',
        sources: [],
        links: []
      };
    });
  });

  test('a regenerated ROOT index KEEPS the stored frontmatter (authorial wins; type/sources regenerate)', async () => {
    conceptMeta.getConceptMeta.mockImplementation(async (rid, cid) =>
      cid === 'index'
        ? {
            repo_id: rid,
            concept_id: 'index',
            frontmatter: {
              type: 'index',
              title: 'Curated title',
              okf_version: '0.2',
              description: 'Authorial description',
              license: 'CC-BY-4.0',
              'x-owner': 'stats-office'
            },
            index_status: 'parsed'
          }
        : null
    );
    await ingestService.ingestRepoConcepts(
      REPO,
      {
        concepts: [
          {
            path: 'index.md',
            frontmatter: { type: 'index', title: 'Generated title', sources: [{ kind: 'crawl', resource: 'r2' }] },
            body: '# Generated'
          }
        ]
      },
      ACTOR
    );
    const call = conceptMeta.upsertConceptMeta.mock.calls.at(-1);
    expect(call[1].frontmatter).toEqual({
      type: 'index', // platform-regenerated
      title: 'Curated title', // authorial wins verbatim
      sources: [{ kind: 'crawl', resource: 'r2' }], // THIS run's provenance
      okf_version: '0.2', // authorial keys survive regeneration
      description: 'Authorial description',
      license: 'CC-BY-4.0',
      'x-owner': 'stats-office' // extension keys survive too
    });
  });

  test('a NON-index concept re-import still REPLACES frontmatter (the merge is index-only)', async () => {
    conceptMeta.getConceptMeta.mockImplementation(async (rid, cid) =>
      cid === 'alpha'
        ? { repo_id: rid, concept_id: 'alpha', frontmatter: { title: 'Old', type: 'topic', okf_version: '0.2' } }
        : null
    );
    await ingestService.ingestRepoConcepts(
      REPO,
      { concepts: [{ path: 'alpha.md', frontmatter: { title: 'New', type: 'topic' }, body: '# New' }] },
      ACTOR
    );
    const call = conceptMeta.upsertConceptMeta.mock.calls.at(-1);
    expect(call[1].frontmatter).toEqual({ title: 'New', type: 'topic' }); // replaced, no ghost keys
  });
});

describe('W5.3 superseded_by resolution (SPEC §5.4/§6.4, ADR okf-046, #3288)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // the file-wide conformance mock returns static [] — these tests need the
    // REAL validator so the W5.3 warnings actually emit (the resolution
    // verdict rides the parsed doc into validateConcept). The store port is
    // a stub: validateConcept never touches it.
    const actualConformance = jest.requireActual('../src/domain/conformance/service');
    conformanceService.validateConcept.mockImplementation(
      actualConformance.createConformanceService({
        store: {
          repoMetrics: async () => ({}),
          debtByRepos: async () => ({})
        },
        statusValues: ['draft', 'stable', 'deprecated']
      }).validateConcept
    );
    jest.spyOn(parserService, 'parseConcept').mockImplementation(async (markdown, ctx) => {
      const m = matter(markdown);
      return {
        concept_id: ctx.path.replace(/.md$/, ''),
        repo_id: ctx.repo_id,
        path: ctx.path,
        frontmatter: m.data,
        body: markdown,
        status: 'stable',
        sources: [],
        links: []
      };
    });
  });

  test('a resolvable superseded_by lands first-class on the meta row', async () => {
    conceptMeta.getConceptMeta.mockImplementation(async (_r, cid) =>
      cid === 'replacement' ? { repo_id: _r, concept_id: cid } : null
    );
    await ingestService.ingestRepoConcepts(
      REPO,
      {
        concepts: [
          {
            path: 'old-page.md',
            frontmatter: { title: 'Old', type: 'topic', status: 'deprecated', superseded_by: './replacement.md' },
            body: '# Old'
          }
        ]
      },
      ACTOR
    );
    const call = conceptMeta.upsertConceptMeta.mock.calls.at(-1);
    expect(call[1].superseded_by).toBe('replacement');
  });

  test('an UNRESOLVABLE superseded_by stores null and persists SUPERSEDED_UNRESOLVED (warning)', async () => {
    conceptMeta.getConceptMeta.mockResolvedValue(null);
    await ingestService.ingestRepoConcepts(
      REPO,
      {
        concepts: [
          {
            path: 'old-page.md',
            frontmatter: { title: 'Old', type: 'topic', status: 'deprecated', superseded_by: './gone.md' },
            body: '# Old'
          }
        ]
      },
      ACTOR
    );
    const call = conceptMeta.upsertConceptMeta.mock.calls.at(-1);
    expect(call[1].superseded_by).toBeNull();
    const persisted = conformanceService.persistConformanceIssues.mock.calls.at(-1);
    expect(persisted[2]).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'SUPERSEDED_UNRESOLVED', severity: 'warning' })])
    );
  });

  test('superseded_by WITHOUT status deprecated persists SUPERSEDED_WITHOUT_DEPRECATED (warning)', async () => {
    conceptMeta.getConceptMeta.mockImplementation(async (_r, cid) =>
      cid === 'replacement' ? { repo_id: _r, concept_id: cid } : null
    );
    await ingestService.ingestRepoConcepts(
      REPO,
      {
        concepts: [
          {
            path: 'old-page.md',
            frontmatter: { title: 'Old', type: 'topic', status: 'stable', superseded_by: './replacement.md' },
            body: '# Old'
          }
        ]
      },
      ACTOR
    );
    const persisted = conformanceService.persistConformanceIssues.mock.calls.at(-1);
    expect(persisted[2]).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'SUPERSEDED_WITHOUT_DEPRECATED', severity: 'warning' })])
    );
  });

  test('no superseded_by → no column noise, no issues', async () => {
    conceptMeta.getConceptMeta.mockResolvedValue(null);
    await ingestService.ingestRepoConcepts(
      REPO,
      { concepts: [{ path: 'plain.md', frontmatter: { title: 'Plain', type: 'topic' }, body: '# Plain' }] },
      ACTOR
    );
    const call = conceptMeta.upsertConceptMeta.mock.calls.at(-1);
    expect(call[1].superseded_by).toBeNull();
    expect(conformanceService.persistConformanceIssues.mock.calls.at(-1)[2]).toEqual([]);
  });
});
