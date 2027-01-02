'use strict';

/**
 * The reset's chat purge (#1473) composes ONE data-modification query over
 * ten collections (plus the ownership-set read step). The unit suite pins
 * the query TEXT; it cannot prove the ENGINE accepts ten data-modifying
 * LET subqueries in a single statement (error 1579's per-collection rules)
 * or that the owner-only legs behave against real stored edges. This file
 * runs purgeUserChatGraph itself against a real ArangoDB.
 *
 * It is SKIPPED unless ARANGO_TEST_URL points at a database:
 *
 *   ARANGO_TEST_URL=http://127.0.0.1:8529 npx jest __tests__/integration
 *
 * An authenticated database takes ARANGO_TEST_USER and ARANGO_TEST_PASSWORD.
 * The suite creates its OWN throwaway database and drops it afterwards —
 * it never touches the one the application uses (see the shared helper's
 * module comment).
 *
 * The scenario pins the contracts the FIX-REVIEW of the merged query
 * called out: the ENGINE accepts the statement (an AQL parse/plan rejection
 * would otherwise surface only as chatDeletionFailed=true in production),
 * and ownership is edge.role == 'owner' — a shared (viewer) edge and a
 * role-less legacy edge both survive the purge with their documents.
 * The OTHER user's edges targeting a purged OWNED id are swept (#3391):
 * they point at a removed row.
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
const DB_NAME = 'genie_purge_chat_test';

const AUTH = authHeader(TEST_USER, TEST_PASSWORD);

const describeWithDatabase = TEST_URL ? describe : describe.skip;

// u1 is the purge target. Every conversation u1 does not OWN survives:
// cShared (u1 holds only a viewer edge), cForeign (u2's only), and
// cLegacy (u1's edge carries NO role — the file's own rule: no role means
// no elevated rights, the purge must never widen to it).
const CONVERSATIONS = [
  { _key: 'c1', title: 'Owned one' },
  { _key: 'c2', title: 'Owned two' },
  { _key: 'cShared', title: 'Shared with u1' },
  { _key: 'cForeign', title: 'Foreign' },
  { _key: 'cLegacy', title: 'Role-less edge' }
];
const MESSAGES = [
  { _key: 'm1', conversationId: 'c1' },
  { _key: 'm2', conversationId: 'c2' },
  { _key: 'mShared', conversationId: 'cShared' },
  { _key: 'mLegacy', conversationId: 'cLegacy' }
];
const QUERIES = [
  { _key: 'q1', userId: 'https://kc.example#iss-1', text: 'owned query' },
  { _key: 'qForeign', userId: 'https://kc.example#iss-2', text: 'foreign query' }
];
const USER_CONVERSATIONS = [
  { _from: 'users/u1', _to: 'conversations/c1', role: 'owner' },
  { _from: 'users/u1', _to: 'conversations/c2', role: 'owner' },
  { _from: 'users/u1', _to: 'conversations/cShared', role: 'viewer' },
  { _from: 'users/u1', _to: 'conversations/cLegacy' },
  { _from: 'users/u2', _to: 'conversations/cShared', role: 'owner' },
  { _from: 'users/u2', _to: 'conversations/cForeign', role: 'owner' },
  { _from: 'users/u2', _to: 'conversations/c1', role: 'viewer' }
];
const QUERY_MESSAGES = [
  { _from: 'queries/q1', _to: 'messages/m1' },
  { _from: 'queries/qForeign', _to: 'messages/mShared' }
];
const CONVERSATION_CATEGORIES = [
  { _from: 'conversations/c1', _to: 'serviceCategories/cat1' },
  { _from: 'conversations/cShared', _to: 'serviceCategories/cat1' }
];
const CONVERSATION_FILES = [
  { _key: 'cf1', conversationId: 'c1', fileName: 'one.pdf' },
  { _key: 'cfShared', conversationId: 'cShared', fileName: 'shared.pdf' }
];
const FOLDERS = [
  { _key: 'f1', name: 'Owned folder' },
  { _key: 'fShared', name: 'Shared folder' }
];
const USER_FOLDERS = [
  { _from: 'users/u1', _to: 'folders/f1', role: 'owner' },
  { _from: 'users/u1', _to: 'folders/fShared', role: 'viewer' },
  { _from: 'users/u2', _to: 'folders/fShared', role: 'owner' },
  { _from: 'users/u2', _to: 'folders/f1', role: 'viewer' }
];
const FOLDER_CONVERSATIONS = [
  { _from: 'folders/f1', _to: 'conversations/c1' },
  { _from: 'folders/f1', _to: 'conversations/cShared' },
  { _from: 'folders/fShared', _to: 'conversations/c1' }
];

async function seed(db) {
  for (const [name, type] of [
    ['conversations', 2],
    ['messages', 2],
    ['queries', 2],
    ['conversationFiles', 2],
    ['folders', 2],
    ['queryMessages', 3],
    ['userConversations', 3],
    ['conversationCategories', 3],
    ['folderConversations', 3],
    ['userFolders', 3]
  ]) {
    await db.collection(name).create({ type });
  }
  await db.collection('conversations').saveAll(CONVERSATIONS);
  await db.collection('messages').saveAll(MESSAGES);
  await db.collection('queries').saveAll(QUERIES);
  await db.collection('conversationFiles').saveAll(CONVERSATION_FILES);
  await db.collection('folders').saveAll(FOLDERS);
  await db.collection('queryMessages').saveAll(QUERY_MESSAGES);
  await db.collection('userConversations').saveAll(USER_CONVERSATIONS);
  await db.collection('conversationCategories').saveAll(CONVERSATION_CATEGORIES);
  await db.collection('folderConversations').saveAll(FOLDER_CONVERSATIONS);
  await db.collection('userFolders').saveAll(USER_FOLDERS);
}

// The keys still present in a collection after the purge.
async function remainingKeys(db, collection) {
  const cursor = await db.query(`FOR doc IN ${collection} RETURN doc._key`);
  return (await cursor.all()).sort();
}

describeWithDatabase('purgeUserChatGraph (against a real ArangoDB)', () => {
  let db;
  let store;

  beforeAll(async () => {
    await waitForServer(TEST_URL, AUTH, WAIT_BUDGET_MS);
    // Loaded HERE and not at the top of the file: a SKIPPED suite must not
    // open a connection, and the driver keeps one open until it is closed.
    const { Database } = require('arangojs');
    const { createConversationStore } = require('../../src/adapters/arangodb/conversation-store');
    await recreateDatabase(TEST_URL, DB_NAME, AUTH);
    db = new Database(databaseConfig(TEST_URL, DB_NAME, TEST_USER, TEST_PASSWORD));
    await seed(db);
    store = createConversationStore({ getDb: () => db });
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    try {
      await dropDatabase(TEST_URL, DB_NAME, AUTH);
    } finally {
      if (db) {
        db.close();
      }
    }
  }, HOOK_TIMEOUT_MS);

  it('removes exactly the caller-owned rows and the engine accepts the merged statement', async () => {
    const purged = await store.purgeUserChatGraph({ userKey: 'u1', issSub: 'https://kc.example#iss-1' });

    // The engine executed the merged ten-removal query and returned the
    // per-kind counts: c1+c2 owned, m1+m2 their messages, q1 the caller's
    // query, f1 the owned folder, and the eleven edge/reference removals
    // (1 queryMessage + 1 category + 1 file + 3 folderConversations +
    // 2 owned userConversations + 1 owned userFolders edge + the two
    // swept other-user edges targeting the purged c1 and f1).
    expect(purged).toEqual({ conversations: 2, messages: 2, folders: 1, queries: 1, edges: 11 });

    // Gone: everything u1 OWNS.
    await expect(remainingKeys(db, 'conversations')).resolves.toEqual(['cForeign', 'cLegacy', 'cShared']);
    await expect(remainingKeys(db, 'messages')).resolves.toEqual(['mLegacy', 'mShared']);
    await expect(remainingKeys(db, 'queries')).resolves.toEqual(['qForeign']);
    await expect(remainingKeys(db, 'folders')).resolves.toEqual(['fShared']);

    // Survivors: the shared rows, the role-less legacy pair, the foreign
    // query and its queryMessages edge (its _to is not an owned message
    // and its _from is not an owned query).
    const ucEdges = await (
      await db.query('FOR e IN userConversations SORT e._from, e._to RETURN { from: e._from, to: e._to, role: e.role }')
    ).all();
    expect(ucEdges).toEqual([
      // ArangoDB materializes a missing attribute as null in a RETURN
      // object literal: the role-less legacy edge reads role: null.
      { from: 'users/u1', to: 'conversations/cLegacy', role: null },
      { from: 'users/u1', to: 'conversations/cShared', role: 'viewer' },
      // The OTHER user's viewer edge to the now-deleted c1 is SWEPT: the
      // purge removes every edge TARGETING a purged owned id (#3391) — an
      // edge to a removed conversation is garbage. Edges to rows the
      // caller does not own (cShared, cForeign) survive untouched.
      { from: 'users/u2', to: 'conversations/cForeign', role: 'owner' },
      { from: 'users/u2', to: 'conversations/cShared', role: 'owner' }
    ]);
    // The surviving queryMessage edge is the FOREIGN query's (its _from is
    // not an owned query and its _to is not an owned message) — pinned by
    // identity, not count: an inverted filter keeping the count at 1 with
    // the wrong row would have to go red here.
    await expect(remainingKeys(db, 'queryMessages')).resolves.toHaveLength(1);
    const qmEdges = await (await db.query('FOR e IN queryMessages RETURN { from: e._from, to: e._to }')).all();
    expect(qmEdges).toEqual([{ from: 'queries/qForeign', to: 'messages/mShared' }]);
    await expect(remainingKeys(db, 'conversationFiles')).resolves.toEqual(['cfShared']);
    // The shared conversation's category edge survives (cShared is not
    // owned by the caller) — by identity, not count.
    const catEdges = await (
      await db.query('FOR e IN conversationCategories RETURN { from: e._from, to: e._to }')
    ).all();
    expect(catEdges).toEqual([{ from: 'conversations/cShared', to: 'serviceCategories/cat1' }]);
    // The userFolders sweep mirrors userConversations: u2's viewer edge to
    // the purged owned folder f1 is gone; the edges to fShared (not owned
    // by the caller) survive — pinned by identity, not count.
    const ufEdges = await (
      await db.query('FOR e IN userFolders SORT e._from, e._to RETURN { from: e._from, to: e._to, role: e.role }')
    ).all();
    expect(ufEdges).toEqual([
      { from: 'users/u1', to: 'folders/fShared', role: 'viewer' },
      { from: 'users/u2', to: 'folders/fShared', role: 'owner' }
    ]);
    await expect(remainingKeys(db, 'folderConversations')).resolves.toHaveLength(0);
  });

  it('is a no-op for a caller who owns nothing', async () => {
    const purged = await store.purgeUserChatGraph({ userKey: 'ghost', issSub: 'https://kc.example#nobody' });

    expect(purged).toEqual({ conversations: 0, messages: 0, folders: 0, queries: 0, edges: 0 });
  });
});
