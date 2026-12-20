// The pure chat-domain helper's own decisions: the undefined-vs-empty
// convention and the warn contract. The normalization itself (trim, case,
// length bound) is owned by __tests__/src/domain/translation/language-request.
const { pickLanguage } = require('../../src/domain/chat/pick-language');

const logger = { warn: jest.fn() };

beforeEach(() => logger.warn.mockClear());

describe('pickLanguage', () => {
  it('returns undefined when no language was asked for', () => {
    expect(pickLanguage(undefined, logger)).toBeUndefined();
    expect(pickLanguage({}, logger)).toBeUndefined();
    expect(pickLanguage({ language: '' }, logger)).toBeUndefined();
    expect(pickLanguage({ language: '   ' }, logger)).toBeUndefined();
  });

  it('forwards the canonical language', () => {
    expect(pickLanguage({ language: 'fr' }, logger)).toBe('fr');
  });

  it('drops a non-string language, warns without logging the value', () => {
    expect(pickLanguage({ language: 42 }, logger)).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith('pickLanguage.ignored_non_string_language', expect.anything());
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('42');
  });

  it('does not warn for an absent language', () => {
    pickLanguage({}, logger);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('works without a logger (the domain never reaches for the platform one)', () => {
    expect(pickLanguage({ language: 42 })).toBeUndefined();
  });
});
