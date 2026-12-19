'use strict';
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Direct suite for the document text extractors (#2899). The pdf/docx legs
// stub their heavy packages at the require seam (jest.mock with a factory —
// the adapter's LAZY requires resolve through it); the html leg drives the
// REAL turndown, whose markdown output is the contract the topics parser
// consumes.
jest.mock('pdf-parse', () => jest.fn(async (buffer) => ({ text: `PDF[${buffer.length}]` })));

const { createDocumentExtractors } = require('../../src/adapters/documents/extractors');

describe('adapters/documents extractors', () => {
  test('pdf leg hands the buffer to pdf-parse and returns its text envelope', async () => {
    const { pdf } = createDocumentExtractors();
    const out = await pdf(Buffer.from('binary-bytes'));
    expect(out.text).toBe('PDF[12]');
  });

  test('docx leg rides mammoth.extractRawText({ buffer })', async () => {
    jest.doMock('mammoth', () => ({
      extractRawText: jest.fn(async ({ buffer }) => ({ value: `DOCX[${buffer.toString()}]` }))
    }));
    const { docx } = createDocumentExtractors();
    const out = await docx(Buffer.from('docx-bytes'));
    expect(out.value).toBe('DOCX[docx-bytes]');
    jest.dontMock('mammoth');
  });

  test('html leg converts through the REAL turndown (atx headings, fenced code)', async () => {
    const { html } = createDocumentExtractors();
    const md = await html(Buffer.from('<h1>Title</h1><p>Body <strong>bold</strong></p>'));
    expect(md).toContain('# Title');
    expect(md).toContain('**bold**');
    const code = await html(Buffer.from('<pre><code>x = 1</code></pre>'));
    expect(code).toContain('```\nx = 1\n```');
  });
});
