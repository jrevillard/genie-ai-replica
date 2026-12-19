#!/usr/bin/env node
'use strict';
// CI bootstrap for the real-service integration job: prepares ONE Keycloak
// (the admin transport suite's users AND the token doc-repo accepts), uploads
// one small file to doc-repo, and writes the env the suites read.
//
// Inputs (env): KEYCLOAK_URL, DOCREPO_URL, ARANGO_TEST_URL (the Arango
// doc-repo writes to), OKF_IT_KC_ADMIN_USER,
// OKF_IT_KC_ADMIN_PASSWORD (a job-local name: KEYCLOAK_ADMIN_PASSWORD is a
// real deployment secret at project level and overrides the job's value in
// the job container while the service keeps the YAML one), DOCREPO_EXPECTED_ISSUER
// (the issuer doc-repo validates against), OUT_ENV_FILE (default: docrepo.env).
// Writes OUT_ENV_FILE as shell assignments: DOCREPO_TEST_URL,
// DOCREPO_TEST_TOKEN, DOCREPO_TEST_FILE_ID, KEYCLOAK_TEST_URL,
// KEYCLOAK_TEST_ADMIN_PASSWORD.

const fs = require('node:fs');

const KC = process.env.KEYCLOAK_URL;
const DOCREPO = process.env.DOCREPO_URL;
const ARANGO = process.env.ARANGO_TEST_URL;
const ADMIN_USER = process.env.OKF_IT_KC_ADMIN_USER || 'admin';
const ADMIN_PASSWORD = process.env.OKF_IT_KC_ADMIN_PASSWORD || '';
const ISSUER = process.env.DOCREPO_EXPECTED_ISSUER || `${KC}/realms/genie`;
const OUT = process.env.OUT_ENV_FILE || 'docrepo.env';

const REALM = 'genie';
const CLIENT = 'ci-login';
const USER = 'ci-admin';
const PASSWORD = 'ci-admin-placeholder';
const PLAIN_USER = 'plain-tester';
const PLAIN_PASSWORD = 'pt-placeholder';

const form = (o) => new URLSearchParams(o).toString();

async function waitFor(url, what) {
  for (let i = 0; i < 150; i++) {
    try {
      if ((await fetch(url)).status < 500) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`${what} at ${url} did not answer in time`);
}

// doc-repo's own collections, with the definition the backend's
// 001-create-collections migration gives them (type 2 = document). doc-repo
// never creates them: against a bare Arango its upload keeps the file on disk
// but loses the metadata, and every read of that file answers 500.
const DOCREPO_COLLECTIONS = ['files', 'labels', 'crawl_job', 'crawl_log', 'crawl_metrics'];

async function ensureDocRepoCollections() {
  for (const name of DOCREPO_COLLECTIONS) {
    const res = await fetch(`${ARANGO}/_api/collection`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, type: 2 })
    });
    const json = await res.json().catch(() => ({}));
    // errorNum 1207 is Arango's "duplicate name": the collection is already there.
    if (!res.ok && json.errorNum !== 1207) {
      throw new Error(`collection ${name}: ${res.status} ${json.errorMessage || ''}`.trim());
    }
  }
}

async function adminToken() {
  // The master realm answers before the bootstrap admin account is usable
  // (start-dev serves HTTP early): retry the grant instead of failing on the
  // first invalid_grant, bounded so real credential errors still fail.
  let last = '';
  for (let i = 0; i < 60; i++) {
    const res = await fetch(`${KC}/realms/master/protocol/openid-connect/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form({ client_id: 'admin-cli', username: ADMIN_USER, password: ADMIN_PASSWORD, grant_type: 'password' })
    });
    const json = await res.json().catch(() => ({}));
    if (json.access_token) return json.access_token;
    last = `${res.status} ${JSON.stringify(json)}`;
    if (i === 0) console.error(`admin token not ready yet: ${last} (retrying)`);
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`admin token: ${last} (after 60 attempts)`);
}

const admin = (tok, path, init = {}) =>
  fetch(`${KC}/admin/realms${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json', ...(init.headers || {}) }
  });

async function userToken() {
  const res = await fetch(`${KC}/realms/${REALM}/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form({ client_id: CLIENT, username: USER, password: PASSWORD, grant_type: 'password' })
  });
  const json = await res.json();
  if (!json.access_token) throw new Error(`user token: ${res.status} ${JSON.stringify(json)}`);
  return json.access_token;
}

async function main() {
  await waitFor(`${KC}/realms/master`, 'Keycloak');
  await waitFor(`${DOCREPO}/health`, 'doc-repo');
  await ensureDocRepoCollections();

  const tok = await adminToken();
  // the realm doc-repo validates against
  let res = await admin(tok, '', {
    method: 'POST',
    body: JSON.stringify({ realm: REALM, enabled: true, accessTokenLifespan: 3600 })
  });
  if (!res.ok && res.status !== 409) throw new Error(`realm: ${res.status}`);
  // a public direct-grant client
  res = await admin(tok, `/${REALM}/clients`, {
    method: 'POST',
    body: JSON.stringify({ clientId: CLIENT, enabled: true, publicClient: true, directAccessGrantsEnabled: true })
  });
  if (!res.ok && res.status !== 409) throw new Error(`client: ${res.status}`);
  // the realm role doc-repo maps to Admin (mapRole checks roles.includes('admin'))
  res = await admin(tok, `/${REALM}/roles`, { method: 'POST', body: JSON.stringify({ name: 'admin' }) });
  if (!res.ok && res.status !== 409) throw new Error(`role: ${res.status}`);
  // the uploader
  res = await admin(tok, `/${REALM}/users`, {
    method: 'POST',
    body: JSON.stringify({
      username: USER,
      enabled: true,
      email: 'ci-admin@example.invalid',
      emailVerified: true,
      firstName: 'CI',
      lastName: 'Admin',
      credentials: [{ type: 'password', value: PASSWORD, temporary: false }]
    })
  });
  if (!res.ok && res.status !== 409) throw new Error(`user: ${res.status}`);
  const [user] = await (await admin(tok, `/${REALM}/users?username=${USER}`)).json();
  const role = await (await admin(tok, `/${REALM}/roles/admin`)).json();
  res = await admin(tok, `/${REALM}/users/${user.id}/role-mappings/realm`, {
    method: 'POST',
    body: JSON.stringify([role])
  });
  if (!res.ok) throw new Error(`grant: ${res.status}`);
  // the admin suite's role-less master user
  res = await admin(tok, '/master/users', {
    method: 'POST',
    body: JSON.stringify({
      username: PLAIN_USER,
      enabled: true,
      email: 'plain-tester@example.invalid',
      emailVerified: true,
      firstName: 'P',
      lastName: 'T',
      credentials: [{ type: 'password', value: PLAIN_PASSWORD, temporary: false }]
    })
  });
  if (!res.ok && res.status !== 409) throw new Error(`plain user: ${res.status}`);

  const token = await userToken();
  // The doc-repo language gate only accepts English: the fixture is a
  // unambiguous English paragraph, not a two-word stub.
  const file = new Blob(
    [
      '# CI integration fixture\n\n',
      'This document exists so the integration job can read one real file back. ',
      'It describes the policy for public transport subsidies: the city council ',
      'grants a discount to residents who use the bus network every day, and the ',
      'office publishes the yearly report about waiting times at each station.\n'
    ],
    { type: 'text/markdown' }
  );
  const body = new FormData();
  body.append('file', file, 'ci-fixture.md');
  const up = await fetch(`${DOCREPO}/api/files/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body
  });
  const upJson = await up.json().catch(() => ({}));
  const fileId = upJson.file_id || (upJson.data && upJson.data.file_id) || (upJson.file && upJson.file.file_id);
  if (!up.ok || !fileId) throw new Error(`upload: ${up.status} ${JSON.stringify(upJson).slice(0, 300)}`);

  // The file is SOURCED by the shell: single quotes (a ' escaped as '\''), never
  // JSON.stringify - a $ or a backtick in a password would expand.
  const shq = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;
  fs.writeFileSync(
    OUT,
    [
      `export KEYCLOAK_TEST_URL=${shq(KC)}`,
      `export KEYCLOAK_TEST_ADMIN_USER=${shq(ADMIN_USER)}`,
      `export KEYCLOAK_TEST_ADMIN_PASSWORD=${shq(ADMIN_PASSWORD)}`,
      `export DOCREPO_TEST_URL=${shq(DOCREPO)}`,
      `export DOCREPO_TEST_TOKEN=${shq(token)}`,
      `export DOCREPO_TEST_FILE_ID=${shq(fileId)}`,
      `export DOCREPO_EXPECTED_ISSUER=${shq(ISSUER)}`,
      ''
    ].join('\n')
  );
  console.log(`bootstrap ok: file_id=${fileId} env=${OUT}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
