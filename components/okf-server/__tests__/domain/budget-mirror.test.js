// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The contextual-budget-mirror DOMAIN factory — dataprep's budget
// arithmetic over an INJECTED env + parsePositiveInt (the #2901 purity
// doctrine). No jest.mock; the env is a plain object the tests mutate.

const { createBudgetMirror, CHARS_PER_TOKEN } = require('../../src/domain/concept-ceiling/budget-mirror');

const passthrough = (raw, fallback, opts) => {
  const n = parseInt(raw, 10);
  return Number.isInteger(n) && n >= (opts && opts.min ? opts.min : 1) ? n : fallback;
};

function makeMirror(env = {}) {
  return createBudgetMirror({ parsePositiveInt: passthrough, env });
}

describe('budget-mirror domain — the reservation terms', () => {
  test('CHARS_PER_TOKEN is the module constant (4)', () => {
    expect(CHARS_PER_TOKEN).toBe(4);
  });

  test('the defaults when env is empty: 512 x 4 output, 500 chunk, 4 batch', () => {
    const m = makeMirror();
    const t = m.budgetTerms();
    expect(t.batchSize).toBe(4);
    expect(t.chunkChars).toBe(500);
    expect(t.output).toBe(512 * 4);
    expect(t.prompt).toBe(Math.ceil(1014 / 4));
    expect(t.total).toBe(t.prompt + t.batch + t.output + t.scaffold);
  });

  test('the output term SCALES with the batch (512 per chunk of the batch)', () => {
    const m = makeMirror({ DATAPREP_LLM_LABEL_BATCH_SIZE: '8' });
    expect(m.budgetTerms().output).toBe(512 * 8);
    expect(m.budgetTerms().batchSize).toBe(8);
  });

  test('the batch term is the SMALLEST configured chunk size (worst-case safe ceiling)', () => {
    const m = makeMirror({ DATAPREP_CHUNK_SIZE_PDF: '300', DATAPREP_CHUNK_SIZE_MD: '900' });
    const t = m.budgetTerms();
    expect(t.chunkChars).toBe(300); // the smallest wins
    // an unknown extension falls back to the global default (500), which is
    // itself part of the set
    expect(m.budgetTerms().chunkChars).toBe(300);
    const globalSmaller = makeMirror({ DATAPREP_CHUNK_SIZE: '200', DATAPREP_CHUNK_SIZE_MD: '900' });
    expect(globalSmaller.budgetTerms().chunkChars).toBe(200);
  });

  test('an unusable env int falls back to the default (never NaN)', () => {
    const m = makeMirror({ DATAPREP_CONTEXTUAL_MAX_TOKENS: 'garbage' });
    expect(m.budgetTerms().output).toBe(512 * 4);
    const zero = makeMirror({ DATAPREP_CHUNK_SIZE: '0' });
    expect(zero.budgetTerms().chunkChars).toBe(500);
  });

  test('the serialized batch reserves the ensure_ascii WORST case (x6 per char)', () => {
    const m = makeMirror();
    // itemOverhead = '{"index": 0, "text": ""}'.length = 22; per item
    // 22 + 500*6; separators (n-1) * 2; converted to tokens by ceil(/4).
    const per = 24 + 500 * 6; // '{"index": 0, "text": ""}'.length = 24
    const chars = 4 * per + 3 * 2;
    expect(m.serializedBatchChars(4, 500)).toBe(chars);
    expect(m.budgetTerms().batch).toBe(Math.ceil(chars / 4));
    expect(m.serializedBatchChars(0, 500)).toBe(0);
  });

  test('the prompt override is stripped then measured; empty override = default', () => {
    const m = makeMirror({ CONTEXTUAL_RETRIEVAL_PROMPT: '  hello world  ' });
    expect(m.budgetTerms().prompt).toBe(Math.ceil(11 / 4));
    const empty = makeMirror({ CONTEXTUAL_RETRIEVAL_PROMPT: '   ' });
    expect(empty.budgetTerms().prompt).toBe(Math.ceil(1014 / 4));
  });

  test('the memo recomputes when an env VALUE changes, not otherwise', () => {
    const env = { DATAPREP_CONTEXTUAL_MAX_TOKENS: '512' };
    const m = makeMirror(env);
    const t1 = m.budgetTerms();
    expect(t1.output).toBe(512 * 4); // the pre-change computation
    env.DATAPREP_CONTEXTUAL_MAX_TOKENS = '256';
    const t2 = m.budgetTerms();
    expect(t2).not.toBe(t1); // recomputed, not the memo
    expect(t2.output).toBe(256 * 4);
    env.DATAPREP_CONTEXTUAL_MAX_TOKENS = '256'; // same value: memo hit (observable only via behaviour)
    expect(m.budgetTerms()).toBe(t2);
    m._resetTermsForTesting();
    const t3 = m.budgetTerms();
    expect(t3).not.toBe(t2); // a fresh object after the reset
    expect(t3).toEqual(t2);
  });
});

describe('budget-mirror domain — deriveCeiling', () => {
  test('a fitting window: ceiling = usable tokens x CHARS_PER_TOKEN', () => {
    const m = makeMirror();
    const r = m.deriveCeiling(65536);
    expect(r.fits).toBe(true);
    expect(r.usableTokens).toBe(65536 - r.terms.total);
    expect(r.ceiling).toBe((65536 - r.terms.total) * 4);
    expect(r.terms).toBe(m.budgetTerms()); // the same memoized terms
  });

  test('a window that cannot hold the reservations: fits=false, ceiling 0', () => {
    const m = makeMirror();
    const r = m.deriveCeiling(100);
    expect(r.fits).toBe(false);
    expect(r.ceiling).toBe(0);
    expect(r.usableTokens).toBe(0);
  });

  test('a non-finite window: fits=false (never NaN)', () => {
    const m = makeMirror();
    const r = m.deriveCeiling(Number.NaN);
    expect(r.fits).toBe(false);
    expect(r.ceiling).toBe(0);
  });
});
