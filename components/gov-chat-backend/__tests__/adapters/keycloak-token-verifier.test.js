// Unit test of the Keycloak token-verifier adapter with the auth service
// injected: the adapter's contract is "delegate each port member to the
// identity provider, in the port's vocabulary".
jest.mock('../../../shared-lib/keycloak-auth-service', () => ({
  verifyToken: jest.fn(),
  getConfiguredIssuers: jest.fn(),
  checkUserStatusInKeycloak: jest.fn()
}));

const { createTokenVerifier } = require('../../src/adapters/keycloak/token-verifier');

describe('adapters/keycloak token-verifier', () => {
  let authService;
  let verifier;

  beforeEach(() => {
    authService = {
      verifyToken: jest.fn(),
      getConfiguredIssuers: jest.fn(),
      checkUserStatusInKeycloak: jest.fn()
    };
    verifier = createTokenVerifier({ authService });
  });

  it('verify returns the verified caller and delegates the token unchanged', async () => {
    const caller = { iss_sub: 'http://kc/realms/genie#42', sub: '42', iss: 'http://kc/realms/genie' };
    authService.verifyToken.mockResolvedValue(caller);

    await expect(verifier.verify('a-token')).resolves.toBe(caller);
    expect(authService.verifyToken).toHaveBeenCalledWith('a-token');
  });

  it('verify propagates the coded rejection of the auth service', async () => {
    const err = Object.assign(new Error('Token has expired'), { code: 'TOKEN_EXPIRED' });
    authService.verifyToken.mockRejectedValue(err);

    await expect(verifier.verify('a-token')).rejects.toBe(err);
  });

  it('acceptedIssuers returns the issuers the deployment trusts', () => {
    authService.getConfiguredIssuers.mockReturnValue(['http://kc/realms/genie']);

    expect(verifier.acceptedIssuers()).toEqual(['http://kc/realms/genie']);
    expect(authService.getConfiguredIssuers).toHaveBeenCalled();
  });

  it('checkAccountStatus delegates to the UserInfo probe with token and issuer', async () => {
    authService.checkUserStatusInKeycloak.mockResolvedValue({ active: false, disabled: true });

    await expect(verifier.checkAccountStatus('a-token', 'http://kc/realms/genie')).resolves.toEqual({
      active: false,
      disabled: true
    });
    expect(authService.checkUserStatusInKeycloak).toHaveBeenCalledWith('a-token', 'http://kc/realms/genie');
  });

  it('builds the default connector over the shared auth service', () => {
    const defaultVerifier = createTokenVerifier();

    for (const method of ['verify', 'acceptedIssuers', 'checkAccountStatus']) {
      expect(typeof defaultVerifier[method]).toBe('function');
    }
  });

  it('rejects an injected auth service missing a port member', () => {
    expect(() => createTokenVerifier({ authService: { verifyToken: jest.fn() } })).toThrow(TypeError);
  });
});
