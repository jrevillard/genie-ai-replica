// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// The mock's COLLECTION EXISTENCE MODEL, pinned (#2616): a collection exists
// from the moment it is CREATED — empty or not — and the two probes of it
// (`exists()` and `listCollections()`) answer the same question. Asking for
// a handle is a LOOKUP, not a create: `db.collection('x')` alone does not
// bring the collection into existence.
//
// The mock used to answer `exists()` on document PRESENCE: an empty
// collection read as MISSING while the inventory listed it — two probes of
// one collection, disagreeing, and every service that asks "does this
// collection exist?" got the wrong answer for an empty one.

const { createMockDb } = require('./arango-mock');

describe("the arango mock — the collection existence model (the server's)", () => {
  let db;
  beforeEach(() => {
    db = createMockDb();
  });

  const listed = async () => (await db.listCollections()).map((c) => c.name);

  test('a handle is a LOOKUP — it does not create the collection', async () => {
    await db.collection('okf_nothing').exists();
    expect(await db.collection('okf_nothing').exists()).toBe(false);
    expect(await listed()).not.toContain('okf_nothing');
  });

  test('a CREATED collection exists — empty or not', async () => {
    await db.createCollection('okf_empty');
    expect(await db.collection('okf_empty').exists()).toBe(true);
    // And the two probes of it agree.
    expect(await listed()).toContain('okf_empty');
  });

  test('a WRITE creates the collection it lands in', async () => {
    await db.collection('okf_written').save({ _key: 'k1' });
    expect(await db.collection('okf_written').exists()).toBe(true);
    expect(await listed()).toContain('okf_written');
  });

  test('a rename moves an EXISTING collection — the source must exist, the target must not', async () => {
    await db.createCollection('okf_from');
    const handle = db.collection('okf_from');
    await expect(handle.rename('okf_to')).resolves.toBeUndefined();
    expect(await db.collection('okf_to').exists()).toBe(true);
    expect(await db.collection('okf_from').exists()).toBe(false);
    // The handle FOLLOWS the rename (the driver's own rule): a write
    // through it lands in the renamed collection.
    await handle.save({ _key: 'k1' });
    expect(db._stores.okf_to.k1).toBeDefined();
    expect(db._stores.okf_from).toBeUndefined();
    // The target must NOT exist: the server refuses a duplicate name.
    await db.createCollection('okf_other');
    await expect(db.collection('okf_other').rename('okf_to')).rejects.toThrow('duplicate name');
  });
});

describe('the arango mock — the VALUE-bind refusal (#2899)', () => {
  let db;
  beforeEach(() => {
    db = createMockDb();
  });

  test('a query declaring @name with no binds entry is REFUSED, the way the engine refuses it', async () => {
    await expect(db.query('FOR m IN c FILTER m.k == @new RETURN m', {})).rejects.toThrow(
      "no value specified for declared bind parameter 'new'"
    );
    // covered binds pass (the refusal is not a blanket reject of @)
    await expect(db.query('FOR m IN c FILTER m.k == @new RETURN m', { new: 'x' })).resolves.toMatchObject({
      all: expect.any(Function)
    });
  });

  test('a @word inside a STRING LITERAL is not a placeholder (the strip rule)', async () => {
    // an email-shaped literal must not read as a bind declaration
    await expect(db.query("FOR u IN c FILTER u.email == 'a@b.co' RETURN u", {})).resolves.toMatchObject({
      all: expect.any(Function)
    });
    // the collection-bind rule keeps its sigil in the key, still enforced
    await expect(db.query('FOR x IN @@col RETURN x', { col: 'wrong' })).rejects.toThrow(
      "no value specified for declared bind parameter '@col'"
    );
  });

  test('double-quoted literals strip too (the f=1 reviewer branch)', async () => {
    await expect(db.query('FILTER x == "a@b.c" && y == @keep RETURN y', {})).rejects.toThrow(
      "no value specified for declared bind parameter 'keep'"
    );
    await expect(db.query('FILTER x == "a@b.c" && y == @keep RETURN y', { keep: 'k' })).resolves.toMatchObject({
      all: expect.any(Function)
    });
  });

  test('a @word inside an AQL // COMMENT is not a placeholder', async () => {
    await expect(db.query('FILTER y == @keep // a note about a@b.c', { keep: 'k' })).resolves.toMatchObject({
      all: expect.any(Function)
    });
    // the comment must not COVER for an unbound value either (strip, not skip)
    await expect(db.query('FILTER y == @missing // a note about a@b.c', { keep: 'k' })).rejects.toThrow(
      "no value specified for declared bind parameter 'missing'"
    );
  });
});
