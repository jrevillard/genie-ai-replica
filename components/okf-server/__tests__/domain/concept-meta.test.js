'use strict';

// The concept-meta domain seam tests (MR 4o of the hexagonal carry-over,
// #2711). Only factory-introduced contracts live here: the store-port
// assertion, the injected crypto/luxon boundary, the upsert family (the
// race-guard retry, the createOnly refusal, the minimal-input no-clobber
// rule, the downgrade protections, the #1020 claim reset on content
// change), the requeue/stamp AQL seams, the paginated list shapes, the
// patch family (RFC 7386 merge, exactly-one-of, the label recompose), the
// manifest family (the P3 cache-preserve, the discovery scoring) and the
// autocorrect planner identity rules. The behavioural suites
// (concept-meta-service.test.js, concept-tree.test.js,
// autocorrect-conformance.test.js, the ingest/lifecycle/worker families)
// drive the real hexagon at the legacy path and stay untouched.

const { createConceptMetaService } = require('../../src/domain/concept-meta/service');
const domain = require('../../src/domain/concept-meta/service');
const { createConceptMetaStore } = require('../../src/adapters/arangodb/concept-meta-store');

function fakeLogger() {
  return { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
}
const withSpan = async (name, fn) => fn({ setAttribute: jest.fn() });

const STORE_OPS = [
  'findConceptDoc',
  'updateRow',
  'saveRow',
  'removeRow',
  'getRepoDoc',
  'requeueRepoForRedrain',
  'requeueFailedForReingest',
  'stampRepoGraphName',
  'listConceptsMetaAll',
  'countRepoConcepts',
  'listConceptsMetaPage',
  'ensureTreeIndex',
  'collectionExists',
  'conceptTreePage',
  'getConceptMetaFromAnyRepo',
  'listReposForConcept',
  'purgeConceptIngestionLogs',
  'conceptIdsExist',
  'listOverCeilingCount',
  'listOverCeilingOffenders',
  'countByIndexStatus',
  'repoLinkSummary',
  'repoLinkRows',
  'metaRowsForManifest',
  'repoIdentFields',
  'readManifestRow',
  'updateManifestSummary',
  'saveManifest',
  'listManifests',
  'listRepoMetaRows'
];
const FULL_STORE = {};
for (const op of STORE_OPS) FULL_STORE[op] = jest.fn(async () => []);

// node:crypto is OUT of the domain (R1) — the test uses the real thing to
// assert the hash contract (trimmed body, sha256 hex).
const nodeCrypto = require('node:crypto');
const luxon = require('luxon');

const VOCAB = require('../../src/domain/repository/okf-vocabulary');

function makeDeps(over) {
  return Object.assign(
    {
      store: Object.assign({}, FULL_STORE),
      createHash: (...a) => nodeCrypto.createHash(...a),
      DateTime: luxon.DateTime,
      withSpan,
      logger: fakeLogger(),
      modelCache: {
        optedInVllmBase: () => 'http://vllm:8000',
        deploymentKey: () => null,
        resolveDeploymentModel: async () => ({ model: 'm', remainingMs: 5000 })
      },
      parserService: {
        parseConcept: async (md) => {
          // minimal parse: frontmatter + body round-trip
          const m = md.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
          const fm = {};
          if (m) {
            for (const line of m[1].split('\n')) {
              const kv = line.match(/^(w+):s*(.*)$/);
              if (kv) fm[kv[1]] = kv[2].replace(/^"|"$/g, '');
            }
          }
          return { frontmatter: fm, body: (m ? m[2] : md).trim(), path: 'p.md' };
        }
      },
      stringify: (body, fm) =>
        '---\n' +
        Object.entries(fm || {})
          .map(([k, v]) => k + ': ' + v)
          .join('\n') +
        '\n---\n' +
        body,
      config: { documentRepository: { url: 'http://doc-repo' } },
      LIFECYCLE_STATUSES: VOCAB.STATUS_VALUES,
      ALL_TYPES: VOCAB.ALL_TYPES,
      CONTENT_TYPES: VOCAB.CONTENT_TYPES,
      STATUS_VALUES: VOCAB.STATUS_VALUES,
      isArangoUniqueViolation: () => false,
      isArangoNotFound: require('../../src/host/composition').arangoErrors.isArangoNotFound,
      recordOp: () => {},
      graphNameForRepo: async () => 'OKF_r1_v1',
      composeIngestLabels: (repoDoc, labels) => ['t:health', ...(labels || [])],
      validateConcept: () => ({ issues: [] }),
      adaptiveChatCompletion: async () => ({ data: { choices: [{ message: { content: ' summary ' } }] } }),
      openAiChatUrl: (host) => host + '/v1/chat/completions'
    },
    over
  );
}

const OLD_HASH = nodeCrypto.createHash('sha256').update('old body').digest('hex');
const EXISTING = {
  _key: 'r1:c1',
  _id: 'okf_concepts_meta/r1:c1',
  repo_id: 'r1',
  concept_id: 'c1',
  title: 'Old',
  type: 'topic',
  frontmatter: { title: 'Old', type: 'topic', labels: ['Health'] },
  body: 'old body',
  content_hash: OLD_HASH,
  index_status: 'indexed',
  pii_state: 'scanned',
  last_good_index_at: 't0',
  ingest_attempts: 5,
  next_attempt_after: 'later',
  worker_claimed_at: 'now',
  reindex_retry: 2,
  last_error: 'e',
  labels: ['Health'],
  ingest_labels: ['t:health'],
  links: [],
  sources: [],
  created_at: 'c',
  updated_at: 'u'
};

function seeded(over) {
  const store = Object.assign({}, FULL_STORE, { findConceptDoc: async () => null }, over);
  // every op a FRESH jest.fn — FULL_STORE's instances are shared across
  // stores; call-count assertions must never see another test's calls
  for (const k of Object.keys(store)) store[k] = jest.fn(store[k]);
  return store;
}

test('the factory asserts the full store port', () => {
  const deps = makeDeps();
  delete deps.store.listRepoMetaRows;
  expect(() => createConceptMetaService(deps)).toThrow(/listRepoMetaRows/);
});

test('DRAIN_CLAIM_RESET is the ONE static identity through the domain and the factory', () => {
  const svc = createConceptMetaService(makeDeps());
  expect(domain.DRAIN_CLAIM_RESET).toBe(svc.DRAIN_CLAIM_RESET);
  expect(svc.DRAIN_CLAIM_RESET).toEqual({
    next_attempt_after: null,
    worker_claimed_at: null,
    // The lease owner goes with the claim: a requeued row is unowned, so the
    // lane that held it before the requeue cannot release it afterwards (its
    // token must not match anything).
    worker_claimed_by: null,
    ingest_attempts: 0,
    reindex_retry: 0,
    last_error: null
  });
});

test('contentHash hashes the TRIMMED body (the mode-invariant dedup key)', () => {
  const svc = createConceptMetaService(makeDeps());
  const h = svc.contentHash('  body  ');
  expect(h).toBe(nodeCrypto.createHash('sha256').update('body').digest('hex'));
  expect(svc.contentHash(undefined)).toBe(nodeCrypto.createHash('sha256').update('').digest('hex'));
});

test('dedupeLinksForStorage keeps ONE entry per target preferring the labeled copy', () => {
  const { dedupeLinksForStorage } = domain;
  const links = [
    { to_concept_id: 'a', label: '' },
    { to_concept_id: 'a', label: 'real anchor' },
    { to_concept_id: 'b', label: 'x' }
  ];
  const out = dedupeLinksForStorage(links);
  expect(out).toHaveLength(2);
  expect(out.find((l) => l.to_concept_id === 'a').label).toBe('real anchor');
  expect(dedupeLinksForStorage(null)).toEqual([]);
});

describe('upsertConceptMeta', () => {
  test('requires repo_id and concept_id (the repo-wide-lookup hazard guard)', async () => {
    const svc = createConceptMetaService(makeDeps());
    await expect(svc.upsertConceptMeta(null, { concept_id: 'c' })).rejects.toThrow(/repo_id and concept_id/);
    await expect(svc.upsertConceptMeta('r', {})).rejects.toThrow(/repo_id and concept_id/);
  });

  test('a fresh concept is CREATED with the full first-class field set', async () => {
    const store = seeded();
    const svc = createConceptMetaService(makeDeps({ store }));
    const saved = { _key: 'k1', _id: 'id1', _rev: 'r1' };
    store.saveRow.mockResolvedValueOnce(saved);
    const out = await svc.upsertConceptMeta(
      'r1',
      {
        concept_id: 'c1',
        frontmatter: { title: 'T', type: 'topic', labels: ['Health'] },
        body: 'B',
        path: 'c1.md',
        links: [
          { to_concept_id: 'a', label: '' },
          { to_concept_id: 'a', label: 'L' }
        ]
      },
      { ingest_labels: ['x'] }
    );
    expect(out.action).toBe('created');
    const doc = store.saveRow.mock.calls[0][0];
    expect(doc.repo_id).toBe('r1');
    expect(doc.title).toBe('T');
    expect(doc.is_index).toBe(false);
    expect(doc.pii_state).toBe('unknown');
    expect(doc.index_status).toBe('parsed');
    expect(doc.ingest_labels).toEqual(['x']);
    // author-graph dedupe: one entry per target, labeled preferred
    expect(doc.links).toEqual([{ to_concept_id: 'a', label: 'L' }]);
    expect(doc.content_hash).toBe(svc.contentHash('B'));
  });

  test('an existing concept takes the update path with downgrade protections', async () => {
    const store = seeded({ findConceptDoc: async () => EXISTING });
    const svc = createConceptMetaService(makeDeps({ store }));
    const out = await svc.upsertConceptMeta('r1', {
      concept_id: 'c1',
      frontmatter: { title: 'Old', type: 'topic', labels: ['Health'] },
      body: 'old body'
    });
    expect(out.action).toBe('updated');
    const patch = store.updateRow.mock.calls[0][1];
    // pii_state never downgraded back to unknown; provenance never erased;
    // index_status never downgraded on UNCHANGED content
    expect(patch.pii_state).toBeUndefined();
    expect(patch.last_good_index_at).toBeUndefined();
    expect(patch.index_status).toBeUndefined();
    expect(patch.created_at).toBeUndefined();
    // unchanged content → NO claim reset
    expect(patch.ingest_attempts).toBeUndefined();
    expect(patch.updated_at).toBeTruthy();
  });

  test('W3.2 (#3288): a SKIPPED row is not silently un-skipped by an unchanged-content re-import', async () => {
    // the mirror of the Story-4.8-amend rejected protection: the curator adds
    // a `type:` and the NEXT content-changing import re-validates; the same
    // unchanged content re-skips instead of flipping to parsed between 4b/4c.
    const store = seeded({ findConceptDoc: async () => ({ ...EXISTING, index_status: 'skipped' }) });
    const svc = createConceptMetaService(makeDeps({ store }));
    await svc.upsertConceptMeta('r1', {
      concept_id: 'c1',
      frontmatter: { title: 'Old', type: 'topic', labels: ['Health'] },
      body: 'old body'
    });
    const patch = store.updateRow.mock.calls[0][1];
    expect(patch.index_status).toBeUndefined();
  });

  test('a content CHANGED update unlocks index_status parsed AND applies DRAIN_CLAIM_RESET', async () => {
    const store = seeded({ findConceptDoc: async () => EXISTING });
    const svc = createConceptMetaService(makeDeps({ store }));
    await svc.upsertConceptMeta('r1', {
      concept_id: 'c1',
      frontmatter: { title: 'Old', type: 'topic', labels: ['Health'] },
      body: 'new body here'
    });
    const patch = store.updateRow.mock.calls[0][1];
    expect(patch.index_status).toBe('parsed');
    expect(patch).toEqual(
      expect.objectContaining({
        ingest_attempts: 0,
        reindex_retry: 0,
        worker_claimed_at: null,
        next_attempt_after: null,
        last_error: null
      })
    );
  });

  test('a MINIMAL input writes ONLY the caller patch (no clobber)', async () => {
    const store = seeded({ findConceptDoc: async () => EXISTING });
    const svc = createConceptMetaService(makeDeps({ store }));
    await svc.upsertConceptMeta('r1', { concept_id: 'c1' }, { patch: { conformance_issues: [] } });
    const patch = store.updateRow.mock.calls[0][1];
    expect(patch).toEqual({ conformance_issues: [], updated_at: expect.any(String) });
  });

  test('createOnly refuses on an existing row with PART_ID_CONFLICT at 409', async () => {
    const store = seeded({ findConceptDoc: async () => EXISTING });
    const svc = createConceptMetaService(makeDeps({ store }));
    await expect(
      svc.upsertConceptMeta('r1', { concept_id: 'c1', frontmatter: {}, body: 'x' }, { createOnly: true })
    ).rejects.toMatchObject({ code: 'PART_ID_CONFLICT', status: 409 });
  });

  test('a unique-violation race retries as an update (the concurrent-create guard)', async () => {
    const store = seeded();
    const svc = createConceptMetaService(makeDeps({ store, isArangoUniqueViolation: (e) => e.race }));
    store.saveRow.mockRejectedValueOnce(Object.assign(new Error('dup'), { race: true }));
    // first find → null (create path); after the race, find again → EXISTING
    store.findConceptDoc.mockReset();
    store.findConceptDoc.mockResolvedValueOnce(null).mockResolvedValueOnce(EXISTING);
    const out = await svc.upsertConceptMeta('r1', { concept_id: 'c1', frontmatter: {}, body: 'x' });
    expect(out.action).toBe('updated');
    expect(store.updateRow).toHaveBeenCalled();
  });
});

describe('the drain seams', () => {
  test('requeueRepoForRedrain answers the row count through the port op', async () => {
    const store = seeded({ requeueRepoForRedrain: async () => 2 });
    const svc = createConceptMetaService(makeDeps({ store }));
    const n = await svc.requeueRepoForRedrain('r1', { graphName: 'OKF_r1_v9' });
    expect(n).toBe(2);
    expect(store.requeueRepoForRedrain).toHaveBeenCalledWith('r1', 'OKF_r1_v9');
    expect(await svc.requeueRepoForRedrain(null)).toBe(0);
  });

  test('requeueFailedForReingest scopes to one concept or the repo', async () => {
    const store = seeded({
      requeueFailedForReingest: async () => [{ concept_id: 'c1' }, 'c2']
    });
    const svc = createConceptMetaService(makeDeps({ store }));
    const out = await svc.requeueFailedForReingest('r1', { conceptId: 'c1' });
    expect(out).toEqual({ requeued: 2, conceptIds: ['c1', 'c2'] });
    expect(store.requeueFailedForReingest).toHaveBeenNthCalledWith(1, 'r1', 'c1');
    expect(await svc.requeueFailedForReingest('r1')).toEqual({ requeued: 2, conceptIds: ['c1', 'c2'] });
    expect(store.requeueFailedForReingest).toHaveBeenLastCalledWith('r1', null);
    expect(await svc.requeueFailedForReingest(null)).toEqual({ requeued: 0, conceptIds: [] });
  });

  test('stampRepoGraphName stamps rows through the port op', async () => {
    const store = seeded({ stampRepoGraphName: async () => 7 });
    const svc = createConceptMetaService(makeDeps({ store }));
    expect(await svc.stampRepoGraphName('r1', 'OKF_r1_v2', 2)).toBe(7);
    expect(store.stampRepoGraphName).toHaveBeenCalledWith('r1', 'OKF_r1_v2', 2);
    expect(await svc.stampRepoGraphName('r1', null)).toBe(0);
  });
});

describe('the list seams', () => {
  test('listConceptsMeta: bare call = full array; with limit = the paginated shape', async () => {
    const rows = [{ concept_id: 'c1', title: 'A' }];
    const store = seeded({
      listConceptsMetaAll: async () => rows,
      countRepoConcepts: async () => [42],
      listConceptsMetaPage: async () => rows
    });
    const svc = createConceptMetaService(makeDeps({ store }));
    expect(await svc.listConceptsMeta('r1')).toBe(rows);
    const page = await svc.listConceptsMeta('r1', { limit: 200, offset: 100 });
    expect(page).toEqual({ total: 42, offset: 100, limit: 200, concepts: rows });
    expect(store.listConceptsMetaPage).toHaveBeenCalledWith('r1', 100, 200);
    expect(await svc.listConceptsMeta(null)).toEqual([]);
  });

  test('listConceptTree serves the paged index with links when edges exist', async () => {
    const rows = [{ concept_id: 'c1', title: 'A', is_index: true, index_status: 'indexed', links: [] }];
    const store = seeded({
      countRepoConcepts: async () => [1],
      collectionExists: async () => true,
      conceptTreePage: async () => rows
    });
    const svc = createConceptMetaService(makeDeps({ store }));
    const page = await svc.listConceptTree('r1', { limit: 50 });
    expect(page).toEqual({ total: 1, offset: 0, limit: 50, concepts: rows });
    expect(store.ensureTreeIndex).toHaveBeenCalledWith('okf_concepts_meta', ['repo_id']);
    expect(store.ensureTreeIndex).toHaveBeenCalledWith('OKF_r1_v1_LINKS_TO', ['from_concept_id']);
    expect(store.conceptTreePage).toHaveBeenCalledWith('r1', 0, 50, 'OKF_r1_v1_LINKS_TO');
  });

  test('listConceptTree degrades to a link-less page when the graph was never drained', async () => {
    const rows = [{ concept_id: 'c1', title: 'A', is_index: false, index_status: 'parsed', links: [] }];
    const store = seeded({
      countRepoConcepts: async () => [1],
      collectionExists: async () => false,
      conceptTreePage: async () => rows
    });
    const svc = createConceptMetaService(makeDeps({ store }));
    const page = await svc.listConceptTree('r1');
    expect(page.concepts).toEqual(rows);
    expect(store.ensureTreeIndex).toHaveBeenCalledTimes(1); // meta index only
    expect(store.conceptTreePage).toHaveBeenCalledWith('r1', 0, 200, null);
  });

  test('conceptIdsExist and the any-repo resolvers ride the port verbatim', async () => {
    const store = seeded({
      conceptIdsExist: async () => ['a', 'b'],
      getConceptMetaFromAnyRepo: async () => [{ repo_id: 'r9' }],
      listReposForConcept: async () => ['r1', 'r2']
    });
    const svc = createConceptMetaService(makeDeps({ store }));
    expect(await svc.conceptIdsExist('r1', ['a', 'b', 'c'])).toEqual(['a', 'b']);
    expect(await svc.getConceptMetaFromAnyRepo('a')).toEqual({ repo_id: 'r9' });
    expect(await svc.listReposForConcept('a')).toEqual(['r1', 'r2']);
    expect(await svc.conceptIdsExist('r1', [])).toEqual([]);
    expect(await svc.getConceptMetaFromAnyRepo(null)).toBeNull();
  });

  test('listOverCeiling answers count+offenders; zero count short-circuits the offenders query', async () => {
    const store = seeded({
      listOverCeilingCount: async () => [2],
      listOverCeilingOffenders: async () => [{ concept_id: 'x', chars: 9 }]
    });
    const svc = createConceptMetaService(makeDeps({ store }));
    expect(await svc.listOverCeiling('r1', 500, 10)).toEqual({ count: 2, offenders: [{ concept_id: 'x', chars: 9 }] });
    expect(store.listOverCeilingOffenders).toHaveBeenCalled();
    const zero = seeded({ listOverCeilingCount: async () => [0] });
    const svc0 = createConceptMetaService(makeDeps({ store: zero }));
    expect(await svc0.listOverCeiling('r1', 500)).toEqual({ count: 0, offenders: [] });
    expect(zero.listOverCeilingOffenders).not.toHaveBeenCalled();
    expect(await svc0.listOverCeiling('r1', 'junk')).toEqual({ count: 0, offenders: [] });
  });

  test('countByIndexStatus and purgeConceptIngestionLogs ride the port', async () => {
    const store = seeded({ countByIndexStatus: async () => [4], purgeConceptIngestionLogs: async () => ['a'] });
    const svc = createConceptMetaService(makeDeps({ store }));
    expect(await svc.countByIndexStatus('r1', 'parsed')).toBe(4);
    expect(await svc.purgeConceptIngestionLogs('r1')).toEqual({ repo_id: 'r1', purged: ['a'] });
    expect(await svc.countByIndexStatus(null, 'parsed')).toBe(0);
  });
});

describe('the editor-graph projection', () => {
  test('getRepoLinks summary answers counts only', async () => {
    const store = seeded({ repoLinkSummary: async () => [{ concept_count: 3, link_count: 9 }] });
    const svc = createConceptMetaService(makeDeps({ store }));
    expect(await svc.getRepoLinks('r1', { summary: true })).toEqual({ repo_id: 'r1', concept_count: 3, link_count: 9 });
  });

  test('getRepoLinks full path normalizes ids and pages the edge list', async () => {
    const rows = [
      {
        concept_id: 'concepts/a',
        links: [
          { to_concept_id: 'concepts/b', label: 'L' },
          { to_concept_id: 'c', label: '' }
        ]
      },
      { concept_id: 'b', links: [] }
    ];
    const store = seeded({ repoLinkRows: async () => rows });
    const svc = createConceptMetaService(makeDeps({ store }));
    const full = await svc.getRepoLinks('r1');
    expect(full.concept_count).toBe(2);
    expect(full.link_count).toBe(2);
    expect(full.links[0]).toEqual({ from_concept_id: 'a', to_concept_id: 'b', label: 'L', source: 'author' });
    expect(full.links[1].from_concept_id).toBe('a');
    const paged = await svc.getRepoLinks('r1', { limit: 1, offset: 1 });
    expect(paged.links).toEqual([full.links[1]]);
    expect(paged.link_count).toBe(2); // the FULL count rides the page
    expect(await svc.getRepoLinks(null)).toEqual({ repo_id: null, links: [], concept_count: 0 });
  });
});

describe('the manifest family', () => {
  test('buildManifestDoc assembles the deterministic body from the port rows', async () => {
    const metaRows = [
      {
        _key: 'k',
        concept_id: 'index',
        title: 'Root',
        type: 'index',
        labels: ['Health'],
        links: [{ to_concept_id: 'a', weight: 2 }],
        is_index: true,
        index_status: 'indexed',
        chunk_count: 3
      },
      {
        _key: 'k2',
        concept_id: 'a',
        title: 'A',
        type: 'topic',
        labels: ['Politics'],
        links: [],
        is_index: false,
        index_status: 'rejected',
        chunk_count: 0
      }
    ];
    const store = seeded({
      metaRowsForManifest: async () => metaRows,
      repoIdentFields: async () => [{ name: 'N', domain: 'Health', okf_tag: 'okf:v1', cloned_from: 'x' }]
    });
    const svc = createConceptMetaService(makeDeps({ store }));
    const doc = await svc.buildManifestDoc('r1', 3, null);
    expect(doc._key).toBe('r1');
    expect(doc.root_id).toBe('index');
    expect(doc.summary_stats.root_is_index).toBe(true);
    expect(doc.summary_stats).toEqual({
      concept_count: 2,
      root_id: 'index',
      root_title: 'Root',
      root_is_index: true,
      indexed_count: 1,
      // W3.2 (#3288): skipped typeless files are curator-visible as their own count
      skipped_count: 0,
      rejected_count: 1,
      link_count: 1
    });
    expect(doc.links).toEqual([{ from_concept_id: 'index', to_concept_id: 'a', weight: 2, source: 'author' }]);
    expect(doc.okf_tag).toBe('okf:v1');
    expect(typeof doc.created_at).toBe('string');
  });

  test('writeManifest preserves the cached summary on re-settle unless stale or overridden (P3)', async () => {
    const manifest = {
      _key: 'r1',
      name: 'N',
      domain: null,
      version: 1,
      root_id: 'a',
      concepts: [
        { id: 'a', title: 'A', type: 'topic', is_index: true, index_status: 'indexed', chunk_count: 1, labels: [] }
      ],
      links: [],
      summary_stats: {
        concept_count: 1,
        root_id: 'a',
        root_title: 'A',
        root_is_index: true,
        indexed_count: 1,
        rejected_count: 0,
        link_count: 0
      },
      summary_text: 'cached text',
      summary_generated_at: 't',
      summary_stale: false,
      cloned_from: null,
      created_at: 'c',
      updated_at: 'u'
    };
    const store = seeded({
      metaRowsForManifest: async () =>
        manifest.concepts.map((c, i) => ({
          _key: 'k' + i,
          concept_id: c.id,
          title: c.title,
          type: c.type,
          labels: [],
          links: [],
          is_index: c.is_index,
          index_status: c.index_status,
          chunk_count: 1
        })),
      repoIdentFields: async () => [{}],
      readManifestRow: async () => [manifest]
    });
    const svc = createConceptMetaService(makeDeps({ store }));
    await svc.writeManifest('r1', 2, null);
    const saved = store.saveManifest.mock.calls[0][0];
    expect(saved.summary_text).toBe('cached text');
    expect(saved.summary_generated_at).toBe('t');
    // stale flag → re-cache dropped
    const stale = seeded({
      metaRowsForManifest: async () =>
        manifest.concepts.map((c) => ({
          _key: 'k',
          concept_id: c.id,
          title: c.title,
          type: c.type,
          labels: [],
          links: [],
          is_index: c.is_index,
          index_status: c.index_status,
          chunk_count: 1
        })),
      repoIdentFields: async () => [{}],
      readManifestRow: async () => [{ ...manifest, summary_stale: true }]
    });
    const svc2 = createConceptMetaService(makeDeps({ store: stale }));
    await svc2.writeManifest('r1', 2, null);
    expect(stale.saveManifest.mock.calls[0][0].summary_text).toBeNull();
  });

  test('readManifest answers the row or null', async () => {
    const store = seeded({ readManifestRow: async () => [{ _key: 'r1' }] });
    const svc = createConceptMetaService(makeDeps({ store }));
    expect(await svc.readManifest('r1')).toEqual({ _key: 'r1' });
    expect(await svc.readManifest(null)).toBeNull();
  });

  test('ensureSummary honors the stale flag BEFORE the cached early return (review P4)', async () => {
    const m = {
      _key: 'r1',
      concepts: [],
      links: [],
      summary_text: 'cached',
      summary_stale: true,
      name: 'N',
      domain: 'd',
      version: 1,
      summary_stats: { concept_count: 0 }
    };
    const store = seeded({ readManifestRow: async () => [m] });
    const svc = createConceptMetaService(makeDeps({ store }));
    const out = await svc.ensureSummary('r1');
    expect(out.summary_text).toBe('summary'); // regenerated + trimmed
    expect(store.updateManifestSummary).toHaveBeenCalled();
    // fresh cache + no force → early return
    const fresh = seeded({ readManifestRow: async () => [{ ...m, summary_stale: false }] });
    const svc2 = createConceptMetaService(makeDeps({ store: fresh }));
    const out2 = await svc2.ensureSummary('r1');
    expect(out2.summary_text).toBe('cached');
    expect(fresh.updateManifestSummary).not.toHaveBeenCalled();
  });

  test('discoverRepos scores label overlap 3 / token 1, filters by domain and clamps k', async () => {
    const manifests = [
      { repo_id: 'a', name: 'Alpha Health', domain: 'Health', summary_text: 's', concepts: [{ labels: ['health'] }] },
      { repo_id: 'b', name: 'Beta politics', domain: 'Politics', summary_text: null, concepts: [] },
      { repo_id: 'c', name: 'health-care', domain: null, summary_text: null, concepts: [] }
    ];
    const store = seeded({ listManifests: async () => manifests });
    const svc = createConceptMetaService(makeDeps({ store }));
    const out = await svc.discoverRepos({ tokens: ['health'], labels: ['HEALTH'], domain: null }, { k: 2 });
    expect(out).toHaveLength(2);
    expect(out[0].repo_id).toBe('a'); // 3 (label) + 1 (token)
    expect(out[0].score).toBe(4);
    // domain-scoped query excludes null-domain manifests (review P9)
    const scoped = await svc.discoverRepos({ tokens: [], labels: [], domain: 'Health' }, {});
    expect(scoped.map((r) => r.repo_id)).toEqual(['a']);
  });
});

describe('the patch family', () => {
  test('patchConceptMeta resets index_status on hash change and recomposes labels', async () => {
    const store = seeded({
      findConceptDoc: async () => EXISTING,
      getRepoDoc: async () => ({ repo_id: 'r1', domain: 'Health', okf_tag: 'okf:v1' })
    });
    const svc = createConceptMetaService(makeDeps({ store }));
    const out = await svc.patchConceptMeta('r1', 'c1', {
      frontmatter: { title: 'Old', type: 'topic', labels: ['Health', 'Politics'] },
      body: 'changed body'
    });
    const patch = store.updateRow.mock.calls[0][1];
    expect(patch.index_status).toBe('parsed'); // hash changed
    expect(patch.labels).toEqual(['Health', 'Politics']);
    expect(patch.ingest_labels).toEqual(['t:health', 'Health', 'Politics']);
    expect(patch.content_hash).toBe(svc.contentHash('changed body'));
    expect(patch).toEqual(expect.objectContaining({ ingest_attempts: 0 })); // claim reset on change
    expect(out).toEqual(expect.objectContaining({ concept_id: 'c1' }));
  });

  test('W3.2 (#3288): a conformance-FRONTMATTER change lifts a skip through the editor path too', async () => {
    // the mirror of the 2026-09-01 applyUpdate amendment: Autocorrect (type→topic)
    // or a Studio frontmatter edit changes NO body hash, but it re-enters
    // validation — the row must return to 'parsed' and re-drain, not sit
    // skipped beside a now-empty issue list.
    const store = seeded({
      findConceptDoc: async () => ({
        ...EXISTING,
        index_status: 'skipped',
        frontmatter: { title: 'Old', labels: ['Health'] } // the TYPELESS row
      }),
      getRepoDoc: async () => ({ repo_id: 'r1', domain: 'Health', okf_tag: 'okf:v1' })
    });
    const svc = createConceptMetaService(makeDeps({ store }));
    await svc.patchConceptMeta('r1', 'c1', {
      frontmatter: { title: 'Old', type: 'topic', labels: ['Health'] }, // gains the type
      body: 'old body' // hash UNCHANGED
    });
    const patch = store.updateRow.mock.calls[0][1];
    expect(patch.index_status).toBe('parsed'); // re-validated → re-drains
    expect(patch.ingest_attempts).toBe(0); // the claim reset rode the change
  });

  test('W3.2: a skipped row survives a frontmatter-UNchanged patch (verbatim no-op write)', async () => {
    const fm = { title: 'Old', type: 'topic', labels: ['Health'] };
    const store = seeded({
      findConceptDoc: async () => ({ ...EXISTING, index_status: 'skipped', frontmatter: fm }),
      getRepoDoc: async () => ({ repo_id: 'r1', domain: 'Health', okf_tag: 'okf:v1' })
    });
    const svc = createConceptMetaService(makeDeps({ store }));
    await svc.patchConceptMeta('r1', 'c1', { frontmatter: fm, body: 'old body' });
    // unchanged conformance surface → the row is NOT lifted (the patch
    // re-writes the existing value verbatim — a no-op store write)
    expect(store.updateRow.mock.calls[0][1].index_status).toBe('skipped');
  });

  test('patchConceptMeta answers null for an absent row (404 at the controller)', async () => {
    const store = seeded({ findConceptDoc: async () => null });
    const svc = createConceptMetaService(makeDeps({ store }));
    expect(await svc.patchConceptMeta('r1', 'zz', { frontmatter: {}, body: 'x' })).toBeNull();
  });

  test('mergeFrontmatter implements RFC 7386: null removes, nested merges, arrays replace', () => {
    const { mergeFrontmatter } = domain;
    expect(mergeFrontmatter({ a: 1, b: { c: 2, d: 3 } }, { b: 5 })).toEqual({ a: 1, b: 5 });
    expect(mergeFrontmatter({ a: 1, b: { c: 2, d: 3 } }, { a: null, b: { d: null } })).toEqual({ b: { c: 2 } });
    expect(mergeFrontmatter({ arr: [1, 2] }, { arr: [3] })).toEqual({ arr: [3] });
    expect(mergeFrontmatter(null, { a: 1 })).toEqual({ a: 1 });
  });

  test('patchConceptFields: exactly one of frontmatterPatch/body; the fm patch re-parses', async () => {
    const store = seeded({ findConceptDoc: async () => EXISTING });
    const svc = createConceptMetaService(makeDeps({ store }));
    await expect(svc.patchConceptFields('r1', 'c1', {})).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      status: 400
    });
    await expect(svc.patchConceptFields('r1', 'c1', { frontmatterPatch: {}, body: 'x' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR'
    });
    const out = await svc.patchConceptFields('r1', 'c1', { frontmatterPatch: { title: 'New' } });
    expect(out).toEqual(expect.objectContaining({ concept_id: 'c1' }));
    // the parser saw the merged frontmatter
    const svc2 = createConceptMetaService(
      makeDeps({
        store,
        parserService: {
          parseConcept: async (md, meta) => {
            expect(md).toMatch(/title: New/);
            expect(meta.path).toBe('c1.md');
            return { frontmatter: { title: 'New', type: 'topic' }, body: 'old body' };
          }
        }
      })
    );
    await svc2.patchConceptFields('r1', 'c1', { frontmatterPatch: { title: 'New' } });
  });
});

describe('the autocorrect planner', () => {
  test('the reserved index type is never flagged INVALID_TYPE (BUG-11)', () => {
    const svc = createConceptMetaService(makeDeps());
    const plan = svc.planAutocorrectForConcept({
      frontmatter: { type: 'index', title: 'Root' },
      body: '',
      path: 'index.md',
      concept_id: 'index'
    });
    expect(plan.warnings.filter((w) => w.rule === 'INVALID_TYPE')).toEqual([]);
    // the type field itself is never touched (the missing-sources/status
    // hygiene changes may still be proposed — different rules)
    expect(plan.changes.find((c) => c.field === 'type')).toBeUndefined();
  });

  test('MISSING_TITLE derives from the first H1 then the path', () => {
    const svc = createConceptMetaService(makeDeps());
    const fromH1 = svc.planAutocorrectForConcept({
      frontmatter: { type: 'topic' },
      body: '# My Title\ntext',
      path: 'p/x.md',
      concept_id: 'x'
    });
    expect(fromH1.changes.find((c) => c.field === 'title').after).toBe('My Title');
    const fromPath = svc.planAutocorrectForConcept({
      frontmatter: { type: 'topic' },
      body: 'no heading',
      path: 'p/x.md',
      concept_id: 'x'
    });
    expect(fromPath.changes.find((c) => c.field === 'title').after).toBe('x');
  });

  test('a missing status is proposed only when NO status is recorded anywhere', () => {
    const svc = createConceptMetaService(makeDeps());
    const bare = svc.planAutocorrectForConcept({
      frontmatter: { type: 'topic' },
      body: '',
      path: 'x.md',
      concept_id: 'x'
    });
    expect(bare.changes.find((c) => c.field === 'status').after).toBe('draft');
    const mirrored = svc.planAutocorrectForConcept({
      frontmatter: { type: 'topic' },
      body: '',
      path: 'x.md',
      concept_id: 'x',
      lifecycle_status: 'stable'
    });
    expect(mirrored.changes.find((c) => c.field === 'status')).toBeUndefined();
    const declared = svc.planAutocorrectForConcept({
      frontmatter: { type: 'topic', status: 'stable' },
      body: '',
      path: 'x.md',
      concept_id: 'x'
    });
    expect(declared.changes.find((c) => c.field === 'status')).toBeUndefined();
    const bad = svc.planAutocorrectForConcept({
      frontmatter: { type: 'topic', status: 'junk' },
      body: '',
      path: 'x.md',
      concept_id: 'x'
    });
    expect(bad.warnings.find((w) => w.rule === 'INVALID_STATUS')).toBeTruthy();
  });

  test('stale_after W2.3: a conforming date-time-with-offset is kept verbatim; a Date artifact normalizes; an unparseable one clears', () => {
    const svc = createConceptMetaService(makeDeps());
    const conforming = svc.planAutocorrectForConcept({
      frontmatter: { type: 'topic', stale_after: '2026-01-02T03:04:05Z' },
      body: '',
      path: 'x.md',
      concept_id: 'x'
    });
    // v0.3 spec form — the authorial value is no longer "wrong", no change
    expect(conforming.changes.find((ch) => ch.field === 'stale_after')).toBeUndefined();
    const artifact = svc.planAutocorrectForConcept({
      frontmatter: { type: 'topic', stale_after: new Date(Date.UTC(2026, 0, 2, 3, 4, 5)) },
      body: '',
      path: 'x.md',
      concept_id: 'x'
    });
    expect(artifact.changes.find((ch) => ch.field === 'stale_after').after).toBe('2026-01-02');
    const badOne = svc.planAutocorrectForConcept({
      frontmatter: { type: 'topic', stale_after: 'not-a-date' },
      body: '',
      path: 'x.md',
      concept_id: 'x'
    });
    expect(badOne.changes.find((ch) => ch.field === 'stale_after').after).toBeNull();
    expect(badOne.warnings.find((w) => w.rule === 'STALE_AFTER_CLEARED')).toBeTruthy();
  });

  test('a sources entry with an empty resource is filled from its own file_id URL when the base is set', () => {
    const svc = createConceptMetaService(makeDeps());
    const plan = svc.planAutocorrectForConcept(
      {
        frontmatter: { type: 'topic', sources: [{ file_id: 'F1', resource: '' }] },
        body: '',
        path: 'x.md',
        concept_id: 'x'
      },
      { docRepoBase: 'http://doc-repo' }
    );
    const ch = plan.changes.find((c) => c.field === 'sources');
    expect(ch.after[0].resource).toBe('http://doc-repo/api/files/F1');
    const unfillable = svc.planAutocorrectForConcept(
      { frontmatter: { type: 'topic', sources: [{ resource: '' }] }, body: '', path: 'x.md', concept_id: 'x' },
      { docRepoBase: null }
    );
    expect(unfillable.warnings.find((w) => w.rule === 'SOURCE_UNFIXABLE')).toBeTruthy();
  });

  test('autocorrectRepo dry_run plans without applying; apply goes THROUGH patchConceptFields', async () => {
    const metas = [
      { concept_id: 'c1', frontmatter: {}, body: '', path: 'c1.md' },
      { concept_id: 'c2', frontmatter: { type: 'topic', title: 'T' }, body: '', path: 'c2.md' }
    ];
    const store = seeded({ listRepoMetaRows: async () => metas, findConceptDoc: async () => EXISTING });
    const svc = createConceptMetaService(makeDeps({ store }));
    const plan = await svc.autocorrectRepo('r1', true);
    expect(plan.total_concepts).toBe(2);
    expect(plan.applied).toBe(0);
    expect(store.listRepoMetaRows).toHaveBeenCalledWith('r1');
    const apply = await svc.autocorrectRepo('r1', false);
    expect(apply.applied).toBe(2);
    expect(apply.failures).toEqual([]);
  });
});

describe('the adapters', () => {
  test('the arangodb adapter asserts the port and rides getDb per call', async () => {
    const getDb = jest.fn(async () => ({
      collection: () => ({
        firstExample: async () => null,
        update: async () => {},
        save: async () => ({}),
        remove: async () => {},
        document: async () => ({}),
        indexes: async () => [],
        ensureIndex: async () => {},
        exists: async () => false
      }),
      query: async () => ({ all: async () => [] })
    }));
    const store = createConceptMetaStore({ getDb, aql: (strings, ...args) => ({ strings, args }) });
    for (const op of STORE_OPS) expect(typeof store[op]).toBe('function');
    await store.findConceptDoc('r1', 'c1');
    expect(getDb).toHaveBeenCalled();
  });
});

describe('W2.3 stale_after_instant persistence (ADR okf-046, #3276)', () => {
  test('buildMetaDoc (via upsert create) carries stale_after_instant from the parse', async () => {
    const store = seeded();
    const svc = createConceptMetaService(makeDeps({ store }));
    store.saveRow.mockResolvedValueOnce({ _key: 'k1', _id: 'id1', _rev: 'r1' });
    await svc.upsertConceptMeta('r1', {
      concept_id: 'c1',
      frontmatter: { title: 'T', type: 'topic' },
      body: 'B',
      path: 'c1.md',
      stale_after: '2027-03-01',
      stale_after_instant: 1796326400000
    });
    const doc = store.saveRow.mock.calls[0][0];
    expect(doc.stale_after).toBe('2027-03-01');
    expect(doc.stale_after_instant).toBe(1796326400000);
  });

  test('upsert without stale_after_instant persists null (additive field always present)', async () => {
    const store = seeded();
    const svc = createConceptMetaService(makeDeps({ store }));
    store.saveRow.mockResolvedValueOnce({ _key: 'k1', _id: 'id1', _rev: 'r1' });
    await svc.upsertConceptMeta('r1', {
      concept_id: 'c1',
      frontmatter: { title: 'T', type: 'topic' },
      body: 'B',
      path: 'c1.md'
    });
    expect(store.saveRow.mock.calls[0][0].stale_after_instant).toBeNull();
  });

  test('patchConceptMeta carries stale_after_instant (legacy rows without it stay legacy until patched)', async () => {
    const store = seeded({
      findConceptDoc: async () => EXISTING,
      getRepoDoc: async () => ({ repo_id: 'r1', domain: 'Health', okf_tag: 'okf:v1' })
    });
    const svc = createConceptMetaService(makeDeps({ store }));
    await svc.patchConceptMeta('r1', 'c1', {
      frontmatter: { title: 'Old', type: 'topic', labels: ['Health'] },
      body: 'old body',
      stale_after: '2026-12-29T10:30:00+07:00',
      stale_after_instant: 1795913400000
    });
    const patch = store.updateRow.mock.calls[0][1];
    expect(patch.stale_after).toBe('2026-12-29T10:30:00+07:00');
    expect(patch.stale_after_instant).toBe(1795913400000);
  });
});

describe('W2.1 verified persistence — the F1 fix (ADR okf-046 #3288)', () => {
  // the stored row's tier input is STALE relative to the incoming parse
  const EXISTING_V = {
    ...EXISTING,
    frontmatter: { title: 'Old', type: 'topic', verified: [{ by: 'human:carol', at: '2026-01-01' }] },
    verified: [{ by: 'human:carol', at: '2026-01-01' }],
    trust_tier: 'human-reviewed'
  };

  const patchStore = () =>
    seeded({
      findConceptDoc: async () => EXISTING_V,
      getRepoDoc: async () => ({ repo_id: 'r1', domain: 'Health', okf_tag: 'okf:v1' })
    });

  test('patchConceptMeta carries the NEW verified beside the recomputed trust_tier', async () => {
    const store = patchStore();
    const svc = createConceptMetaService(makeDeps({ store }));
    await svc.patchConceptMeta('r1', 'c1', {
      frontmatter: {
        title: 'New',
        type: 'topic',
        labels: ['Health'],
        verified: [{ by: 'machine:bot', at: '2026-06-01' }]
      },
      body: 'old body',
      // parseConcept carries the normalized families at the TOP level
      verified: [{ by: 'machine:bot', at: '2026-06-01' }],
      trust_tier: 'machine-confirmed'
    });
    const patch = store.updateRow.mock.calls[0][1];
    expect(patch.verified).toEqual([{ by: 'machine:bot', at: '2026-06-01' }]);
    expect(patch.trust_tier).toBe('machine-confirmed');
  });

  test('frontmatter that DROPS verified clears the column (it mirrors the wholesale frontmatter replace)', async () => {
    const store = patchStore();
    const svc = createConceptMetaService(makeDeps({ store }));
    await svc.patchConceptMeta('r1', 'c1', {
      frontmatter: { title: 'New', type: 'topic', labels: ['Health'] },
      body: 'old body',
      trust_tier: 'unverified'
    });
    expect(store.updateRow.mock.calls[0][1].verified).toBeNull();
  });
});

// planFor — the only varying input in the W2.3 autocorrect block is
// stale_after itself; the boilerplate is stated once (module scope: two
// describes share it).
const planFor = (stale_after) =>
  createConceptMetaService(makeDeps()).planAutocorrectForConcept({
    frontmatter: { type: 'topic', stale_after },
    body: '',
    path: 'p/x.md',
    concept_id: 'x'
  });
const staleAfterChange = (plan) => plan.changes.find((c) => c.field === 'stale_after');

describe('autocorrect stale_after W2.3 (planAutocorrectForConcept, ADR okf-046 #3276)', () => {
  test('a conforming date-time-with-offset is ALREADY conforming — no change proposed', () => {
    // the offset-qualified spelling; the zone'd variant is pinned in the round-1 describe below
    expect(staleAfterChange(planFor('2026-12-29T10:30:00+07:00'))).toBeUndefined();
  });

  test('date-only stale_after stays untouched (v0.2 regression)', () => {
    expect(staleAfterChange(planFor('2027-03-01'))).toBeUndefined();
  });

  test('an offset-less date-time normalizes to date-only with a change note', () => {
    const change = staleAfterChange(planFor('2026-12-29T10:30:00'));
    expect(change).toBeDefined();
    expect(change.after).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(change.after).toBe('2026-12-29');
  });

  test('a Date-instance stale_after still normalizes to date-only (js-yaml artifact, kept)', () => {
    const change = staleAfterChange(planFor(new Date(Date.UTC(2026, 11, 29, 15, 0, 0))));
    expect(change).toBeDefined();
    expect(change.after).toBe('2026-12-29');
  });

  test('garbage stale_after is still cleared (unchanged)', () => {
    const change = staleAfterChange(planFor('eventually'));
    expect(change).toBeDefined();
    expect(change.after).toBeNull();
  });
});

describe('autocorrect review fixes (round 1, ADR okf-046 W2.3)', () => {
  test('the space-separated offset-less form normalizes like the T form (same remedy, not a clear)', () => {
    const plan = planFor('2026-12-29 10:30:00');
    const change = plan.changes.find((c) => c.field === 'stale_after');
    expect(change).toBeDefined();
    expect(change.after).toBe('2026-12-29'); // normalized, NOT cleared
  });

  test('normalization is TZ-independent: the same value yields the same date at any host zone', () => {
    // 00:30 on the 30th interpreted host-locally at UTC+6 lands on the 29th;
    // the shared parser anchors at UTC, so the date part is the 30th everywhere
    const plan = planFor('2026-12-30T00:30:00');
    const change = plan.changes.find((c) => c.field === 'stale_after');
    expect(change).toBeDefined();
    expect(change.after).toBe('2026-12-30');
  });
});

describe('W4.1 per-concept dir (ADR okf-046 #3288)', () => {
  test('create derives dir from the stored path (subdirectory file)', async () => {
    const store = seeded({ findConceptDoc: async () => null });
    const svc = createConceptMetaService(makeDeps({ store }));
    store.saveRow.mockResolvedValueOnce({ _key: 'k1', _id: 'id1', _rev: 'r1' });
    await svc.upsertConceptMeta('r1', {
      concept_id: 'a',
      frontmatter: { title: 'A', type: 'topic' },
      body: 'B',
      path: 'sub/deep/a.md'
    });
    const doc = store.saveRow.mock.calls[0][0];
    expect(doc.path).toBe('sub/deep/a.md');
    expect(doc.dir).toBe('sub/deep');
  });

  test('a bundle-root file carries an empty dir; the value is additive (patch keeps it)', async () => {
    const store = seeded({ findConceptDoc: async () => null });
    const svc = createConceptMetaService(makeDeps({ store }));
    store.saveRow.mockResolvedValueOnce({ _key: 'k2', _id: 'id2', _rev: 'r2' });
    await svc.upsertConceptMeta('r1', {
      concept_id: 'idx',
      frontmatter: { title: 'I', type: 'index' },
      body: 'B',
      path: 'index.md'
    });
    expect(store.saveRow.mock.calls[0][0].dir).toBe('');
  });
});
