// The one locale rule of the catalog.
const { localeKey, localeFilter } = require('../../src/domain/catalog/locale');

describe('catalog locale', () => {
  test('the stored key is trimmed and upper-cased', () => {
    expect(localeKey(' fr ')).toBe('FR');
    expect(localeKey('en')).toBe('EN');
  });

  test('the read filter is the lower-case form of the same rule', () => {
    expect(localeFilter(' FR ')).toBe('fr');
    expect(localeFilter('en')).toBe('en');
  });
});
