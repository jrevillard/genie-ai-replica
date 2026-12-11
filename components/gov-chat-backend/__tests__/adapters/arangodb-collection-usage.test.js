// Unit test of the arangodb collection-usage adapter with a fake db: it pins
// the driver-shape decode (count at the TOP level, byte sizes under
// figures.figures) and the reject-naming-the-collection contract that the
// admin dashboard service suite used to see through its own mock.
const { createCollectionUsage } = require('../../src/adapters/arangodb/collection-usage');

function fakeCollection(name, figures) {
  return { name, figures: jest.fn().mockResolvedValue(figures) };
}

function fakeDb(collections) {
  return { collections: jest.fn().mockResolvedValue(collections) };
}

describe('adapters/arangodb collection-usage', () => {
  it('returns one row per collection with its count and byte size', async () => {
    const db = fakeDb([
      fakeCollection('users', { count: 100, figures: { documentsSize: 5000 } }),
      fakeCollection('messages', { count: 7, figures: { documentsSize: 2048 } })
    ]);
    const usage = createCollectionUsage({ getDb: () => db });

    await expect(usage.summarizeCollectionUsage()).resolves.toEqual([
      { name: 'users', count: 100, size: 5000 },
      { name: 'messages', count: 7, size: 2048 }
    ]);
    expect(db.collections).toHaveBeenCalledTimes(1);
  });

  it('defaults a missing count and size to 0', async () => {
    const db = fakeDb([fakeCollection('empty', { figures: {} })]);
    const usage = createCollectionUsage({ getDb: () => db });

    await expect(usage.summarizeCollectionUsage()).resolves.toEqual([{ name: 'empty', count: 0, size: 0 }]);
  });

  it('rejects naming the collection when a figure is garbage', async () => {
    const db = fakeDb([fakeCollection('weird', { count: 1, figures: { documentsSize: NaN } })]);
    const usage = createCollectionUsage({ getDb: () => db });

    await expect(usage.summarizeCollectionUsage()).rejects.toThrow('Collection "weird" reported an invalid byte size');
  });

  it('rejects naming the collection when the count is garbage', async () => {
    const db = fakeDb([fakeCollection('weird', { count: NaN, figures: { documentsSize: 1 } })]);
    const usage = createCollectionUsage({ getDb: () => db });

    await expect(usage.summarizeCollectionUsage()).rejects.toThrow(
      'Collection "weird" reported an invalid document count'
    );
  });

  it('propagates a rejection from the figures read', async () => {
    const broken = { name: 'broken', figures: jest.fn().mockRejectedValue(new Error('lock timeout')) };
    const usage = createCollectionUsage({ getDb: () => fakeDb([broken]) });

    await expect(usage.summarizeCollectionUsage()).rejects.toThrow('lock timeout');
  });

  it('resolves the db handle at call time, not at construction', async () => {
    let db = null;
    const usage = createCollectionUsage({ getDb: () => db });
    db = fakeDb([fakeCollection('late', { count: 1, figures: { documentsSize: 1 } })]);

    await expect(usage.summarizeCollectionUsage()).resolves.toEqual([{ name: 'late', count: 1, size: 1 }]);
  });
});
