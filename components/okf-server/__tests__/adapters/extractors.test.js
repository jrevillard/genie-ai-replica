'use strict';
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
});
