// Explicit conditional GET (#2191).
//
// WHY THIS EXISTS: express's built-in freshness flow (res.send's req.fresh
// check) does not fire in this service — measured 2026-11-26 on the local
// build: every route answers 200 on a matched If-None-Match (the ETag header
// ships, but the 304 never does — health, concepts, repos all confirmed).
// The dashboard poll and the graph mounts need REAL 304s, so the two hot
// routes compare the validator explicitly. Uses the same `etag` package
// express itself uses, so the shipped header format is unchanged.
'use strict';

const etag = require('etag');

/**
 * Send `body` with an ETag; answer 304 when If-None-Match matches.
 *
 * `validator` overrides the ETag with an EXPLICIT one — used by the
 * catalogue's poll (#2193 + #2200), whose validator is a marker over the
 * WHOLE authorised set rather than a hash of this body. The marker is
 * computed BEFORE the body is fetched, so it is never NEWER than the body
 * it certifies: a write landing in that window leaves the marker stale
 * (the poll re-reads — one redundant round trip) and never leaves it
 * fresh (which would certify a body that missed the write).
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {*} body JSON-serializable
 * @param {string} [validator] an explicit entity tag, e.g. `W/"<marker>"`
 */
function sendConditional(req, res, body, validator) {
  const json = JSON.stringify(body);
  const tag = validator || etag(json, { weak: true }); // same wire format express stamps
  res.set('ETag', tag);
  if (matchesIfNoneMatch(req.headers['if-none-match'], tag)) {
    res.status(304).end();
    return;
  }
  res.set('Content-Type', 'application/json');
  res.set('Content-Length', Buffer.byteLength(json));
  res.status(200).send(json);
}

/**
 * The LAZY form — the body is produced ONLY when the validator does not
 * match.
 *
 * The catalogue's poll (#2193 + #2200) asks the server ONE question: "did
 * the catalogue change?". The answer is the marker, and the marker alone:
 * an unchanged catalogue must not pay for the page it will not read. So the
 * route hands the body over as a THUNK and this helper owns the order —
 * the comparison happens FIRST, the body is produced only on a miss.
 *
 * The shape makes the order STRUCTURAL: the validator is an ARGUMENT, so
 * it is known before the body exists, and the body cannot be fetched
 * before the comparison. The route that answers 304 before it fetches the
 * page and the helper that stamps the ETag cannot disagree about what
 * "the same validator" means — one comparison, one format, one place.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {string|null} validator the entity tag the response will carry
 * @param {() => Promise<*>} bodyThunk produces the body (and only on a miss)
 */
async function sendConditionalLazy(req, res, validator, bodyThunk) {
  if (validator && matchesIfNoneMatch(req.headers['if-none-match'], validator)) {
    res.set('ETag', validator);
    res.status(304).end();
    return;
  }
  sendConditional(req, res, await bodyThunk(), validator);
}

/**
 * The catalogue's marker as an ENTITY TAG.
 *
 * WEAK on purpose (RFC 9110 §8.8.3.1): the marker identifies the
 * CATALOGUE, not one representation of it — the same marker rides a first
 * page of any limit, and those bodies differ. A strong tag would claim
 * two different representations are byte-identical, and they are not.
 *
 * The format lives HERE, beside the comparison that reads it: the route
 * that answers 304 before it fetches the page and the helper that stamps
 * the ETag must never disagree about what a validator looks like — a
 * drift between them produces a 304 the client cannot match.
 *
 * @param {string|null} marker the catalogue's marker
 * @returns {string|null} the entity tag, or null when there is no marker
 */
function entityTag(marker) {
  return marker ? `W/"${marker}"` : null;
}

/**
 * RFC 9110's WEAK comparison — the one If-None-Match uses.
 *
 * Two entity tags match when their opaque values are equal, REGARDLESS of
 * strength: `W/"abc"` and `"abc"` name the same entity. The exact
 * comparison this helper used before (`c.trim() === tag`) missed the
 * other strength: the poll would have re-read the whole catalogue every
 * tick instead of answering 304. RFC 9110 §13.1.2: "If-None-Match ... uses
 * the weak comparison function."
 *
 * `*` matches any validator — but only as the WHOLE field value (RFC
 * 9110 §13.1.2), never as one entry of a list.
 *
 * @param {*} inm the If-None-Match header value
 * @param {string} tag the entity tag the response carries
 * @returns {boolean} true when the request's validator matches
 */
function matchesIfNoneMatch(inm, tag) {
  if (inm === '*') return true;
  if (typeof inm !== 'string' || typeof tag !== 'string' || !tag) return false;
  const want = tag.trim().replace(/^W\//i, '');
  return inm.split(',').some((c) => c.trim().replace(/^W\//i, '') === want);
}

module.exports = sendConditional;
// The ONE comparison — the route that answers 304 BEFORE it fetches the
// page uses it too, so the two paths can never disagree about what
// "the same validator" means.
module.exports.matchesIfNoneMatch = matchesIfNoneMatch;
// The ONE comparison, used by the lazy form above: the marker alone
// answers an unchanged catalogue, and the page is fetched only on a miss.
module.exports.sendConditionalLazy = sendConditionalLazy;
// The ONE format for the catalogue's validator, beside the comparison
// that reads it.
module.exports.entityTag = entityTag;
