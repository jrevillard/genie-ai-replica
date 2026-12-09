// Unit test of the arangodb conversation-store adapter with a fake db: the
// service suite mocks `aql` as a plain tag, so a mistyped collection name in
// the moved AQL would stay green there. Here the tagged template is readable.
const { createConversationStore } = require('../../src/adapters/arangodb/conversation-store');

function cursorOf(values) {
  return { all: jest.fn().mockResolvedValue(values) };
}

function fakeDb() {
  const query = jest.fn((template) => Promise.resolve(cursorOf([template])));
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

  it('merges the four related queries into the document', async () => {
    const db = fakeDb();
    conversations.document.mockResolvedValue({ _key: 'abc' });

    const detail = await storeOn(db).findConversationDetail('abc');

    expect(db.query).toHaveBeenCalledTimes(4);
    expect(Array.isArray(detail.messages)).toBe(true);
    expect(Array.isArray(detail.categories)).toBe(true);
    expect(Array.isArray(detail.owners)).toBe(true);
    expect(Array.isArray(detail.files)).toBe(true);
  });

  it('queries the right collections in the right role', async () => {
    const db = fakeDb();
    conversations.document.mockResolvedValue({ _key: 'abc' });

    await storeOn(db).findConversationDetail('abc');

    // The real aql tag yields { query, bindVars }: `query` is the AQL text.
    const texts = db.query.mock.calls.map(([template]) => template.query);
    const joined = texts.join('\n');
    expect(joined).toContain('FOR msg IN messages');
    expect(joined).toContain('FOR edge IN queryMessages');
    expect(joined).toContain('FOR edge IN conversationCategories');
    expect(joined).toContain('FOR edge IN userConversations');
    expect(joined).toContain('FOR doc IN conversationFiles');
    // The messages query is the one that joins the query link.
    expect(texts.find((t) => t.includes('FOR msg IN messages'))).toContain('FOR q IN queries');
  });
});
