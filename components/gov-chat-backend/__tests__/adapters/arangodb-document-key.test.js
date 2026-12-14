// The ArangoDB document-id helper: collection/key -> key.
const { documentKey } = require('../../src/adapters/arangodb/document-key');

describe('documentKey', () => {
  it('returns the bare key of a full document id', () => {
    expect(documentKey('conversations/abc')).toBe('abc');
    expect(documentKey('messages/m1/x')).toBe('x');
  });

  it('returns a bare key unchanged', () => {
    expect(documentKey('abc')).toBe('abc');
  });
});
