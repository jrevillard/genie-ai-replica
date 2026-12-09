// The pure chat-domain helper: which language the caller asked for.
const { pickLanguage } = require('../../src/domain/chat/pick-language');

const logger = { warn: jest.fn() };

beforeEach(() => logger.warn.mockClear());

describe('pickLanguage', () => {
  it('returns the canonical (trimmed, lower-case) language', () => {
    expect(pickLanguage({ language: '  FR ' }, logger)).toBe('fr');
  });

  it('returns undefined when no language was asked for', () => {
    expect(pickLanguage(undefined, logger)).toBeUndefined();
    expect(pickLanguage({}, logger)).toBeUndefined();
    expect(pickLanguage({ language: '' }, logger)).toBeUndefined();
    expect(pickLanguage({ language: '   ' }, logger)).toBeUndefined();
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

  it('bounds the length of a huge language', () => {
    expect(pickLanguage({ language: 'x'.repeat(100000) }, logger)).toHaveLength(32);
  });
});
