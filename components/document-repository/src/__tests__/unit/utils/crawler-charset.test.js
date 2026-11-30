'use strict';

const { decodeHtmlBody } = require('../../../../src/utils/crawler');

// 'Бяла' in windows-1251 (Б=0xC1 я=0xFF л=0xEB а=0xE0)
const CP1251_BYLA = Buffer.from([0xc1, 0xff, 0xeb, 0xe0]);

describe("decodeHtmlBody (#2228 — the crawler decodes the server's charset)", () => {
  it('decodes a header-declared charset', () => {
    const html = decodeHtmlBody(CP1251_BYLA, 'text/html; charset=windows-1251');
    expect(html).toBe('Бяла');
    expect(html).not.toMatch(/\uFFFD/);
  });

  it('decodes a meta-sniffed charset when the header names none', () => {
    const head = Buffer.from(
      '<html><head><meta charset="windows-1251"></head><body>' + '\u0000'.repeat(0) + '</body></html>',
      'latin1'
    );
    const buf = Buffer.concat([head, CP1251_BYLA]);
    const html = decodeHtmlBody(buf, 'text/html');
    expect(html.slice(head.length)).toBe('Бяла');
  });

  it('sniffs the meta from a latin1 rendering of the first 2 KB (never a premature utf8 decode)', () => {
    // The meta text sits beyond byte 0: an utf8 render of unrelated bytes
    // must not corrupt the sniff.
    const pad = Buffer.from('x'.repeat(1500), 'latin1');
    const meta = Buffer.from('<meta charset="windows-1251">', 'latin1');
    const buf = Buffer.concat([pad, meta, Buffer.from('</head>', 'latin1'), CP1251_BYLA]);
    const html = decodeHtmlBody(buf, 'application/xhtml+xml');
    expect(html.slice(pad.length + meta.length + 7)).toBe('Бяла');
  });

  it('defaults to UTF-8 when neither the header nor the meta names a charset', () => {
    const utf8 = Buffer.from('héllo wörld', 'utf8');
    expect(decodeHtmlBody(utf8, 'text/html')).toBe('héllo wörld');
  });

  it('degrades an unknown charset to UTF-8 with a warning — never throws into the crawl loop', () => {
    const utf8 = Buffer.from('Прива́т', 'utf8');
    expect(decodeHtmlBody(utf8, 'text/html; charset=x-nonsense-9')).toBe('Прива́т');
  });
});
