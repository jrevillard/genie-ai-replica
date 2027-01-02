const https = require('https');
const { chromium } = require('@playwright/test');
const { loginViaUI, TEST_USER } = require('./chatbot');
// The locale the APP adopted — one home for the read (helpers/locale.js
// owns the pin, so it owns the read of what the pin produced).
const { readAdoptedLocale } = require('./locale');
// The venue's edge comes from the credential-free module: this file needs
// the edge and no credential, and the edge has one definition.
const { BASE_URL } = require('./base-url');
const { venueLaunchArgs } = require('./venue-launch-args');

/**
 * The edge's upstream-reset retry (#1847, operator-sanctioned — the one
 * transport-level exception tests/e2e/CLAUDE.md names): the k8s venue's
 * Envoy answers a keep-alive race about once per suite load — after
 * headers with its LOCAL plain-text 503, before them with a raw
 * ECONNRESET — and the idempotent methods are worth a bounded re-issue.
 * The full contract (the RFC 7231 method set, the stable reply signature,
 * no pause, the verbatim last outcome, product JSON 503s never retried)
 * is owned by this file's spec, auth-request.spec.js, over the real
 * transport.
 */
const EDGE_RESET_SIGNATURE = 'upstream connect error or disconnect/reset before headers';
const EDGE_RESET_MAX_ATTEMPTS = 3;
// The methods this suite actually drives, filtered to RFC 7231 idempotency:
// a re-sent request lands in the same state. POST is excluded — its outcome
// a re-send could not report honestly — and HEAD is excluded on both arms
// (its empty-body wire contract resolves before any body gate could fire,
// and it takes the bare-transport short-circuit below). OPTIONS and TRACE
// are idempotent but have no caller in this tree.
const IDEMPOTENT_METHODS = ['GET', 'DELETE', 'PUT'];

/** The edge's reset reply on the wire: a 503 whose body carries the STABLE
 *  prefix of Envoy's local reply (the volatile "reset reason: ..." clause
 *  is deliberately not matched). Both arms of the gate read the reply
 *  through this ONE predicate, so widening one arm cannot leave the other
 *  behind. */
function isEdgeResetReply(status, bodyText) {
  return status === 503 && typeof bodyText === 'string' && bodyText.includes(EDGE_RESET_SIGNATURE);
}

/** The rejection arm: the non-JSON guard rejected the edge's text reply,
 *  or the race landed before any headers (a raw ECONNRESET — Node does
 *  not distinguish a mid-body reset, which an idempotent re-issue also
 *  survives; the bound and the verbatim rethrow keep either shape
 *  honest). `mayRetry` is the admission decision, computed ONCE in
 *  `request()` — RFC 7231 idempotent methods, plus the one sanctioned
 *  convergent POST (the sweep's retract) when its caller asks for it —
 *  so the two arms can never disagree about who may retry. */
function isEdgeResetRetryEligible(mayRetry, error) {
  if (!mayRetry || !error) {
    return false;
  }
  if (error.code === 'ECONNRESET') {
    return true;
  }
  return error.nonJsonBody === true && isEdgeResetReply(error.status, error.bodyText);
}

/** The resolution arm: with `options.raw` the body is the WANTED text, so
 *  the edge's reset reply reaches the caller as a RESOLVED 503 whose data
 *  is that text — the rejection arm never fires for that caller. A JSON
 *  content type is the endpoint's OWN verdict (a product envelope can
 *  quote the reset text verbatim) and is never retried. */
function isRawEdgeReset(mayRetry, res) {
  return (
    mayRetry &&
    isEdgeResetReply(res.status, res.data) &&
    !/json/i.test(String((res.headers && res.headers['content-type']) || ''))
  );
}

/**
 * Make an HTTPS request ignoring self-signed certificate errors.
 * @param {string} method - HTTP method
 * @param {string} path - URL path
 * @param {object} [options] - Additional options (headers, body, raw,
 *   contentType, timeoutMs, edgeResetRetry) — `timeoutMs` overrides the
 *   30 s transport budget for a caller whose leg is legitimately slower
 *   (the venue profile's agent posture probe); expiry stays the failure.
 *   `body` is written whenever it is present (anything but `undefined`):
 *   a string travels as-is (`''` is an explicit empty body, with the
 *   Content-Type set), anything else is JSON-stringified — so `null`,
 *   `0` and `false` stringify to `"null"`, `"0"` and `"false"`, never to
 *   an absent body; omit the option for no body.
 *   `edgeResetRetry: true` admits the POST (and only a POST) into the
 *   bounded edge-reset retry — a per-call opt-in for a POST whose effect
 *   converges (the sweep's retract, #1892; sanctioned in
 *   tests/e2e/CLAUDE.md's retry inventory, entry 4), never a widening of
 *   POST at large. Any other combination — another method, or a truthy
 *   value that is not the literal `true` — is REFUSED with a rejection
 *   naming the option: an opt-in the mechanism cannot honour is never
 *   silently ignored (the #1905 lesson).
 * @returns {Promise<{status: number, data: object, headers: object}>}
 */
function request(method, path, options = {}) {
  const attempt = () =>
    new Promise((resolve, reject) => {
      // Parsed INSIDE the executor: a path the URL parser refuses must
      // reject the promise — the helper's contract is to always return one
      // — not throw synchronously out of the call frame before a handler
      // could attach.
      const url = new URL(path, BASE_URL);
      const reqOptions = {
        hostname: url.hostname,
        port: url.port || 443,
        path: url.pathname + url.search,
        method,
        rejectUnauthorized: false,
        timeout: options.timeoutMs || 30000,
        headers: options.headers || {},
        // One socket per request. The global agent keeps sockets alive
        // (Node >= 19), and an endpoint that does not consume the request
        // body — Keycloak's DELETE on the role-mappings collection — leaves
        // that body in the socket: the NEXT request on the same connection
        // is then read as a malformed one and answers 400 Bad Request.
        agent: false
      };

      const req = https.request(reqOptions, (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          // A non-JSON body is a broken endpoint, not a usable value: resolve
          // with the raw text and the caller's status guard would report a
          // misleading failure. Fail here with the observed body instead. An
          // empty body resolves as null data — a 204-style success with no
          // payload is not malformed.
          if (body === '') {
            resolve({ status: res.statusCode, data: null, headers: res.headers });
            return;
          }
          // A raw read: the caller wants the body AS TEXT (the runtime
          // config is JavaScript, not JSON). The JSON parser below must not
          // reject it.
          if (options.raw) {
            resolve({ status: res.statusCode, data: body, headers: res.headers });
            return;
          }
          try {
            resolve({ status: res.statusCode, data: JSON.parse(body), headers: res.headers });
          } catch {
            const error = new Error(
              `${method} ${path} returned a non-JSON body (HTTP ${res.statusCode}): ${body.slice(0, 200)}`
            );
            // The endpoint answered — it just did not answer with JSON. The
            // status travels with the error: the retry verdict follows the
            // server's state (a 5xx is an outage a retry may survive), not
            // the content type. A rejection without a status is a transport
            // failure. The FULL body travels beside the message: the gate
            // reads bodyText, so a future rewording of this message's prose
            // cannot break the retry verdict.
            error.nonJsonBody = true;
            error.status = res.statusCode;
            error.bodyText = body;
            reject(error);
          }
        });
      });

      req.on('error', reject);

      // https.request's timeout option only starts the clock — without a
      // handler the stalled socket is never destroyed and the promise
      // hangs past the 30s budget.
      req.on('timeout', () => {
        req.destroy(new Error(`Request timed out after ${reqOptions.timeout}ms: ${method} ${path}`));
      });

      if (options.body !== undefined) {
        const bodyStr = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
        req.setHeader('Content-Type', options.contentType || 'application/json');
        req.write(bodyStr);
      }
      req.end();
    });

  // The admission decision is computed ONCE here, and both retry arms
  // read it — they can never disagree about who may retry. RFC 7231
  // idempotent methods are admitted by the method set; a non-idempotent
  // method only by the per-call opt-in (`edgeResetRetry: true`, #1892),
  // whose convergence argument names the sweep's retract POST and
  // nothing else. A flag the mechanism cannot honour — another method,
  // or a value that is not the literal `true` — is refused LOUD: an
  // opt-in silently absorbed is the caller believing it opted in while
  // riding the bare transport (the #1905 lesson, one layer down).
  const retryAllowed = options.edgeResetRetry === true && method === 'POST';
  if (options.edgeResetRetry !== undefined && !retryAllowed) {
    // String(), not JSON.stringify: the guard exists FOR garbage values,
    // and a BigInt or a circular object would make the serializer throw
    // synchronously out of request() — the helper always returns a
    // promise, even about a bad flag. Even String() can throw (an object
    // engineered to refuse its ToPrimitive conversion), so the rendering
    // carries its own fallback: the refusal still names the option and
    // the inventory entry.
    let rendered;
    try {
      rendered = String(options.edgeResetRetry);
    } catch {
      rendered = 'an unrenderable value';
    }
    // The method renders under the SAME guard as the flag value (#3396):
    // a method that refuses its string conversion (a Symbol, an object
    // with a throwing toString) must not make the refusal itself throw
    // synchronously out of request() — the helper always returns a
    // promise, even about a bad method.
    let renderedMethod;
    try {
      renderedMethod = String(method);
    } catch {
      renderedMethod = 'an unrenderable method';
    }
    return Promise.reject(
      new Error(
        `edgeResetRetry is POST-only and literal-true: ${renderedMethod} with ${rendered} is refused — see retry inventory entry 4 in tests/e2e/CLAUDE.md`
      )
    );
  }
  const mayRetry = IDEMPOTENT_METHODS.includes(method) || retryAllowed;
  if (!mayRetry) {
    // Bare transport, visible in code: the gate's method set already
    // says no, but the short-circuit makes the POST contract explicit.
    return attempt();
  }
  let attemptsLeft = EDGE_RESET_MAX_ATTEMPTS;
  const run = () =>
    attempt()
      .catch((error) => {
        attemptsLeft -= 1;
        if (attemptsLeft > 0 && isEdgeResetRetryEligible(mayRetry, error)) {
          return run();
        }
        throw error;
      })
      .then((res) => {
        if (isRawEdgeReset(mayRetry, res)) {
          attemptsLeft -= 1;
          if (attemptsLeft > 0) {
            return run();
          }
        }
        return res;
      });
  return run();
}

/**
 * Get a Keycloak admin token from the master realm.
 * Uses admin-cli client with password grant.
 * @param {string} [adminPassword] - Keycloak admin password (defaults to
 *   env KEYCLOAK_ADMIN_PASSWORD; the env ADMIN_TOKEN wins over the
 *   environment's password, an explicit argument wins over both)
 * @returns {Promise<string>} Access token string
 */
async function getAdminToken(adminPassword) {
  // ADMIN_TOKEN is the runner's alternative to the password, and it WINS
  // over the environment's password (an explicit argument still wins over
  // both) - the same precedence the provisioning script uses. One
  // precedence everywhere matters: the fixtures would be provisioned with
  // one credential while the venue-profile probes minted another, and the
  // probes would answer 401.
  const token = process.env.ADMIN_TOKEN;
  if (!adminPassword && token) {
    return token;
  }
  const password = adminPassword || process.env.KEYCLOAK_ADMIN_PASSWORD;
  if (!password) {
    throw new Error('KEYCLOAK_ADMIN_PASSWORD env var is required');
  }

  const body = new URLSearchParams({
    client_id: 'admin-cli',
    grant_type: 'password',
    username: 'admin',
    password
  }).toString();

  // The transport is read through the module object at CALL time — the
  // codebase's substitution idiom (keycloak-admin.js, venue-profile.js) —
  // so the no-access_token verdict below is unit-coverable offline
  // (#1842): the same function answers at runtime, a unit spec swaps it.
  const res = await module.exports.request('POST', '/auth/realms/master/protocol/openid-connect/token', {
    body,
    contentType: 'application/x-www-form-urlencoded'
  });

  if (res.status !== 200) {
    throw new Error(`Failed to get admin token: ${res.status} ${JSON.stringify(res.data)}`);
  }
  // A 200 without a token is the same failure class: every later realm
  // call would run without a token (a `Bearer undefined` header). A proxy
  // error page shaped as JSON answers like this.
  if (!res.data || !res.data.access_token) {
    throw new Error(
      `Failed to get admin token: the endpoint answered 200 without an access_token ` +
        `${JSON.stringify(res.data).substring(0, 300)}`
    );
  }
  return res.data.access_token;
}

// Remediation hint shared by the two getUserToken guards below.
const ROPC_REALM_HINT =
  'pass { realm: <test-realm> } for a test-only realm provisioned with ' + 'enableDirectAccessGrants';

/**
 * Get a user token via ROPC (Resource Owner Password Credentials).
 *
 * Only works on realms whose client has directAccessGrantsEnabled —
 * i.e. test-only realms like `genie2` whose spec provisions the grant
 * (see enableDirectAccessGrants). The primary `genie` realm refuses
 * ROPC by design; use getSessionTokenViaUI there.
 * @param {string} username - Keycloak username
 * @param {string} password - User password
 * @param {object} [options] - Optional overrides
 * @param {string} options.realm - Keycloak realm (REQUIRED, ROPC-enabled)
 * @param {string} [options.clientId='genie-app'] - Keycloak client ID
 * @returns {Promise<string>} Access token string
 */
async function getUserToken(username, password, options = {}) {
  const realm = options.realm;

  if (!realm) {
    throw new Error(`getUserToken: realm is required — ${ROPC_REALM_HINT}`);
  }
  if (realm === 'genie') {
    throw new Error(
      `getUserToken: realm 'genie' refuses ROPC by design — mint a ` +
        `primary-realm token with getSessionTokenViaUI, or ${ROPC_REALM_HINT}`
    );
  }
  const clientId = options.clientId || 'genie-app';

  const body = new URLSearchParams({
    client_id: clientId,
    grant_type: 'password',
    username,
    password
  }).toString();

  const res = await request('POST', `/auth/realms/${encodeURIComponent(realm)}/protocol/openid-connect/token`, {
    body,
    contentType: 'application/x-www-form-urlencoded'
  });

  if (res.status !== 200) {
    throw new Error(`Failed to get user token: ${res.status} ${JSON.stringify(res.data)}`);
  }
  return res.data.access_token;
}

/**
 * Read the access token held by a page's own login session.
 *
 * Direct access grants (ROPC) are disabled on the realm by design, so a
 * spec that already logged in through the browser must reuse that
 * session's token instead of minting a second one with getUserToken.
 * oidc-client-ts persists its user under a `oidc.user:` key in
 * sessionStorage on this app.
 * @param {import('@playwright/test').Page} page - A logged-in page
 * @returns {Promise<string>} Access token string
 * @throws {Error} When the page session carries no token (not logged in)
 */
async function getSessionToken(page) {
  const { token, parseError } = await page.evaluate(() => {
    const key = Object.keys(sessionStorage).find((k) => k.startsWith('oidc.user:'));
    if (!key) return { token: null };
    try {
      const user = JSON.parse(sessionStorage.getItem(key));
      return { token: user?.access_token || null };
    } catch (e) {
      return { token: null, parseError: e.message };
    }
  });

  if (!token) {
    throw new Error(
      'No access token in the page session — the page is not logged in' +
        (parseError ? ` (the oidc.user entry is not valid JSON: ${parseError})` : '')
    );
  }
  return token;
}

// Ceiling for suites that mint session tokens through a browser login:
// on a stalled stack one login cycle costs ≈135s (two attempts of 30s
// navigation + 15s redirect wait + retry budget), and a beforeAll can
// stack admin-API requests (each at the 30s request cap) on top of it.
// Sized with the documents sweep's worst case (#1864's retract remedy —
// SWEEP_DOCS_MAX_DELETES owns the delete-budget arithmetic): 135 s login
// + 60 s list + 180 s deletes = 375 s, so 420 s leaves margin without
// loosening the sweep's own token-window bound. Apply with
// `test.describe.configure({ timeout: ... })` for the tests and
// test.setTimeout(...) inside beforeAll — hooks read the project
// timeout, not the suite timeout.
const SESSION_MINT_TIMEOUT_MS = 420000;

/**
 * Ceiling for the delete fan-out of a cleanup sweep.
 *
 * The sweep must fit TWO limits, and they are not the same clock:
 *
 *  - the HOOK's budget (420 s, SESSION_MINT_TIMEOUT_MS) counts
 *    everything, including the login that mints the token (≈135 s on a
 *    stalled stack);
 *  - the TOKEN's life (the realm's `accessTokenLifespan` — 300 s, the
 *    shipped default: `docker-compose.yaml` pins
 *    `KEYCLOAK_ACCESS_TOKEN_LIFESPAN:-300` and `configs/keycloak/
 *    genie-realm.yaml` feeds it into the realm; `deploy/ansible` leaves
 *    its own variable optional, so a deployment CAN run another value)
 *    starts when the token is ISSUED — during the OIDC code
 *    exchange inside the login redirect, BEFORE the mint returns. The
 *    window the sweep works in is therefore 300 s MINUS the gap between
 *    the issuance and the mint returning.
 *
 * After the mint the sweep lists the population (≤ 2 pages at the 30 s
 * request cap = 60 s) and deletes the suite's own files. Since #1864 a
 * SERVING document costs up to THREE calls (DELETE refused 409, retract,
 * DELETE again) — the worst-case wave is therefore 3 × 30 s = 90 s, and
 * the documents budget must be sized on that wave, not on the one-call
 * wave the conversation sweep still has. At width 10 the documents
 * delete budget (SWEEP_DOCS_MAX_DELETES, below) costs 2 × 90 s = 180 s:
 * 60 + 180 = 240 s of sweep work, inside the token's 300 s with ~60 s
 * left for that gap. With the login counted, 135 + 60 + 180 = 375 s,
 * inside the hook's 420 s (SESSION_MINT_TIMEOUT_MS).
 *
 * The arithmetic counts ONE attempt per call: the idempotent legs and
 * the sweep's retract leg (#1892) also carry the sanctioned edge-reset
 * retry (#1847, up to 3 attempts × 30 s each), so a reset landing inside
 * the sweep window can stretch it past these bounds — the margins above
 * (~60 s on the token, 45 s on the hook) are what absorbs it, and the
 * sweep reports a token-expiry 401 by name if they ever do not.
 *
 * The wave width is bounded by the BUDGET and by what a shared stack
 * can take. The engine says how the contention behaves, and both
 * engines are in the field:
 *
 *  - RocksDB — the DEFAULT since ArangoDB 3.4, and what the venue's
 *    deployment passes explicitly (`--server.storage-engine=rocksdb`) —
 *    takes its locks per DOCUMENT: concurrent deletes of distinct
 *    documents do not conflict, and a conflict surfaces as a
 *    write-write conflict (error 1200; 1201 is "datfile sealed");
 *  - MMFiles — only where a deployment selects it explicitly — takes
 *    the write lock per COLLECTION. The conversation delete opens a
 *    write transaction over six collections (chat-history-service.js),
 *    so a wave of concurrent deletes serialises on that lock and the
 *    waits grow with the wave width until the transaction lock timeout
 *    surfaces.
 *
 * Ten at a time is what the budget above is sized for, and it keeps the
 * fan-out a modest load on a shared stack — on either engine.
 */
const SWEEP_DELETE_CONCURRENCY = 10;

/**
 * How many pages of the population a cleanup sweep enumerates.
 *
 * One page is not enough to know what the sweep owns. Both list
 * endpoints search a SUPERSET of the suite's own files: doc-repo matches
 * CONTAINS(LOWER(file_name)) OR CONTAINS(LOWER(source_url)), and the
 * conversation list matches LIKE over title OR lastMessage OR category.
 * A sweep that stops at the first page therefore cannot tell "the files
 * beyond the page are not mine" from "the files beyond the page are mine
 * and were not removed" — and the second one is a leftover.
 *
 * Two pages are what the sweep enumerates: 100 files for the doc-repo
 * sweep (its endpoint caps `limit` at 50) and 200 conversations for the
 * chat sweep (its endpoint accepts 100). The delete budget below is a
 * separate cap. Beyond the two pages the sweep says it could not
 * enumerate the whole population.
 */
const SWEEP_MAX_LIST_PAGES = 2;

/**
 * How many of the suite's own CONVERSATIONS one sweep deletes.
 *
 * One call per conversation (a bare DELETE — conversations have no
 * dataprep state to retract): 50 deletes in waves of 10 cost
 * 5 × 30 s = 150 s, inside both clocks with the pre-#1864 margins. The
 * DOCUMENTS sweep has its own cap below: #1864's retract remedy gave a
 * serving document a three-call worst case, and sizing the SHARED cap
 * on that model would have silently halved the conversation sweep's
 * reach (#1864 quality review).
 */
const SWEEP_MAX_DELETES = 50;

/**
 * How many of the suite's own DOCUMENTS one sweep deletes.
 *
 * Sized on the WORST wave, not the typical one (#1864): a serving
 * document costs up to three calls (DELETE refused 409, retract,
 * DELETE again), so a wave of 10 costs up to 3 × 30 s = 90 s (the wave
 * arithmetic lives on SWEEP_DELETE_CONCURRENCY). 20 documents = 2 waves
 * = 180 s, which is what keeps the whole sweep inside the token's
 * 300 s (60 s of listing + 180 s of deletes + the issuance gap). A
 * bigger delete set overruns the budget, so the sweep deletes what fits
 * and REPORTS the rest — a leftover is reported, never dropped.
 */
const SWEEP_DOCS_MAX_DELETES = 20;

/**
 * The token's expiry, for a failure report that names the cause.
 *
 * Never throws: a token that is not a JWT, or one without an `exp`
 * claim, has no expiry to report — and a diagnostic must not take the
 * cleanup down before a single delete has run. The reason it could not
 * be read travels IN the label, so nothing is swallowed.
 *
 * @param {string} token - the access token the sweep holds
 * @returns {string} the expiry as an ISO timestamp, or why it is unknown
 */
function tokenExpiryLabel(token) {
  try {
    const exp = parseJwtClaims(token).exp;
    return exp ? new Date(exp * 1000).toISOString() : 'unknown (the token carries no exp claim)';
  } catch (e) {
    return `unknown (the token could not be read: ${e.message})`;
  }
}

/**
 * Describe a 401 from an authenticated endpoint.
 *
 * The verdict is the SERVER's, not the sweep's: both endpoints answer
 * `TOKEN_EXPIRED` and `TOKEN_INVALID` with the same status, and a
 * rotated signing key answers the latter. Calling that an expiry sends
 * the operator after the wrong layer.
 *
 * @param {{status: number, data: object}} res - the request helper's response
 * @param {string} token - the access token the sweep holds
 * @returns {string} the description for the failure report
 */
function describeUnauthorized(res, token) {
  const verdict = res.data?.error;
  const expiry = verdict === 'TOKEN_EXPIRED' ? ` — the access token expired at ${tokenExpiryLabel(token)}` : '';
  return `HTTP 401 (the endpoint answered ${verdict ?? 'no error code'}${expiry})`;
}

/**
 * Deduplicate the sweep's candidate rows by id: pagination drift can list
 * the same row on two page reads, and a duplicated entry in the delete
 * set runs a second DELETE against an id the sweep already converged (the
 * endpoint answers 404 for the removed resource) — turning a clean state
 * into a spurious cleanup failure (#1864, #1893). A row whose id cannot
 * be derived cannot be deduped — each such row stands alone, and its
 * delete fails loud on the missing id.
 *
 * @param {Array<object>} rows the sweep's candidate rows
 * @param {(row: object) => string|number|undefined|null} idOf the row's id reader
 * @returns {Array<object>} the rows with repeated ids dropped (first wins)
 */
function dedupeByIds(rows, idOf) {
  const seenIds = new Set();
  return rows.filter((row) => {
    const id = idOf(row);
    if (id === undefined || id === null) return true;
    if (seenIds.has(id)) return false;
    seenIds.add(id);
    return true;
  });
}

/**
 * Map `fn` over `items`, at most `limit` calls in flight at a time. The
 * results keep the input order, so a failure report reads the same way
 * whatever order the calls completed in.
 *
 * Safe by construction: a call that THROWS does not end the batch. The
 * rejection is captured, every item is attempted, and the lowest-indexed
 * failure is rethrown once the whole batch has run. Without the
 * capture, the first rejection propagates straight out of
 * `Promise.all`: the caller loses the whole batch's report, while the
 * sibling workers keep going in the background — deleting after the hook
 * has already failed, unobserved. The two sweeps do not rely on the
 * rethrow — they catch inside the mapper so they can name each failure —
 * but the guarantee is the helper's, and the failure that is rethrown
 * must not depend on which call rejected FIRST: the index decides, not
 * the clock.
 *
 * @param {Array} items - the items to map
 * @param {number} limit - the maximum number of calls in flight
 * @param {Function} fn - called with (item, index); its result is kept
 * @returns {Promise<Array>} the results, in the input order
 */
async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  const failures = [];
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = await fn(items[index], index);
      } catch (e) {
        failures.push({ index, error: e });
      }
    }
  });
  await Promise.all(workers);
  if (failures.length > 0) {
    // The lowest index, not the first to reject: the same input must
    // raise the same error whatever order the calls completed in.
    failures.sort((a, b) => a.index - b.index);
    throw failures[0].error;
  }
  return results;
}

/**
 * Open one browser session on the venue and report what the session SAW:
 * the realm token it carries and the locale the APP adopted.
 *
 * The locale is set on the CONTEXT (`newContext({ locale })`), so the app
 * boots on `navigator.language` — the app's own detection order, with no
 * stored preference in a fresh context to override it. The adopted
 * language is then read off `<html lang>`, the attribute main.js writes
 * with the locale the app actually booted with: the deployment's
 * whitelist is only HALF of the frontend's rule (the active set is the
 * build's locale FILES filtered by the whitelist), and only the app can
 * say which files it ships. A deployment whose whitelist names a locale
 * its build does not carry falls back to 'en', and this is the probe that
 * sees it.
 *
 * The teardown contract is the one getSessionTokenViaUI owns: a session
 * that failed throws its failure (with a teardown failure as the cause),
 * a teardown failure on a successful session throws too, and a clean run
 * returns what it saw.
 *
 * @param {object} [options]
 * @param {{username: string, password: string}} [options.user] - Defaults to
 *        TEST_USER.
 * @param {string} [options.locale] - The locale the context boots with.
 * @returns {Promise<{token: string, adopted: string, at: number}>} the
 *        session's token, the locale the app adopted, and when the session
 *        was opened (the age the callers bound their cache by)
 */
async function openVenueSession({ browser, user, locale } = {}) {
  let ownBrowser = null;
  let context = null;
  let seen = { token: null, adopted: null, at: Date.now() };
  let sessionError = null;
  let teardownError = null;
  try {
    // The throwaway browser carries the venue mapping (empty unless
    // E2E_VENUE_IP is set): Chromium resolves hostnames with its own stack,
    // so a browser launched without it cannot open a venue whose name the
    // runner cannot resolve.
    ownBrowser = browser ? null : await chromium.launch({ args: venueLaunchArgs() });
    context = await (browser || ownBrowser).newContext({ ignoreHTTPSErrors: true, locale });
    const page = await context.newPage();
    await loginViaUI(page, user || TEST_USER);
    seen = {
      token: await getSessionToken(page),
      adopted: await readAdoptedLocale(page),
      at: Date.now()
    };
  } catch (e) {
    sessionError = e;
  } finally {
    if (context) {
      try {
        await context.close();
      } catch (e) {
        teardownError = e;
      }
    }
    if (ownBrowser) {
      try {
        await ownBrowser.close();
      } catch (e) {
        if (!teardownError) teardownError = e;
      }
    }
  }
  return resolveSessionOutcome(sessionError, teardownError, seen);
}

/**
 * Log in through the UI in a throwaway session and return that session's
 * access token — the cleanup paths' replacement for minting a token with
 * ROPC, which the realm refuses by design.
 * @param {object} [options]
 * @param {import('@playwright/test').Browser} [options.browser] - Reuse this
 *        browser; launches a throwaway chromium when omitted.
 * @param {{username: string, password: string}} [options.user] - Defaults to
 *        TEST_USER.
 * @returns {Promise<string>} Access token string
 */
async function getSessionTokenViaUI({ browser, user } = {}) {
  // ONE session primitive (openVenueSession above) owns the browser, the
  // context, the login and the teardown contract — this is its token-only
  // face. The teardown contract is the one resolveSessionOutcome owns: a
  // session that failed throws its failure (with a teardown failure as the
  // cause), a teardown failure on a successful session throws too, and a
  // clean run returns what it saw (#1883).
  const session = await openVenueSession({ browser, user });
  return session.token;
}

/**
 * The throwaway session's error-priority contract (#1883): the LOGIN
 * failure is the primary error — a teardown failure rides along as its
 * cause; a teardown failure on a login that SUCCEEDED is still thrown (the
 * minted token is discarded rather than returned over a loudly-failing
 * cleanup); a clean run returns the token. Exported for the unit spec: the
 * contract is behaviour, and behaviour is tested, not trusted.
 */
function resolveSessionOutcome(loginError, teardownError, token) {
  if (loginError) {
    if (teardownError) loginError.cause = teardownError;
    throw loginError;
  }
  if (teardownError) throw teardownError;
  return token;
}

/**
 * Parse JWT claims without verification (decode payload only).
 * @param {string} token - JWT token string
 * @returns {object} Decoded claims object
 */
function parseJwtClaims(token) {
  if (!token || typeof token !== 'string') {
    throw new Error('Invalid JWT: token must be a non-empty string');
  }
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error('Invalid JWT format: expected 3 parts');
  }
  try {
    const payload = Buffer.from(parts[1], 'base64url').toString('utf8');
    return JSON.parse(payload);
  } catch (e) {
    throw new Error(`Invalid JWT payload: ${e.message}`, { cause: e });
  }
}

module.exports = {
  getAdminToken,
  getUserToken,
  getSessionToken,
  getSessionTokenViaUI,
  openVenueSession,
  resolveSessionOutcome,
  parseJwtClaims,
  request,
  mapWithConcurrency,
  dedupeByIds,
  describeUnauthorized,
  SESSION_MINT_TIMEOUT_MS,
  SWEEP_DELETE_CONCURRENCY,
  SWEEP_MAX_LIST_PAGES,
  SWEEP_MAX_DELETES,
  SWEEP_DOCS_MAX_DELETES
};
