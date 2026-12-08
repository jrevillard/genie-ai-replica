// The translation-backend port guard: init() must refuse a selected backend
// that does not implement the port, at startup, before the markdown imports.
jest.mock('dotenv', () => ({ config: jest.fn() }));
jest.mock('../../shared-lib', () => require('../mocks/shared-lib'), { virtual: true });

describe('TranslationService backend port', () => {
  beforeEach(() => {
    jest.resetModules();
  });

  it.each(['translate', 'getLanguageCode', 'getSupportedLanguages', 'getBackendInfo'])(
    'init rejects a backend without %s',
    async (missing) => {
      const service = require('../../services/translation-service');
      const methods = {
        translate: jest.fn(),
        getLanguageCode: jest.fn(),
        getSupportedLanguages: jest.fn(),
        getBackendInfo: jest.fn()
      };
      delete methods[missing];
      service.backend = methods;
      service.initialized = false;

      await expect(service.init()).rejects.toThrow(
        new RegExp(`does not implement the translation port \\(${missing}\\)`)
      );
    }
  );
});
