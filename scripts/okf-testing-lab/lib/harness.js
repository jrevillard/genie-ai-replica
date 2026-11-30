/* eslint-disable */
/**
 * lib/harness.js — the shared harness for the OKF testing-lab smokes.
 *
 * WHY this exists: the ROPC enable/revert dance below is a SECURITY-
 * RELEVANT sequence — the realm's direct-access grant is switched on for
 * one token and switched off again immediately after, and a harness that
 * forgets the revert leaves the realm's password grant OPEN. That dance
 * was written out per script, so every copy is a chance to get the
 * security-relevant part wrong. It lives here, once.
 *
 * What is NOT here: the scripts' own constants (the API base, the
 * container names, the clone flag) and their harness-specific helpers
 * (the lease planting, the container kill). Those stay with the script
 * that uses them — the duplication this removes is the security-
 * relevant part, not the boilerplate.
 */

const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');

/**
 * The `.env` of the deployment tree, with the process environment filling
 * the gaps. The smokes run from the BUILD TREE (which holds `.env`); the
 * repo checkout has no secrets of its own.
 *
 * @param {string} [root] the tree root — defaults to two levels up from
 *   this file (`scripts/okf-testing-lab/lib` → the tree root).
 * @returns {Record<string, string>}
 */
function loadEnv(root) {
  const tree = root || path.resolve(__dirname, '..', '..', '..');
  const envFile = path.join(tree, '.env');
  const fromFile = fs.existsSync(envFile)
    ? Object.fromEntries(
        fs
          .readFileSync(envFile, 'utf8')
          .split('\n')
          .map((l) => l.replace(/\r$/, ''))
          .filter((l) => l && !l.trim().startsWith('#') && l.includes('='))
          .map((l) => {
            const i = l.indexOf('=');
            return [
              l.slice(0, i).trim(),
              l
                .slice(i + 1)
                .trim()
                .replace(/^["']|["']$/g, '')
            ];
          })
      )
    : {};
  const env = { ...fromFile };
  for (const [k, v] of Object.entries(process.env)) if (env[k] === undefined) env[k] = v;
  return env;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * One HTTP request. Plain or TLS, self-signed certificates accepted (the
 * local build's nginx serves one).
 */
function req(method, url, { token, form, json } = {}) {
  return new Promise((res, rej) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const body = form ? new URLSearchParams(form).toString() : json ? JSON.stringify(json) : null;
    const r = lib.request(
      {
        method,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        rejectUnauthorized: false,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(body
            ? {
                'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json',
                'Content-Length': Buffer.byteLength(body)
              }
            : {})
        }
      },
      (rs) => {
        let d = '';
        rs.on('data', (c) => (d += c));
        rs.on('end', () => res({ status: rs.statusCode, body: d }));
      }
    );
    r.on('error', rej);
    if (body) r.write(body);
    r.end();
  });
}

/** The response body as JSON — or a truncated raw string when it is not JSON. */
const j = (r) => {
  try {
    return JSON.parse(r.body);
  } catch {
    return { raw: String(r.body || '').slice(0, 400) };
  }
};

/**
 * The check counter — one per script, so the summary line is that
 * script's own.
 */
function createChecker() {
  const state = { failures: 0 };
  return {
    check(id, ok, detail) {
      if (!ok) state.failures += 1;
      console.log(`  ${ok ? 'PASS' : 'FAIL'} ${id}: ${detail}`);
    },
    get failures() {
      return state.failures;
    }
  };
}

/**
 * Mint a token for the smoke user.
 *
 * The realm's direct-access grant (ROPC) is DISABLED by default, so the
 * password grant needs it switched on — for ONE token, and switched off
 * again IMMEDIATELY after. The revert is non-negotiable and it runs even
 * when the mint fails: a realm left with the password grant open is a
 * hole, and a smoke that leaves one behind is worse than a smoke that
 * fails.
 *
 * @param {object} args
 * @param {string} args.auth the Keycloak base URL
 * @param {string} args.user the smoke user
 * @param {string} args.password the smoke user's password
 * @param {Record<string,string>} args.env the deployment environment (the
 *   admin credentials come from it)
 * @param {string} [args.lastName] the user's family name (cosmetic)
 * @returns {Promise<string>} the user's access token
 */
async function mintToken({ auth, user, password, env, lastName = 'Smoke' }) {
  const tok = j(
    await req('POST', `${auth}/realms/master/protocol/openid-connect/token`, {
      form: {
        client_id: 'admin-cli',
        username: env.KEYCLOAK_ADMIN || 'admin',
        password: env.KEYCLOAK_ADMIN_PASSWORD,
        grant_type: 'password'
      }
    })
  );
  const at = tok.access_token;
  if (!at) throw new Error('master token: ' + JSON.stringify(tok).slice(0, 200));
  await req('POST', `${auth}/admin/realms/genie/users`, {
    token: at,
    json: {
      username: user,
      email: user + '@example.invalid',
      emailVerified: true,
      firstName: 'Smoke',
      lastName,
      enabled: true,
      credentials: [{ type: 'password', value: password, temporary: false }]
    }
  });
  const uid = j(await req('GET', `${auth}/admin/realms/genie/users?username=${user}&exact=true`, { token: at }))[0].id;
  const role = j(await req('GET', `${auth}/admin/realms/genie/roles/tools-admin`, { token: at }));
  await req('POST', `${auth}/admin/realms/genie/users/${uid}/role-mappings/realm`, { token: at, json: [role] });
  const cu = j(await req('GET', `${auth}/admin/realms/genie/clients?clientId=genie-app`, { token: at }))[0].id;
  const clientFull = j(await req('GET', `${auth}/admin/realms/genie/clients/${cu}`, { token: at }));
  const wasOn = !!clientFull.directAccessGrantsEnabled;
  await req('PUT', `${auth}/admin/realms/genie/clients/${cu}`, {
    token: at,
    json: { ...clientFull, directAccessGrantsEnabled: true }
  });
  await sleep(800);
  let ut;
  try {
    ut = j(
      await req('POST', `${auth}/realms/genie/protocol/openid-connect/token`, {
        form: { grant_type: 'password', client_id: 'genie-app', username: user, password }
      })
    );
  } finally {
    // REVERT — non-negotiable, even on the failure path.
    await req('PUT', `${auth}/admin/realms/genie/clients/${cu}`, {
      token: at,
      json: { ...clientFull, directAccessGrantsEnabled: wasOn }
    });
  }
  if (!ut.access_token) throw new Error('mint failed: ' + JSON.stringify(ut).slice(0, 300));
  return ut.access_token;
}

module.exports = { loadEnv, req, j, sleep, mintToken, createChecker };
