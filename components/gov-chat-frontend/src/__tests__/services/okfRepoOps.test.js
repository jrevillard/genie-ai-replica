'use strict';

/**
 * Story #978 - okfRepoOps (the shared wizard/editor operations library).
 * Services mocked at module level; gray-matter is real (pure function tests
 * cover the frontmatter normalization contract).
 */

const mockCreate = jest.fn();
const mockImport = jest.fn();
const mockPatchConcept = jest.fn();
const mockPatchBody = jest.fn();
const mockDeleteConcept = jest.fn();
const mockConceptGet = jest.fn();
const mockConceptUpdate = jest.fn();

jest.mock('@/services/repoOkfService', () => ({
  __esModule: true,
  default: {
    create: (...a) => mockCreate(...a),
    importConcepts: (...a) => mockImport(...a),
    patchConcept: (...a) => mockPatchConcept(...a),
    patchConceptBody: (...a) => mockPatchBody(...a),
    deleteConcept: (...a) => mockDeleteConcept(...a),
    lifecycle: (...a) => mockLifecycle(...a),
    deleteRepo: (...a) => mockDeleteRepo(...a),
    listVersions: (...a) => mockListVersions(...a),
    mintVersion: (...a) => mockMintVersion(...a)
  }
}));

const mockLifecycle = jest.fn();
const mockDeleteRepo = jest.fn();
const mockListVersions = jest.fn();
const mockMintVersion = jest.fn();
const mockHttpGet = jest.fn();

jest.mock('@/adapters/http', () =>
  require('@/__tests__/helpers/httpAdapterMock').createHttpAdapterMock({
    read: (...a) => mockHttpGet(...a)
  })
);

jest.mock('@/services/conceptService', () => ({
  __esModule: true,
  default: {
    get: (...a) => mockConceptGet(...a),
    update: (...a) => mockConceptUpdate(...a)
  }
}));

const ops = require('@/services/okfRepoOps');

describe('okfRepoOps default-export completeness (the f771e169d class)', () => {
  it('registers EVERY named export on the default object — a consumer calling ops.x can never hit undefined', () => {
    const missing = Object.keys(ops)
      .filter((k) => k !== 'default' && typeof ops[k] === 'function')
      .filter((k) => typeof ops.default[k] !== 'function');
    expect(missing).toEqual([]);
  });
});

describe('okfRepoOps.isLabelsStale (#932 step-1: the edit-to-drain window)', () => {
  // The lifecycle writes this state machine: publish mints version N+1 and
  // resets ingested_at/ingested_version to null; the drain settle sets
  // ingested_version = version; rag_ingestion persists after every drain.
  const drainedRepo = (version) => ({
    lifecycle_state: 'publish',
    version,
    ingested_at: '2026-11-05T00:00:00Z',
    ingested_version: version,
    rag_ingestion: { status: 'completed', requested_at: '2026-11-05T00:00:00Z' }
  });

  it('is TRUE in the edit-to-drain window: republished after a prior drain, drain not yet run', () => {
    const edited = { ...drainedRepo(1), version: 2, ingested_at: null, ingested_version: null };
    expect(ops.isLabelsStale(edited)).toBe(true);
  });

  it('is FALSE while the current version is drained and serving (fresh labels)', () => {
    expect(ops.isLabelsStale(drainedRepo(3))).toBe(false);
  });

  it('is FALSE while a drain is RUNNING — the Ingesting… chip owns that window', () => {
    const draining = {
      ...drainedRepo(1),
      version: 2,
      ingested_at: null,
      ingested_version: null,
      rag_ingestion: { status: 'draining', requested_at: '2026-11-05T01:00:00Z' }
    };
    expect(ops.isLabelsStale(draining)).toBe(false);
    expect(ops.isLabelsStale({ ...draining, rag_ingestion: { status: 'failed' }, rag_drain_active: true })).toBe(false);
  });

  it('is FALSE for a repo never ingested — nothing stale, first ingest will apply everything', () => {
    expect(ops.isLabelsStale({ lifecycle_state: 'publish', version: 1 })).toBe(false);
    // a settled record (requested_at present) IS prior-drain evidence: this
    // shape is a drained v1 whose ingested_at/ingested_version were reset by
    // a republish — the same window case above.
    expect(
      ops.isLabelsStale({
        lifecycle_state: 'publish',
        version: 1,
        rag_ingestion: { status: 'completed', requested_at: '2026-11-05T00:00:00Z' }
      })
    ).toBe(true);
  });

  it('is FALSE outside the publish lane and for missing repos', () => {
    expect(ops.isLabelsStale({ ...drainedRepo(1), lifecycle_state: 'review', version: 2, ingested_at: null })).toBe(
      false
    );
    expect(ops.isLabelsStale(null)).toBe(false);
  });
});

describe('okfRepoOps.createRepo', () => {
  beforeEach(() => jest.clearAllMocks());

  it('creates a draft repo with domain ACL and imports an index.md skeleton', async () => {
    mockCreate.mockResolvedValue({ repo_id: 'r-1', name: 'My Repo', domain: 'health' });
    const repo = await ops.createRepo({ name: 'My Repo', domain: 'health' });
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'My Repo',
        domain: 'health',
        acl: { required_scopes: ['okf:t:health:admin'] },
        lifecycle_state: 'draft'
      })
    );
    expect(mockImport).toHaveBeenCalledWith('r-1', [
      expect.objectContaining({
        path: 'index.md',
        frontmatter: expect.objectContaining({ type: 'index', title: 'My Repo' }),
        body: expect.stringContaining('## Contents')
      })
    ]);
    expect(repo.repo_id).toBe('r-1');
  });

  it('defaults the domain to general', async () => {
    mockCreate.mockResolvedValue({ repo_id: 'r-2' });
    await ops.createRepo({ name: 'X' });
    expect(mockCreate.mock.calls[0][0].acl.required_scopes[0]).toBe('okf:t:general:admin');
  });

  it('slugs KH display-name domains in the ACL scope (scope parser shreds on whitespace)', async () => {
    mockCreate.mockResolvedValue({ repo_id: 'r-3' });
    await ops.createRepo({ name: 'WS', domain: 'Water Supply' });
    expect(mockCreate.mock.calls[0][0].acl.required_scopes[0]).toBe('okf:t:water-supply:admin');
  });

  it('throws VALIDATION_ERROR without a name and CREATE_FAILED without repo_id', async () => {
    await expect(ops.createRepo({})).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    mockCreate.mockResolvedValue({ nope: true });
    await expect(ops.createRepo({ name: 'x' })).rejects.toMatchObject({ code: 'CREATE_FAILED' });
  });
});

describe('okfRepoOps.buildConceptPayload (paste normalization)', () => {
  it('slugs the title and uniquifies against existing ids', () => {
    const p = ops.buildConceptPayload({ title: 'Wildlife in the Mara!', existingIds: ['wildlife-in-the-mara'] });
    expect(p.concept_id).toBe('wildlife-in-the-mara-2');
    expect(p.path).toBe('wildlife-in-the-mara-2.md');
  });

  it('adds conformant frontmatter to raw pasted markdown', () => {
    const p = ops.buildConceptPayload({ title: 'Customers', type: 'entity', body: '# Customers\n\nRows.' });
    expect(p.frontmatter).toEqual({ type: 'entity', title: 'Customers', sources: [] });
    expect(p.body).toBe('# Customers\n\nRows.');
  });

  it('a pasted frontmatter WINS per-field, defaults fill the gaps', () => {
    const pasted = '---\ntype: process\ndescription: Kept\ntags: [a, b]\n---\nBody line.';
    const p = ops.buildConceptPayload({ title: 'T', type: 'topic', body: pasted });
    expect(p.frontmatter.type).toBe('process'); // paste wins
    expect(p.frontmatter.title).toBe('T'); // default fills (paste had none)
    expect(p.frontmatter.description).toBe('Kept');
    expect(p.frontmatter.tags).toEqual(['a', 'b']);
    expect(p.body).toBe('Body line.'); // frontmatter stripped from body
  });
});

describe('okfRepoOps.addConcept + appendToIndexToc', () => {
  beforeEach(() => jest.clearAllMocks());

  it('imports the payload and appends the TOC line to the index (BODY-ONLY patch)', async () => {
    mockConceptGet.mockResolvedValue({
      concept_id: 'index',
      frontmatter: { type: 'index', title: 'Idx', labels: ['Health Services'] },
      body: '# Idx\n\n## Contents\n\n'
    });
    mockPatchBody.mockResolvedValue({ ok: true });

    const res = await ops.addConcept({
      repoId: 'r-1',
      title: 'Wildlife',
      type: 'topic',
      body: '# Wildlife',
      existingIds: [],
      indexRow: { concept_id: 'index', title: 'Idx' }
    });

    expect(res.concept_id).toBe('wildlife');
    expect(mockImport).toHaveBeenCalledWith('r-1', [
      expect.objectContaining({ path: 'wildlife.md', frontmatter: expect.objectContaining({ title: 'Wildlife' }) })
    ]);
    // BODY-ONLY (labels write-through): the TOC append never round-trips the
    // index frontmatter, so it can't clobber a just-written label.
    expect(mockPatchBody).toHaveBeenCalledWith(
      'r-1',
      'index',
      expect.stringContaining('[Wildlife](concepts/wildlife.md)')
    );
    expect(mockPatchConcept).not.toHaveBeenCalled();
    expect(res.index_updated).toBe(true);
  });

  it('skips the index update when there is no index row; tolerates index fetch failure', async () => {
    const res = await ops.addConcept({ repoId: 'r-1', title: 'A', body: '', existingIds: [], indexRow: null });
    expect(res.index_updated).toBe(false);
    expect(mockPatchBody).not.toHaveBeenCalled();

    mockConceptGet.mockRejectedValue(new Error('gone'));
    const res2 = await ops.addConcept({
      repoId: 'r-1',
      title: 'B',
      body: '',
      existingIds: [],
      indexRow: { concept_id: 'index', title: 'x' }
    });
    expect(res2.index_updated).toBe(false); // best-effort, never fails the create
    expect(mockImport).toHaveBeenCalledTimes(2);
  });

  // Round 11 (!622): the line must land AFTER the Contents block, never at
  // the end of the body — once a curator puts content below the TOC, an
  // end-append lands detached and the index drifts from the concept set.
  it('inserts the TOC line after the Contents LIST when body content follows it', async () => {
    mockConceptGet.mockResolvedValue({
      concept_id: 'index',
      frontmatter: { type: 'index', title: 'Idx' },
      body: '# Idx\n\n## Contents\n\n- [Existing](concepts/existing.md)\n\nReal content follows here.\n\nMore body.'
    });
    mockPatchBody.mockResolvedValue({ ok: true });

    await ops.addConcept({
      repoId: 'r-1',
      title: 'Wildlife',
      type: 'topic',
      body: '# Wildlife',
      existingIds: [],
      indexRow: { concept_id: 'index', title: 'Idx' }
    });

    const patched = mockPatchBody.mock.calls[0][2];
    // The new line is ADJACENT to the existing list entry (same block)...
    expect(patched).toContain('- [Existing](concepts/existing.md)\n- [Wildlife](concepts/wildlife.md)');
    // ...and the body content stays AFTER the list, not before the new line.
    const lineAt = patched.indexOf('- [Wildlife](concepts/wildlife.md)');
    const contentAt = patched.indexOf('Real content follows here.');
    expect(contentAt).toBeGreaterThan(lineAt);
    expect(patched).toContain('More body.');
  });

  it('inserts directly under an EMPTY Contents heading', async () => {
    mockConceptGet.mockResolvedValue({
      concept_id: 'index',
      frontmatter: { type: 'index', title: 'Idx' },
      body: '# Idx\n\n## Contents\n\nBody already below.'
    });
    mockPatchBody.mockResolvedValue({ ok: true });
    await ops.addConcept({
      repoId: 'r-1',
      title: 'Wildlife',
      type: 'topic',
      body: '',
      existingIds: [],
      indexRow: { concept_id: 'index', title: 'Idx' }
    });
    const patched = mockPatchBody.mock.calls[0][2];
    const headAt = patched.indexOf('## Contents');
    const lineAt = patched.indexOf('- [Wildlife](concepts/wildlife.md)');
    const bodyAt = patched.indexOf('Body already below.');
    expect(headAt).toBeLessThan(lineAt);
    expect(lineAt).toBeLessThan(bodyAt);
  });

  // Round 20, #80799: a paragraph on the line right after the inserted
  // bullet is a LAZY CONTINUATION of that item in CommonMark — the content
  // rendered INSIDE the TOC and vanished from the body. A blank line must
  // separate the bullet from whatever follows, on every insert.
  it('keeps a BLANK LINE between the inserted bullet and the content below', async () => {
    mockConceptGet.mockResolvedValue({
      concept_id: 'index',
      frontmatter: { type: 'index', title: 'Idx' },
      body: '# Idx\n\n## Contents\n\n- [A](concepts/a.md)\n\nSome real content below the TOC.\n'
    });
    mockPatchBody.mockResolvedValue({ ok: true });
    await ops.addConcept({
      repoId: 'r-1',
      title: 'B',
      type: 'topic',
      body: '',
      existingIds: [],
      indexRow: { concept_id: 'index', title: 'Idx' }
    });
    const patched = mockPatchBody.mock.calls[0][2];
    expect(patched).toContain('- [B](concepts/b.md)\n\nSome real content below the TOC.');
    // and under an empty heading too
    mockConceptGet.mockResolvedValue({
      concept_id: 'index',
      frontmatter: { type: 'index', title: 'Idx' },
      body: '# Idx\n\n## Contents\n\nContent under an empty TOC.\n'
    });
    await ops.addConcept({
      repoId: 'r-1',
      title: 'C',
      type: 'topic',
      body: '',
      existingIds: [],
      indexRow: { concept_id: 'index', title: 'Idx' }
    });
    const patched2 = mockPatchBody.mock.calls[1][2];
    expect(patched2).toContain('- [C](concepts/c.md)\n\nContent under an empty TOC.');
  });
});

describe('okfRepoOps.applyLabel / deleteConcept', () => {
  beforeEach(() => jest.clearAllMocks());

  it('applyLabel routes through conceptService.update with a labels array', async () => {
    mockConceptUpdate.mockResolvedValue({ ok: true });
    await ops.applyLabel('r-1', 'c-1', ['Health']);
    expect(mockConceptUpdate).toHaveBeenCalledWith('r-1', 'c-1', { labels: ['Health'] });
  });

  it('applyLabel can clear a label with an empty array', async () => {
    await ops.applyLabel('r-1', 'c-1', []);
    expect(mockConceptUpdate).toHaveBeenCalledWith('r-1', 'c-1', { labels: [] });
  });

  it('deleteConcept delegates to repoOkfService.deleteConcept', async () => {
    mockDeleteConcept.mockResolvedValue({ ok: true, chunks: 3 });
    const res = await ops.deleteConcept('r-1', 'c-9');
    expect(mockDeleteConcept).toHaveBeenCalledWith('r-1', 'c-9');
    expect(res.chunks).toBe(3);
  });
});

describe('okfRepoOps.createRepo — DUPLICATE_REPO mapping', () => {
  beforeEach(() => jest.clearAllMocks());

  it('maps a 409 from the service to code DUPLICATE_REPO (handled, user-facing)', async () => {
    mockCreate.mockRejectedValue({ status: 409, data: { error: 'DUPLICATE_REPO' } });
    await expect(ops.createRepo({ name: 'Exists' })).rejects.toMatchObject({ code: 'DUPLICATE_REPO' });
  });

  it('leaves other failures as-is', async () => {
    mockCreate.mockRejectedValue({ status: 500, message: 'boom' });
    await expect(ops.createRepo({ name: 'X' })).rejects.toMatchObject({ status: 500 });
  });
});

// ─── Lifecycle + zip export/import (David, 2026-08-28) ──────────────────────
describe('okfRepoOps lifecycle', () => {
  beforeEach(() => jest.clearAllMocks());

  it('lifecycle dispatches the action to the service', async () => {
    mockLifecycle.mockResolvedValue({ ok: true, lifecycle_state: 'review' });
    const res = await ops.lifecycle('r-1', 'submit', { sub: 'u1' });
    expect(mockLifecycle).toHaveBeenCalledWith('r-1', 'submit', { sub: 'u1' });
    expect(res.lifecycle_state).toBe('review');
  });
});

describe('okfRepoOps zip export / import', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // jsdom does not implement the blob URL API — stub it for the download flow.
    URL.createObjectURL = jest.fn(() => 'blob:mock');
    URL.revokeObjectURL = jest.fn();
  });

  it('exportRepoZip downloads the blob and names it repo+version', async () => {
    const blob = new Blob(['zip-bytes']);
    mockHttpGet.mockResolvedValue({
      data: blob,
      headers: { 'content-disposition': 'attachment; filename="demo-v3.zip"' }
    });
    const name = await ops.exportRepoZip({ repo_id: 'r-1', name: 'Demo', version: 3 });
    expect(mockHttpGet).toHaveBeenCalledWith(
      '/okf/repos/r-1/export',
      {},
      expect.objectContaining({ responseType: 'blob' })
    );
    expect(name).toBe('demo-v3.zip');
    expect(URL.createObjectURL).toHaveBeenCalled();
    // Round 16, #80128: revocation is DEFERRED to the next task — revoking
    // in the same task as the click can cancel the browser's asynchronous
    // blob snapshot (empty/partial download). Not yet revoked here…
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    // …revoked exactly once, one macrotask later.
    await new Promise((r) => setTimeout(r, 0));
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:mock');
  });

  it('exportRepoZip falls back to a name-derived file name without the header', async () => {
    mockHttpGet.mockResolvedValue({ data: new Blob(['x']), headers: {} });
    const name = await ops.exportRepoZip({ repo_id: 'r-9', name: 'My Test Repo', version: 1 });
    expect(name).toBe('my-test-repo-v1.zip');
  });

  it('importRepoZip creates a draft repo + imports the zip as base64', async () => {
    mockCreate.mockResolvedValue({ repo_id: 'r-new', name: 'Imported', domain: 'general' });
    mockImport.mockResolvedValue({ ok: true });
    const file = new File(['fake-zip'], 'my-bundle.zip', { type: 'application/zip' });
    const repo = await ops.importRepoZip({ file, name: 'Imported', domain: 'general' });
    expect(repo.repo_id).toBe('r-new');
    expect(mockImport).toHaveBeenCalledWith(
      'r-new',
      [],
      null,
      expect.objectContaining({ bundle_name: 'my-bundle.zip', zip: expect.any(String) })
    );
  });

  it('importRepoZip carries the classification strategy (default heuristics, David 2026-09-05)', async () => {
    mockCreate.mockResolvedValue({ repo_id: 'r-new' });
    mockImport.mockResolvedValue({ ok: true });
    const file = new File(['z'], 'b.zip', { type: 'application/zip' });
    await ops.importRepoZip({ file, name: 'B', classification: 'llm' });
    expect(mockImport).toHaveBeenCalledWith('r-new', [], null, expect.objectContaining({ classification: 'llm' }));
    await ops.importRepoZip({ file, name: 'B2' });
    expect(mockImport).toHaveBeenLastCalledWith(
      'r-new',
      [],
      null,
      expect.objectContaining({ classification: 'heuristics' })
    );
  });

  it('importRepoZip refuses a missing file or name', async () => {
    await expect(ops.importRepoZip({ file: null, name: 'x' })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(ops.importRepoZip({ file: new File(['z'], 'z.zip'), name: '' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR'
    });
    expect(mockCreate).not.toHaveBeenCalled();
  });
});

describe('okfRepoOps.labelOptionsForDomain (labels bounded to Subject Area, David 2026-09-05)', () => {
  const TREE = [
    {
      name: 'Water Supply',
      children: [
        { name: 'Pipes' },
        { nameEN: 'Treatment Plants' },
        { serviceKey: 'quality' } // nameless at display level — key fallback
      ]
    },
    { name: 'Health Services', children: [{ name: 'Clinics' }] },
    { nameEN: 'Empty Category', children: [] }
  ];

  it('offers ONLY the services under the matching category (bounded)', () => {
    const { options, bounded } = ops.labelOptionsForDomain(TREE, 'Water Supply');
    expect(bounded).toBe(true);
    expect(options).toEqual([
      { value: 'Pipes', label: 'Pipes' },
      { value: 'Treatment Plants', label: 'Treatment Plants' },
      { value: 'quality', label: 'quality' }
    ]);
  });

  it('a legacy domain with no KH match falls back to the FULL tree (never blocks curation)', () => {
    const { options, bounded } = ops.labelOptionsForDomain(TREE, 'transport');
    expect(bounded).toBe(false);
    expect(options.map((o) => o.value)).toEqual(['Pipes', 'Treatment Plants', 'quality', 'Clinics']);
  });

  it('a category that exists but has no children also falls back (unbounded)', () => {
    const { options, bounded } = ops.labelOptionsForDomain(TREE, 'Empty Category');
    expect(bounded).toBe(false);
    expect(options.length).toBe(4);
  });

  it('an empty domain and a missing tree both fall back unbounded', () => {
    expect(ops.labelOptionsForDomain(TREE, '')).toMatchObject({ bounded: false });
    expect(ops.labelOptionsForDomain([], 'Water Supply')).toEqual({ options: [], bounded: false });
    expect(ops.labelOptionsForDomain(null, 'x')).toEqual({ options: [], bounded: false });
  });
});

describe('okfRepoOps.timedDispatch (UX-5 leg channel)', () => {
  it('times a REJECTED dispatch too — in a finally AFTER the promise settles — and propagates the rejection', async () => {
    const order = [];
    const err = new Error('dispatch rejected');
    let rejectDispatch;
    const store = {
      dispatch: jest.fn(
        () =>
          new Promise((_, reject) => {
            rejectDispatch = () => {
              order.push('settled');
              reject(err);
            };
          })
      )
    };
    const timing = jest.fn(() => order.push('timed'));
    const pending = ops.timedDispatch(store, 'okf/headRebuild', { repoId: 'r-1' }, 'leg-name', timing, { k: 1 });
    const assertion = expect(pending).rejects.toBe(err);
    rejectDispatch();
    await assertion;
    // The mutation gate: a plain `return store.dispatch(...)` (no await)
    // would call timing BEFORE the promise settles — order flips to
    // ['timed', 'settled'] and every leg reads ~0 ms.
    expect(order).toEqual(['settled', 'timed']);
    expect(timing).toHaveBeenCalledWith('leg-name', expect.any(Number), { k: 1 });
    expect(store.dispatch).toHaveBeenCalledWith('okf/headRebuild', { repoId: 'r-1' });
  });

  it('omitting the timing callback skips the leg row entirely', async () => {
    const store = { dispatch: jest.fn().mockResolvedValue({ ok: true }) };
    await expect(ops.timedDispatch(store, 'okf/x', {}, 'leg-name')).resolves.toEqual({ ok: true });
    expect(store.dispatch).toHaveBeenCalledWith('okf/x', {});
  });
});
