'use strict';

// Seam suite for the DOMAIN attribution factory (leaf wave L11, #2711).
// Requires the real factory directly and injects fakes — no shim, no
// shared-lib. Tier/behavioral depth stays with the legacy suite through
// the shim; this suite pins what is NEW here: the injection surface and
// the measured constants the export contract carries.

const {
  createRagasAttribution,
  COVERAGE_MIN,
  PROBE_STRIDE,
  PROBE_WINDOW_WORDS,
  RANK_PROBE_CAVEAT
} = require('../../src/domain/ragas/attribution');
const { createRagasStore } = require('../../src/adapters/arangodb/ragas-store');

function make({ teiEmbed, logger, rows } = {}) {
  const calls = { warns: [] };
  const db = {
    query: async () => ({ all: async () => rows || [] })
  };
  const svc = createRagasAttribution({
    store: createRagasStore({ getDb: async () => db, logger: { info: () => {}, warn: () => {} } }),
    teiEmbed:
      teiEmbed ||
      (async () => {
        return [[0.1, 0.2]];
      }),
    logger: logger || {
      warn: (...a) => calls.warns.push(a),
      info: () => {}
    }
  });
  return { svc, db, calls };
}

describe('ragas attribution domain factory (L11)', () => {
  test('pins the measured probe constants on the export contract', () => {
    expect(COVERAGE_MIN).toBe(0.85);
    expect(PROBE_WINDOW_WORDS).toBe(8);
    expect(PROBE_STRIDE).toBe(4);
    expect(RANK_PROBE_CAVEAT).toBe('ranked with the current embedding model — re-run the benchmark to confirm');
  });

  test('the pure text ladder behaves: stopwords, short passages, stride windows', () => {
    const { svc } = make();
    expect(svc.norm('  The quick   brown fox ')).toBe('the quick brown fox');
    const ts = svc.tokenSet('The cat and the dog are here');
    expect(ts.has('cat')).toBe(true);
    expect(ts.has('dog')).toBe(true);
    expect(ts.has('the')).toBe(false); // stopword
    expect(ts.has('are')).toBe(false); // stopword
    // Below MIN_NEEDLE_WORDS: no needle at all (UNPROVEN, never absent).
    expect(svc.needlesFor('alpha beta')).toEqual([]);
    // Shorter than the window: the WHOLE passage is the one needle.
    expect(svc.needlesFor('alpha beta gamma delta five six')).toEqual(['alpha beta gamma delta five six']);
    // Longer than the window: windows stepping PROBE_STRIDE.
    const words = Array.from({ length: 12 }, (_, i) => 'w' + i);
    const needles = svc.needlesFor(words.join(' '));
    expect(needles.length).toBeGreaterThan(1);
    expect(needles[0]).toBe('w0 w1 w2 w3 w4 w5 w6 w7');
    expect(needles[1].startsWith('w4 ')).toBe(true);
  });

  test('collectEvidence finds the carrier, reports the method, and never proves a no-needle passage absent', async () => {
    const { svc, db, calls } = make({
      rows: [{ key: 'c1', text: 'alpha beta gamma delta', hits: ['r1#0'] }]
    });
    const res = await svc.collectEvidence({
      rows: [{ id: 'r1', query: 'q', passages: ['alpha beta gamma delta'] }],
      graphs: ['G1']
    });
    const row = res.byRow.get('r1');
    expect(row.probeable_passages).toBe(1);
    expect(row.corpus_hits).toBe(1);
    expect(row.carriers[0].present).toBe(true);
    expect(row.carriers[0].chunks[0].key).toBe('c1');
    expect(res.method).toBe('containment(8-word needles, stride 4) + token coverage >= 0.85');
    expect(res.truncated).toBe(false);
    expect(calls.warns).toHaveLength(0);

    // The UNPROVEN case: a passage too short to needle is recorded as not
    // probeable — the caller must not read that as a corpus gap.
    const res2 = await svc.collectEvidence({
      rows: [{ id: 'r2', query: 'q', passages: ['ab cd'] }],
      graphs: ['G1']
    });
    expect(res2.byRow.get('r2').probeable_passages).toBe(0);
    expect(res2.byRow.get('r2').corpus_hits).toBe(0);
  });

  test('probeCandidateRank reports the carrier rank, and an embedding failure degrades to null with one warn', async () => {
    const { svc, db } = make({
      rows: [
        { key: 'a', score: 0.9 },
        { key: 'b', score: 0.8 },
        { key: 'carrier', score: 0.7 },
        { key: 'd', score: 0.6 }
      ]
    });
    const hit = await svc.probeCandidateRank({
      graphs: ['G1'],
      query: 'some query',
      carrierKey: 'carrier'
    });
    expect(hit).toMatchObject({ rank: 3, searched: 4, graph: 'G1', caveat: RANK_PROBE_CAVEAT });

    const calls = { warns: [] };
    const svc2 = createRagasAttribution({
      store: createRagasStore({ getDb: async () => db, logger: { info: () => {}, warn: () => {} } }),
      teiEmbed: async () => {
        throw new Error('embed down');
      },
      logger: { warn: (...a) => calls.warns.push(a), info: () => {} }
    });
    const miss = await svc2.probeCandidateRank({
      graphs: ['G1'],
      query: 'q',
      carrierKey: 'carrier'
    });
    expect(miss).toBeNull();
    expect(calls.warns).toHaveLength(1);
    expect(String(calls.warns[0][0])).toMatch(/embedding failed/);
  });

  test('a failed graph read degrades that graph honestly — the run is not sunk, the fault is logged', async () => {
    const calls = { warns: [] };
    const db = {
      query: async () => {
        throw new Error('collection missing');
      }
    };
    const svc = createRagasAttribution({
      store: createRagasStore({ getDb: async () => db, logger: { info: () => {}, warn: () => {} } }),
      teiEmbed: async () => [[0.1, 0.2]],
      logger: { warn: (...a) => calls.warns.push(a), info: () => {} }
    });
    const res = await svc.collectEvidence({
      rows: [{ id: 'r1', query: 'q', passages: ['alpha beta gamma delta'] }],
      graphs: ['G1', 'G2']
    });
    expect(res.byRow.get('r1').corpus_hits).toBe(0);
    expect(res.matched_chunks).toBe(0);
    expect(calls.warns).toHaveLength(2); // one per graph, never a throw
    expect(String(calls.warns[0][0])).toMatch(/corpus probe failed/);
  });
});
