'use strict';
// The port-contract test for assertPort (the shape the BFF's src/domain
// carries — consolidated cross-service in #2612). The contract: a connector
// missing ANY listed method throws at construction naming the port and the
// missing member; a complete connector passes silently; non-function members
// are missing.
const { assertPort } = require('../../src/domain/port-check');

describe('port-check: the injected-connector shape contract', () => {
  test('a complete connector passes', () => {
    const store = { insert() {}, find() {}, remove() {} };
    expect(() => assertPort(store, 'store', ['insert', 'find', 'remove'])).not.toThrow();
  });

  test('a missing member throws naming the port and the member', () => {
    const store = { insert() {} };
    expect(() => assertPort(store, 'repository-store', ['insert', 'findById'])).toThrow(
      /repository-store does not implement the port \(findById\)/
    );
  });

  test('a non-function member is missing', () => {
    const store = { insert() {}, findById: null };
    expect(() => assertPort(store, 'store', ['findById'])).toThrow(TypeError);
  });

  test('an undefined connector throws on the first method', () => {
    expect(() => assertPort(undefined, 'store', ['insert'])).toThrow(TypeError);
  });
});
