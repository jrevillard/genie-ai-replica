// Unit test of the scope-catalog adapter: EN-label resolution answers from the
// translation rows first and from the cached nameEN only as the fallback, over
// the collections it owns.
const { createScopeCatalog } = require('../../src/adapters/arangodb/scope-catalog');

function cursor(value) {
  // next() answers the value, all() answers rows (an array stays as it is).
  return {
    next: jest.fn().mockResolvedValue(Array.isArray(value) ? value[0] : value),
    all: jest.fn().mockResolvedValue(Array.isArray(value) ? value : [value])
  };
}

function fakeDb() {
  return { query: jest.fn() };
}

describe('adapters/arangodb scope-catalog', () => {
  // The collections each query reads, in order -- the adapter owns them.
  const collectionsOf = (db) =>
    db.query.mock.calls.map(([template]) => {
      const match = template.query.match(/IN (\w+)/);
      return match ? match[1] : null;
    });
  it('resolves a category from its EN translation row without a fallback query', async () => {
    const db = fakeDb();
    db.query.mockResolvedValueOnce(cursor('cat-1'));

    await expect(createScopeCatalog({ getDb: () => db }).resolveCategoryId('Taxes')).resolves.toBe('cat-1');
    expect(db.query).toHaveBeenCalledTimes(1);
    expect(collectionsOf(db)).toEqual(['serviceCategoryTranslations']);
    // The label is a bind var, never spliced into the AQL text.
    expect(Object.values(db.query.mock.calls[0][0].bindVars)).toContain('Taxes');
  });

  it('falls back to the category nameEN when no translation row answers', async () => {
    const db = fakeDb();
    db.query.mockResolvedValueOnce(cursor(undefined)).mockResolvedValueOnce(cursor('cat-2'));

    await expect(createScopeCatalog({ getDb: () => db }).resolveCategoryId('Health')).resolves.toBe('cat-2');
    expect(db.query).toHaveBeenCalledTimes(2);
    expect(collectionsOf(db)).toEqual(['serviceCategoryTranslations', 'serviceCategories']);
    expect(db.query.mock.calls[1][0].query).toContain('nameEN');
  });

  it('answers null when neither the translation nor the name matches', async () => {
    const db = fakeDb();
    db.query.mockResolvedValueOnce(cursor(undefined)).mockResolvedValueOnce(cursor(undefined));

    await expect(createScopeCatalog({ getDb: () => db }).resolveCategoryId('Ghost')).resolves.toBeNull();
  });

  it('resolves services from translations, then the nameEN fallback for the unmatched labels only', async () => {
    const db = fakeDb();
    db.query
      .mockResolvedValueOnce(cursor([{ label: 'Tomato', serviceId: 'svc-1' }]))
      .mockResolvedValueOnce(cursor(['svc-2']));

    const ids = await createScopeCatalog({ getDb: () => db }).resolveServiceIds(['Tomato', 'Maize']);

    expect(ids).toEqual(['svc-1', 'svc-2']);
    expect(collectionsOf(db)).toEqual(['serviceTranslations', 'services']);
    expect(db.query).toHaveBeenCalledTimes(2);
    // The fallback is fed the unmatched label only: 'Tomato' already resolved.
    expect(Object.values(db.query.mock.calls[1][0].bindVars)).toContainEqual(['Maize']);
  });

  it('skips the fallback when every label matched a translation', async () => {
    const db = fakeDb();
    db.query.mockResolvedValueOnce(cursor([{ label: 'Tomato', serviceId: 'svc-1' }]));

    await expect(createScopeCatalog({ getDb: () => db }).resolveServiceIds(['Tomato'])).resolves.toEqual(['svc-1']);
    expect(db.query).toHaveBeenCalledTimes(1);
  });

  it('counts a service once when both paths answer for it', async () => {
    const db = fakeDb();
    db.query
      .mockResolvedValueOnce(cursor([{ label: 'Tomato', serviceId: 'svc-1' }]))
      .mockResolvedValueOnce(cursor(['svc-1']));

    await expect(createScopeCatalog({ getDb: () => db }).resolveServiceIds(['Tomato', 'Solanum'])).resolves.toEqual([
      'svc-1'
    ]);
  });

  it('rejects (never throws synchronously) when the db handle is missing', async () => {
    const store = createScopeCatalog({ getDb: () => null });

    const promise = store.resolveServiceIds(['Tomato']);
    expect(promise).toBeInstanceOf(Promise);
    await expect(promise).rejects.toThrow();
  });
});
