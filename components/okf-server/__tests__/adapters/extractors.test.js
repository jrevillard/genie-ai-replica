'use strict';
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Direct suite for the document text extractors (#2899). The pdf/docx legs
// stub their heavy packages at the require seam (jest.mock with a factory —
// the adapter's LAZY requires resolve through it); the html leg drives the
// REAL turndown, whose markdown output is the contract the topics parser
// consumes (atx headings + fenced code ARE the turndown configuration's
// observable effect: `{headingStyle:'atx', codeBlockStyle:'fenced'}`).
// Each leg delegates to its package with the shape the domain consumes -
// docx returns mammoth's raw-text result object, pdf returns pdf-parse's,
// html is a plain string (the domain unwraps the first two,
// src/domain/producer-documents/service.js).
jest.mock('pdf-parse', () => jest.fn(async (buffer) => ({ text: `PDF[${buffer.length}]`, numpages: 2 })));
jest.mock('mammoth', () => ({
  extractRawText: jest.fn(async ({ buffer }) => ({ value: `DOCX[${buffer.toString()}]` }))
}));

const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');
const { createDocumentExtractors } = require('../../src/adapters/documents/extractors');

describe('adapters/documents extractors', () => {
  test('pdf leg hands the buffer to pdf-parse and returns its text envelope', async () => {
    const { pdf } = createDocumentExtractors();
    const buf = Buffer.from('binary-bytes');
    const out = await pdf(buf);
    expect(out).toEqual({ text: 'PDF[12]', numpages: 2 });
    expect(pdfParse).toHaveBeenCalledWith(buf);
  });

  test('docx leg rides mammoth.extractRawText({ buffer })', async () => {
    const { docx } = createDocumentExtractors();
    const buf = Buffer.from('docx-bytes');
    const out = await docx(buf);
    expect(out.value).toBe('DOCX[docx-bytes]');
    expect(mammoth.extractRawText).toHaveBeenCalledWith({ buffer: buf });
  });

  test('html leg converts through the REAL turndown (atx headings, fenced code)', async () => {
    const { html } = createDocumentExtractors();
    const md = await html(Buffer.from('<h1>Title</h1><p>Body <strong>bold</strong></p>'));
    expect(md).toContain('# Title');
    expect(md).toContain('**bold**');
    const code = await html(Buffer.from('<pre><code>x = 1</code></pre>'));
    expect(code).toContain('```\nx = 1\n```');
  });

  test('a parser failure propagates (never an empty document)', async () => {
    pdfParse.mockRejectedValueOnce(new Error('corrupt pdf'));
    const { pdf } = createDocumentExtractors();
    await expect(pdf(Buffer.from('x'))).rejects.toThrow('corrupt pdf');
  });
});
