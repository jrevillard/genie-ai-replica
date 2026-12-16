'use strict';

// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The document text extractors adapter (MR 4l of the hexagonal
// carry-over, #2711) — the three package-backed legs of the legacy
// convertDocument's pdf/docx/html branches. The requires stay LAZY
// (inside the legs, verbatim legacy shape): pdf-parse, mammoth and
// turndown are heavy and most imports never touch all three. The
// xlsx/csv converters are NOT here (they carry their own structure and
// the topics leg) — they arrive as injected converters.

function createDocumentExtractors() {
  async function pdf(buffer) {
    const pdfParse = require('pdf-parse');
    return pdfParse(buffer);
  }

  async function docx(buffer) {
    const mammoth = require('mammoth');
    return mammoth.extractRawText({ buffer });
  }

  async function html(buffer) {
    const TurndownService = require('turndown');
    const td = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
    return td.turndown(buffer.toString('utf8'));
  }

  return { pdf, docx, html };
}

module.exports = { createDocumentExtractors };
