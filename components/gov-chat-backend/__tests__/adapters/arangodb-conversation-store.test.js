// Unit test of the arangodb conversation-store adapter with a fake db: the
// service suite mocks `aql` as a plain tag, so a mistyped collection name or a
// swapped result field in the moved AQL would stay green there. Here each
// query answers a marker derived from its own AQL text, so both mutations bite.
const { createConversationStore } = require('../../src/adapters/arangodb/conversation-store');

// The first known collection a query reads, used as that query's answer.
const COLLECTIONS = ['messages', 'conversationCategories', 'userConversations', 'conversationFiles'];

function markerOf(queryText) {
  return (
    COLLECTIONS.find((name) => queryText.includes(`IN ${name} `) || queryText.includes(`IN ${name}\n`)) || 'unknown'
  );
}

function fakeDb() {
  const query = jest.fn((template) =>
    Promise.resolve({ all: jest.fn().mockResolvedValue([markerOf(template.query)]) })
  );
  return { query };
}

const conversations = { document: jest.fn() };

function storeOn(db) {
  return createConversationStore({ getDb: () => db, getCollections: () => ({ conversations }) });
}

describe('adapters/arangodb conversation-store', () => {
  beforeEach(() => {
    conversations.document.mockReset();
  });

  it('normalizes the id to its key before reading the conversation document', async () => {
    const db = fakeDb();
    conversations.document.mockResolvedValue({ _key: 'abc', title: 't' });

    const detail = await storeOn(db).findConversationDetail('conversations/abc');

    expect(conversations.document).toHaveBeenCalledWith('abc');
    expect(detail).toMatchObject({ _key: 'abc', title: 't' });
  });

  it('puts each query result in its own field', async () => {
    const db = fakeDb();
    conversations.document.mockResolvedValue({ _key: 'abc' });

    const detail = await storeOn(db).findConversationDetail('abc');

    expect(db.query).toHaveBeenCalledTimes(4);
    expect(detail.messages).toEqual(['messages']);
    expect(detail.categories).toEqual(['conversationCategories']);
    expect(detail.owners).toEqual(['userConversations']);
    expect(detail.files).toEqual(['conversationFiles']);
  });

  it('reads every collection the detail composes', async () => {
    const db = fakeDb();
    conversations.document.mockResolvedValue({ _key: 'abc' });

    await storeOn(db).findConversationDetail('abc');

    const joined = db.query.mock.calls.map(([template]) => template.query).join('\n');
    for (const collection of [
      'messages',
      'queryMessages',
      'queries',
      'conversationCategories',
      'serviceCategories',
      'userConversations',
      'users',
      'conversationFiles'
    ]) {
      expect(joined).toMatch(new RegExp(`IN ${collection}\\b`));
    }
  });
});
