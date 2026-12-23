// One sidecar client, two consumers (the ragas suite domain service +, since #2322,
// head-suite-service's suite xlsx legs): the relative-path egress guard, the
// typed RAGAS_UNAVAILABLE mapping, and the deployment-config base live HERE
// so a second xlsx consumer cannot fork the contract. Extracted verbatim
// from the pre-dissolution suite service — behavior-preserving (the SSRF-guard pin in
// ragas-suite-service.test.js and the surrounding comment history stay true).

// ---------- config ---------------------------------------------------------

const RAGAS_URL = () => (process.env.OKF_RAGAS_URL || 'http://ragas-service:8090').replace(/\/+$/, '');
const RAGAS_TIMEOUT_MS = parseInt(process.env.OKF_RAGAS_TIMEOUT_MS || '600000', 10);

function ragasSecret() {
  return process.env.RAGAS_INTERNAL_SECRET || process.env.OKF_INTERNAL_SECRET || '';
}

// A sidecar path is a fixed RELATIVE path under the base: one leading '/'
// (never two — that would be an authority), then segments built from the
// characters a route name and a job id need. No scheme, no authority, no
// userinfo, no query, no whitespace.
const RELATIVE_SIDECAR_PATH = /^\/(?:[A-Za-z0-9._~-][A-Za-z0-9._~/-]*)?$/;

/**
 * Call the ragas-service sidecar. Network-class failures map to a typed
 * RAGAS_UNAVAILABLE (503) — the panel says so honestly; nothing hangs.
 */
async function sidecar(path, { method = 'POST', json, body, contentType, timeoutMs } = {}) {
  // Egress guard (review 2026-10-29): `path` is a hard-coded constant at
  // every call site — reject anything that could turn the fixed-base
  // concatenation into an arbitrary URL, so a future caller cannot.
  //
  // The scheme check alone did NOT say that: '@' is the userinfo separator
  // (base + '@evil.com' parses as userinfo@host), a '//' prefix opens an
  // authority, and a path with no leading '/' is not relative at all — all
  // three reached the fetch. The path must now be a RELATIVE path under the
  // fixed base: one leading '/', then segments of the characters a job id
  // and a route name need. Everything else is refused BEFORE any fetch.
  if (typeof path !== 'string' || !RELATIVE_SIDECAR_PATH.test(path)) {
    throw new Error(`ragas sidecar: rejected non-relative path: ${String(path).slice(0, 80)}`);
  }
  const headers = { 'X-RAGAS-Secret': ragasSecret() };
  let payload;
  if (json !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(json);
  } else if (body !== undefined) {
    headers['Content-Type'] = contentType || 'application/octet-stream';
    payload = body;
  }
  const budget = timeoutMs || RAGAS_TIMEOUT_MS;
  let resp;
  try {
    // The sidecar base is deployment configuration (OKF_RAGAS_URL), never
    // request data, and the path is a constant — or the sidecar's own job
    // id — that the guard above has already proven relative. The SSRF rule
    // cannot see either: it traces the path argument into the URL without
    // reading the guard. The invariant is pinned by a test in
    // __tests__/ragas-suite-service.test.js.
    // nosemgrep: nodejs_scan.javascript-ssrf-rule-node_ssrf
    resp = await fetch(`${RAGAS_URL()}${path}`, {
      method,
      headers,
      body: payload,
      signal: AbortSignal.timeout(budget)
    });
  } catch (e) {
    // A timeout is NOT unreachability — the sidecar may still be working.
    // undici wraps the abort as TypeError("fetch failed") with the
    // TimeoutError on .cause; name it honestly so the operator reads
    // "timed out", not "service down".
    const cause = e.cause || e;
    const timedOut =
      e.name === 'TimeoutError' ||
      e.name === 'AbortError' ||
      cause.name === 'TimeoutError' ||
      cause.name === 'AbortError';
    const detail = timedOut
      ? `ragas-service timed out after ${Math.round(budget / 1000)}s (the job may still be running there)`
      : `ragas-service unreachable (${e.message})`;
    const err = new Error(detail);
    err.code = 'RAGAS_UNAVAILABLE';
    err.status = 503;
    throw err;
  }
  if (!resp.ok) {
    let detail = `HTTP ${resp.status}`;
    try {
      const j = await resp.json();
      detail = (j && (j.detail || (j.error && j.message))) || detail;
    } catch {
      /* non-JSON error body — keep the status line */
    }
    const err = new Error(`ragas-service: ${detail}`);
    err.code = resp.status === 503 ? 'RAGAS_UNAVAILABLE' : 'RAGAS_REQUEST_FAILED';
    err.status = resp.status >= 500 ? 502 : resp.status;
    throw err;
  }
  return resp;
}

module.exports = { sidecar, ragasSecret, RELATIVE_SIDECAR_PATH, RAGAS_URL, RAGAS_TIMEOUT_MS };
