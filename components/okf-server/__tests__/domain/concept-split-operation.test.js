'use strict';

// Seam suite for the DOMAIN concept-split-operation factory (leaf wave
// L12, #2711). Requires the real factory directly and injects fakes for
// every collaborator — no shim, no shared-lib. The legacy suite (33K)
// drives the same ladder through the shim with its own mocks; this suite
// pins what is NEW here: the injection surface, the env/clock seams, and
// the write order + rollback contract at the factory boundary.

const { createConceptSplitOperation } = require('../../src/domain/concept-split/operation');

function make({ meta, piiFail, upsertFailOn } = {}) {
  const calls = {
    infos: [],
    warns: [],
    errors: [],
    upserts: [],
    deletes: [],
    scans: [],
    links: 0
  };
  const logger = {
    info: (...a) => calls.infos.push(a),
    warn: (...a) => calls.warns.push(a),
    error: (...a) => calls.errors.push(a)
  };
  const env = { OKF_SPLIT_SCAN_CONCURRENCY: '3', PII_WEB_CONCURRENCY: '3' };
  const svc = createConceptSplitOperation({
    logger,
    env,
    nowIso: () => '2026-12-18T00:00:00.000Z',
    metaService: {
      getConceptMeta: async (repo, id) => (meta && meta[id]) || null,
      conceptIdsExist: async (_repo, _ids) => (meta && meta.__colliding) || [],
      deleteConceptMeta: async (repo, id) => {
        calls.deletes.push(id);
        return {};
      },
      upsertConceptMeta: async (repo, part, opts) => {
        calls.upserts.push({ id: part.concept_id, opts });
        if (upsertFailOn && part.concept_id === upsertFailOn) {
          throw new Error('write failed: ' + part.concept_id);
        }
        return {};
      }
    },
    piiService: {
      scanConcept: async (repo, id) => {
        calls.scans.push(id);
        if (piiFail) throw new Error('sidecar down');
      }
    },
    extractConceptLinks: () => {
      calls.links += 1;
      return [{ to_concept_id: 'somewhere' }];
    },
    effectiveCeiling: () => ({ ceiling: 600, source: 'pin' }),
    conceptTooLargeError: (details) =>
      Object.assign(new Error('too large: ' + details.label), { code: 'CONCEPT_TOO_LARGE' }),
    workingGraphName: () => 'OKF_repo_v1'
  });
  return { svc, calls };
}

// A body the engine can split: headings every ~150 chars.
function body(sections) {
  const out = [];
  for (let i = 0; i < sections; i++) {
    out.push('# Section ' + i + '\n\n' + 'word '.repeat(30) + '\n\n');
  }
  return out.join('');
}

const REPO = { repo_id: 'r1', _key: 'r1' };

describe('concept-split-operation domain factory (L12)', () => {
  test('preview refuses a missing concept with the typed vocabulary and writes nothing', async () => {
    const { svc, calls } = make({ meta: {} });
    const res = await svc.previewConceptSplit(REPO, 'nope');
    expect(res).toMatchObject({ ok: false, code: 'CONCEPT_NOT_FOUND', status: 404 });
    expect(calls.upserts).toHaveLength(0);
    expect(calls.deletes).toHaveLength(0);
    const bad = await svc.previewConceptSplit(null, 'x');
    expect(bad).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', status: 400 });
  });

  test('preview returns the CONCEPT_TOO_LARGE refusal through the shared factory for an unsplittable body', async () => {
    const { svc } = make({
      meta: { big: { concept_id: 'big', title: 'Big', path: 'big.md', body: 'word '.repeat(400), frontmatter: {} } }
    });
    const res = await svc.previewConceptSplit(REPO, 'big');
    expect(res.ok).toBe(false);
    expect(res.code).toBe('CONCEPT_TOO_LARGE');
    expect(res.status).toBe(409);
    expect(res.details.ceiling).toBe(600);
    expect(res.details.ceiling_source).toBe('pin');
    expect(res.details.chars).toBe(400 * 5);
  });

  test('preview plans the split with the part identity conventions and annotates absorbable orphans', async () => {
    const { svc } = make({
      meta: {
        doc: {
          concept_id: 'doc',
          title: 'Doc',
          path: 'doc.md',
          body: body(12),
          frontmatter: { links: [] },
          sources: [],
          lifecycle_status: 'approved',
          trust_tier: 'tier-1',
          bundle_version: 'v3',
          ingest_labels: {}
        },
        'doc-part-2': {
          concept_id: 'doc-part-2',
          split_provenance: { source_concept_id: 'doc' }
        },
        __colliding: ['doc-part-2']
      }
    });
    const res = await svc.previewConceptSplit(REPO, 'doc');
    expect(res.ok).toBe(true);
    expect(res.plan.absorbed).toEqual(['doc-part-2']);
    expect(res.plan.parts.length).toBeGreaterThan(1);
    expect(res.plan.parts[0].concept_id).toBe('doc'); // part 1 keeps the id
    expect(res.plan.parts[1].concept_id).toBe('doc-part-2');
    expect(res.plan.parts[1].title).toMatch(/part 2/);
    expect(res.plan.ceiling).toBe(600);
    // A FOREIGN collision (no own provenance) refuses, naming the row.
    const foreign = make({
      meta: {
        doc: {
          concept_id: 'doc',
          title: 'Doc',
          path: 'doc.md',
          body: body(12),
          frontmatter: {}
        },
        'doc-part-2': { concept_id: 'doc-part-2' },
        __colliding: ['doc-part-2']
      }
    });
    const ref = await foreign.svc.previewConceptSplit(REPO, 'doc');
    expect(ref).toMatchObject({ ok: false, code: 'PART_ID_CONFLICT', status: 409 });
    expect(ref.message).toMatch(/doc-part-2/);
  });

  test('splitConcept writes parts 2..N create-only FIRST and part-1 last, then scans every part', async () => {
    const { svc, calls } = make({
      meta: {
        doc: {
          concept_id: 'doc',
          title: 'Doc',
          path: 'doc.md',
          body: body(12),
          frontmatter: { links: [] },
          sources: [],
          lifecycle_status: 'approved',
          trust_tier: 't1',
          bundle_version: 'v3',
          ingest_labels: {}
        }
      }
    });
    const res = await svc.splitConcept(REPO, 'doc', { actor: 'curator' });
    expect(res.concept_id).toBe('doc');
    expect(res.created).toBe(res.parts.length - 1);
    expect(res.updated).toBe(1);
    expect(res.ceiling).toBe(600);
    // The part-1 overwrite is the LAST upsert (the zero-partial-state order).
    const last = calls.upserts[calls.upserts.length - 1];
    expect(last.id).toBe('doc');
    expect(last.opts.createOnly).toBeUndefined();
    // Every other part wrote CREATE-ONLY with the provenance stamp from the
    // injected clock.
    for (const u of calls.upserts.slice(0, -1)) {
      expect(u.opts.createOnly).toBe(true);
      expect(u.opts.patch.split_provenance).toEqual({
        source_concept_id: 'doc',
        at: '2026-12-18T00:00:00.000Z'
      });
    }
    expect(calls.scans).toHaveLength(res.parts.length); // PII re-scan per part
    expect(calls.infos.some((a) => a[0] === 'concept.split done')).toBe(true);
    expect(calls.links).toBeGreaterThan(0); // links re-derived per part
  });

  test('splitConcept rolls back created rows when the final write fails and rethrows typed', async () => {
    const { svc, calls } = make({
      meta: {
        doc: {
          concept_id: 'doc',
          title: 'Doc',
          path: 'doc.md',
          body: body(12),
          frontmatter: { links: [] },
          sources: [],
          lifecycle_status: 'approved',
          trust_tier: 't1',
          bundle_version: 'v3',
          ingest_labels: {}
        }
      },
      upsertFailOn: 'doc' // the part-1 overwrite fails
    });
    await expect(svc.splitConcept(REPO, 'doc')).rejects.toMatchObject({
      code: 'SPLIT_WRITE_FAILED',
      status: 500
    });
    // Every CREATED part id is rolled back; the original row ('doc') is not
    // — it was never touched (its overwrite is the write that failed).
    const createdIds = calls.upserts.map((u) => u.id).filter((id) => id !== 'doc');
    expect(calls.deletes.sort()).toEqual(createdIds.sort());
    expect(calls.deletes).not.toContain('doc');
    expect(calls.errors.some((a) => a[0] === 'concept.split rolled back after a write failure')).toBe(true);
    expect(calls.scans).toHaveLength(0); // the scan phase never ran
  });

  test('PII scan failures are isolated per part — the split still completes', async () => {
    const { svc, calls } = make({
      piiFail: true,
      meta: {
        doc: {
          concept_id: 'doc',
          title: 'Doc',
          path: 'doc.md',
          body: body(12),
          frontmatter: { links: [] },
          sources: [],
          lifecycle_status: 'approved',
          trust_tier: 't1',
          bundle_version: 'v3',
          ingest_labels: {}
        }
      }
    });
    const res = await svc.splitConcept(REPO, 'doc');
    expect(res.created).toBe(res.parts.length - 1);
    expect(calls.scans).toHaveLength(res.parts.length); // every part attempted
    expect(calls.errors.some((a) => a[0] === 'concept.split PII scan threw (isolated)')).toBe(true);
  });
});
