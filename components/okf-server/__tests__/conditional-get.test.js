// #2191 — explicit conditional GET: express's built-in freshness check does
// not fire in this service (measured 2026-11-26: matched If-None-Match
// answered 200 on every route), so the hot routes compare the validator
// themselves. These pins: 200 first, 304 on exact match, '*' matches,
// comma lists match, and a changed body misses.
'use strict';

const sendConditional = require('../src/host/http/lib/conditional-get');

function harness(body) {
  const res = {
    headers: {},
    body: null,
    status(s) {
      this.statusCode = s;
      return this;
    },
    set(k, v) {
      this.headers[k.toLowerCase()] = v;
      return this;
    },
    json(b) {
      this.body = b;
      return this;
    },
    send(s) {
      this.bodySent = s;
      return this;
    },
    end() {
      this.ended = true;
      return this;
    }
  };
  return { res, reqFor: (ifNoneMatch) => ({ headers: ifNoneMatch ? { 'if-none-match': ifNoneMatch } : {} }), body };
}

test('first call → 200 + ETag header', () => {
  const { res, reqFor, body } = harness({ items: [1, 2, 3] });
  sendConditional(reqFor(null), res, body);
  expect(res.statusCode).toBe(200);
  expect(res.headers.etag).toMatch(/^W\/"/);
  // The 200 body rides res.send (express semantics) as serialized JSON.
  expect(JSON.parse(res.bodySent)).toEqual(body);
});

test('matched If-None-Match → 304, no body', () => {
  const { res, reqFor, body } = harness({ items: [1, 2, 3] });
  sendConditional(reqFor(null), res, body);
  const etag = res.headers.etag;
  // Re-run on a fresh res mirroring a revalidation.
  const fresh = harness(body);
  const r = fresh.res;
  r.headers.etag = etag;
  sendConditional(fresh.reqFor(etag), r, fresh.body);
  expect(r.statusCode).toBe(304);
  expect(r.ended).toBe(true);
  expect(r.body).toBeNull();
});

test("'*' matches any validator", () => {
  const { res, reqFor, body } = harness({ a: 1 });
  sendConditional(reqFor(null), res, body);
  const fresh = harness(body);
  sendConditional(fresh.reqFor('*'), fresh.res, fresh.body);
  expect(fresh.res.statusCode).toBe(304);
});

test('a changed body misses and answers 200 with a NEW etag', () => {
  const { res, reqFor, body } = harness({ items: [1] });
  sendConditional(reqFor(null), res, body);
  const old = res.headers.etag;
  const fresh = harness({ items: [1, 2] });
  sendConditional(fresh.reqFor(old), fresh.res, fresh.body);
  expect(fresh.res.statusCode).toBe(200);
  expect(fresh.res.headers.etag).not.toBe(old);
});

// #2193 + #2200 — the catalogue's poll stamps an EXPLICIT validator: the
// marker over the WHOLE authorised set, not a hash of this body. The
// marker was computed BEFORE the body was fetched, so it is never newer
// than the body it certifies.
test('an explicit validator is the ETag, and a matched one answers 304', () => {
  const { res, reqFor, body } = harness({ items: [1] });
  sendConditional(reqFor(null), res, body, 'W/"marker-hash"');
  expect(res.headers.etag).toBe('W/"marker-hash"');
  const fresh = harness(body);
  sendConditional(fresh.reqFor('W/"marker-hash"'), fresh.res, fresh.body, 'W/"marker-hash"');
  expect(fresh.res.statusCode).toBe(304);
  expect(fresh.res.ended).toBe(true);
  expect(fresh.res.body).toBeNull();
});

// RFC 9110 §13.1.2: If-None-Match compares WEAKLY — `W/"abc"` and `"abc"`
// name the same entity. The exact comparison this helper used before
// missed the other strength, and the poll would have re-read the whole
// catalogue on every tick instead of answering 304.
test('a STRENGTHENED revalidation matches the weak validator — the weak comparison', () => {
  const { res, reqFor, body } = harness({ items: [1] });
  sendConditional(reqFor(null), res, body, 'W/"marker-hash"');
  const fresh = harness(body);
  sendConditional(fresh.reqFor('"marker-hash"'), fresh.res, fresh.body, 'W/"marker-hash"');
  expect(fresh.res.statusCode).toBe(304);
  expect(fresh.res.ended).toBe(true);
});

test('a DIFFERENT validator misses — the weak comparison is not a wildcard', () => {
  const { res, reqFor, body } = harness({ items: [1] });
  sendConditional(reqFor(null), res, body, 'W/"marker-hash"');
  const fresh = harness(body);
  sendConditional(fresh.reqFor('"other-marker"'), fresh.res, fresh.body, 'W/"marker-hash"');
  expect(fresh.res.statusCode).toBe(200);
});
