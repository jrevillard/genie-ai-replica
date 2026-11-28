/* eslint-disable */
/**
 * smoke-1-8g-p-resume.js — the RESUME proof for the whole-corpus topic-link
 * pass (#2196).
 *
 * A resume cannot be proven by a unit test: the point of the feature is that
 * a run which DIED mid-pass comes back and does not re-ask the assistant
 * about the batches it already asked. So this harness kills the service while
 * the pass is running — the interruption the feature exists for — and then
 * measures what the next run does.
 *
 * Success criteria, asserted (not assumed):
 *   S1  the run arms (202) and reports progress
 *   S2  the service is killed mid-pass and comes back
 *   S3  the READ path reports the dead run honestly (failed, not a spinner)
 *   S4  the next start RESUMES it (resumed: true, the original start time)
 *   S5  the batches done before the kill are NOT asked again (batches_skipped)
 *   S6  the pass reaches a terminal state and the links are on disk
 *   S7  the completion audit row carries the resume's own tally
 *
 * Usage (from the build tree, which holds .env):
 *   node scripts/okf-testing-lab/smoke-1-8g-p-resume.js <repo_id> [--clone]
 *
 * --clone clones the repository first and runs the pass on the CLONE: a
 * repository that is ingested (serving) is READ ONLY, and the local build's
 * published repositories are all ingested. The clone is a writable draft with
 * the same concepts, and it is deleted when the smoke ends.
 *
 * The container it kills is the LOCAL BUILD's okf-server
 * (SMOKE_CONTAINER, default main-okf-server-1). It is killed and restarted —
 * never removed, never down -v.
 */

const fs = require('fs');
// The module was named `https` but required 'http' — harmless inside the
// container (the smoke runs over plain HTTP there), and a plain-HTTP request
// to an HTTPS port when the harness runs from the HOST (the keycloak answers
// "the plain HTTP request was sent to HTTPS port").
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

const API = process.env.SMOKE_API || env.SMOKE_API || env.VUE_PROXY_HOST || 'https://localhost';
const AUTH = process.env.SMOKE_AUTH || env.SMOKE_AUTH || env.KEYCLOAK_PUBLIC_URL || env.KEYCLOAK_INTERNAL_URL;
const SMOKE_USER = process.env.SMOKE_USER || 'okf-smoke-18gp-resume';
const SMOKE_PW = process.env.SMOKE_PW || 'OkfSmoke18gpResume!2026';
const CONTAINER = process.env.SMOKE_CONTAINER || 'main-okf-server-1';
let REPO = process.argv[2];
const CLONE = process.argv.includes('--clone');
const POLL_MS = Number(process.env.SMOKE_POLL_MS || 3000);
const TIMEOUT_MS = Number(process.env.SMOKE_TIMEOUT_MS || 20 * 60 * 1000);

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
    return { raw: String(r.body || '').slice(0, 400) };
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
      lastName: 'Resume',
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

const docker = (args) => {
  try {
    return execSync(`docker ${args}`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    return `ERR: ${(e.stderr || e.message || '').toString().trim().slice(0, 200)}`;
  }
};

/** The container is up AND answering — the API needs it. */
async function waitForService(timeoutMs = 120000) {
  const t0 = Date.now();
  for (;;) {
    const raw = await req('GET', `${API}/api/okf/repos/${REPO}/topic-links`, {});
    if (raw.status === 200 || raw.status === 401 || raw.status === 403) return true;
    if (Date.now() - t0 > timeoutMs) return false;
    await sleep(2000);
  }
}

async function pollRun(token, { until, timeoutMs = TIMEOUT_MS }) {
  const t0 = Date.now();
  let last = null;
  for (;;) {
    const raw = await req('GET', `${API}/api/okf/repos/${REPO}/topic-links`, { token });
    last = j(raw);
    const run = last && last.run;
    if (run && until(run)) return run;
    if (Date.now() - t0 > timeoutMs) return run || null;
    await sleep(POLL_MS);
  }
}

(async () => {
  if (!REPO) {
    console.error('usage: node smoke-1-8g-p-resume.js <repo_id> [--clone]');
    process.exit(2);
  }
  console.log(`smoke-1-8g-p-resume — the resumable topic-link pass on ${REPO}\n`);
  const T = await mintToken();

  // A repository that is ingested (serving) is READ ONLY, and every published
  // repository of the local build is ingested. The clone is a writable draft
  // with the same concepts — and it is deleted when the smoke ends, so the
  // deployment's data is untouched.
  let cloneId = null;
  if (CLONE) {
    const cloned = await req('POST', `${API}/api/okf/repos/${REPO}/clone`, { token: T, json: {} });
    const body = j(cloned);
    cloneId = body && (body.repo_id || body.id);
    console.log(`  cloned ${REPO} -> ${cloneId} (HTTP ${cloned.status}, ${body && body.copied_concepts} concepts)`);
    if (cloned.status !== 200 && cloned.status !== 201) {
      console.error('FATAL — the clone failed, nothing below is meaningful: ' + String(cloned.body).slice(0, 300));
      process.exit(1);
    }
    REPO = cloneId;
  }
  const cleanup = async () => {
    if (!cloneId) return;
    const del = await req('DELETE', `${API}/api/okf/repos/${cloneId}`, { token: T });
    console.log(`  cleanup: DELETE the clone -> ${del.status}`);
  };

  console.log('S1 — arm the pass');
  const start = await req('POST', `${API}/api/okf/repos/${REPO}/topic-links`, { token: T, json: {} });
  check('S1', start.status === 202, `POST /topic-links -> ${start.status} ${JSON.stringify(j(start)).slice(0, 200)}`);
  if (start.status !== 202) {
    console.log('\nABORT — the run never armed, nothing below is meaningful.');
    process.exit(1);
  }
  const firstStart = j(start);

  console.log('\nS2 — kill the service mid-pass');
  const progressing = await pollRun(T, { until: (r) => (r.batches_done || 0) >= 2 || r.status !== 'running' });
  check(
    'S2-progress',
    !!progressing && progressing.batches_done >= 2,
    `the pass reached ${progressing && progressing.batches_done} batch(es) before the kill`
  );
  if (!progressing || progressing.status !== 'running') {
    console.log('  the pass finished before the kill — the repo is too small to interrupt. Run it on a bigger repo.');
    process.exit(1);
  }
  const doneBefore = progressing.batches_done;
  console.log(`  docker kill ${CONTAINER}`);
  console.log(`  ${docker(`kill ${CONTAINER}`).trim()}`);
  await sleep(2000);
  console.log(`  docker start ${CONTAINER}`);
  console.log(`  ${docker(`start ${CONTAINER}`).trim()}`);
  const up = await waitForService();
  check('S2-up', up, 'the service is back and answering');

  console.log('\nS3 — the READ path reports the dead run honestly');
  const dead = j(await req('GET', `${API}/api/okf/repos/${REPO}/topic-links`, { token: T })).run;
  check(
    'S3',
    !!dead && dead.status === 'failed',
    `the interrupted run reads as failed (status=${dead && dead.status}, error=${dead && dead.error})`
  );

  console.log('\nS4 — the next start RESUMES it');
  const again = await req('POST', `${API}/api/okf/repos/${REPO}/topic-links`, { token: T, json: {} });
  const againBody = j(again);
  check('S4-status', again.status === 202, `POST /topic-links -> ${again.status}`);
  check(
    'S4-resumed',
    againBody && againBody.resumed === true,
    `the run reports itself as resumed (resumed=${againBody && againBody.resumed})`
  );
  check(
    'S4-start-time',
    againBody && againBody.started_at === firstStart.started_at,
    `the resumed run keeps the ORIGINAL start time (${againBody && againBody.started_at})`
  );

  console.log('\nS5/S6 — the resumed pass finishes, without re-asking the done batches');
  const resumed = await pollRun(T, { until: (r) => r.status !== 'running' });
  console.log(
    `  resumed run: status=${resumed && resumed.status} batches_done=${resumed && resumed.batches_done}/${resumed && resumed.batches_total} skipped=${resumed && resumed.batches_skipped} written=${resumed && resumed.written} failed_batches=${resumed && resumed.batches_failed}`
  );
  check('S6-terminal', !!resumed && resumed.status !== 'running', `terminal status=${resumed && resumed.status}`);
  check(
    'S5',
    !!resumed && (resumed.batches_skipped || 0) >= 1,
    `the ${doneBefore} batch(es) done before the kill were NOT asked again (batches_skipped=${resumed && resumed.batches_skipped})`
  );
  check(
    'S5-progress',
    !!resumed && (resumed.batches_done || 0) >= (doneBefore || 0),
    `the counter continues from the interrupted run (${doneBefore} -> ${resumed && resumed.batches_done})`
  );

  console.log('\nS7 — the completion audit row carries the resume tally');
  const logs = j(await req('GET', `${API}/api/okf/repos/${REPO}/logs?limit=50`, { token: T }));
  const rows = Array.isArray(logs && logs.logs) ? logs.logs : [];
  const complete = rows.filter((l) => l && l.action === 'repo.topic_links.complete');
  check('S7-audit', complete.length >= 1, `${complete.length} completion row(s) in the repo log`);
  if (complete[0]) {
    const d = complete[0].details || {};
    console.log(`  ${complete[0].description}`);
    console.log(
      `    details: batches_total=${d.batches_total} batches_done=${d.batches_done} batches_failed=${d.batches_failed} concepts_unlinked=${d.concepts_unlinked} batches_skipped=${d.batches_skipped} batches_reasked=${d.batches_reasked} written=${d.written}`
    );
    check(
      'S7-skipped',
      (d.batches_skipped || 0) >= 1,
      `the audit row records the skipped batches (batches_skipped=${d.batches_skipped})`
    );
    check('S7-dry-run', d.dry_run === false, `the audit row says it was not a dry run (dry_run=${d.dry_run})`);
  }

  console.log(`\n${failures === 0 ? 'SMOKE OK' : 'SMOKE FAILED'} (${failures} failing check(s))`);
  await cleanup();
  process.exit(failures === 0 ? 0 : 1);
})().catch(async (e) => {
  console.error('FATAL', e.message);
  process.exit(1);
});
