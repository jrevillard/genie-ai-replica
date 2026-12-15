// The Keycloak groups connector (GL#1238): Admin API shapes with its OWN
// client-credentials minter, the degraded/404 error contract, and the
// protected-group refusal.
const {
  createKeycloakGroups,
  KeycloakDegradedError,
  KeycloakNotFoundError
} = require('../../src/adapters/keycloak/groups');

function fakeMinter() {
  return { getToken: jest.fn().mockResolvedValue('svc-token'), invalidate: jest.fn() };
}

function makeFetch(handler) {
  return jest.fn(async () => handler());
}

function makeConnector(fetchImpl, minter = fakeMinter()) {
  process.env.KEYCLOAK_URL = 'https://kc.example';
  process.env.KEYCLOAK_REALM = 'genie';
  process.env.KC_NAAT_PROVISIONER_CLIENT_ID = 'naat-provisioner-client';
  process.env.KC_NAAT_PROVISIONER_CLIENT_SECRET = 's3cret';
  return createKeycloakGroups({
    fetchImpl,
    createMinter: () => minter,
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  });
}

afterEach(() => {
  delete process.env.KEYCLOAK_URL;
  delete process.env.KEYCLOAK_REALM;
  delete process.env.KC_NAAT_PROVISIONER_CLIENT_ID;
  delete process.env.KC_NAAT_PROVISIONER_CLIENT_SECRET;
});

describe('adapters/keycloak groups connector', () => {
  it('lists user groups through the Admin API with its own bearer', async () => {
    const fetchImpl = makeFetch(() => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify([{ id: 'g1', name: 'naat-sect-sunni' }])
    }));
    const groups = makeConnector(fetchImpl);
    const rows = await groups.listUserGroups('user-1');
    expect(rows).toEqual([{ id: 'g1', name: 'naat-sect-sunni' }]);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://kc.example/admin/realms/genie/users/user-1/groups?max=500');
    expect(init.headers.Authorization).toBe('Bearer svc-token');
  });

  it('PUT adds and DELETE removes (the membership verbs)', async () => {
    const fetchImpl = makeFetch(() => ({ ok: true, status: 204, text: async () => '' }));
    const groups = makeConnector(fetchImpl);
    await groups.addToGroup('u', 'g1');
    await groups.removeFromGroup('u', 'g1');
    expect(fetchImpl.mock.calls[0][0]).toContain('/users/u/groups/g1');
    expect(fetchImpl.mock.calls[0][1].method).toBe('PUT');
    expect(fetchImpl.mock.calls[1][1].method).toBe('DELETE');
  });

  it('finds a group by exact name', async () => {
    const fetchImpl = makeFetch(() => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify([{ id: 'g9', name: 'naat-madhhab-hanafi' }])
    }));
    const groups = makeConnector(fetchImpl);
    expect(await groups.findGroupByName('naat-madhhab-hanafi')).toEqual({ id: 'g9', name: 'naat-madhhab-hanafi' });
    expect(fetchImpl.mock.calls[0][0]).toContain('groups?search=naat-madhhab-hanafi&exact=true');
  });

  it('a network failure is a TYPED degraded error', async () => {
    const groups = makeConnector(
      jest.fn(async () => {
        throw new Error('econnrefused');
      })
    );
    await expect(groups.listUserGroups('u')).rejects.toBeInstanceOf(KeycloakDegradedError);
  });

  it('a 5xx is degraded; a 404 is a typed not-found', async () => {
    const degraded = makeConnector(makeFetch(() => ({ ok: false, status: 503, text: async () => 'nope' })));
    await expect(degraded.listUserGroups('u')).rejects.toBeInstanceOf(KeycloakDegradedError);

    const missing = makeConnector(makeFetch(() => ({ ok: false, status: 404, text: async () => 'gone' })));
    await expect(missing.addToGroup('u', 'g')).rejects.toBeInstanceOf(KeycloakNotFoundError);
  });

  it('the provisioner can NEVER touch naat-base or naat-curation', async () => {
    const groups = makeConnector(makeFetch(() => ({ ok: true, status: 200, text: async () => '[]' })));
    await expect(groups.findGroupByName('naat-base')).rejects.toThrow(/naat-base/);
    await expect(groups.findGroupByName('naat-curation')).rejects.toThrow(/naat-curation/);
  });

  it('refreshes the minter once on a 401 and retries', async () => {
    const minter = fakeMinter();
    let calls = 0;
    const fetchImpl = jest.fn(async () => {
      calls += 1;
      if (calls === 1) return { ok: false, status: 401, text: async () => 'expired' };
      return { ok: true, status: 200, text: async () => '[]' };
    });
    const groups = makeConnector(fetchImpl, minter);
    await groups.listUserGroups('u');
    expect(minter.invalidate).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
