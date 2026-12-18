'use strict';
// The Keycloak Admin transport against a REAL Keycloak (the version compose,
// the chart and CI pin) - no assumption about its answers: a 200 for an
// admin, a real 403 for a user without admin roles, a real 401 for a bad
// token, and the ONE refresh retry. Skips itself without KEYCLOAK_TEST_URL;
// the CI job refuses a run where everything skipped.
//
// Observed on 26.8.2: only MASTER-realm tokens reach the admin API (a token
// from the target realm itself answered 401 on every admin path while its
// account endpoint answered 200). The suite therefore authenticates in
// master, like the admin console does.
const { createKeycloakAdmin } = require('../../src/adapters/http/keycloak-admin');

const KC_URL = process.env.KEYCLOAK_TEST_URL;
const ADMIN_USER = process.env.KEYCLOAK_TEST_ADMIN_USER || 'admin';
const ADMIN_PASSWORD = process.env.KEYCLOAK_TEST_ADMIN_PASSWORD || '';
const REALM = 'okf-it';
const CLIENT_ID = 'admin-cli';
const PLAIN_USER = 'plain-tester';
const PLAIN_PASSWORD = 'pt-placeholder';

const describeWithKeycloak = KC_URL ? describe : describe.skip;

jest.setTimeout(600_000);

const form = (obj) => new URLSearchParams(obj).toString();

async function token(username, password) {
  const res = await fetch(`${KC_URL}/realms/master/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form({ client_id: CLIENT_ID, username, password, grant_type: 'password' })
  });
  const json = await res.json();
  if (!json.access_token) throw new Error(`token failed for ${username}: ${res.status} ${JSON.stringify(json)}`);
  return json.access_token;
}

const adminCall = (tok, path, init = {}) =>
  fetch(`${KC_URL}/admin/realms${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json', ...(init.headers || {}) }
  });

async function waitForKeycloak() {
  for (let i = 0; i < 120; i++) {
    try {
      const res = await fetch(`${KC_URL}/realms/master`);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`Keycloak at ${KC_URL} did not answer in time`);
}

describeWithKeycloak('Keycloak Admin transport against a real Keycloak', () => {
  // Only what THIS run created is deleted afterwards: a shared dev Keycloak
  // must survive a run.
  const created = { realm: false, user: false };

  beforeAll(async () => {
    await waitForKeycloak();
    const tok = await token(ADMIN_USER, ADMIN_PASSWORD);
    const realmRes = await adminCall(tok, '', {
      method: 'POST',
      body: JSON.stringify({ realm: REALM, enabled: true })
    });
    if (!realmRes.ok && realmRes.status !== 409) throw new Error(`realm create: ${realmRes.status}`);
    const userRes = await adminCall(tok, '/master/users', {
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
    if (!userRes.ok && userRes.status !== 409) throw new Error(`user create: ${userRes.status}`);
    created.user = userRes.ok;
    // idempotence: an earlier run's user may predate a required field
    const [user] = await (await adminCall(tok, `/master/users?username=${PLAIN_USER}`)).json();
    const put = await adminCall(tok, `/master/users/${user.id}`, {
      method: 'PUT',
      body: JSON.stringify({
        email: 'plain-tester@example.invalid',
        emailVerified: true,
        firstName: 'P',
        lastName: 'T',
        enabled: true
      })
    });
    if (!put.ok) throw new Error(`user update: ${put.status}`);
  });

  afterAll(async () => {
    // best effort: leave the instance as found (CI is ephemeral, a dev
    // Keycloak is not)
    try {
      const tok = await token(ADMIN_USER, ADMIN_PASSWORD);
      const [user] = await (await adminCall(tok, `/master/users?username=${PLAIN_USER}`)).json();
      if (user && created.user) await adminCall(tok, `/master/users/${user.id}`, { method: 'DELETE' });
      if (created.realm) await adminCall(tok, `/${REALM}`, { method: 'DELETE' });
    } catch {
      /* the target may be a throwaway instance */
    }
  });

  const makeAdmin = (minter) =>
    createKeycloakAdmin({
      fetchImpl: fetch,
      createMinter: () => minter,
      logger: { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} },
      consts: { keycloakUrl: KC_URL, keycloakRealm: REALM, clientId: CLIENT_ID }
    });

  const staticMinter = (tok) => ({ getToken: async () => tok, invalidate: () => {} });

  test('an admin read answers 200 with a JSON array', async () => {
    const admin = makeAdmin(staticMinter(await token(ADMIN_USER, ADMIN_PASSWORD)));
    const res = await admin.call('GET', '/users');
    expect(res.status).toBe(200);
    expect(JSON.parse(await res.text())).toEqual(expect.any(Array));
  });

  test('a user without admin roles is the real 403, returned not thrown', async () => {
    const admin = makeAdmin(staticMinter(await token(PLAIN_USER, PLAIN_PASSWORD)));
    const res = await admin.call('GET', '/users');
    expect(res.ok).toBe(false);
    expect(res.status).toBe(403);
  });

  test('a bad token is the real 401: one invalidate, one retry, then success', async () => {
    const fresh = await token(ADMIN_USER, ADMIN_PASSWORD);
    let tok = 'not-a-token';
    let invalidations = 0;
    let mints = 0;
    const minter = {
      getToken: async () => {
        mints++;
        return tok;
      },
      invalidate: () => {
        invalidations++;
        tok = fresh;
      }
    };
    const res = await makeAdmin(minter).call('GET', '/users');
    expect(res.status).toBe(200);
    expect(invalidations).toBe(1);
    expect(mints).toBe(2);
  });

  test('an always-invalid token sees exactly two attempts - never a loop', async () => {
    let mints = 0;
    const minter = {
      getToken: async () => {
        mints++;
        return 'still-not-a-token';
      },
      invalidate: () => {}
    };
    const res = await makeAdmin(minter).call('GET', '/users');
    expect(res.ok).toBe(false);
    expect(res.status).toBe(401);
    expect(mints).toBe(2);
  });
});
