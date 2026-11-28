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

const path = require('path');
const { execSync } = require('child_process');
// The shared harness — the ROPC enable/revert dance (a security-relevant
// sequence) lives there, once. See lib/harness.js.
const { loadEnv, req, j, sleep, mintToken, createChecker } = require('./lib/harness');

const ROOT = path.resolve(__dirname, '..', '..');
const env = loadEnv(ROOT);

const API = process.env.SMOKE_API || env.SMOKE_API || 'https://localhost';
const AUTH = process.env.SMOKE_AUTH || env.SMOKE_AUTH || env.KEYCLOAK_PUBLIC_URL || env.KEYCLOAK_INTERNAL_URL;
const SMOKE_USER = process.env.SMOKE_USER || 'okf-smoke-18gp-lease';
const SMOKE_PW = process.env.SMOKE_PW || 'OkfSmoke18gpLease!2026';
const OKF_CONTAINER = process.env.SMOKE_OKF_CONTAINER || 'main-okf-server-1';
const ARANGO_CONTAINER = process.env.SMOKE_ARANGO_CONTAINER || 'main-arango-vector-db-1';
let REPO = process.argv[2];

const checker = createChecker();
const check = checker.check;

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
  const T = await mintToken({
    auth: AUTH,
    user: SMOKE_USER,
    password: SMOKE_PW,
    env,
    lastName: 'Lease'
  });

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
  console.log(
    `\n${checker.failures === 0 ? 'LEASE PROOF OK' : 'LEASE PROOF FAILED'} (${checker.failures} failing check(s))`
  );
  process.exit(checker.failures === 0 ? 0 : 1);
})().catch((e) => {
  console.error('FATAL', e && e.message);
  process.exit(1);
});
