'use strict';

// Facade at the LEGACY path (giant wave L21, #2711) — the six-class failure
// classifier moved to src/domain/head/failure-classes.js (its only require
// was already a domain-internal edge). One-line re-export: the consumers
// (the head-suite wire + the two suites driving the real module) keep the
// legacy path until the composition-root wave.

module.exports = require('../src/domain/head/failure-classes');
