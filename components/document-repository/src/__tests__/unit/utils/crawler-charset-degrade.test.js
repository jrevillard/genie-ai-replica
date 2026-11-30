'use strict';

// The degrade branch of decodeHtmlBody: a codec that cannot handle the
// requested charset → utf8 with a warning. (The require-failure branch is
// the same try/catch shape; mocking the module ABSENT here is impossible —
// cheerio itself requires iconv-lite unguarded in the same module graph.)
jest.mock('iconv-lite', () => ({
  encodingExists: () => false
}));

const { decodeHtmlBody } = require('../../../../src/utils/crawler');

describe('decodeHtmlBody (#2228 — the codec cannot handle the charset)', () => {
  it('degrades to UTF-8 with a warning instead of throwing', () => {
    const utf8 = Buffer.from('Deux – trois', 'utf8');
    expect(decodeHtmlBody(utf8, 'text/html; charset=windows-1252')).toBe('Deux – trois');
  });
});
