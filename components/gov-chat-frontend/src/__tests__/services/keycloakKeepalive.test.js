'use strict';

/**
 * #2194 — the proactive session keep-alive:
 *  1. the OIDC config pins the T-60s expiring notification (the proactive
 *     refresh fires a minute BEFORE expiry — measured 2026-11-26: expiry
 *     landed mid-operation because the renewal was invisible, and the 401
 *     re-auth re-triggered the full editor mount burst);
 *  2. the renewal surfaces through the operation-wait registry (#2195) —
 *     never a silent stall;
 *  3. a FAILED grant fails the op and rethrows — the 401 fallback path is
 *     unchanged.
 */

jest.mock('@/services/operationWaitService', () => {
  const begin = jest.fn(() => ({ complete: jest.fn(), fail: jest.fn(), cancel: jest.fn() }));
  return {
    __esModule: true,
    __beginMock: begin,
    default: {
      begin,
      subscribe: jest.fn(() => () => {}),
      cancel: jest.fn(),
      getSnapshot: jest.fn(() => ({ operations: [], lastFailure: null })),
      resetForTests: jest.fn()
    }
  };
});
jest.mock('oidc-client-ts', () => {
  // The RAW managers the service constructs: wrapManagerSignin BINDS the
  // instance signinSilent into __rawSigninSilent, and a bind() copy carries
  // no jest mock methods — the tests configure the pre-wrap mock directly.
  const created = [];
  return {
    __created: created,
    UserManager: jest.fn().mockImplementation(() => {
      const um = {
        events: {
          addUserLoaded: jest.fn(),
          addSilentRenewError: jest.fn(),
          load: jest.fn(async () => {})
        },
        getUser: jest.fn(async () => null),
        signinSilent: jest.fn(),
        storeUser: jest.fn(async () => {}),
        clearStaleState: jest.fn(async () => {})
      };
      // The RAW grant mock: initialize() REPLACES um.signinSilent with the
      // module wrapper, so the tests configure the pre-wrap mock kept here.
      um.__rawGrantMock = um.signinSilent;
      created.push(um);
      return um;
    }),
    User: class {
      constructor(u) {
        Object.assign(this, u || {});
      }
    }
  };
});

const auth = require('@/services/keycloakAuthService').default;
const opWaitModule = require('@/services/operationWaitService');
const opWait = opWaitModule.default;
const lastManager = () => {
  const created = require('oidc-client-ts').__created;
  return created[created.length - 1];
};

describe('#2194 — the proactive keep-alive', () => {
  beforeEach(async () => {
    opWait.begin.mockClear();
    try {
      window.localStorage.clear();
    } catch {
      /* storage unavailable */
    }
    await auth.initialize();
  });

  test('the OIDC config pins the T-60s expiring notification', () => {
    const cfg = require('@/config/oidcConfig').default;
    expect(cfg.automaticSilentRenew).toBe(true);
    expect(cfg.expiringNotificationTimeInSeconds).toBe(60);
  });

  test('a proactive grant surfaces as an operation-wait op and completes it', async () => {
    const um = lastManager();
    um.__rawGrantMock.mockResolvedValueOnce({
      access_token: 'tok-1',
      expires_at: Math.floor(Date.now() / 1000) + 300
    });
    await auth.signinSilent();
    expect(opWait.begin).toHaveBeenCalledWith(
      'session-refresh',
      expect.objectContaining({ label: expect.any(String) })
    );
    const handle = opWait.begin.mock.results[0].value;
    expect(handle.complete).toHaveBeenCalledTimes(1);
    expect(handle.fail).not.toHaveBeenCalled();
  });

  test('a FAILED grant fails the op and rethrows — the 401 fallback is unchanged', async () => {
    const um = lastManager();
    um.__rawGrantMock.mockRejectedValueOnce(new Error('grant rejected'));
    await expect(auth.signinSilent()).rejects.toThrow('grant rejected');
    const handle = opWait.begin.mock.results[0].value;
    expect(handle.fail).toHaveBeenCalledTimes(1);
    expect(handle.complete).not.toHaveBeenCalled();
  });
});
