// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
const https = require('https');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');
const { test, expect } = require('@playwright/test');
const auth = require('./auth');

/**
 * The OWNER test of the real transport's response contract (#1804).
 *
 * `auth.request` decides what a response BODY is, at its own boundary:
 *
 *   - an empty body resolves with `data: null` (a 204-style success with
 *     no payload is not malformed);
 *   - `options.raw` resolves with the body AS TEXT (the runtime config is
 *     JavaScript, not JSON);
 *   - otherwise the body is parsed as JSON, and a body that is NOT JSON
 *     REJECTS with `error.nonJsonBody = true` and `error.status` set —
 *     the endpoint answered, it just did not answer with JSON.
 *
 * Nobody else tests this at the boundary: the venue-profile unit spec's
 * fake used to mirror the contract, but mirrors go stale silently when
 * the real helper moves — since #1804 the fake is a plain stub and THIS
 * spec owns the contract, driving the REAL `request` so it cannot drift
 * without a red test here.
 *
 * The transport speaks HTTPS (`https.request`, `rejectUnauthorized:
 * false`), so the fixture is a local TLS server carrying a self-signed
 * certificate. The throwaway keypair (CN=e2e-transport-test, it guards
 * nothing and is never a credential) is GENERATED at load time by openssl
 * into the OS temp dir — nothing key-shaped is committed to the tree
 * (the committed fixture used to trip Secret Detection as a PKCS8 private
 * key, CRITICAL, on every scan). An openssl that is missing or fails is
 * a loud setup failure, per the suite determinism rule. The test reaches
 * the server by passing the ABSOLUTE URL as the path argument:
 * `new URL(path, BASE_URL)` ignores the base for an absolute URL, so no
 * module state is touched and no other spec in this worker sees a moved
 * venue edge.
 */

function generateTlsOptions() {
  // String concatenation, not path.join: the config-validator's
  // non-literal-consumption gate only accepts __dirname-anchored joins
  // (#1393), and this directory is deliberately NOT checkout-relative.
  const dir = fs.mkdtempSync(`${os.tmpdir()}/e2e-transport-tls-`);
  const keyPath = `${dir}/key.pem`;
  const certPath = `${dir}/cert.pem`;
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '30',
      '-subj',
      '/CN=e2e-transport-test'
    ],
    { stdio: 'ignore' }
  );
  return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
}

const TLS_OPTIONS = generateTlsOptions();

/** Start a one-shot TLS server whose single response `responder` builds. */
function startServer(responder) {
  return new Promise((resolve) => {
    const server = https.createServer(TLS_OPTIONS, (req, res) => responder(res));
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

const urlOf = (server) => `https://127.0.0.1:${server.address().port}/probe`;

test.describe('the transport response contract (auth.request at its own boundary)', () => {
  let server;

  test.afterEach(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    server = null;
  });

  test('a JSON body resolves parsed, with the status and headers', async () => {
    server = await startServer((res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'x-test-marker': 'present' });
      res.end(JSON.stringify({ realm: 'genie', enabled: true }));
    });
    const res = await auth.request('GET', urlOf(server));
    expect(res.data).toEqual({ realm: 'genie', enabled: true });
    expect(res.status).toBe(200);
    expect(res.headers['x-test-marker']).toBe('present');
  });

  test('an empty body resolves data: null — a 204-style success', async () => {
    server = await startServer((res) => {
      res.writeHead(204);
      res.end();
    });
    const res = await auth.request('DELETE', urlOf(server));
    expect(res.status).toBe(204);
    expect(res.data).toBeNull();
  });

  test('an empty body wins over raw — still null, not an empty string', async () => {
    // The empty-body check precedes the raw check: a caller asking for
    // the body as text still gets `null` for no body, because "no
    // payload" and "an empty payload" are the same answer on the wire.
    server = await startServer((res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end();
    });
    const res = await auth.request('GET', urlOf(server), { raw: true });
    expect(res.data).toBeNull();
  });

  test('raw: true resolves the body AS TEXT', async () => {
    const config = 'window.APP_CONFIG = {\n  okfEnabled: "0",\n};\n';
    server = await startServer((res) => {
      res.writeHead(200, { 'content-type': 'application/javascript' });
      res.end(config);
    });
    const res = await auth.request('GET', urlOf(server), { raw: true });
    expect(res.status).toBe(200);
    // The body is the TEXT — parsed JSON would have thrown on this
    // JavaScript, and coerced JSON would have lost the trailing newline.
    expect(res.data).toBe(config);
  });

  test('an explicit empty-string body is still written, with its Content-Type', async () => {
    // An empty string is a DELIBERATE body: "no body" and "an empty
    // body" are different requests, and a body gate that drops `''` as
    // falsy leaves an endpoint keyed on Content-Type reading the request
    // without either (#3395). The gate writes it and sets the caller's
    // Content-Type.
    let seen = null;
    // This one test reads the REQUEST side too (what the server SAW), so
    // it cannot use startServer — whose responder receives only `res` —
    // and carries its own one-shot server. The lifecycle stays one
    // shape: listen on an ephemeral port, afterEach closes `server`.
    server = await new Promise((resolve) => {
      const s = https.createServer(TLS_OPTIONS, (req, res) => {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk;
        });
        req.on('end', () => {
          seen = { contentType: req.headers['content-type'] || null, body };
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
      });
      s.listen(0, '127.0.0.1', () => resolve(s));
    });
    const res = await auth.request('POST', urlOf(server), {
      body: '',
      contentType: 'application/x-www-form-urlencoded'
    });
    expect(res.status).toBe(200);
    expect(seen).toEqual({ contentType: 'application/x-www-form-urlencoded', body: '' });
  });

  test('a non-JSON body rejects with nonJsonBody and the status', async () => {
    server = await startServer((res) => {
      res.writeHead(502, { 'content-type': 'text/html' });
      res.end('<html>Bad gateway</html>');
    });
    const error = await auth.request('GET', urlOf(server)).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.nonJsonBody).toBe(true);
    // The status travels with the error: the retry verdict follows the
    // SERVER's state (a 5xx is an outage a retry may survive), not the
    // content type.
    expect(error.status).toBe(502);
    expect(error.message).toContain('HTTP 502');
    expect(error.message).toContain('<html>Bad gateway</html>');
  });
});

// The gate's full contract (the #1847 retry: method set, stable signature,
// both wire shapes, the bound, the verbatim last outcome) lives in
// helpers/auth.js and the CLAUDE.md bullet. What THIS describe uniquely
// owns is driving the REAL transport over the TLS fixture, so no gate arm
// can drift from the response contract above without a red test here.
test.describe('the edge upstream-reset retry (auth.request)', () => {
  const ENVOY_RESET_BODY =
    'upstream connect error or disconnect/reset before headers. reset reason: connection termination';

  const RESET_503 = (res) => {
    res.writeHead(503, { 'content-type': 'text/plain' });
    res.end(ENVOY_RESET_BODY);
  };
  const TEXT_REPLY = (status, text) => (res) => {
    res.writeHead(status, { 'content-type': 'text/plain' });
    res.end(text);
  };
  const JSON_REPLY = (payload) => (res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  };
  const CONFIG_OK = (res) => {
    res.writeHead(200, { 'content-type': 'application/javascript' });
    res.end('window.APP_CONFIG = { okfEnabled: "0" };');
  };
  const NO_CONTENT = (res) => {
    res.writeHead(204);
    res.end();
  };
  const DESTROY_SOCKET = (res) => {
    res.socket.destroy();
  };

  let server;
  let hits;

  /** A scripted server: one responder per attempt, the last one repeating.
   *  The scenario reads off the call site — `script(RESET_503, RESET_503,
   *  JSON_REPLY(...))` IS the test's story — and `hits` is the single
   *  attempt counter. */
  const script = (...steps) => {
    hits = 0;
    return startServer((res) => {
      hits += 1;
      steps[Math.min(hits - 1, steps.length - 1)](res);
    });
  };

  test.afterEach(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    server = null;
  });

  test('a GET on the edge reset is retried and recovers on the first healthy answer', async () => {
    server = await script(RESET_503, RESET_503, JSON_REPLY({ name: 'Test User', role: 'user', emailVerified: true }));

    const res = await auth.request('GET', urlOf(server));
    expect(res.status).toBe(200);
    expect(res.data).toHaveProperty('name', 'Test User');
    // Two resets consumed before the healthy answer: exactly the bound's
    // first two retries.
    expect(hits).toBe(3);
  });

  test('the bound holds and the LAST observed reset is rethrown verbatim', async () => {
    server = await script(RESET_503);
    const error = await auth.request('GET', urlOf(server)).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.status).toBe(503);
    expect(error.nonJsonBody).toBe(true);
    expect(error.message).toContain('upstream connect error or disconnect/reset before headers');
    // One original attempt plus the bound's retries — no unbounded loop.
    expect(hits).toBe(3);
  });

  test('a product 503 — a JSON body — resolves once and is never retried', async () => {
    server = await script((res) => {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'VL_UNREACHABLE', message: 'the product answers 503 with a body' }));
    });
    const res = await auth.request('GET', urlOf(server));
    // The response contract is untouched: a JSON body resolves, whatever
    // its status — the caller's status guard is the verdict.
    expect(res.status).toBe(503);
    expect(res.data).toHaveProperty('error', 'VL_UNREACHABLE');
    expect(hits).toBe(1);
  });

  test('a POST on the edge reset is never retried — only idempotent methods are', async () => {
    server = await script(RESET_503);
    const error = await auth
      .request('POST', urlOf(server), {
        body: { grant_type: 'password' }
      })
      .catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.status).toBe(503);
    // A POST whose outcome is ambiguous must not be re-sent: one attempt,
    // the caller sees the failure.
    expect(hits).toBe(1);
  });

  test('a POST with the edgeResetRetry opt-in is retried — the sweep retract leg (#1892)', async () => {
    // The #1864 retract is a POST whose EFFECT converges: retracting an
    // already-retracted file is a no-op at the chunk level, and the sweep
    // dedupes its candidates by id. The opt-in admits THAT caller's leg
    // into the same bounded gate (same signature, same bound, verbatim
    // last outcome) — it is a per-call admission, never a widening of
    // POST at large: the test above stays the law for a bare POST.
    server = await script(RESET_503, NO_CONTENT);

    const res = await auth.request('POST', urlOf(server), {
      body: { reason: 'sweep' },
      edgeResetRetry: true
    });
    expect(res.status).toBe(204);
    expect(res.data).toBeNull();
    expect(hits).toBe(2);
  });

  test('a POST with the opt-in still never retries a product verdict', async () => {
    // The opt-in admits the caller past the METHOD gate only — the
    // signature gate is unchanged, and a JSON body is still the
    // endpoint's own verdict whatever the method: a retract that the
    // product REFUSED (dataprep's 500) is answered once.
    server = await script((res) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'Dataprep retract failed' }));
    });

    const res = await auth.request('POST', urlOf(server), {
      body: { reason: 'sweep' },
      edgeResetRetry: true
    });
    expect(res.status).toBe(500);
    expect(res.data).toHaveProperty('error', 'Dataprep retract failed');
    expect(hits).toBe(1);
  });

  test('the opt-in POST honours the same bound — the LAST reset is rethrown verbatim', async () => {
    // The bound is the shared engine's, but the opt-in arm could be
    // re-derived without it: against a persistent reset the POST must
    // stop at three attempts and carry the edge's own verdict out —
    // the same exhaustion shape the GET arm pins above.
    server = await script(RESET_503);
    const error = await auth
      .request('POST', urlOf(server), {
        body: { reason: 'sweep' },
        edgeResetRetry: true
      })
      .catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.status).toBe(503);
    expect(error.nonJsonBody).toBe(true);
    expect(error.message).toContain('upstream connect error or disconnect/reset before headers');
    expect(hits).toBe(3);
  });

  test('the opt-in on another stateful method is REFUSED, never silently ignored', async () => {
    // The #1905 lesson, one layer down: an option the mechanism cannot
    // honour must not be absorbed — a PATCH leg passing the flag in
    // good faith would ride the bare transport believing it opted in,
    // and the venue's once-per-load reset would fail it silently. The
    // refusal is a REJECTION (the helper always returns a promise), and
    // the server is never reached.
    server = await script(NO_CONTENT);
    const error = await auth
      .request('PATCH', urlOf(server), {
        body: { state: 'next' },
        edgeResetRetry: true
      })
      .catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('edgeResetRetry');
    expect(hits).toBe(0);
  });

  test('the opt-in with a non-literal-true value is REFUSED, even on an idempotent method', async () => {
    // The same boundary on the VALUE arm: `edgeResetRetry: 'yes'` (or 1)
    // means no retry — the convergence argument names a deliberate
    // opt-in, not a truthy one — so a caller that passes a truthy
    // non-true on a GET is refused loud instead of getting the retry it
    // believed it asked for.
    server = await script(RESET_503, JSON_REPLY({ recovered: true }));
    const error = await auth.request('GET', urlOf(server), { edgeResetRetry: 'yes' }).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('edgeResetRetry');
    expect(hits).toBe(0);
  });

  test('an unrenderable method on the refusal path REJECTS, never throws sync', async () => {
    // The refusal message renders the method: a method value that refuses
    // its conversion in the template interpolation (a Symbol — `${sym}`
    // throws where String(sym) renders 'Symbol(GET)') must travel as a
    // REJECTION — the helper always returns a promise — never as the
    // synchronous TypeError out of the call frame the bare interpolation
    // produced (#3396).
    server = await script(NO_CONTENT);
    const error = await auth.request(Symbol('GET'), urlOf(server), { edgeResetRetry: 'yes' }).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('edgeResetRetry');
    expect(hits).toBe(0);
  });

  test('a method with a throwing toString renders through the fallback', async () => {
    // The other unrenderable arm (#3396): String() ITSELF throws on a
    // method engineered to refuse its ToPrimitive conversion, so the
    // method's rendering carries the same guarded fallback as the flag
    // value's — the refusal still names the option, still a rejection.
    server = await script(NO_CONTENT);
    const throwing = {
      toString() {
        throw new Error('boom');
      }
    };
    const error = await auth.request(throwing, urlOf(server), { edgeResetRetry: 'yes' }).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('edgeResetRetry');
    expect(error.message).toContain('an unrenderable method');
    expect(hits).toBe(0);
  });

  test('an unrenderable edgeResetRetry value is REFUSED through the fallback rendering', async () => {
    // String() itself can throw — an object engineered to refuse its
    // ToPrimitive conversion (Object.create(null) has neither toString
    // nor valueOf) — so the rendering's fallback branch must keep the
    // refusal a REJECTION naming the option, never a synchronous throw,
    // and the server stays unreached (#3397).
    server = await script(NO_CONTENT);
    const error = await auth.request('GET', urlOf(server), { edgeResetRetry: Object.create(null) }).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('edgeResetRetry');
    expect(error.message).toContain('an unrenderable value');
    expect(hits).toBe(0);
  });

  test('a PUT on the edge reset is retried — RFC 7231 idempotent', async () => {
    // The admin surface's verb (realm-key rotation, the fixture converge):
    // a re-sent PUT lands in the same state, so the once-per-run reset
    // must not fail provisioning on a transport artifact.
    server = await script(RESET_503, JSON_REPLY({ updated: true }));

    const res = await auth.request('PUT', urlOf(server), {
      body: { directAccessGrantsEnabled: false }
    });
    expect(res.status).toBe(200);
    expect(res.data).toEqual({ updated: true });
    expect(hits).toBe(2);
  });

  test('a plain-text 503 without the reset signature is answered once', async () => {
    // The signature IS the trigger: another plain-text 503 (a proxy's own
    // "Service Unavailable", say) is an endpoint state a retry verdict has
    // no business deciding — one attempt, the caller sees it.
    server = await script(TEXT_REPLY(503, 'Service Unavailable'));
    const error = await auth.request('GET', urlOf(server)).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.nonJsonBody).toBe(true);
    expect(error.status).toBe(503);
    expect(hits).toBe(1);
  });

  test('a 502 carrying the reset text is answered once — the status gate is exact', async () => {
    // The reset signature at another status is a different verdict (a
    // 502 Bad Gateway is not the keep-alive race): the gate matches BOTH
    // the signature and the status, so a loosening of either turns red.
    server = await script(TEXT_REPLY(502, ENVOY_RESET_BODY));
    const error = await auth.request('GET', urlOf(server)).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.nonJsonBody).toBe(true);
    expect(error.status).toBe(502);
    expect(hits).toBe(1);
  });

  test('a raw:true GET on the reset reply is retried and recovers — the resolution arm', async () => {
    // With raw:true the body IS the wanted text, so the edge's reset
    // reply RESOLVES (status 503, data = the text) instead of rejecting:
    // without the resolution arm the venue-profile probe would still see
    // the once-per-run flake this retry exists to absorb.
    server = await script(RESET_503, RESET_503, CONFIG_OK);

    const res = await auth.request('GET', urlOf(server), { raw: true });
    expect(res.status).toBe(200);
    expect(res.data).toBe('window.APP_CONFIG = { okfEnabled: "0" };');
    expect(hits).toBe(3);
  });

  test('a raw:true 503 without the reset signature is answered once', async () => {
    // The resolution arm reads the SAME core predicate as the rejection
    // arm: another plain-text 503 is the endpoint's own state, answered
    // once.
    server = await script(TEXT_REPLY(503, 'Service Unavailable'));
    const res = await auth.request('GET', urlOf(server), { raw: true });
    expect(res.status).toBe(503);
    expect(res.data).toBe('Service Unavailable');
    expect(hits).toBe(1);
  });

  test('a raw:true 502 carrying the reset text is answered once — the arm mirrors the status gate', async () => {
    // The resolution arm's mirror of the rejection arm's 502 guard: a
    // bypass of the shared core predicate in THIS arm would otherwise
    // have no red test.
    server = await script(TEXT_REPLY(502, ENVOY_RESET_BODY));
    const res = await auth.request('GET', urlOf(server), { raw: true });
    expect(res.status).toBe(502);
    expect(hits).toBe(1);
  });

  test('a DELETE on the edge reset is retried — RFC 7231 idempotent', async () => {
    // The cleanup sweeps' verb: deleting is idempotent, so the same
    // once-per-run reset must not fail a sweep wave and file a leftover
    // the sweep actually deleted.
    server = await script(RESET_503, NO_CONTENT);

    const res = await auth.request('DELETE', urlOf(server));
    expect(res.status).toBe(204);
    expect(res.data).toBeNull();
    expect(hits).toBe(2);
  });

  test('a connection killed before any headers (ECONNRESET) is retried', async () => {
    // The same keep-alive race's pre-headers shape: the edge terminates
    // the connection without answering — the client sees a plain
    // transport error with no status and no body. An idempotent GET is
    // safe to re-issue; the error travels verbatim when the bound runs
    // out.
    server = await script(DESTROY_SOCKET, JSON_REPLY({ recovered: true }));

    const res = await auth.request('GET', urlOf(server));
    expect(res.status).toBe(200);
    expect(res.data).toEqual({ recovered: true });
    expect(hits).toBe(2);
  });

  test('the resolution arm honours the same bound — exhaustion returns the 503 verbatim', async () => {
    // The bound's arm for raw:true exhaustion: a probe whose venue keeps
    // answering the reset gets the LAST observed 503 back — resolved, not
    // swallowed — after exactly the bound's attempts. The decrement in
    // the resolution arm is what keeps this finite; a regression that
    // drops it turns this test's fixture into an unbounded loop, and no
    // other test would notice (the recovery test still lands on attempt
    // 3's success; the rejection-arm bound test never enters this arm).
    server = await script(RESET_503);
    const res = await auth.request('GET', urlOf(server), { raw: true });
    expect(res.status).toBe(503);
    expect(res.data).toContain('upstream connect error or disconnect/reset before headers');
    expect(hits).toBe(3);
  });

  test('the pre-headers shape honours the bound — the LAST reset error travels verbatim', async () => {
    // The ECONNRESET arm's exhaustion: every attempt's connection is
    // killed, and the LAST transport error reaches the caller with its
    // code intact — a synthesized or wrapped error here would be a gate
    // that reports something other than what the wire did.
    server = await script(DESTROY_SOCKET);
    const error = await auth.request('GET', urlOf(server)).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe('ECONNRESET');
    expect(hits).toBe(3);
  });

  test('a raw:true 503 whose JSON body embeds the reset text is answered once', async () => {
    // A product 503 envelope can QUOTE the edge's reset text verbatim —
    // a proxied upstream error travels embedded in a body. The content
    // type is the discriminator: a JSON body is the endpoint's own
    // verdict, whatever it quotes, and is never retried.
    server = await script((res) => {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'upstream_down', message: ENVOY_RESET_BODY }));
    });
    const res = await auth.request('GET', urlOf(server), { raw: true });
    expect(res.status).toBe(503);
    expect(res.data).toContain('upstream connect error or disconnect/reset before headers');
    expect(hits).toBe(1);
  });

  test('an invalid path rejects — the helper always returns a promise', async () => {
    // The promise contract: a caller that chains .catch (or awaits) sees
    // the failure as a rejection, not as a synchronous throw escaping the
    // call frame before any handler could attach. (A URL the WHATWG
    // parser refuses — a space in the host — is the smallest such input.)
    await expect(auth.request('GET', 'https://exa mple.com/')).rejects.toThrow();
  });
});
