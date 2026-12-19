'use strict';

// Facade at the LEGACY path (giant wave L22, #2711) — the TEI rerank
// transport moved to src/adapters/http/rerank-client.js (C3: an HTTP
// client is adapter territory). One-line re-export: the head-suite and
// ragas-suite shims keep requiring './rerank-client' and resolve the SAME
// exports object until the composition-root wave.

module.exports = require('../src/adapters/http/rerank-client');
