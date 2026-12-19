'use strict';

/**
 * The conversation folder readers compose their AQL from fragments: the
 * visibility fragment carries its own FILTER keyword, and every reader
 * interpolates it. The unit suite pins each clause on the QUERY TEXT; it
 * cannot prove the ENGINE accepts the statement. A clause keyword emitted
 * twice ("FILTER FILTER …") is a syntax error only the server reports, and
 * the server reports it on every call of the reader that carries it. This
 * file runs the three folder readers themselves against a real ArangoDB.
 *
 * It is SKIPPED unless ARANGO_TEST_URL points at a database:
 *
 *   ARANGO_TEST_URL=http://127.0.0.1:8529 npx jest __tests__/integration
 *
 * An authenticated database takes ARANGO_TEST_USER and ARANGO_TEST_PASSWORD
 * (the deployment's own credentials):
 *
 *   ARANGO_TEST_URL=https://arango:8529 ARANGO_TEST_USER=root \
 *   ARANGO_TEST_PASSWORD=… npx jest __tests__/integration
 *
 * The suite has no database of its own: the CI job points ARANGO_TEST_URL
 * at the job's own ArangoDB service container, and this test creates its
 * OWN throwaway database and drops it afterwards — it never touches the
 * one the application uses.
 */

const {
  WAIT_BUDGET_MS,
  HOOK_TIMEOUT_MS,
  authHeader,
  waitForServer,
  recreateDatabase,
  dropDatabase,
  databaseConfig
} = require('./helpers/arango');

const TEST_URL = process.env.ARANGO_TEST_URL;
const TEST_USER = process.env.ARANGO_TEST_USER || '';
const TEST_PASSWORD = process.env.ARANGO_TEST_PASSWORD || '';
const DB_NAME = 'genie_conversation_folders_test';

// The HTTP calls (creating a database, creating a collection) carry the
// same credentials the driver does.
const AUTH = authHeader(TEST_USER, TEST_PASSWORD);

const describeWithDatabase = TEST_URL ? describe : describe.skip;

// Two owners, so a listing is proven to stay on the caller's own edges. For
// u1: a root folder with one live child, one archived child and two linked
// conversations; an archived root; and, for what a listing must leave out,
// a userFolders edge to a folder that no longer exists and a
// folderConversations edge to a conversation that no longer exists.
const FOLDERS = [
  { _key: 'taxes', name: 'Taxes', order: 1 },
  { _key: 'filing', name: 'Filing', order: 1, parentFolderId: 'taxes' },
  { _key: 'old-filing', name: 'Old filing', order: 2, parentFolderId: 'taxes', isArchived: true },
  { _key: 'archive', name: 'Archive', order: 2, isArchived: true },
  { _key: 'foreign', name: 'Foreign', order: 1 }
];
const USER_FOLDERS = [
  { _from: 'users/u1', _to: 'folders/taxes', role: 'owner' },
  { _from: 'users/u1', _to: 'folders/filing', role: 'owner' },
  { _from: 'users/u1', _to: 'folders/old-filing', role: 'owner' },
  { _from: 'users/u1', _to: 'folders/archive', role: 'owner' },
  { _from: 'users/u1', _to: 'folders/gone', role: 'owner' },
  { _from: 'users/u2', _to: 'folders/foreign', role: 'owner' }
];
const CONVERSATIONS = [
  { _key: 'c1', title: 'One' },
  { _key: 'c2', title: 'Two' }
];
const FOLDER_CONVERSATIONS = [
  { _from: 'folders/taxes', _to: 'conversations/c1' },
  { _from: 'folders/taxes', _to: 'conversations/c2' },
  { _from: 'folders/filing', _to: 'conversations/c1' },
  { _from: 'folders/filing', _to: 'conversations/c-gone' }
];

async function seed(db) {
  // The schema the migration creates: userFolders and folderConversations
  // are EDGE collections (type 3), folders and conversations are document
  // collections (type 2). Created through the driver handle the tests use
  // (the sibling suites' idiom): the handle carries the credentials and the
  // connection the lifecycle calls above already established.
  for (const [name, type] of [
    ['folders', 2],
    ['conversations', 2],
    ['userFolders', 3],
    ['folderConversations', 3]
  ]) {
    await db.collection(name).create({ type });
  }
  await db.collection('folders').saveAll(FOLDERS);
  await db.collection('conversations').saveAll(CONVERSATIONS);
  await db.collection('userFolders').saveAll(USER_FOLDERS);
  await db.collection('folderConversations').saveAll(FOLDER_CONVERSATIONS);
}

describeWithDatabase('the conversation folder readers (against a real ArangoDB)', () => {
  let db;
  let store;

  beforeAll(async () => {
    // The CI service container is RUNNING long before ArangoDB serves: the
    // suite waits for the server, not for the container.
    await waitForServer(TEST_URL, AUTH, WAIT_BUDGET_MS);
    // Loaded HERE and not at the top of the file: a SKIPPED suite must not
    // open a connection, and the driver keeps one open until it is closed.
    const { Database } = require('arangojs');
    const { createConversationStore } = require('../../src/adapters/arangodb/conversation-store');
    // The database is created over the HTTP API (arangojs 8's Database
    // binds to an existing one) and dropped in afterAll: a database left
    // behind by an interrupted run is dropped first, both halves checked
    // (the shared helper).
    await recreateDatabase(TEST_URL, DB_NAME, AUTH);
    db = new Database(databaseConfig(TEST_URL, DB_NAME, TEST_USER, TEST_PASSWORD));
    await seed(db);
    // The store is the adapter the chat-history service composes, handed
    // THIS database.
    store = createConversationStore({ getDb: () => db });
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    // The database is dropped over the HTTP API (arangojs 8's Database
    // binds to an existing one).
    try {
      await dropDatabase(TEST_URL, DB_NAME, AUTH);
    } finally {
      // The driver's connection is closed: an open one keeps the test
      // process alive after the run — closed even when the drop fails.
      if (db) {
        db.close();
      }
    }
  }, HOOK_TIMEOUT_MS);

  it("lists the caller's unarchived root folders with the counts the client renders", async () => {
    const folders = await store.findUserFolders('u1');

    // The archived root, the children, the other user's folder and the
    // dangling edge are all left out.
    expect(folders.map((folder) => folder._key)).toEqual(['taxes']);
    expect(folders[0]).toMatchObject({
      _id: 'folders/taxes',
      name: 'Taxes',
      isArchived: false,
      parentFolderId: null,
      // Two conversations are linked.
      conversationCount: 2,
      // One child is listed; the archived child does not count.
      childFolderCount: 1,
      userRole: 'owner'
    });
  });

  it('includes the archived folders when asked, in the listing and in the child count', async () => {
    const folders = await store.findUserFolders('u1', { includeArchived: true });

    // Sorted by order: the dangling edge is still left out.
    expect(folders.map((folder) => folder._key)).toEqual(['taxes', 'archive']);
    expect(folders[0].childFolderCount).toBe(2);
    expect(folders[1].childFolderCount).toBe(0);
  });

  it('lists the children of one parent folder', async () => {
    const live = await store.findUserFolders('u1', { parentFolderId: 'taxes' });
    expect(live.map((folder) => folder._key)).toEqual(['filing']);
    // One linked conversation exists; the dangling edge does not count.
    expect(live[0]).toMatchObject({ _id: 'folders/filing', conversationCount: 1 });

    const all = await store.findUserFolders('u1', { parentFolderId: 'taxes', includeArchived: true });
    expect(all.map((folder) => folder._key)).toEqual(['filing', 'old-filing']);
  });

  it("lists only the caller's own edges, for a second user too", async () => {
    const folders = await store.findUserFolders('u2');

    // u1's folders are not u2's, whichever of them is unarchived.
    expect(folders.map((folder) => folder._key)).toEqual(['foreign']);
    expect(folders[0]).toMatchObject({ conversationCount: 0, childFolderCount: 0 });
  });

  it('counts the folders under the same visibility rules as the listing', async () => {
    await expect(store.countUserFolders('u1')).resolves.toBe(1);
    await expect(store.countUserFolders('u1', { includeArchived: true })).resolves.toBe(2);
    await expect(store.countUserFolders('u1', { parentFolderId: 'taxes' })).resolves.toBe(1);
    await expect(store.countUserFolders('u1', { parentFolderId: 'taxes', includeArchived: true })).resolves.toBe(2);
  });

  it('searches the folders by name, with their child count', async () => {
    const hits = await store.searchFolders('u1', 'tax', {});

    // "Taxes" matches; the archived root and the other user's folder do not.
    expect(hits.map((hit) => hit.folder._key)).toEqual(['taxes']);
    expect(hits[0]).toMatchObject({ conversationCount: 2, childFolderCount: 1, role: 'owner' });

    const withArchived = await store.searchFolders('u1', 'tax', { includeArchived: true });
    expect(withArchived.map((hit) => hit.folder._key)).toEqual(['taxes']);
    expect(withArchived[0].childFolderCount).toBe(2);
  });
});
