// Unit test of the catalog-store adapter: the translation upsert's merge vs
// replace contract and the EN row owning the English name.
const { createCatalogStore } = require('../../src/adapters/arangodb/catalog-store');

function fakeDb() {
  const query = jest.fn().mockResolvedValue({});
  const collections = {};
  return { query, collections, collection: jest.fn((name) => (collections[name] ||= {})) };
}

describe('adapters/arangodb catalog-store', () => {
  it('upserts the EN row plus the translations into the category collection', async () => {
    const db = fakeDb();

    const n = await createCatalogStore({ getDb: () => db }).saveCategoryTranslations(
      'cat1',
      [{ languageCode: 'FR', translation: ' Santé ' }],
      'Health'
    );

    expect(n).toBe(2);
    const [template] = db.query.mock.calls[0];
    // The real aql tag: the first interpolation is the docs array.
    expect(Object.values(template.bindVars)[0]).toEqual([
      expect.objectContaining({
        _key: 'cat1_EN',
        serviceCategoryId: 'cat1',
        languageCode: 'EN',
        translation: 'Health'
      }),
      expect.objectContaining({ _key: 'cat1_FR', serviceCategoryId: 'cat1', languageCode: 'FR', translation: 'Santé' })
    ]);
    // Merge by default: no destructive pass.
    expect(db.query).toHaveBeenCalledTimes(1);
  });

  it('runs the GC pass only on an explicit replace', async () => {
    const db = fakeDb();

    await createCatalogStore({ getDb: () => db }).saveServiceTranslations('svc1', [], 'Name', { replace: true });

    expect(db.query).toHaveBeenCalledTimes(2);
    expect(db.query.mock.calls[1][0].query).toContain('REMOVE trans IN');
    // The GC prunes only what the payload no longer carries: the EN row
    // just upserted must never be in its delete set.
    // Binds: the collection, the fk field, the owner, then the exact keep set.
    expect(Object.values(db.query.mock.calls[1][0].bindVars).slice(1)).toEqual(['serviceId', 'svc1', ['svc1_EN']]);
  });
});
