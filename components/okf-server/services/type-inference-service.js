'use strict';

// Facade at the LEGACY path (giant wave L21, #2711) — the type-inference
// heuristics moved to src/domain/repository/type-inference.js (its only
// require was already a domain-internal edge). One-line re-export: the
// consumers (the ingest wire, the controller's resolveStrategy seam, and
// the two jest.mock-pinned suites) keep the legacy path until the
// composition-root wave.

module.exports = require('../src/domain/repository/type-inference');
