// The scope-catalog seam: QueryService resolves the wire's EN labels through
// the injected connector, keeps its own policy (skip lookups the request does
// not need, de-duplicate, log-and-degrade on failure) and refuses a connector
// that does not implement the port.
jest.mock('dotenv', () => ({ config: jest.fn() }));
jest.mock('../../shared-lib', () => require('../mocks/shared-lib'), { virtual: true });
jest.mock('arangojs', () => ({ aql: jest.fn() }));

// resetModules() in beforeEach gives every test its own singleton (and its own
// shared-lib mock, so the logger the test holds is the one the service logs on).
function freshService() {
  return require('../../src/host/chat/query-service');
}

function fakeConnector(overrides = {}) {
  return {
    resolveCategoryId: jest.fn().mockResolvedValue(null),
    resolveServiceIds: jest.fn().mockResolvedValue([]),
    ...overrides
  };
}

describe('QueryService scope-catalog port', () => {
  beforeEach(() => {
    jest.resetModules();
    // doMock registrations outlive resetModules: undo the constructor test's.
    jest.unmock('../../src/adapters/arangodb/scope-catalog');
  });

  it('init rejects a connector missing a port method', async () => {
    jest.doMock('../../src/adapters/arangodb/scope-catalog', () => ({
      createScopeCatalog: () => ({ resolveCategoryId: jest.fn() })
    }));
    const service = require('../../src/host/chat/query-service');
    const { dbService } = require('../../shared-lib');
    dbService.getConnection.mockResolvedValue({});
    await expect(service.init()).rejects.toThrow(/scope-catalog does not implement the port \(resolveServiceIds\)/);
  });

  it('resolves both ids through the connector, returning its answer unchanged', async () => {
    const service = freshService();
    const connector = fakeConnector({
      resolveCategoryId: jest.fn().mockResolvedValue('cat-1'),
      resolveServiceIds: jest.fn().mockResolvedValue(['svc-1'])
    });
    service.scopeCatalog = connector;

    await expect(service.resolveScopeIds({ categoryLabel: 'Taxes', serviceLabels: ['Tax Payment'] })).resolves.toEqual({
      categoryId: 'cat-1',
      serviceIds: ['svc-1']
    });
    expect(connector.resolveCategoryId).toHaveBeenCalledWith('Taxes');
    expect(connector.resolveServiceIds).toHaveBeenCalledWith(['Tax Payment']);
  });

  it('skips the category lookup when the caller asks to resolve services only', async () => {
    const service = freshService();
    const connector = fakeConnector({ resolveServiceIds: jest.fn().mockResolvedValue(['svc-1']) });
    service.scopeCatalog = connector;

    // The caller names only what it needs: no categoryLabel, no category lookup.
    await service.resolveScopeIds({ serviceLabels: ['A'] });

    expect(connector.resolveCategoryId).not.toHaveBeenCalled();
    expect(connector.resolveServiceIds).toHaveBeenCalledWith(['A']);
  });

  it('logs and degrades to an empty scope when the connector fails', async () => {
    const service = freshService();
    service.scopeCatalog = fakeConnector({
      resolveCategoryId: jest.fn().mockRejectedValue(new Error('catalog down')),
      resolveServiceIds: jest.fn().mockRejectedValue(new Error('catalog down'))
    });

    await expect(service.resolveScopeIds({ categoryLabel: 'Taxes', serviceLabels: ['A'] })).resolves.toEqual({
      categoryId: null,
      serviceIds: []
    });
    const { logger } = require('../../shared-lib');
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Error resolving categoryId'));
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Error resolving serviceIds'));
  });

  it('does not look up what the request already carries', async () => {
    const service = freshService();
    const connector = fakeConnector();
    service.scopeCatalog = connector;

    await service.resolveMissingScopeIds({
      categoryId: 'cat-1',
      serviceId: 'svc-1',
      context: { categoryLabel: 'Taxes', serviceLabels: ['A'] }
    });

    expect(connector.resolveCategoryId).not.toHaveBeenCalled();
    expect(connector.resolveServiceIds).not.toHaveBeenCalled();
  });

  it('skips the service lookup in the mixed case (services carried, category missing)', async () => {
    const service = freshService();
    const connector = fakeConnector({ resolveCategoryId: jest.fn().mockResolvedValue('cat-1') });
    service.scopeCatalog = connector;

    await service.resolveMissingScopeIds({
      serviceId: 'svc-1',
      context: { categoryLabel: 'Taxes', serviceLabels: ['A'] }
    });

    expect(connector.resolveCategoryId).toHaveBeenCalledWith('Taxes');
    expect(connector.resolveServiceIds).not.toHaveBeenCalled();
  });

  it('resolves only the half the request is missing', async () => {
    const service = freshService();
    const connector = fakeConnector({ resolveServiceIds: jest.fn().mockResolvedValue(['svc-9']) });
    service.scopeCatalog = connector;

    await expect(
      service.resolveMissingScopeIds({ context: { categoryLabel: 'Taxes', serviceLabels: ['A'] } })
    ).resolves.toEqual({ categoryId: null, serviceIds: ['svc-9'] });
    expect(connector.resolveCategoryId).toHaveBeenCalledWith('Taxes');
    expect(connector.resolveServiceIds).toHaveBeenCalledWith(['A']);
  });
});
