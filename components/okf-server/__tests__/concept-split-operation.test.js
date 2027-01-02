// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// #1577 story 1 — the CURATOR-INITIATED, PER-CONCEPT, LOSSLESS split
// (concept-split-operation.js + its route/controller surface).
//
// The properties under test mirror the spec (spec-okf-curator-split):
//   CAP-1  the parts rejoin byte-for-byte and each fits the ceiling;
//   CAP-2  the unsplittable case refuses 409 with ZERO rows written;
//   the drain constraint — every part row is born-right (index_status
//   'parsed' + the repo's current graph name) through the ONE upsert path;
//   CAP-4  the route is admin-scoped and the controller gates on
//   assertWritable before any write.
// The REAL concept-splitter runs in these tests — the lossless engine is
// party to the contract, not mocked away.
jest.mock('../shared-lib/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('../shared-lib/tracing', () => ({
  withSpan: jest.fn(async (name, fn) => fn({ setAttribute: jest.fn() }))
}));
jest.mock('../shared-lib/metrics', () => ({
  getMeter: () => ({ counter: () => ({ add: jest.fn() }), createCounter: () => ({ add: jest.fn() }) })
}));
jest.mock('../shared-lib/db-connection-service', () => ({ getConnection: jest.fn() }));

const ORIGINAL_CEILING = process.env.OKF_MAX_CONCEPT_DOC_CHARS;

// A multi-heading body: with the env ceiling at 200 the real splitter yields
// THREE parts (sections merge greedily under the bound: A+B, C+D, E).
const BODY = [
  '# Alpha',
  '',
  'alpha paragraph with enough words to be a real section of the document.',
  '',
  '# Beta',
  '',
  'beta paragraph with enough words to be a real section of the document.',
  '',
  '# Gamma',
  '',
  'gamma paragraph with enough words to be a real section of the document.',
  '',
  '# Delta',
  '',
  'delta paragraph with enough words to be a real section of the document.',
  '',
  '# Epsilon',
  '',
  'epsilon paragraph with enough words to be a real section of the document.'
].join('\n');

const META_ROW = (over = {}) => ({
  repo_id: 'r1',
  concept_id: 'big-concept',
  path: 'docs/big-concept.md',
  title: 'Big Concept',
  frontmatter: { type: 'topic', title: 'Big Concept', tags: ['k'] },
  links: [{ to_concept_id: 'other', label: 'Other' }],
  sources: [{ kind: 'document', resource: 'https://x/file', file_id: 'f-1' }],
  body: BODY,
  lifecycle_status: 'draft',
  trust_tier: 'curated',
  verified: [{ by: 'human:carol', at: '2026-01-01' }],
  bundle_version: 4,
  bundle_file_id: 'bundle-split',
  ingest_labels: ['acl:open'],
  graph_name: 'OKF_r1_v1',
  content_hash: 'old-hash',
  index_status: 'indexed',
  ...over
});

let upsertConceptMeta;
let getConceptMeta;
let conceptIdsExist;
let deleteConceptMeta;
let scanConcept;
let workingGraphName;

beforeEach(() => {
  jest.resetModules();
  process.env.OKF_MAX_CONCEPT_DOC_CHARS = '200';
  upsertConceptMeta = jest.fn().mockImplementation(async (_repo, parsed) => ({
    action: parsed.concept_id === 'big-concept' ? 'updated' : 'created'
  }));
  // Default: only the ORIGINAL concept row exists; the -part-N ids are free.
  getConceptMeta = jest
    .fn()
    .mockImplementation(async (_repo, concept_id) => (concept_id === 'big-concept' ? META_ROW() : null));
  // The collision pre-check's ONE batched existence query — nothing collides.
  conceptIdsExist = jest.fn().mockResolvedValue([]);
  deleteConceptMeta = jest.fn().mockResolvedValue({});
  scanConcept = jest.fn().mockResolvedValue({ pii_state: 'clean', occurrences: [] });
  workingGraphName = jest.fn(() => 'OKF_r1_v3');

  jest.doMock('../src/domain/concept-meta/service', () => {
    const real = jest.requireActual('../src/domain/concept-meta/service');
    return {
      DRAIN_CLAIM_RESET: real.DRAIN_CLAIM_RESET,
      createConceptMetaService: () => ({
        getConceptMeta: (...a) => getConceptMeta(...a),
        upsertConceptMeta: (...a) => upsertConceptMeta(...a),
        deleteConceptMeta: (...a) => deleteConceptMeta(...a),
        conceptIdsExist: (...a) => conceptIdsExist(...a),
        contentHash: (s) => `hash:${String(s).length}`
      })
    };
  });
  jest.doMock('../src/domain/graph-lifecycle/service', () => {
    const real = jest.requireActual('../src/domain/graph-lifecycle/service');
    return {
      GraphLifecycleError: real.GraphLifecycleError,
      createGraphLifecycleService: () => ({
        workingGraphName: (...a) => workingGraphName(...a)
      })
    };
  });
  jest.doMock('../src/domain/pii/service', () => ({
    createPiiService: () => ({ scanConcept: (...a) => scanConcept(...a) })
  }));
});

afterEach(() => {
  if (ORIGINAL_CEILING === undefined) delete process.env.OKF_MAX_CONCEPT_DOC_CHARS;
  else process.env.OKF_MAX_CONCEPT_DOC_CHARS = ORIGINAL_CEILING;
});

function svc() {
  return require('../src/host/composition').splitOperation;
}

describe('splitConcept — CAP-1: the lossless, ceiling-bounded split', () => {
  test('the parts REJOIN the original body byte-for-byte and each fits the ceiling', async () => {
    const result = await svc().splitConcept({ repo_id: 'r1', lifecycle_state: 'draft' }, 'big-concept', {});
    expect(result.parts.length).toBeGreaterThan(1);
    for (const p of result.parts) expect(p.chars).toBeLessThanOrEqual(200);
    // The one invariant the whole initiative exists for: nothing lost, nothing
    // added. The parts are contiguous line ranges — re-joined in FORWARD part
    // order (result.parts is forward-ordered; the WRITE order underneath is
    // deliberately not) with the document's OWN line ending they reproduce the
    // body exactly (the newline between parts is the document's, not an
    // addition).
    const bodiesById = Object.fromEntries(upsertConceptMeta.mock.calls.map((c) => [c[1].concept_id, c[1].body]));
    expect(result.parts.map((p) => bodiesById[p.concept_id]).join('\n')).toBe(BODY);
    const sum = result.parts.reduce((a, p) => a + p.chars, 0) + (result.parts.length - 1);
    expect(sum).toBe(BODY.length);
  });

  test('part 1 keeps the concept_id; parts 2..N take -part-N ids and suffixed titles', async () => {
    const result = await svc().splitConcept({ repo_id: 'r1', lifecycle_state: 'draft' }, 'big-concept', {});
    expect(result.parts[0].concept_id).toBe('big-concept');
    // The suffix sequence follows the parts (the count comes from the real
    // splitter's seams, not from this test's arithmetic).
    result.parts.slice(1).forEach((p, i) => {
      expect(p.concept_id).toBe(`big-concept-part-${i + 2}`);
    });
    const byId = Object.fromEntries(upsertConceptMeta.mock.calls.map((c) => [c[1].concept_id, c[1]]));
    expect(byId['big-concept'].frontmatter.title).toBe('Big Concept');
    expect(byId['big-concept-part-2'].frontmatter.title).toBe('Big Concept — part 2');
    // The path suffix is partPath's own convention: ZERO-based index in, so
    // part 2 (i=1) is `-part-2.md` — the LIVE smoke caught an off-by-one
    // here (-part-3) that the id/title assertions alone let through. Ids and
    // paths must never disagree across parts.
    expect(byId['big-concept'].path).toBe('docs/big-concept.md');
    for (const u of Object.values(byId)) {
      if (u.concept_id === 'big-concept') continue;
      expect(u.path).toBe(`docs/${u.concept_id}.md`);
    }
  });

  test('the writes run parts 2..N FIRST and the part-1 overwrite LAST — a mid-loop failure can never truncate the original', async () => {
    await svc().splitConcept({ repo_id: 'r1', lifecycle_state: 'draft' }, 'big-concept', {});
    const writtenIds = upsertConceptMeta.mock.calls.map((c) => c[1].concept_id);
    expect(writtenIds[writtenIds.length - 1]).toBe('big-concept'); // the overwrite is the FINAL write
    // every non-final write is a fresh -part-N row, in DESCENDING part order
    const partIds = writtenIds.slice(0, -1);
    for (const id of partIds) expect(id).not.toBe('big-concept');
    const nums = partIds.map((id) => Number(id.match(/-part-(\d+)$/)[1]));
    expect(nums).toEqual([...nums].sort((a, b) => b - a));
  });

  test('every row is born-right: index_status parsed, the CURRENT graph name, bundle + labels carried', async () => {
    await svc().splitConcept({ repo_id: 'r1', lifecycle_state: 'draft' }, 'big-concept', {});
    for (const call of upsertConceptMeta.mock.calls) {
      const opts = call[2];
      expect(opts.graph_name).toBe('OKF_r1_v3'); // workingGraphName(repo), not the row's stale value
      expect(opts.bundle_version).toBe(4);
      // #1721: the parts mirror into the SAME bundle the original was
      // ingested from — a split must not null the mirror target identity.
      expect(opts.bundle_file_id).toBe('bundle-split');
      expect(opts.ingest_labels).toEqual(['acl:open']);
      // The caller carries NO claim-reset patch: the reset on a content
      // change is owned by the ONE update path (applyUpdate, the #1020
      // contract) — pinned in the concept-meta-service suite, not re-carried
      // (and re-drifted) here. The ONLY patch the split itself passes is the
      // #1858 provenance on the CREATED rows (parts 2..N); part 1 — the
      // overwrite of the original row — carries none.
      if (opts.createOnly) {
        expect(opts.patch).toMatchObject({ split_provenance: { source_concept_id: 'big-concept' } });
      } else {
        expect(opts.patch).toBeUndefined();
        expect(opts.createOnly).toBeUndefined();
      }
    }
    // Part 1 carries the row's own metadata through the update. Its LINKS
    // are re-derived (#1856) from part 1's own body + the carried frontmatter
    // — this fixture body carries no links and the frontmatter none, so the
    // re-derivation is empty (the spurious inheritance is the bug).
    const lastCall = upsertConceptMeta.mock.calls[upsertConceptMeta.mock.calls.length - 1];
    expect(lastCall[1].links).toEqual([]);
    // ...and parts 2..N carry sources[] UNCHANGED — provenance is not partitioned.
    for (const call of upsertConceptMeta.mock.calls.slice(0, -1)) {
      expect(call[1].sources).toEqual(META_ROW().sources);
    }
    // F1 class (#3288, W2.1): the tier's evidence column travels WITH the
    // carried tier — a split part is never a tier beside no evidence.
    for (const call of upsertConceptMeta.mock.calls) {
      expect(call[1].verified).toEqual([{ by: 'human:carol', at: '2026-01-01' }]);
    }
  });

  test('the summary counts one update (part 1) and the rest created, and PII scans every part', async () => {
    const result = await svc().splitConcept({ repo_id: 'r1', lifecycle_state: 'draft' }, 'big-concept', {});
    expect(result.created).toBe(result.parts.length - 1);
    expect(result.updated).toBe(1);
    expect(result.ceiling).toBe(200);
    expect(scanConcept).toHaveBeenCalledTimes(result.parts.length);
    // The scans see each part's OWN content (frontmatter + body) — exactly
    // what the upsert wrote for that part, never the whole concept. (The
    // scan pool makes completion order irrelevant; assert the SET.)
    const scanned = scanConcept.mock.calls.map((c) => [c[1], c[3]]); // [concept_id, body]
    for (const call of upsertConceptMeta.mock.calls) {
      expect(scanned).toContainEqual([call[1].concept_id, call[1].body]);
    }
  });
});

describe('splitConcept — CAP-2: honest refusals, zero partial state', () => {
  test('an unsplittable concept (one line over the ceiling) → 409 CONCEPT_TOO_LARGE, ZERO rows written', async () => {
    getConceptMeta.mockResolvedValue(META_ROW({ body: 'x'.repeat(500) }));
    await expect(
      svc().splitConcept({ repo_id: 'r1', lifecycle_state: 'draft' }, 'big-concept', {})
    ).rejects.toMatchObject({
      code: 'CONCEPT_TOO_LARGE',
      status: 409
    });
    expect(upsertConceptMeta).not.toHaveBeenCalled();
    expect(scanConcept).not.toHaveBeenCalled();
  });

  test('the 409 names the size, the ceiling and the remedy', async () => {
    getConceptMeta.mockResolvedValue(META_ROW({ body: 'x'.repeat(500) }));
    await expect(
      svc().splitConcept({ repo_id: 'r1', lifecycle_state: 'draft' }, 'big-concept', {})
    ).rejects.toMatchObject({
      message: expect.stringMatching(/500 characters/)
    });
    await expect(
      svc().splitConcept({ repo_id: 'r1', lifecycle_state: 'draft' }, 'big-concept', {})
    ).rejects.toMatchObject({
      message: expect.stringMatching(/200-character ceiling/)
    });
  });

  test('a within-ceiling concept is an honest 400 no-op (CONCEPT_WITHIN_CEILING), not a fake success', async () => {
    getConceptMeta.mockResolvedValue(META_ROW({ body: 'short body' }));
    await expect(
      svc().splitConcept({ repo_id: 'r1', lifecycle_state: 'draft' }, 'big-concept', {})
    ).rejects.toMatchObject({
      code: 'CONCEPT_WITHIN_CEILING',
      status: 400
    });
    expect(upsertConceptMeta).not.toHaveBeenCalled();
  });

  test('a split beyond the part cap refuses 400 TOO_MANY_PARTS with zero writes', async () => {
    // ~260 short single-line paragraphs with a 10-char ceiling: every PAIR of
    // lines exceeds the bound (so greedyMerge keeps one part each) while every
    // line itself fits (so nothing is unsplittable) — past the 200-part cap.
    const many = Array.from({ length: 260 }, (_, i) => `w${i} x`).join('\n\n');
    process.env.OKF_MAX_CONCEPT_DOC_CHARS = '10';
    getConceptMeta.mockResolvedValue(META_ROW({ body: many }));
    await expect(
      svc().splitConcept({ repo_id: 'r1', lifecycle_state: 'draft' }, 'big-concept', {})
    ).rejects.toMatchObject({
      code: 'TOO_MANY_PARTS',
      status: 400
    });
    expect(upsertConceptMeta).not.toHaveBeenCalled();
  });

  test('a missing concept is a 404, not a silent success', async () => {
    getConceptMeta.mockResolvedValue(null);
    await expect(svc().splitConcept({ repo_id: 'r1', lifecycle_state: 'draft' }, 'ghost', {})).rejects.toMatchObject({
      code: 'CONCEPT_NOT_FOUND',
      status: 404
    });
  });

  test('an unrelated concept already holding a -part-N id → 409 PART_ID_CONFLICT, ZERO rows written', async () => {
    // A real `foo-part-2.md` in the corpus yields exactly such a row — the
    // split must never silently overwrite it (the upsert WOULD: same repo_id
    // + concept_id hits the update path). The pre-check is ONE batched
    // existence query over the planned part ids.
    conceptIdsExist.mockResolvedValue(['big-concept-part-2']);
    await expect(
      svc().splitConcept({ repo_id: 'r1', lifecycle_state: 'draft' }, 'big-concept', {})
    ).rejects.toMatchObject({
      code: 'PART_ID_CONFLICT',
      status: 409
    });
    expect(conceptIdsExist).toHaveBeenCalledWith('r1', expect.arrayContaining(['big-concept-part-2']));
    await expect(
      svc().splitConcept({ repo_id: 'r1', lifecycle_state: 'draft' }, 'big-concept', {})
    ).rejects.toMatchObject({
      message: expect.stringMatching(/big-concept-part-2/)
    });
    expect(upsertConceptMeta).not.toHaveBeenCalled();
    expect(deleteConceptMeta).not.toHaveBeenCalled();
  });

  test('a mid-write failure ROLLS BACK the created rows and never truncates the original (SPLIT_WRITE_FAILED 500)', async () => {
    // The write order is parts 2..N DESCENDING then part 1: part-3 succeeds,
    // part-2 fails — the original row must never have been touched, and the
    // rollback must remove the row created before the failure.
    upsertConceptMeta.mockImplementation(async (_repo, parsed) => {
      if (parsed.concept_id !== 'big-concept' && /part-2$/.test(parsed.concept_id)) {
        throw new Error('arango transient');
      }
      return { action: parsed.concept_id === 'big-concept' ? 'updated' : 'created' };
    });
    await expect(
      svc().splitConcept({ repo_id: 'r1', lifecycle_state: 'draft' }, 'big-concept', {})
    ).rejects.toMatchObject({
      code: 'SPLIT_WRITE_FAILED',
      status: 500
    });
    // The part-1 overwrite NEVER ran (it is the last write; the failure beat it).
    const upsertedIds = upsertConceptMeta.mock.calls.map((c) => c[1].concept_id);
    expect(upsertedIds).not.toContain('big-concept');
    // The row created before the failure was rolled back.
    expect(deleteConceptMeta).toHaveBeenCalledTimes(1);
    expect(deleteConceptMeta.mock.calls[0]).toEqual(['r1', 'big-concept-part-3']);
    // The PII scans never ran on a rolled-back split.
    expect(scanConcept).not.toHaveBeenCalled();
  });
});

describe('previewConceptSplit — the preflight both surfaces run (#1577 story 2)', () => {
  test('the plan carries the per-part identity, path, title and size — and the ceiling', async () => {
    const out = await svc().previewConceptSplit({ repo_id: 'r1', lifecycle_state: 'draft' }, 'big-concept');
    expect(out.ok).toBe(true);
    const { plan } = out;
    expect(plan.ceiling).toBe(200);
    expect(plan.body_chars).toBe(BODY.length);
    expect(plan.parts.length).toBeGreaterThan(1);
    // Part 1 keeps the ORIGINAL id and path (inbound links keep resolving);
    // parts 2..N take the -part-N ids/paths and the suffixed titles — the
    // SAME helpers the write uses, so the preview cannot drift from what
    // the confirm writes.
    expect(plan.parts[0]).toMatchObject({
      concept_id: 'big-concept',
      path: 'docs/big-concept.md',
      title: 'Big Concept'
    });
    for (let i = 1; i < plan.parts.length; i += 1) {
      expect(plan.parts[i].concept_id).toBe(`big-concept-part-${i + 1}`);
      expect(plan.parts[i].path).toBe(`docs/big-concept-part-${i + 1}.md`);
      expect(plan.parts[i].title).toBe(`Big Concept — part ${i + 1}`);
    }
    for (const p of plan.parts) {
      expect(p.chars).toBeLessThanOrEqual(200);
      expect(typeof p.chars).toBe('number');
    }
    // The char counts sum to the body (the lossless invariant, previewed).
    const sum = plan.parts.reduce((a, p) => a + p.chars, 0) + (plan.parts.length - 1);
    expect(sum).toBe(BODY.length);
  });

  test('a preview WRITES NOTHING — no upsert, no delete, no PII scan', async () => {
    await svc().previewConceptSplit({ repo_id: 'r1', lifecycle_state: 'draft' }, 'big-concept');
    expect(upsertConceptMeta).not.toHaveBeenCalled();
    expect(deleteConceptMeta).not.toHaveBeenCalled();
    expect(scanConcept).not.toHaveBeenCalled();
  });

  test('a within-ceiling concept answers the typed refusal (nothing to split)', async () => {
    getConceptMeta.mockResolvedValue(META_ROW({ body: 'short body' }));
    const out = await svc().previewConceptSplit({ repo_id: 'r1', lifecycle_state: 'draft' }, 'big-concept');
    expect(out).toMatchObject({ ok: false, code: 'CONCEPT_WITHIN_CEILING', status: 400 });
    expect(out.message).toMatch(/within the 200-character ceiling/);
    expect(upsertConceptMeta).not.toHaveBeenCalled();
  });

  test('an unsplittable body answers the shared 409 refusal with size, ceiling and remedy', async () => {
    getConceptMeta.mockResolvedValue(META_ROW({ body: 'x'.repeat(500) }));
    const out = await svc().previewConceptSplit({ repo_id: 'r1', lifecycle_state: 'draft' }, 'big-concept');
    expect(out).toMatchObject({ ok: false, code: 'CONCEPT_TOO_LARGE', status: 409 });
    expect(out.message).toMatch(/500 characters/);
    expect(out.message).toMatch(/200-character ceiling/);
    expect(out.details).toMatchObject({ label: 'big-concept', chars: 500, ceiling: 200 });
  });

  test('a split beyond the part cap answers 400 TOO_MANY_PARTS', async () => {
    const many = Array.from({ length: 260 }, (_, i) => `w${i} x`).join('\n\n');
    process.env.OKF_MAX_CONCEPT_DOC_CHARS = '10';
    getConceptMeta.mockResolvedValue(META_ROW({ body: many }));
    const out = await svc().previewConceptSplit({ repo_id: 'r1', lifecycle_state: 'draft' }, 'big-concept');
    expect(out).toMatchObject({ ok: false, code: 'TOO_MANY_PARTS', status: 400 });
    expect(upsertConceptMeta).not.toHaveBeenCalled();
  });

  test('a -part-N id held by an unrelated concept answers 409 PART_ID_CONFLICT naming the rows', async () => {
    conceptIdsExist.mockResolvedValue(['big-concept-part-2']);
    const out = await svc().previewConceptSplit({ repo_id: 'r1', lifecycle_state: 'draft' }, 'big-concept');
    expect(out).toMatchObject({ ok: false, code: 'PART_ID_CONFLICT', status: 409 });
    expect(out.message).toMatch(/big-concept-part-2/);
    expect(conceptIdsExist).toHaveBeenCalledWith('r1', expect.arrayContaining(['big-concept-part-2']));
  });

  test('a missing concept answers 404 CONCEPT_NOT_FOUND', async () => {
    getConceptMeta.mockResolvedValue(null);
    const out = await svc().previewConceptSplit({ repo_id: 'r1', lifecycle_state: 'draft' }, 'ghost');
    expect(out).toMatchObject({ ok: false, code: 'CONCEPT_NOT_FOUND', status: 404 });
  });

  test('ONE refusal source: the write throws exactly what the preview returned', async () => {
    // Every refusal state: the preview's code AND message equal the write's
    // thrown code AND message — the dialog's preview and the POST's refusal
    // cannot disagree, because they are the same computation.
    const cases = [
      META_ROW({ body: 'short body' }),
      META_ROW({ body: 'x'.repeat(500) }),
      META_ROW({ body: Array.from({ length: 260 }, (_, i) => `w${i} x`).join('\n\n') })
    ];
    for (const [idx, row] of cases.entries()) {
      if (idx === 2) process.env.OKF_MAX_CONCEPT_DOC_CHARS = '10';
      getConceptMeta.mockResolvedValue(row);
      const preview = await svc().previewConceptSplit({ repo_id: 'r1' }, 'big-concept');
      expect(preview.ok).toBe(false);
      await expect(svc().splitConcept({ repo_id: 'r1' }, 'big-concept', {})).rejects.toMatchObject({
        code: preview.code,
        message: preview.message,
        status: preview.status
      });
    }
    // The conflict state too.
    process.env.OKF_MAX_CONCEPT_DOC_CHARS = '200';
    getConceptMeta.mockResolvedValue(META_ROW());
    conceptIdsExist.mockResolvedValue(['big-concept-part-2']);
    const preview = await svc().previewConceptSplit({ repo_id: 'r1' }, 'big-concept');
    expect(preview.code).toBe('PART_ID_CONFLICT');
    await expect(svc().splitConcept({ repo_id: 'r1' }, 'big-concept', {})).rejects.toMatchObject({
      code: preview.code,
      message: preview.message,
      status: preview.status
    });
  });

  test('the write re-throws the REAL ConceptTooLargeError class from the shared factory', async () => {
    getConceptMeta.mockResolvedValue(META_ROW({ body: 'x'.repeat(500) }));
    await expect(svc().splitConcept({ repo_id: 'r1' }, 'big-concept', {})).rejects.toMatchObject({
      name: 'ConceptTooLargeError',
      code: 'CONCEPT_TOO_LARGE',
      status: 409
    });
  });
});

describe('split-family round (#1856 #1857 #1858 #1860 #1863)', () => {
  // The logger handle comes INSIDE each test: beforeEach runs
  // jest.resetModules(), which re-instantiates the mocked logger module — a
  // describe-scope handle would be a stale instance the service never sees.
  const theLogger = () => require('../shared-lib/logger').logger;

  afterEach(() => {
    delete process.env.OKF_IMPORT_CONCURRENCY;
    delete process.env.OKF_SPLIT_SCAN_CONCURRENCY;
    delete process.env.PII_WEB_CONCURRENCY;
  });

  // #1856 — outgoing links are PER-PART: a body-derived link rides the part
  // whose body references it; the frontmatter-derived links ride EVERY part
  // (the frontmatter carries unchanged, so its links are frontmatter facts).
  test('links partition: body wiki-links land on their part, frontmatter links ride every part', async () => {
    const FM = { type: 'topic', title: 'Big Concept', links: [{ target: './other.md', label: 'Other' }] };
    const BODY_WITH_LINK = BODY.replace('# Gamma', '# Gamma\n\nsee [[gamma-peer.md|Peer]]');
    getConceptMeta.mockResolvedValue(
      META_ROW({
        frontmatter: FM,
        body: BODY_WITH_LINK,
        links: [
          { to_concept_id: 'other', label: 'Other' },
          { to_concept_id: 'gamma-peer', label: 'Peer' }
        ]
      })
    );
    await svc().splitConcept({ repo_id: 'r1', lifecycle_state: 'draft' }, 'big-concept', {});
    expect(upsertConceptMeta.mock.calls.length).toBeGreaterThan(2);
    let sawTarget = false;
    for (const call of upsertConceptMeta.mock.calls) {
      const ids = call[1].links.map((l) => l.to_concept_id);
      expect(ids).toContain('other'); // the frontmatter link — every part
      if (call[1].body.includes('[[gamma-peer.md|Peer]]')) {
        expect(ids).toContain('gamma-peer');
        sawTarget = true;
      } else {
        expect(ids).not.toContain('gamma-peer'); // no spurious inheritance
      }
    }
    expect(sawTarget).toBe(true); // the wiki link really landed on exactly one part
  });

  // #1857 — the created part rows write CREATE-ONLY: a concurrent create of
  // a -part-N id between the pre-check and the writes fails loudly (the meta
  // service refuses) instead of silently overwriting the unrelated row.
  test('parts 2..N pass createOnly to the upsert; part 1 — the overwrite — does not', async () => {
    await svc().splitConcept({ repo_id: 'r1', lifecycle_state: 'draft' }, 'big-concept', {});
    const calls = upsertConceptMeta.mock.calls;
    expect(calls[calls.length - 1][2].createOnly).toBeUndefined();
    for (const call of calls.slice(0, -1)) {
      expect(call[2].createOnly).toBe(true);
    }
  });

  // #1858 — created rows carry split provenance (covered from the shape side
  // in the born-right test above); here the SELF-HEALING retry: rows a
  // crashed attempt of THIS split left behind are absorbed, not 409.
  test('own-provenance orphan rows from a crashed attempt are absorbed — the split proceeds, the orphan removed', async () => {
    conceptIdsExist.mockResolvedValue(['big-concept-part-2']);
    getConceptMeta.mockImplementation(async (_r, cid) => {
      if (cid === 'big-concept') return META_ROW();
      return {
        concept_id: cid,
        body: 'stale part from the crashed attempt',
        split_provenance: { source_concept_id: 'big-concept', at: '2026-12-01T00:00:00.000Z' }
      };
    });
    const result = await svc().splitConcept({ repo_id: 'r1', lifecycle_state: 'draft' }, 'big-concept', {});
    expect(result.parts.length).toBeGreaterThan(1);
    expect(deleteConceptMeta).toHaveBeenCalledWith('r1', 'big-concept-part-2');
    expect(theLogger().warn).toHaveBeenCalledWith(
      'concept.split absorbed orphan rows',
      expect.objectContaining({ repo_id: 'r1', concept_id: 'big-concept', absorbed: ['big-concept-part-2'] })
    );
    expect(upsertConceptMeta).toHaveBeenCalled();
  });

  test('a MIXED collision (own orphan + foreign row) refuses 409 naming ONLY the foreign one — nothing deleted', async () => {
    conceptIdsExist.mockResolvedValue(['big-concept-part-2', 'big-concept-part-3']);
    getConceptMeta.mockImplementation(async (_r, cid) => {
      if (cid === 'big-concept') return META_ROW();
      if (cid === 'big-concept-part-2') {
        return {
          concept_id: cid,
          body: 'x',
          split_provenance: { source_concept_id: 'big-concept', at: '2026-12-01T00:00:00.000Z' }
        };
      }
      return { concept_id: cid, body: 'an unrelated concept — no provenance' };
    });
    await expect(
      svc().splitConcept({ repo_id: 'r1', lifecycle_state: 'draft' }, 'big-concept', {})
    ).rejects.toMatchObject({
      code: 'PART_ID_CONFLICT',
      status: 409,
      message: expect.stringMatching(/big-concept-part-3/)
    });
    expect(deleteConceptMeta).not.toHaveBeenCalled();
    expect(upsertConceptMeta).not.toHaveBeenCalled();
  });

  // #1860 — the scan pool derives from the paired capacity settings and the
  // capacity actually used is logged (the import path precedent).
  test('the split scan pool derives from OKF_IMPORT_CONCURRENCY and is logged with the pairing verdict', async () => {
    process.env.OKF_IMPORT_CONCURRENCY = '2';
    await svc().splitConcept({ repo_id: 'r1', lifecycle_state: 'draft' }, 'big-concept', {});
    const cap = theLogger().info.mock.calls.find((c) => c[0] === 'OKF split scan capacity');
    expect(cap).toBeTruthy();
    expect(cap[1]).toMatchObject({ repo_id: 'r1', scan_pool: 2, source: 'OKF_IMPORT_CONCURRENCY' });
  });

  test('the split scan pool honors its own env first, and falls back to 4 when nothing is set', async () => {
    process.env.OKF_SPLIT_SCAN_CONCURRENCY = '7';
    await svc().splitConcept({ repo_id: 'r1', lifecycle_state: 'draft' }, 'big-concept', {});
    let cap = theLogger().info.mock.calls.find((c) => c[0] === 'OKF split scan capacity');
    expect(cap[1]).toMatchObject({ scan_pool: 7, source: 'OKF_SPLIT_SCAN_CONCURRENCY' });

    delete process.env.OKF_SPLIT_SCAN_CONCURRENCY;
    delete process.env.OKF_IMPORT_CONCURRENCY;
    await svc().splitConcept({ repo_id: 'r1', lifecycle_state: 'draft' }, 'big-concept', {});
    cap = theLogger()
      .info.mock.calls.filter((c) => c[0] === 'OKF split scan capacity')
      .pop();
    expect(cap[1]).toMatchObject({ scan_pool: 4, source: 'default' });
  });

  // M3 — a RACED part write (createOnly refused mid-write) surfaces AS its
  // typed 409 naming the raced id, after the rollback restored the corpus —
  // not the generic SPLIT_WRITE_FAILED 500.
  test('a mid-write createOnly race keeps its 409 PART_ID_CONFLICT (rollback still ran)', async () => {
    upsertConceptMeta.mockImplementation(async (_repo, parsed) => {
      if (parsed.concept_id === 'big-concept-part-2') {
        const e = new Error('createOnly: concept big-concept-part-2 already exists in repo r1');
        e.code = 'PART_ID_CONFLICT';
        e.status = 409;
        throw e;
      }
      return { action: parsed.concept_id === 'big-concept' ? 'updated' : 'created' };
    });
    await expect(
      svc().splitConcept({ repo_id: 'r1', lifecycle_state: 'draft' }, 'big-concept', {})
    ).rejects.toMatchObject({ code: 'PART_ID_CONFLICT', status: 409 });
    // the rollback ran: a part written BEFORE the raced one was removed
    expect(deleteConceptMeta).toHaveBeenCalled();
    // part 1 was never written (the failure beat the final overwrite)
    const upsertedIds = upsertConceptMeta.mock.calls.map((c) => c[1].concept_id);
    expect(upsertedIds).not.toContain('big-concept');
  });

  // M4 — the FR-7 tolerance: a throwing link extractor never kills the
  // split; the part rows carry empty links and the warn names the part.
  test('a link re-derivation failure degrades to empty links (the split proceeds)', async () => {
    const parserService = require('../src/host/composition').parserService;
    const spy = jest.spyOn(parserService, 'extractConceptLinks').mockImplementation(() => {
      throw new Error('markdown-it exploded');
    });
    try {
      const result = await svc().splitConcept({ repo_id: 'r1', lifecycle_state: 'draft' }, 'big-concept', {});
      expect(result.parts.length).toBeGreaterThan(1);
      for (const call of upsertConceptMeta.mock.calls) {
        expect(call[1].links).toEqual([]);
      }
      expect(theLogger().warn).toHaveBeenCalledWith(
        'concept.split link re-derivation failed (non-fatal)',
        expect.objectContaining({ concept_id: expect.any(String), error: 'markdown-it exploded' })
      );
    } finally {
      spy.mockRestore();
    }
  });

  // #1863 — re-splitting a part composes from the BASE id: the new sibling
  // ids continue AFTER the re-split row and the suffix never compounds.
  test('re-splitting a part composes ids/titles/paths from the BASE — no compound suffixes', async () => {
    getConceptMeta.mockImplementation(async (_r, cid) =>
      cid === 'big-concept-part-2'
        ? META_ROW({
            concept_id: 'big-concept-part-2',
            path: 'docs/big-concept-part-2.md',
            title: 'Big Concept — part 2'
          })
        : null
    );
    const result = await svc().splitConcept({ repo_id: 'r1', lifecycle_state: 'draft' }, 'big-concept-part-2', {});
    expect(result.parts[0].concept_id).toBe('big-concept-part-2'); // part 1 keeps the input id
    const rest = result.parts.slice(1).map((p) => p.concept_id);
    for (const id of rest) expect(id).toMatch(/^big-concept-part-\d+$/); // the documented shape
    expect(rest[0]).toBe('big-concept-part-3'); // siblings continue AFTER the input part number
    const byId = Object.fromEntries(upsertConceptMeta.mock.calls.map((c) => [c[1].concept_id, c[1]]));
    expect(byId['big-concept-part-3'].frontmatter.title).toBe('Big Concept — part 3'); // no compound title
    expect(byId['big-concept-part-3'].path).toBe('docs/big-concept-part-3.md'); // no compound path
  });
});

describe('splitConcept controller — CAP-4: the write surface holds', () => {
  let splitConceptHandler;
  let repoService;
  let auditService;

  beforeEach(() => {
    repoService = {
      getById: jest.fn().mockResolvedValue({ repo_id: 'r1', lifecycle_state: 'draft' })
    };
    auditService = { writeAudit: jest.fn().mockResolvedValue(null) };
    jest.doMock('../src/domain/repository/service', () => ({ createRepositoryService: () => repoService }));
    jest.doMock('../src/domain/audit/service', () => ({ createAuditService: () => auditService }));
    const controller = require('../src/host/composition').createRepositoryController();
    splitConceptHandler = controller.splitConcept;
  });

  function call(params = {}) {
    const req = {
      params: { repo_id: 'r1', concept_id: 'big-concept', ...params },
      user: { sub: 'steward-1', name: 'Steward' },
      ip: '127.0.0.1',
      body: {}
    };
    const res = {
      statusCode: null,
      body: null,
      status(c) {
        this.statusCode = c;
        return this;
      },
      json(b) {
        this.body = b;
        return this;
      }
    };
    let nextErr = null;
    const next = (e) => {
      nextErr = e;
    };
    return splitConceptHandler(req, res, next).then(() => ({ res, nextErr }));
  }

  test('a draft repo splits and answers ok with the summary + audit record', async () => {
    const op = svc();
    const spy = jest.spyOn(op, 'splitConcept');
    const { res, nextErr } = await call();
    expect(nextErr).toBeNull();
    expect(res.statusCode).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.parts.length).toBeGreaterThan(1);
    // The service's opts contract is { actor } — actorFrom() passed FLAT was
    // the resplit audit-actor bug class; this handler must not repeat it.
    expect(spy.mock.calls[0][2]).toEqual({ actor: expect.objectContaining({ sub: 'steward-1' }) });
    expect(auditService.writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'concept.split', actor: 'steward-1', repo_id: 'r1' })
    );
  });

  test('a SERVING repo refuses through assertWritable — nothing split', async () => {
    // assertWritable keys on the INGESTED flag (the serving state), not the
    // lifecycle label — an ingested repo is read-only until retracted.
    repoService.getById.mockResolvedValue({ repo_id: 'r1', ingested_at: '2026-11-14T00:00:00Z' });
    const { nextErr } = await call();
    expect(nextErr).toBeTruthy();
    expect(upsertConceptMeta).not.toHaveBeenCalled();
    expect(auditService.writeAudit).not.toHaveBeenCalled();
  });

  test('a missing/foreign repo propagates the getById refusal (anti-enumeration) before anything runs', async () => {
    repoService.getById.mockRejectedValue(Object.assign(new Error('not found'), { status: 404 }));
    const { nextErr } = await call();
    expect(nextErr).toBeTruthy();
    expect(nextErr.status).toBe(404);
    expect(upsertConceptMeta).not.toHaveBeenCalled();
  });
});

describe('W5.1 review round — the split carries the intake dir (code-review finding, #3288)', () => {
  test('every part inherits the ORIGINAL row dir (the flattened path would re-derive "")', async () => {
    getConceptMeta.mockResolvedValue(META_ROW({ dir: 'sub/deep' }));
    await svc().splitConcept({ repo_id: 'r1', lifecycle_state: 'draft' }, 'big-concept', {});
    const calls = upsertConceptMeta.mock.calls;
    expect(calls.length).toBeGreaterThanOrEqual(2); // a real split happened
    for (const call of calls) {
      expect(call[1].dir).toBe('sub/deep'); // never clobbered to '', not even on the part-1 overwrite
    }
  });

  test('a row with NO dir field (legacy) still splits cleanly (parts carry undefined — writer derives)', async () => {
    getConceptMeta.mockResolvedValue(META_ROW({}));
    await svc().splitConcept({ repo_id: 'r1', lifecycle_state: 'draft' }, 'big-concept', {});
    for (const call of upsertConceptMeta.mock.calls) {
      // buildMetaDoc's typeof guard treats undefined exactly like absence —
      // dirnamePosix(path) fallback
      expect(call[1].dir).toBeUndefined();
    }
  });
});
