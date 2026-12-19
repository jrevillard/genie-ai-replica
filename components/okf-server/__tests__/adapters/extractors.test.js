'use strict';
<<<<<<< HEAD
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Direct suite for the document text extractors (#2899). The pdf/docx legs
// stub their heavy packages at the require seam (jest.mock with a factory —
// the adapter's LAZY requires resolve through it); the html leg drives the
// REAL turndown, whose markdown output is the contract the topics parser
// consumes.
jest.mock('pdf-parse', () => jest.fn(async (buffer) => ({ text: `PDF[${buffer.length}]` })));
jest.mock('mammoth', () => ({
  extractRawText: jest.fn(async ({ buffer }) => ({ value: `DOCX[${buffer.toString()}]` }))
}));

const { createDocumentExtractors } = require('../../src/adapters/documents/extractors');

describe('adapters/documents extractors', () => {
  test('pdf leg hands the buffer to pdf-parse and returns its text envelope', async () => {
    const { pdf } = createDocumentExtractors();
    const out = await pdf(Buffer.from('binary-bytes'));
    expect(out.text).toBe('PDF[12]');
  });

  test('docx leg rides mammoth.extractRawText({ buffer })', async () => {
    const { docx } = createDocumentExtractors();
    const out = await docx(Buffer.from('docx-bytes'));
    expect(out.value).toBe('DOCX[docx-bytes]');
  });

  test('html leg converts through the REAL turndown (atx headings, fenced code)', async () => {
    const { html } = createDocumentExtractors();
    const md = await html(Buffer.from('<h1>Title</h1><p>Body <strong>bold</strong></p>'));
    expect(md).toContain('# Title');
    expect(md).toContain('**bold**');
    const code = await html(Buffer.from('<pre><code>x = 1</code></pre>'));
    expect(code).toContain('```\nx = 1\n```');
  });
=======
// The document text extractors: each leg delegates to its package with the
// shape the domain consumes - docx returns mammoth's raw-text result object,
// pdf returns pdf-parse's, html is a plain string (the domain unwraps the
// first two, src/domain/producer-documents/service.js). The packages are
// mocked here: the point is the adapter's delegation, not the parsers.
const mockPdf = jest.fn(async () => ({ text: 'pdf text', numpages: 2 }));
const mockExtractRawText = jest.fn(async () => ({ value: 'docx text', messages: [] }));
const mockTurndown = jest.fn(function (opts) {
  this.opts = opts;
  this.turndown = (html) => `md(${html})`;
});

jest.mock(
  'pdf-parse',
  () =>
    (...a) =>
      mockPdf(...a),
  { virtual: false }
);
jest.mock('mammoth', () => ({ extractRawText: (...a) => mockExtractRawText(...a) }));
jest.mock('turndown', () => mockTurndown);

const { createDocumentExtractors } = require('../../src/adapters/documents/extractors');

test('pdf delegates the buffer to pdf-parse and returns its result', async () => {
  const ex = createDocumentExtractors();
  const buf = Buffer.from('%PDF');
  await expect(ex.pdf(buf)).resolves.toEqual({ text: 'pdf text', numpages: 2 });
  expect(mockPdf).toHaveBeenCalledWith(buf);
});

test('docx delegates to mammoth.extractRawText with { buffer }', async () => {
  const ex = createDocumentExtractors();
  const buf = Buffer.from('PK');
  await expect(ex.docx(buf)).resolves.toEqual({ value: 'docx text', messages: [] });
  expect(mockExtractRawText).toHaveBeenCalledWith({ buffer: buf });
});

test('html decodes utf8 and configures turndown with atx/fenced styles', async () => {
  const ex = createDocumentExtractors();
  // a non-ASCII char: a latin1 decode would garble it
  await expect(ex.html(Buffer.from('<h1>é</h1>', 'utf8'))).resolves.toBe('md(<h1>é</h1>)');
  expect(mockTurndown).toHaveBeenCalledWith({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
});

test('a parser failure propagates (never an empty document)', async () => {
  mockPdf.mockRejectedValueOnce(new Error('corrupt pdf'));
  const ex = createDocumentExtractors();
  await expect(ex.pdf(Buffer.from('x'))).rejects.toThrow('corrupt pdf');
>>>>>>> origin/main
});
