'use strict';

const { isArangoDuplicateName } = require('../arango-duplicate-name');

describe('isArangoDuplicateName', () => {
  it('reads the ArangoDB error number (errorNum 1207) as "the name is taken"', () => {
    // The measured driver shape (arangojs 8.8.1 / 10.1.2): the error body
    // carries the HTTP status in `code` and the ArangoDB error number in
    // `errorNum` — a duplicate name arrives as errorNum 1207 + code 409.
    expect(isArangoDuplicateName({ errorNum: 1207, code: 409 })).toBe(true);
    expect(isArangoDuplicateName({ errorNum: 1207 })).toBe(true);
  });

  it('does not read `code` — 1207 is an ArangoDB number, never an HTTP status', () => {
    // The dead arm this rule replaced: `error.code === 1207` never matched,
    // and in the one copy the class had it silently disabled the
    // duplicate-name branch.
    expect(isArangoDuplicateName({ code: 1207 })).toBe(false);
  });

  it('leaves the other ArangoDB answers alone', () => {
    expect(isArangoDuplicateName({ errorNum: 1202, code: 404 })).toBe(false); // document absent
    expect(isArangoDuplicateName({ errorNum: 1203, code: 404 })).toBe(false); // collection absent
    expect(isArangoDuplicateName({ errorNum: 1204, code: 404 })).toBe(false); // no match
    expect(isArangoDuplicateName({ errorNum: 1210, code: 409 })).toBe(false); // unique violation
    expect(isArangoDuplicateName({ errorNum: 1200, code: 409 })).toBe(false); // revision conflict
  });

  it('survives a missing or empty error', () => {
    expect(isArangoDuplicateName(null)).toBe(false);
    expect(isArangoDuplicateName(undefined)).toBe(false);
    expect(isArangoDuplicateName({})).toBe(false);
    expect(isArangoDuplicateName(new Error('boom'))).toBe(false);
  });
});
