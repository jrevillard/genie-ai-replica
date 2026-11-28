/* eslint-disable */
/**
 * smoke-1-8g-p-lease.js — the LEASE proof for the whole-corpus topic-link pass
 * (#2196).
 *
 * The lease is the cross-process liveness signal: a fresh lease held by
 * ANOTHER instance means a run is alive over there, and the start must not
 * resume it into a second writer. A lease held by THIS instance is VOID — the
 * container runs one okf-server process, so it was taken by a process that is
 * gone (the container restarted) and the run it left behind is resumable at
 * once.
 *
 * Neither half can be proven by a unit test alone: the first needs a lease
 * that names an instance other than this one, and the second needs the
 * container's own identity — the instance id is the container's hostname, so
 * the harness reads it from the running container and plants the two leases
 * in the repository document (the store is the only place a lease lives).
 *
 * Success criteria, asserted (not assumed):
 *   A  a lease held by ANOTHER instance -> the start is REFUSED (409)
 *   B  a lease held by THIS instance    -> the start is ACCEPTED (202)
 *
 * Usage (from the build tree, which holds .env):
 *   node scripts/okf-testing-lab/smoke-1-8g-p-lease.js <repo_id>
 *
 * The repository is CLONED first (a published repository is read-only) and
 * the clone is deleted when the proof ends.
 */

const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const envFile = path.join(ROOT, '.env');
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

const API = process.env.SMOKE_API || env.SMOKE_API || 'https://localhost';
const AUTH = process.env.SMOKE_AUTH || env.SMOKE_AUTH || env.KEYCLOAK_PUBLIC_URL || env.KEYCLOAK_INTERNAL_URL;
const SMOKE_USER = process.env.SMOKE_USER || 'okf-smoke-18gp-lease';
const SMOKE_PW = process.env.SMOKE_PW || 'OkfSmoke18gpLease!2026';
const OKF_CONTAINER = process.env.SMOKE_OKF_CONTAINER || 'main-okf-server-1';
const ARANGO_CONTAINER = process.env.SMOKE_ARANGO_CONTAINER || 'main-arango-vector-db-1';
let REPO = process.argv[2];

let failures = 0;
const check = (id, ok, detail) => {
  if (!ok) failures += 1;
  console.log(`  ${ok ? 'PASS' : 'FAIL'} ${id}: ${detail}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
const j = (r) => {
  try {
    return JSON.parse(r.body);
  } catch {
    return { raw: String(r.body || '').slice(0, 300) };
  }
};

async function mintToken() {
  const tok = j(
    await req('POST', `${AUTH}/realms/master/protocol/openid-connect/token`, {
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
  await req('POST', `${AUTH}/admin/realms/genie/users`, {
    token: at,
    json: {
      username: SMOKE_USER,
      email: SMOKE_USER + '@example.invalid',
      emailVerified: true,
      firstName: 'Smoke',
      lastName: 'Lease',
      enabled: true,
      credentials: [{ type: 'password', value: SMOKE_PW, temporary: false }]
    }
  });
  const uid = j(
    await req('GET', `${AUTH}/admin/realms/genie/users?username=${SMOKE_USER}&exact=true`, { token: at })
  )[0].id;
  const role = j(await req('GET', `${AUTH}/admin/realms/genie/roles/tools-admin`, { token: at }));
  await req('POST', `${AUTH}/admin/realms/genie/users/${uid}/role-mappings/realm`, { token: at, json: [role] });
  const cu = j(await req('GET', `${AUTH}/admin/realms/genie/clients?clientId=genie-app`, { token: at }))[0].id;
  const clientFull = j(await req('GET', `${AUTH}/admin/realms/genie/clients/${cu}`, { token: at }));
  const wasOn = !!clientFull.directAccessGrantsEnabled;
  await req('PUT', `${AUTH}/admin/realms/genie/clients/${cu}`, {
    token: at,
    json: { ...clientFull, directAccessGrantsEnabled: true }
  });
  await sleep(800);
  const ut = j(
    await req('POST', `${AUTH}/realms/genie/protocol/openid-connect/token`, {
      form: { grant_type: 'password', client_id: 'genie-app', username: SMOKE_USER, password: SMOKE_PW }
    })
  );
  // REVERT — non-negotiable, even on the failure path.
  await req('PUT', `${AUTH}/admin/realms/genie/clients/${cu}`, {
    token: at,
    json: { ...clientFull, directAccessGrantsEnabled: wasOn }
  });
  if (!ut.access_token) throw new Error('mint failed: ' + JSON.stringify(ut).slice(0, 300));
  return ut.access_token;
}

/**
 * Plant a lease on the repository document. The store is the only place a
 * lease lives, and a lease naming another instance cannot be produced by the
 * API — so the harness writes it where the service reads it.
 */
function writeLease(repoId, lease) {
  const script = [
    'var q = "FOR r IN okf_repositories FILTER r._key == @rid UPDATE r WITH { topic_links_heartbeat: @hb } IN okf_repositories RETURN NEW.topic_links_heartbeat";',
    'print(JSON.stringify(db._query(q, { rid: ' +
      JSON.stringify(repoId) +
      ', hb: ' +
      JSON.stringify(lease) +
      ' }).toArray()));'
  ].join('\n');
  return execSync(
    `docker exec -i ${ARANGO_CONTAINER} arangosh --server.username ${env.ARANGO_USER || 'root'} --server.password ${
      env.ARANGO_PASSWORD || 'test'
    } --server.endpoint tcp://127.0.0.1:8529 --server.database ${env.ARANGO_DB || 'genie-ai'}`,
    { encoding: 'utf8', input: script }
  );
}

/** The instance id the service runs as — the container's hostname. */
function instanceId() {
  return execSync(`docker exec ${OKF_CONTAINER} hostname`, { encoding: 'utf8' }).trim();
}

(async () => {
  if (!REPO) {
    console.error('usage: node smoke-1-8g-p-lease.js <repo_id>');
    process.exit(2);
  }
  console.log(`smoke-1-8g-p-lease — the topic-link lease on ${REPO}\n`);
  const T = await mintToken();

  // A published repository is read-only; the clone is a writable draft with
  // the same concepts, and it is deleted when the proof ends.
  const cloned = await req('POST', `${API}/api/okf/repos/${REPO}/clone`, { token: T, json: {} });
  const body = j(cloned);
  const cloneId = body && (body.repo_id || body.id);
  console.log(`  cloned ${REPO} -> ${cloneId} (HTTP ${cloned.status})`);
  if (!cloneId) {
    console.error('FATAL — the clone failed: ' + String(cloned.body).slice(0, 200));
    process.exit(1);
  }
  REPO = cloneId;

  const instance = instanceId();
  console.log(`  the okf-server instance id: ${instance}`);

  console.log('\nA — a lease held by ANOTHER instance');
  writeLease(REPO, { at: new Date().toISOString(), instance: 'another-instance' });
  const refused = await req('POST', `${API}/api/okf/repos/${REPO}/topic-links`, { token: T, json: {} });
  check(
    'A-refused',
    refused.status === 409,
    `POST /topic-links -> ${refused.status} ${String(refused.body).slice(0, 160)}`
  );

  console.log('\nB — a lease held by THIS instance');
  writeLease(REPO, { at: new Date().toISOString(), instance });
  const accepted = await req('POST', `${API}/api/okf/repos/${REPO}/topic-links`, { token: T, json: {} });
  // The lease does NOT refuse the start: the container runs one okf-server
  // process, so a lease naming this instance was taken by a process that is
  // gone. (Whether the run then RESUMES is the resume harness's proof —
  // this repository has no previous run to resume.)
  check('B-accepted', accepted.status === 202, `POST /topic-links -> ${accepted.status}`);

  const del = await req('DELETE', `${API}/api/okf/repos/${REPO}`, { token: T });
  console.log(`  cleanup: DELETE the clone -> ${del.status}`);
  console.log(`\n${failures === 0 ? 'LEASE PROOF OK' : 'LEASE PROOF FAILED'} (${failures} failing check(s))`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => {
  console.error('FATAL', e && e.message);
  process.exit(1);
});
