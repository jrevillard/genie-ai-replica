// The cache-client wiring: the service refuses a client missing any member it
// needs (an ioredis 'error' event with no listener kills the process). The
// check runs at construction: the singleton is built on load.
jest.mock('dotenv', () => ({ config: jest.fn() }));
jest.mock('../../shared-lib', () => require('../mocks/shared-lib'), { virtual: true });

const { CACHE_PORT_MEMBERS } = require('../../services/translation-service');

describe('TranslationService cache-client port', () => {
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
      expect(() => require('../../services/translation-service')).toThrow(
        new RegExp(`cache-client port \\(${missing}\\)`)
      );
    });
  });
});
