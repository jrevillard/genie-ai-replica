// The translation-backend port guard: a backend is refused, before its own
// init and before the markdown imports, when it misses a port member.
jest.mock('dotenv', () => ({ config: jest.fn() }));
jest.mock('../../shared-lib', () => require('../mocks/shared-lib'), { virtual: true });
jest.mock('unified', () => {
  throw new Error('unified imported before the port guard');
});
jest.mock('remark-parse', () => {
  throw new Error('remark-parse imported before the port guard');
});
jest.mock('remark-stringify', () => {
  throw new Error('remark-stringify imported before the port guard');
});
jest.mock('unist-util-visit', () => {
  throw new Error('unist-util-visit imported before the port guard');
});

const { PORT_MEMBERS: BACKEND_PORT_MEMBERS } = require('../../src/ports/translation');

describe('TranslationService backend port', () => {
  beforeEach(() => {
    jest.resetModules();
  });

  it.each(BACKEND_PORT_MEMBERS)(
    'selectBackend rejects a backend without %s before calling its init',
    async (missing) => {
      const backend = {
        init: jest.fn(),
        translate: jest.fn(),
        getLanguageCode: jest.fn(),
        getSupportedLanguages: jest.fn(),
        getBackendInfo: jest.fn()
      };
      delete backend[missing];
      jest.doMock('../../src/adapters/cpu-translation/translation', () => jest.fn(() => backend));
      jest.doMock('../../src/adapters/vllm/translation', () => {
        const mock = jest.fn(() => backend);
        // The service reads this before constructing a backend; it is not the
        // subject here.
        mock.isEndpointExplicit = () => false;
        return mock;
      });
      const service = require('../../src/host/chat/translation-service').setAdapterDeps({
        createRedisCacheClient: jest.fn(),
        CpuTranslateBackend: require('../../src/adapters/cpu-translation/translation'),
        GpuTranslateBackend: require('../../src/adapters/vllm/translation')
      });

      await expect(service.selectBackend()).rejects.toThrow(new RegExp(`does not implement the port \\(${missing}\\)`));
      // The refused backend never paid its own init (a CPU model load takes
      // minutes); the missing-init row has no init to check.
      if (missing !== 'init') expect(backend.init).not.toHaveBeenCalled();
    }
  );
});
