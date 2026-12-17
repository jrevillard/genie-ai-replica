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

  it('reads the graph duplicate (errorNum 1925) as "the name is taken"', () => {
    // ERROR_GRAPH_DUPLICATE (ArangoDB 3.11/3.12 error table): a graph whose
    // name is already taken answers errorNum 1925 with HTTP 409 — the same
    // duplicate-name class, a different ArangoDB number than the objects'
    // own (a graph is not a collection, so the server does not answer 1207).
    expect(isArangoDuplicateName({ errorNum: 1925, code: 409 })).toBe(true);
    expect(isArangoDuplicateName({ errorNum: 1925 })).toBe(true);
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
    expect(isArangoDuplicateName({ errorNum: 10, code: 400 })).toBe(false); // bad parameter — the analyzer name-collision answer (a conflicting redefinition is a fault, not a duplicate)
    expect(isArangoDuplicateName({ errorNum: 1650, code: 500 })).toBe(false); // transaction internal — the number the dead analyzer arm carried
    expect(isArangoDuplicateName({ errorNum: 1582, code: 404 })).toBe(false); // function not found — the number the dead AQL-function arm carried
  });

  it('survives a missing or empty error', () => {
    expect(isArangoDuplicateName(null)).toBe(false);
    expect(isArangoDuplicateName(undefined)).toBe(false);
    expect(isArangoDuplicateName({})).toBe(false);
    expect(isArangoDuplicateName(new Error('boom'))).toBe(false);
  });
});
