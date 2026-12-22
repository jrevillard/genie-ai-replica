// The cache-client wiring: the service refuses a client missing any member it
// needs (an ioredis 'error' event with no listener kills the process). The
// check runs when the cache is built (init), against the injected factory.
jest.mock('dotenv', () => ({ config: jest.fn() }));
jest.mock('../../shared-lib', () => require('../mocks/shared-lib'), { virtual: true });

const { PORT_MEMBERS: CACHE_PORT_MEMBERS } = require('../../src/ports/cache-client');

describe('TranslationService cache-client port', () => {
  test('the needed members are exactly these', () => {
    // it.each cannot notice a DELETED member: the list itself is pinned.
    expect(CACHE_PORT_MEMBERS).toEqual(['get', 'set', 'on']);
  });

  afterEach(() => {
    jest.dontMock('../../src/adapters/redis/cache-client');
    delete process.env.TRANSLATION_CACHE;
  });

  it.each(CACHE_PORT_MEMBERS)('refuses a cache client without %s', (missing) => {
    process.env.TRANSLATION_CACHE = 'on';
    jest.resetModules();
    jest.doMock('../../src/adapters/redis/cache-client', () => {
      const client = { get: () => {}, set: () => {}, on: () => {} };
      delete client[missing];
      return { createRedisCacheClient: () => client };
    });

    jest.isolateModules(() => {
      const svc = require('../../src/host/chat/translation-service').setAdapterDeps({
        createRedisCacheClient: require('../../src/adapters/redis/cache-client').createRedisCacheClient,
        CpuTranslateBackend: jest.fn(),
        GpuTranslateBackend: jest.fn()
      });
      expect(() => svc._initCache()).toThrow(new RegExp(`cache-client does not implement the port \\(${missing}\\)`));
    });
  });
});
