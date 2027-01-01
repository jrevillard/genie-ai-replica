// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Story #978 lifecycle — bundle-zip EXPORT: the zip layout (index.md +
// concepts/<id>.md), the repo+version file name, the supersede policy (older
// bundle docs deleted, same-version idempotent), and the doc-repo store
// contract (is_bundle + bundle_version + repo_id).

jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }
}));
jest.mock('../shared-lib/tracing', () => ({
  withSpan: jest.fn(async (name, fn) => fn({ setAttribute: jest.fn() }))
}));
jest.mock('../shared-lib/db-connection-service', () => {
  const mockDb = require('./mocks/arango-mock').createMockDb();
  return { getConnection: jest.fn(() => Promise.resolve(mockDb)), __mockDb: mockDb };
});
jest.mock('../src/domain/version/service', () => {
  const real = jest.requireActual('../src/domain/version/service');
  return {
    TRIGGERS: real.TRIGGERS,
    createVersionService: () => ({
      __esModule: true,
      linkBundleToVersion: jest.fn(async () => ({}))
    })
  };
});
jest.mock('../src/domain/service-token/client', () => ({
  createServiceTokenClient: () => {
    const get = jest.fn().mockResolvedValue({ data: { data: [] } });
    const post = jest.fn().mockResolvedValue({ data: { file_id: 'file-new-1' } });
    const patch = jest.fn().mockResolvedValue({});
    const _delete = jest.fn().mockResolvedValue({});
    return { __esModule: true, authedAxios: { get, post, patch, delete: _delete }, getServiceToken: jest.fn() };
  }
}));

const AdmZip = require('adm-zip');
const mockDb = require('../shared-lib/db-connection-service').__mockDb;
const { authedAxios } = require('../src/host/composition').serviceToken;
const bundleExportService = require('../src/host/composition').bundleExportService;
const versionService = require('../src/host/composition').versionService;

const REPO = 'aaaa2222-bbbb-4ccc-8ddd-eeeeeeee0002';

function seedMeta(concept_id, extra = {}) {
  return mockDb.collection('okf_concepts_meta').save({
    _key: `${REPO}_${concept_id}`,
    repo_id: REPO,
    concept_id,
    title: `T ${concept_id}`,
    frontmatter: { type: 'topic', title: `T ${concept_id}`, sources: [] },
    body: `# ${concept_id}\n\nbody`,
    ...extra
  });
}

/** The mock DB does not feed collection rows into AQL cursors — program them. */
function programMeta(rows) {
  mockDb.query.mockResolvedValueOnce({ all: async () => rows });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockDb._reset();
});

describe('buildBundleZip — the zip layout', () => {
  test('index.md at the root + concepts/<id>.md for the rest, round-trips', async () => {
    seedMeta('zeta', { is_index: true });
    seedMeta('alpha');
    programMeta([
      { concept_id: 'alpha', title: 'T alpha', frontmatter: { type: 'topic' }, body: '# alpha' },
      { concept_id: 'zeta', title: 'T zeta', frontmatter: { type: 'topic' }, body: '# zeta', is_index: true }
    ]);
    const { buffer, concept_count } = await bundleExportService.buildBundleZip(REPO);
    expect(concept_count).toBe(2);
    const zip = new AdmZip(buffer);
    const names = zip
      .getEntries()
      .map((e) => e.entryName)
      .sort();
    expect(names).toEqual(['concepts/alpha.md', 'index.md']);
    const index = zip.readAsText('index.md');
    expect(index).toContain('# zeta'); // the is_index row IS the root entry
  });

  test('a repo with NO concepts throws EXPORT_EMPTY (409)', async () => {
    await expect(bundleExportService.buildBundleZip(REPO)).rejects.toMatchObject({
      code: 'EXPORT_EMPTY',
      status: 409
    });
  });
});

describe('bundleFileName — the visible repo+version link', () => {
  test('slug + version in the file name', () => {
    expect(bundleExportService.bundleFileName({ name: 'My Test Repo' }, 3)).toBe('my-test-repo-v3.zip');
  });
});

describe('exportBundle — store + live-forever contract (WS3, David, 2026-09-25)', () => {
  test('stores the zip (is_bundle + bundle_version), gates the Ingested badge, returns the link', async () => {
    seedMeta('index', { is_index: true, frontmatter: { type: 'index', title: 'Index' } });
    seedMeta('alpha');
    programMeta([
      { concept_id: 'alpha', title: 'T alpha', frontmatter: { type: 'topic' }, body: '# alpha' },
      {
        concept_id: 'index',
        title: 'Index',
        frontmatter: { type: 'index', title: 'Index' },
        body: '# index',
        is_index: true
      }
    ]);
    const repo = { repo_id: REPO, name: 'Demo Repo', version: 1, graph_name: `OKF_${REPO}` };
    const result = await bundleExportService.exportBundle(repo, { sub: 'steward-1' });

    expect(result).toMatchObject({
      file_id: 'file-new-1',
      file_name: 'demo-repo-v1.zip',
      bundle_version: 1,
      concept_count: 2
    });
    // WS3: no superseded_file_ids field — the live-forever policy doesn't
    // delete prior zips; new bundles are appended, never replacing.
    expect(result.superseded_file_ids).toBeUndefined();
    expect(authedAxios.post).toHaveBeenCalledWith(
      expect.stringContaining('/api/files/ingest-bundle'),
      expect.objectContaining({
        repo_id: REPO,
        bundle_version: 1,
        is_bundle: true,
        originalFileName: 'demo-repo-v1.zip',
        bundle: expect.any(String),
        // ROUND 28 (review — ingest-bundle collision): the caller class must
        // be declared — the doc-repo reuse guard fires ONLY for
        // publish-export callers. Dropping this field silently re-opens the
        // guard-skips-retry duplicate-zip path.
        source: 'publish-export'
      }),
      expect.anything()
    );
    // The badge is EARNED, not assumed (David, 2026-10-12). This repo has no
    // ingested_at — it was published but never drained — so the zip is 'Pending'
    // until the settle flip upgrades it. Previously this was an unconditional
    // 'Ingested', which is how a repo with no ingested data at all came to show
    // every one of its versions as ingested.
    expect(authedAxios.patch).toHaveBeenCalledWith(
      expect.stringContaining('/api/files/file-new-1/status'),
      { dataprep: { status: 'Pending' } },
      expect.anything()
    );
  });

  test('a repo that IS already drained exports its zip as Ingested', async () => {
    // The other half of the gate: a re-publish of a drained repo keeps the
    // badge it genuinely earned.
    seedMeta('index', { is_index: true, frontmatter: { type: 'index', title: 'Index' } });
    seedMeta('alpha');
    programMeta([
      { concept_id: 'alpha', title: 'T alpha', frontmatter: { type: 'topic' }, body: '# alpha' },
      {
        concept_id: 'index',
        title: 'Index',
        frontmatter: { type: 'index', title: 'Index' },
        body: '# index',
        is_index: true
      }
    ]);
    const drainedRepo = {
      repo_id: REPO,
      name: 'Demo Repo',
      version: 2,
      graph_name: `OKF_${REPO}`,
      ingested_at: new Date().toISOString(),
      ingested_version: 1
    };

    await bundleExportService.exportBundle(drainedRepo, { sub: 'steward-1' });

    expect(authedAxios.patch).toHaveBeenCalledWith(
      expect.stringContaining('/api/files/file-new-1/status'),
      { dataprep: { status: 'Ingested' } },
      expect.anything()
    );
  });

  test('WS3: does NOT call DELETE on prior bundle docs (live-forever)', async () => {
    // The mock lists 2 prior bundles — under the OLD supersede policy,
    // exportBundle would issue DELETE for both. Under the new live-forever
    // policy, NO DELETE call is made.
    authedAxios.get.mockResolvedValueOnce({
      data: {
        data: [
          { file_id: 'file-old-1', bundle_version: 1 },
          { file_id: 'file-old-2', bundle_version: 2 }
        ]
      }
    });
    seedMeta('index', { is_index: true });
    programMeta([
      { concept_id: 'index', title: 'Index', frontmatter: { type: 'index' }, body: '# index', is_index: true }
    ]);
    const repo = { repo_id: REPO, name: 'Demo Repo', version: 3, graph_name: `OKF_${REPO}` };
    await bundleExportService.exportBundle(repo, {});
    expect(authedAxios.delete).not.toHaveBeenCalled();
  });
});

describe('the version-manifest link wiring (the shim → version-service)', () => {
  test('exportBundle links the bundle through linkBundleToVersion (the Versions-menu link)', async () => {
    seedMeta('index', { is_index: true, frontmatter: { type: 'index', title: 'Index' } });
    seedMeta('alpha');
    programMeta([
      { concept_id: 'alpha', title: 'T alpha', frontmatter: { type: 'topic' }, body: '# alpha' },
      {
        concept_id: 'index',
        title: 'Index',
        frontmatter: { type: 'index', title: 'Index' },
        body: '# index',
        is_index: true
      }
    ]);
    const repo = { repo_id: REPO, name: 'Demo Repo', version: 1, graph_name: `OKF_${REPO}` };
    await bundleExportService.exportBundle(repo, { sub: 'steward-1' });
    expect(versionService.linkBundleToVersion).toHaveBeenCalledWith(
      REPO,
      1,
      expect.objectContaining({
        file_id: 'file-new-1',
        file_name: 'demo-repo-v1.zip',
        stored_at: expect.any(String)
      })
    );
  });
});

describe('W5.1 okf_version stamp on the exported index (SPEC §8.1, ADR okf-046 D3, #3288)', () => {
  const unzipIndex = (buffer) => new AdmZip(buffer).readAsText('index.md');

  test('an index lacking okf_version gets it stamped from the repo declaration', async () => {
    programMeta([
      { concept_id: 'zeta', title: 'T', frontmatter: { type: 'index', title: 'T' }, body: '# zeta', is_index: true }
    ]);
    const { buffer } = await bundleExportService.buildBundleZip(REPO, { okf_version: '0.3' });
    const index = unzipIndex(buffer);
    expect(index).toContain("okf_version: '0.3'"); // js-yaml's single-quote rendering of the string
    expect(index).toContain('# zeta');
  });

  test('an AUTHORIAL okf_version survives verbatim — the stamp never overwrites (§8.1 MUST)', async () => {
    programMeta([
      {
        concept_id: 'zeta',
        title: 'T',
        frontmatter: { type: 'index', title: 'T', okf_version: '0.2', license: 'CC-BY-4.0' },
        body: '# zeta',
        is_index: true
      }
    ]);
    const { buffer } = await bundleExportService.buildBundleZip(REPO, { okf_version: '0.3' });
    const index = unzipIndex(buffer);
    expect(index).toContain("okf_version: '0.2'");
    expect(index).not.toContain("'0.3'");
    expect(index).toContain('CC-BY-4.0'); // authorial keys preserved
  });

  test('no declaration in opts → frontmatter byte-identical (no stamp added)', async () => {
    programMeta([
      { concept_id: 'zeta', title: 'T', frontmatter: { type: 'index', title: 'T' }, body: '# zeta', is_index: true }
    ]);
    const { buffer } = await bundleExportService.buildBundleZip(REPO);
    expect(unzipIndex(buffer)).not.toContain('okf_version');
  });
});

describe('W5.1 review round — an explicit null okf_version does not nullify the stamp (#3288)', () => {
  const unzipIndex = (buffer) => new AdmZip(buffer).readAsText('index.md');

  test('a curator-saved `okf_version:` (null) is treated as ABSENT — the declared version stamps', async () => {
    programMeta([
      {
        concept_id: 'zeta',
        title: 'T',
        frontmatter: { type: 'index', title: 'T', okf_version: null },
        body: '# zeta',
        is_index: true
      }
    ]);
    const { buffer } = await bundleExportService.buildBundleZip(REPO, { okf_version: '0.3' });
    const index = unzipIndex(buffer);
    expect(index).toContain("okf_version: '0.3'");
    expect(index).not.toContain('null');
  });
});
