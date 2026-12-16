// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Seam tests for the bundle-export factory (src/domain/bundle-export/service.js).
// The store/badge/live-forever behaviour is covered through the shim by
// __tests__/bundle-export-service.test.js; these pin the factory contracts
// nothing else covers: the TWO NON-FATAL branches (a failed status PATCH and
// a failed version-manifest link log a warning and leave the export
// successful — the zip already exists in doc-repo; the caller must not see
// the publish fail for either).

const { createBundleExport } = require('../../src/domain/bundle-export/service');

function makeDeps(overrides = {}) {
  const deps = {
    rows: {
      fetchConceptRows: jest.fn(async () => [
        { concept_id: 'idx', title: 'Index', frontmatter: {}, body: '# idx', is_index: true },
        { concept_id: 'c-1', title: 'One', frontmatter: {}, body: 'one', is_index: false }
      ])
    },
    authedAxios: {
      post: jest.fn(async () => ({ data: { file_id: 'file-9' } })),
      patch: jest.fn(async () => ({ data: {} }))
    },
    config: { documentRepository: { url: 'http://docrepo', bundleStoreTimeoutMs: 30000 } },
    logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
    withSpan: jest.fn(async (name, fn) => fn({ setAttribute: jest.fn() })),
    zipFactory: () => {
      const files = [];
      return {
        addFile: (name, buf) => files.push({ name, buf }),
        toBuffer: () => Buffer.from('zip-bytes'),
        _files: files
      };
    },
    stringify: (body, fm) => body + JSON.stringify(fm),
    versionedGraphName: () => 'OKF_r-1_v2',
    slugFor: (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    linkBundle: jest.fn(async () => ({})),
    clockNow: () => Date.parse('2026-12-15T00:00:00.000Z')
  };
  return { ...deps, ...overrides };
}

const REPO = { repo_id: 'r-1', version: 2, graph_name: 'OKF_r-1', name: 'Demo', labels: [], ingested_at: null };

describe('bundle-export factory', () => {
  test('the happy path: store → PATCH Pending → link → returns the link payload', async () => {
    const deps = makeDeps();
    const svc = createBundleExport(deps);
    const out = await svc.exportBundle(REPO, { sub: 'steward' });
    expect(out).toEqual({
      file_id: 'file-9',
      file_name: 'demo-v2.zip',
      bundle_version: 2,
      stored_at: '2026-12-15T00:00:00.000Z',
      concept_count: 2
    });
    expect(deps.authedAxios.patch).toHaveBeenCalledWith(
      'http://docrepo/api/files/file-9/status',
      { dataprep: { status: 'Pending' } },
      { timeout: 10000 }
    );
    expect(deps.linkBundle).toHaveBeenCalledWith('r-1', 2, {
      file_id: 'file-9',
      file_name: 'demo-v2.zip',
      stored_at: '2026-12-15T00:00:00.000Z'
    });
  });

  test('a failed status PATCH is NON-FATAL: the export resolves, the warn names repo + file', async () => {
    const deps = makeDeps({
      authedAxios: {
        post: jest.fn(async () => ({ data: { file_id: 'file-9' } })),
        patch: jest.fn(async () => {
          throw new Error('patch-dead');
        })
      }
    });
    const svc = createBundleExport(deps);
    const out = await svc.exportBundle(REPO, { sub: 's' });
    expect(out.file_id).toBe('file-9');
    expect(deps.logger.warn).toHaveBeenCalledWith('Bundle status set failed (non-fatal)', {
      repo_id: 'r-1',
      file_id: 'file-9'
    });
  });

  test('a failed version-manifest link is NON-FATAL: the export resolves, the warn carries the error', async () => {
    const deps = makeDeps({
      linkBundle: jest.fn(async () => {
        throw new Error('link-dead');
      })
    });
    const svc = createBundleExport(deps);
    const out = await svc.exportBundle(REPO, { sub: 's' });
    expect(out.file_id).toBe('file-9');
    expect(deps.logger.warn).toHaveBeenCalledWith(
      'Bundle → version manifest link failed (non-fatal)',
      expect.objectContaining({ repo_id: 'r-1', error: 'link-dead' })
    );
  });

  test('the store POST declares source=publish-export (the ROUND 28 caller class)', async () => {
    const deps = makeDeps();
    const svc = createBundleExport(deps);
    await svc.exportBundle(REPO, { sub: 's' });
    const [url, body, opts] = deps.authedAxios.post.mock.calls[0];
    expect(url).toBe('http://docrepo/api/files/ingest-bundle');
    expect(body.source).toBe('publish-export');
    expect(body.is_bundle).toBe(true);
    expect(opts.timeout).toBe(30000);
  });
});
