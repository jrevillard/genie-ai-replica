'use strict';

/**
 * #2594 — the OKF browser's client-direct translation helper.
 *
 * The contract under test: the browser translates repository content to the
 * selected UI locale through the EXISTING translation endpoints, in the same
 * call shape the FAQ surface consumes — `source_lang: 'en'` as a constant (the
 * deployment's ingestion-language knob lives server-side; this client never
 * claims to know it). Fallback-first: a failed, empty or malformed response
 * keeps the English original and reports ok:false — reading a concept is
 * never blocked by the translator. The in-session memo makes a repeat read of
 * the same (concept, locale) — back/forward navigation included — cost zero
 * round trips.
 */

const mockPost = jest.fn();

jest.mock('@/services/httpService', () => ({
  __esModule: true,
  default: { post: (...a) => mockPost(...a) }
}));

// A fresh module per test: the memo is module state, and a clean memo per
// test is what lets each case prove its own call pattern. No test-only
// reset export — the production module carries none.
function loadFresh() {
  let mod;
  jest.isolateModules(() => {
    mod = require('@/services/okfTranslationService').default;
  });
  return mod;
}

const okResponse = (data) => Promise.resolve({ data });

beforeEach(() => {
  mockPost.mockReset();
});

describe('okfTranslationService — gate (#2594)', () => {
  test('needsTranslation is false for en and empty, true for any other locale', () => {
    const svc = loadFresh();
    expect(svc.needsTranslation('en')).toBe(false);
    expect(svc.needsTranslation('')).toBe(false);
    expect(svc.needsTranslation(undefined)).toBe(false);
    expect(svc.needsTranslation('fr')).toBe(true);
    expect(svc.needsTranslation('zh')).toBe(true);
  });

  test('the source language is the FAQ constant en — never a config read', () => {
    const svc = loadFresh();
    expect(svc.SOURCE_LANG).toBe('en');
  });
});

describe('okfTranslationService — translateConceptBody', () => {
  test('posts the markdown endpoint with the FAQ call shape and returns the translation', async () => {
    const svc = loadFresh();
    mockPost.mockReturnValue(okResponse({ translated_markdown: '## Bonjour' }));
    const res = await svc.translateConceptBody('r1', 'c1', '## Hello', 'fr');
    expect(mockPost).toHaveBeenCalledWith(
      'translate/markdown',
      {
        markdown: '## Hello',
        source_lang: 'en',
        target_lang: 'fr'
      },
      // silent: the interceptor's error toast stays off — a refused or dead
      // translator is an EXPECTED fallback here (the FAQ precedent never
      // toasted). timeout: a hung translator must not park the spinner.
      { silent: true, timeout: 60000 }
    );
    expect(res).toEqual({ ok: true, text: '## Bonjour' });
  });

  test('an en locale never reaches the endpoint (gate, memo-independent)', async () => {
    const svc = loadFresh();
    const res = await svc.translateConceptBody('r1', 'c1', '## Hello', 'en');
    expect(mockPost).not.toHaveBeenCalled();
    expect(res).toEqual({ ok: false, text: '## Hello' });
  });

  test('an HTTP failure keeps the English original, reports ok:false, and leaves a trace', async () => {
    const svc = loadFresh();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockPost.mockReturnValue(Promise.reject(new Error('network down')));
    const res = await svc.translateConceptBody('r1', 'c1', '## Hello', 'fr');
    expect(res).toEqual({ ok: false, text: '## Hello' });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  test('a 400 refusal (unsupported language) keeps the original, no throw', async () => {
    const svc = loadFresh();
    const err = new Error('refused');
    err.status = 400;
    mockPost.mockReturnValue(Promise.reject(err));
    const res = await svc.translateConceptBody('r1', 'c1', '## Hello', 'xx');
    expect(res).toEqual({ ok: false, text: '## Hello' });
  });

  test('an empty or malformed payload is not a translation — ok:false, original kept', async () => {
    const svc = loadFresh();
    mockPost.mockReturnValue(okResponse({ translated_markdown: '' }));
    const empty = await svc.translateConceptBody('r1', 'c1', '## Hello', 'fr');
    expect(empty).toEqual({ ok: false, text: '## Hello' });

    mockPost.mockReturnValue(okResponse({}));
    const missing = await svc.translateConceptBody('r1', 'c2', '## Hello', 'fr');
    expect(missing).toEqual({ ok: false, text: '## Hello' });
  });

  test('the memo answers a repeat (concept, locale) read with ZERO round trips', async () => {
    const svc = loadFresh();
    mockPost.mockReturnValue(okResponse({ translated_markdown: '## Bonjour' }));
    await svc.translateConceptBody('r1', 'c1', '## Hello', 'fr');
    const again = await svc.translateConceptBody('r1', 'c1', '## Hello', 'fr');
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(again).toEqual({ ok: true, text: '## Bonjour' });
    // A different locale is a different memo entry — the call happens.
    mockPost.mockReturnValue(okResponse({ translated_markdown: '## Hola' }));
    const es = await svc.translateConceptBody('r1', 'c1', '## Hello', 'es');
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(es.text).toBe('## Hola');
    // A different concept likewise.
    await svc.translateConceptBody('r1', 'c2', '## World', 'es');
    expect(mockPost).toHaveBeenCalledTimes(3);
  });

  test('the body memo is an LRU bounded at 100 — the oldest concept evicts', async () => {
    const svc = loadFresh();
    mockPost.mockImplementation((_endpoint, payload) => okResponse({ translated_markdown: 'T:' + payload.markdown }));
    for (let i = 0; i < 100; i++) await svc.translateConceptBody('r1', 'c' + i, 'md' + i, 'fr');
    expect(mockPost).toHaveBeenCalledTimes(100);
    // The 101st concept evicts the oldest (c0); re-reading c0 re-fires.
    await svc.translateConceptBody('r1', 'c100', 'md100', 'fr');
    expect(mockPost).toHaveBeenCalledTimes(101);
    await svc.translateConceptBody('r1', 'c0', 'md0', 'fr');
    expect(mockPost).toHaveBeenCalledTimes(102);
    // A recent entry (c99) is still cached — no call.
    await svc.translateConceptBody('r1', 'c99', 'md99', 'fr');
    expect(mockPost).toHaveBeenCalledTimes(102);
  });

  test('a failed translation is retried on the next read — the memo caches successes only', async () => {
    const svc = loadFresh();
    mockPost.mockReturnValueOnce(Promise.reject(new Error('down')));
    const first = await svc.translateConceptBody('r1', 'c1', '## Hello', 'fr');
    expect(first.ok).toBe(false);
    mockPost.mockReturnValueOnce(okResponse({ translated_markdown: '## Bonjour' }));
    const second = await svc.translateConceptBody('r1', 'c1', '## Hello', 'fr');
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(second.ok).toBe(true);
  });
});

describe('okfTranslationService — translateTitles (tree rows, batch)', () => {
  test('batches one call and maps results back by index', async () => {
    const svc = loadFresh();
    mockPost.mockReturnValue(okResponse({ translated_texts: ['Salut', 'Monde'] }));
    const res = await svc.translateTitles(['Hello', 'World'], 'fr');
    expect(mockPost).toHaveBeenCalledWith(
      'translate',
      {
        texts: ['Hello', 'World'],
        source_lang: 'en',
        target_lang: 'fr'
      },
      { silent: true, timeout: 60000 }
    );
    expect(res).toEqual([
      { ok: true, text: 'Salut' },
      { ok: true, text: 'Monde' }
    ]);
  });

  test('an en locale returns every title untranslated with no call', async () => {
    const svc = loadFresh();
    const res = await svc.translateTitles(['Hello', 'World'], 'en');
    expect(mockPost).not.toHaveBeenCalled();
    expect(res).toEqual([
      { ok: false, text: 'Hello' },
      { ok: false, text: 'World' }
    ]);
  });

  test('a short response falls back per item — the missing indexes keep the original', async () => {
    const svc = loadFresh();
    mockPost.mockReturnValue(okResponse({ translated_texts: ['Salut'] }));
    const res = await svc.translateTitles(['Hello', 'World'], 'fr');
    expect(res).toEqual([
      { ok: true, text: 'Salut' },
      { ok: false, text: 'World' }
    ]);
  });

  test('a failed batch call falls back for every title, no throw', async () => {
    const svc = loadFresh();
    mockPost.mockReturnValue(Promise.reject(new Error('down')));
    const res = await svc.translateTitles(['Hello', 'World'], 'fr');
    expect(res).toEqual([
      { ok: false, text: 'Hello' },
      { ok: false, text: 'World' }
    ]);
  });

  test('an empty input makes no call and returns an empty mapping', async () => {
    const svc = loadFresh();
    const res = await svc.translateTitles([], 'fr');
    expect(mockPost).not.toHaveBeenCalled();
    expect(res).toEqual([]);
  });

  test('titles memo per (locale, text): a repeated title costs nothing extra', async () => {
    const svc = loadFresh();
    mockPost.mockReturnValue(okResponse({ translated_texts: ['Salut'] }));
    await svc.translateTitles(['Hello'], 'fr');
    const res = await svc.translateTitles(['Hello'], 'fr');
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(res).toEqual([{ ok: true, text: 'Salut' }]);
  });
});

// ===========================================================================
// #2597 — the FAQ arm. The sidebar used to carry its own raw fetch to the
// SAME endpoint (manual auth header, no timeout, no memo) — a parallel
// implementation that drifts from the owner. The FAQ is one document per
// deployment, so the memo key is just the locale.
// ===========================================================================
describe('okfTranslationService — translateFaq (#2597)', () => {
  test('posts the markdown endpoint with the FAQ call shape and returns the translation', async () => {
    const svc = loadFresh();
    mockPost.mockReturnValue(okResponse({ translated_markdown: '## Bonjour' }));
    const res = await svc.translateFaq('## Hello', 'fr');
    expect(mockPost).toHaveBeenCalledWith(
      'translate/markdown',
      { markdown: '## Hello', source_lang: 'en', target_lang: 'fr' },
      { silent: true, timeout: 60000 }
    );
    expect(res).toEqual({ ok: true, text: '## Bonjour' });
  });

  test('an en locale never reaches the endpoint', async () => {
    const svc = loadFresh();
    const res = await svc.translateFaq('## Hello', 'en');
    expect(mockPost).not.toHaveBeenCalled();
    expect(res).toEqual({ ok: false, text: '## Hello' });
  });

  test('the FAQ memo is per locale: a repeat read costs nothing extra', async () => {
    const svc = loadFresh();
    mockPost.mockReturnValue(okResponse({ translated_markdown: '## Bonjour' }));
    await svc.translateFaq('## Hello', 'fr');
    const res = await svc.translateFaq('## Hello', 'fr');
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(res).toEqual({ ok: true, text: '## Bonjour' });
  });

  test('a DIFFERENT locale is a different memo entry', async () => {
    const svc = loadFresh();
    mockPost.mockReturnValue(okResponse({ translated_markdown: '## Bonjour' }));
    await svc.translateFaq('## Hello', 'fr');
    mockPost.mockReturnValue(okResponse({ translated_markdown: '## Hallo' }));
    const res = await svc.translateFaq('## Hello', 'de');
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(res).toEqual({ ok: true, text: '## Hallo' });
  });

  test('an empty translation keeps the original (ok:false), no memo write', async () => {
    const svc = loadFresh();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockPost.mockReturnValue(okResponse({ translated_markdown: '' }));
    const res = await svc.translateFaq('## Hello', 'fr');
    expect(res).toEqual({ ok: false, text: '## Hello' });
    // failures-only memo policy: a second read RETRIES the backend — one
    // outage must not stick English for the whole session
    mockPost.mockReturnValue(okResponse({ translated_markdown: '## Bonjour' }));
    const retried = await svc.translateFaq('## Hello', 'fr');
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(retried).toEqual({ ok: true, text: '## Bonjour' });
    warn.mockRestore();
  });

  test('a transport failure keeps the original and leaves a trace', async () => {
    const svc = loadFresh();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const rejected = Promise.reject(new Error('network down'));
    rejected.catch(() => {}); // RED-safe: consume the rejection so a missing arm cannot crash the runner
    mockPost.mockReturnValue(rejected);
    const res = await svc.translateFaq('## Hello', 'fr');
    expect(res).toEqual({ ok: false, text: '## Hello' });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
