// Unit test of the catalog-store adapter: the translation upsert's merge vs
// replace contract and the EN row owning the English name.
const { createCatalogStore } = require('../../src/adapters/arangodb/catalog-store');

function fakeDb() {
  const query = jest.fn().mockResolvedValue({});
  const collections = {};
  return { query, collection: jest.fn((name) => (collections[name] ||= {})) };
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

  it('answers the domain 404 for an absent row, even when the driver resolves undefined', async () => {
    const db = fakeDb();
    db.collection.mockImplementation((name) =>
      name === 'serviceCategories' ? { document: jest.fn().mockResolvedValue(undefined) } : {}
    );

    await expect(createCatalogStore({ getDb: () => db }).findCategory('ghost')).rejects.toMatchObject({
      statusCode: 404
    });
  });

  it('rejects (never throws synchronously) when the db handle is missing', async () => {
    const store = createCatalogStore({ getDb: () => null });

    const promise = store.findCategoryTranslations('cat1');
    expect(promise).toBeInstanceOf(Promise);
    await expect(promise).rejects.toThrow();
  });

  it('lists the category tree for a locale in one query', async () => {
    const db = fakeDb();
    db.query.mockResolvedValueOnce({ all: jest.fn().mockResolvedValue([{ catKey: 'c1', children: [] }]) });

    const tree = await createCatalogStore({ getDb: () => db }).listCategoriesWithServices('fr');

    expect(tree).toEqual([{ catKey: 'c1', children: [] }]);
    const [template] = db.query.mock.calls[0];
    expect(template.query).toContain('FOR category IN serviceCategories');
    // The locale reaches BOTH translation filters (category and service);
    // arangojs dedupes the identical bind, so count the filter uses.
    expect(template.query.match(/t\.code == @/g)).toHaveLength(2);
    expect(Object.values(template.bindVars)).toContain('fr');
  });

  it('keeps both spellings and the EN fallbacks in the tree AQL', async () => {
    const db = fakeDb();
    db.query.mockResolvedValueOnce({ all: jest.fn().mockResolvedValue([]) });
    await createCatalogStore({ getDb: () => db }).listCategoriesWithServices('fr');

    const text = db.query.mock.calls[0][0].query;
    // EN is selected at both levels (the corpus speaks it).
    expect((text.match(/'en'/g) || []).length).toBeGreaterThanOrEqual(2);
    // Both levels project the pair: `name` (display) and `nameEN` (wire).
    expect(text).toMatch(/name:\s*categoryName,\s*nameEN:\s*categoryNameEN/);
    expect(text).toMatch(/name:\s*serviceName,\s*nameEN:\s*serviceNameEN/);
    // The display falls back to EN when the locale has no translation.
    expect(text).toMatch(
      /LET categoryName = LENGTH\(TRIM\(categoryTranslation\)\) > 0 \? categoryTranslation : categoryNameEN/
    );
    expect(text).toMatch(
      /LET serviceName = LENGTH\(TRIM\(serviceTranslation\)\) > 0 \? serviceTranslation : serviceNameEN/
    );
    // And the EN row falls back to the document's cached nameEN, but only
    // for a blank row: the exact ternary is the guard.
    expect(text).toMatch(
      /categoryTranslationEN\)\)\s*>\s*0\s*\?\s*categoryTranslationEN\s*:\s*\(LENGTH\(TRIM\(category\.nameEN\)\)\s*>\s*0\s*\?\s*category\.nameEN\s*:\s*null\)/
    );
    expect(text).toMatch(
      /serviceTranslationEN\)\)\s*>\s*0\s*\?\s*serviceTranslationEN\s*:\s*\(LENGTH\(TRIM\(service\.nameEN\)\)\s*>\s*0\s*\?\s*service\.nameEN\s*:\s*null\)/
    );
  });

  it('reads one category with its services for a locale', async () => {
    const db = fakeDb();
    db.query.mockResolvedValueOnce({ next: jest.fn().mockResolvedValue({ catKey: 'c1', children: ['S'] }) });

    await expect(
      createCatalogStore({ getDb: () => db }).findCategoryWithServices('serviceCategories/c1', 'FR')
    ).resolves.toEqual({ catKey: 'c1', children: ['S'] });

    const [template] = db.query.mock.calls[0];
    // The locale reaches both translation filters, normalized by the adapter.
    expect(template.query.match(/languageCode\) == @/g) ?? []).toHaveLength(2);
    expect(Object.values(template.bindVars)).toEqual(expect.arrayContaining(['serviceCategories/c1', 'fr']));

    // A copied multi-segment id is a miss, with no query at all.
    db.query.mockClear();
    const store = createCatalogStore({ getDb: () => db });
    await expect(store.findCategoryWithServices('foo/bar', 'en')).resolves.toBeNull();
    await expect(store.findCategoryWithServices('serviceCategories/foo/bar', 'en')).resolves.toBeNull();
    expect(db.query).not.toHaveBeenCalled();
  });

  it('keys a language one way whatever case the caller sends', async () => {
    const db = fakeDb();

    await createCatalogStore({ getDb: () => db }).saveCategoryTranslations(
      'cat1',
      [{ languageCode: ' fr ', translation: 'Santé' }],
      'Health'
    );

    // The stored key is case-stable: one row per language.
    const docs = Object.values(db.query.mock.calls[0][0].bindVars).find(Array.isArray);
    expect(docs.map((doc) => doc._key)).toEqual(['cat1_EN', 'cat1_FR']);
    expect(docs[1].languageCode).toBe('FR');
  });

  it('refuses two translations that normalize to one language', async () => {
    const db = fakeDb();

    await expect(
      createCatalogStore({ getDb: () => db }).saveCategoryTranslations(
        'cat1',
        [
          { languageCode: 'fr', translation: 'A' },
          { languageCode: ' FR ', translation: 'B' }
        ],
        'Health'
      )
    ).rejects.toThrow(/Duplicate languageCode/);
  });

  it('searches both entity kinds and binds the locale and the term', async () => {
    const db = fakeDb();
    db.query.mockResolvedValueOnce({ next: jest.fn().mockResolvedValue({ categories: [], services: [] }) });

    await expect(createCatalogStore({ getDb: () => db }).searchCategoriesAndServices('FR', 'tax')).resolves.toEqual({
      categories: [],
      services: []
    });

    const [template] = db.query.mock.calls[0];
    // Both entity kinds are really searched.
    expect(template.query).toContain('IN serviceCategoryTranslations');
    expect(template.query).toContain('IN serviceTranslations');
    // The two entity loops and the category display-name lookup.
    expect(template.query.match(/languageCode\) == @/g) ?? []).toHaveLength(3);
    expect(Object.values(template.bindVars)).toEqual(expect.arrayContaining(['fr', '%tax%']));
  });

  it('treats a wildcard character in the term as a literal', async () => {
    const db = fakeDb();
    db.query.mockResolvedValueOnce({ next: jest.fn().mockResolvedValue({ categories: [], services: [] }) });

    await createCatalogStore({ getDb: () => db }).searchCategoriesAndServices('en', '50%');

    const pattern = Object.values(db.query.mock.calls[0][0].bindVars).find((value) => String(value).includes('50'));
    expect(pattern).toBe('%50\\%%');
  });

  it('runs the GC pass only on an explicit replace', async () => {
    const db = fakeDb();

    await createCatalogStore({ getDb: () => db }).saveServiceTranslations('svc1', [], 'Name', { replace: true });

    expect(db.query).toHaveBeenCalledTimes(2);
    expect(db.query.mock.calls[1][0].query).toContain('REMOVE trans IN');
    // The GC prunes only what the payload no longer carries: the EN row
    // just upserted must never be in its delete set.
    // The keep set is the second-to-last bind (the collection is last).
    expect(Object.values(db.query.mock.calls[1][0].bindVars).at(-1)).toEqual(['svc1_EN']);
  });

  it('lists the admin tree with its service join and the normalized locale', async () => {
    const db = fakeDb();
    db.query.mockResolvedValueOnce({ all: jest.fn().mockResolvedValue([{ catKey: 'c1', children: [] }]) });

    const tree = await createCatalogStore({ getDb: () => db }).listAdminCategoriesWithServices('FR');

    expect(tree).toEqual([{ catKey: 'c1', children: [] }]);
    const [template] = db.query.mock.calls[0];
    // The admin tree joins the category/service edge graph and both
    // translation collections in the one query.
    for (const fragment of [
      'FOR category IN serviceCategories',
      'FOR edge IN categoryServices',
      'FOR service IN services',
      'IN serviceTranslations',
      'IN serviceCategoryTranslations'
    ]) {
      expect(template.query).toContain(fragment);
    }
    // The locale reaches the category AND the service lookup, lower-cased.
    expect(template.query.match(/t\.code == @/g)).toHaveLength(2);
    expect(Object.values(template.bindVars)).toEqual(expect.arrayContaining(['fr']));
    // EN is a literal in the AQL (the corpus speaks it), not a bind.
    expect(template.query).toContain("'en'");
    // The admin display name is the localized translation only (the service
    // tree's suite pins the no-EN-fallback policy; this pins that THIS query
    // is the admin one).
    expect(template.query).not.toMatch(/LET categoryName =/);
    expect(template.query).not.toMatch(/LET serviceName =/);
  });

  describe('catalog structure writes', () => {
    function fakeWriteDb() {
      const query = jest.fn();
      const collections = {};
      const collection = jest.fn(
        (name) =>
          (collections[name] ||= {
            save: jest.fn().mockResolvedValue({ _key: 'new-1' }),
            update: jest.fn().mockResolvedValue({ _key: 'x' })
          })
      );
      const trx = {
        step: jest.fn(async (fn) => fn()),
        commit: jest.fn(),
        abort: jest.fn().mockResolvedValue(undefined)
      };
      return { query, collection, collections, trx, beginTransaction: jest.fn().mockResolvedValue(trx) };
    }

    it('appends a category with the next order in one transaction', async () => {
      const db = fakeWriteDb();
      db.query.mockResolvedValue({ next: jest.fn().mockResolvedValue(7) });

      await expect(createCatalogStore({ getDb: () => db }).appendCategory('Health')).resolves.toEqual({
        _key: 'new-1'
      });

      const [template] = db.query.mock.calls[0];
      expect(template.query).toContain('FOR c IN serviceCategories');
      expect(template.query).toContain('MAX(c.order)');
      expect(db.collections.serviceCategories.save).toHaveBeenCalledWith({ order: 8, nameEN: 'Health' });
      expect(db.trx.commit).toHaveBeenCalled();
    });

    it('aborts, never commits, when the append fails midway', async () => {
      const db = fakeWriteDb();
      db.query.mockResolvedValue({ next: jest.fn().mockResolvedValue(7) });
      db.collection('services').save.mockRejectedValueOnce(new Error('boom'));

      await expect(createCatalogStore({ getDb: () => db }).appendService('cat1', 'S')).rejects.toThrow('boom');

      expect(db.trx.abort).toHaveBeenCalledTimes(1);
      expect(db.trx.commit).not.toHaveBeenCalled();
    });

    it('appends a service with its ordered category edge in one transaction', async () => {
      const db = fakeWriteDb();
      db.query.mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(2) });

      await expect(
        createCatalogStore({ getDb: () => db }).appendService('serviceCategories/cat1', 'Tax filing')
      ).resolves.toEqual({ _key: 'new-1' });

      const [template] = db.query.mock.calls[0];
      expect(template.query).toContain('FOR edge IN categoryServices');
      expect(template.query).toContain('MAX(edge.order)');
      expect(db.collections.services.save).toHaveBeenCalledWith({ categoryId: 'cat1', nameEN: 'Tax filing' });
      expect(db.collections.categoryServices.save).toHaveBeenCalledWith({
        _from: 'serviceCategories/cat1',
        _to: 'services/new-1',
        order: 3
      });
      expect(db.trx.commit).toHaveBeenCalled();
    });

    it('renames a category by bare key', async () => {
      const db = fakeWriteDb();
      const store = createCatalogStore({ getDb: () => db });

      await store.renameCategory('serviceCategories/cat1', 'Health 2');
      expect(db.collections.serviceCategories.update).toHaveBeenCalledWith('cat1', { nameEN: 'Health 2' });
    });

    it('renames a service by its bare key', async () => {
      const db = fakeWriteDb();
      const store = createCatalogStore({ getDb: () => db });

      await store.renameService('services/svc1', 'Tax filing 2');
      expect(db.collections.services.update).toHaveBeenCalledWith('svc1', { nameEN: 'Tax filing 2' });
    });
  });

  describe('cascade deletes', () => {
    function fakeDeleteDb(removed) {
      const query = jest.fn().mockResolvedValue({});
      const collections = {};
      const collection = jest.fn((name) => (collections[name] ||= { remove: jest.fn().mockResolvedValue(removed) }));
      const trx = {
        step: jest.fn(async (fn) => fn()),
        commit: jest.fn(),
        abort: jest.fn().mockResolvedValue(undefined)
      };
      return { query, collection, collections, beginTransaction: jest.fn().mockResolvedValue(trx), trx };
    }

    it('removes a category cascade in graph-safe order, then the document', async () => {
      const db = fakeDeleteDb({ _key: 'c1' });

      const result = await createCatalogStore({ getDb: () => db }).deleteCategoryGraph('serviceCategories/c1');

      expect(result).toEqual({ _key: 'c1' });
      // A full document id is normalized by the adapter.
      expect(db.collections.serviceCategories.remove).toHaveBeenCalledWith('c1');
      const texts = db.query.mock.calls.map(([t]) => t.query);
      expect(texts).toHaveLength(6);
      expect(texts[0]).toContain('REMOVE trans IN serviceTranslations');
      expect(texts[1]).toContain('REMOVE tedge IN serviceTranslationsEdge');
      expect(texts[2]).toContain('REMOVE service IN services');
      expect(texts[3]).toContain('REMOVE edge IN categoryServices');
      expect(texts[4]).toContain('REMOVE trans IN serviceCategoryTranslations');
      expect(texts[5]).toContain('REMOVE edge IN serviceCategoryTranslationsEdge');
      // The services' translation edges go while the services still exist:
      // the edge cleanup precedes the services removal.
      expect(texts.findIndex((t) => t.includes('serviceTranslationsEdge'))).toBeLessThan(
        texts.findIndex((t) => t.includes('REMOVE service IN services'))
      );
      // The category id reaches the filters in document-id form.
      expect(Object.values(db.query.mock.calls[0][0].bindVars)).toContain('serviceCategories/c1');
      expect(Object.values(db.query.mock.calls[4][0].bindVars)).toContain('c1');
    });

    it('guards the service removal with the null check, but always drops the edge', async () => {
      const db = fakeDeleteDb({ _key: 'c1' });

      await createCatalogStore({ getDb: () => db }).deleteCategoryGraph('serviceCategories/c1');

      const texts = db.query.mock.calls.map(([t]) => t.query);
      const serviceRemoval = texts.find((t) => t.includes('REMOVE service IN services'));
      const edgeRemoval = texts.find((t) => t.includes('REMOVE edge IN categoryServices'));
      // A dangling edge resolves to null: the FILTER must precede the REMOVE
      // it guards, or the cascade aborts on the null document.
      expect(serviceRemoval.indexOf('FILTER service != null')).toBeGreaterThan(-1);
      expect(serviceRemoval.indexOf('FILTER service != null')).toBeLessThan(
        serviceRemoval.indexOf('REMOVE service IN services')
      );
      // The edge itself is never guarded: a dangling edge is still cleaned up.
      expect(edgeRemoval).not.toContain('service');
    });

    it('removes a service cascade and normalizes a full document id', async () => {
      const db = fakeDeleteDb({ _key: 's1' });

      const result = await createCatalogStore({ getDb: () => db }).deleteServiceGraph('services/s1');

      expect(result).toEqual({ _key: 's1' });
      expect(db.collections.services.remove).toHaveBeenCalledWith('s1');
      const texts = db.query.mock.calls.map(([t]) => t.query);
      expect(texts).toHaveLength(3);
      expect(texts[0]).toContain('REMOVE trans IN serviceTranslations');
      expect(texts[1]).toContain('REMOVE edge IN serviceTranslationsEdge');
      expect(texts[2]).toContain('REMOVE edge IN categoryServices');
      // The stored foreign keys are bare; the edge anchors are full ids.
      expect(Object.values(db.query.mock.calls[0][0].bindVars)).toContain('s1');
      expect(Object.values(db.query.mock.calls[1][0].bindVars)).toContain('services/s1');
      expect(Object.values(db.query.mock.calls[2][0].bindVars)).toContain('services/s1');
    });

    it.each([
      ['deleteCategoryGraph', 'services/s1'],
      ['deleteServiceGraph', 'serviceCategories/c1']
    ])('%s refuses a foreign collection id without touching the db', async (method, id) => {
      const db = fakeDeleteDb({ _key: 'x' });

      await expect(createCatalogStore({ getDb: () => db })[method](id)).rejects.toMatchObject({ statusCode: 404 });
      // Fail closed: no cascade ran.
      expect(db.query).not.toHaveBeenCalled();
      expect(db.beginTransaction).not.toHaveBeenCalled();
    });

    it('refuses a foreign collection id when saving translations', async () => {
      const db = fakeDb();
      const store = createCatalogStore({ getDb: () => db });

      await expect(store.saveServiceTranslations('serviceCategories/x', [], 'n')).rejects.toMatchObject({
        statusCode: 404
      });
      await expect(store.saveCategoryTranslations('services/x', [], 'n')).rejects.toMatchObject({ statusCode: 404 });
      expect(db.query).not.toHaveBeenCalled();

      // The collection's own prefix is accepted, like a bare key.
      db.query.mockResolvedValue({});
      await expect(store.saveServiceTranslations('services/x', [], 'n')).resolves.toBeDefined();
    });

    it('refuses a foreign collection id on the write paths too', async () => {
      const collections = {};
      const db = {
        collection: jest.fn((name) => (collections[name] ||= { update: jest.fn() })),
        query: jest.fn()
      };
      const store = createCatalogStore({ getDb: () => db });

      await expect(store.renameService('serviceCategories/x', 'n')).rejects.toMatchObject({ statusCode: 404 });
      await expect(store.renameCategory('services/x', 'n')).rejects.toMatchObject({ statusCode: 404 });
      // The renames write through collection().update(): that is what must not run.
      expect(collections.services.update).not.toHaveBeenCalled();
      expect(collections.serviceCategories.update).not.toHaveBeenCalled();
    });

    it('answers the domain 404, with the driver cause, when the document vanished', async () => {
      const db = fakeDeleteDb({ _key: 's1' });
      const driverError = Object.assign(new Error('document not found'), { code: 404, errorNum: 1202 });
      db.collection('services').remove.mockRejectedValue(driverError);

      await expect(createCatalogStore({ getDb: () => db }).deleteServiceGraph('s1')).rejects.toMatchObject({
        statusCode: 404,
        cause: driverError
      });
      // Nothing commits when the document is gone: the abort is the mechanism.
      expect(db.trx.commit).not.toHaveBeenCalled();
      expect(db.trx.abort).toHaveBeenCalledTimes(1);
    });
  });
});
