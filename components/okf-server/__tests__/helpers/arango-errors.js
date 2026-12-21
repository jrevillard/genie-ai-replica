'use strict';
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// One builder for the errorNum'd ArangoDB errors the adapter suites stage —
// the three suites that classify absence/conflict were carrying byte-twin
// copies (W-A153 reuse finding); the classifier twins they feed live in
// src/adapters/arangodb/absence.js.
//
// @param {object} shape - the fields the engine puts on the error
//   (errorNum, statusCode, message...)
// @returns {Error} the staged error
function arangoErr(shape) {
  const e = new Error(shape.message || 'arango');
  Object.assign(e, shape);
  return e;
}

module.exports = { arangoErr };
