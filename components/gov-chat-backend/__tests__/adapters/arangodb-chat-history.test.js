// Unit test of the arangodb chat-history adapter with a fake db: it pins the
// collections it addresses, the edge layout and the conversation-store surface
// it composes.
const { createChatHistory } = require('../../src/adapters/arangodb/chat-history');

function fakeDb() {
  const collection = {
    save: jest.fn(),
    document: jest.fn()
  };
  const db = { collection: jest.fn().mockReturnValue(collection) };
  return { db, collection };
}

describe('adapters/arangodb chat-history', () => {
  it('reads a conversation document from the conversations collection', async () => {
    const { db, collection } = fakeDb();
    collection.document.mockResolvedValue({ _key: 'c1', title: 'Taxes' });

    await expect(createChatHistory({ getDb: () => db }).findConversation('c1')).resolves.toEqual({
      _key: 'c1',
      title: 'Taxes'
    });
    expect(db.collection).toHaveBeenCalledWith('conversations');
    expect(collection.document).toHaveBeenCalledWith('c1');
  });

  it('reads a message document from the messages collection', async () => {
    const { db, collection } = fakeDb();
    collection.document.mockResolvedValue({ _key: 'm1', conversationId: 'c1' });

    await expect(createChatHistory({ getDb: () => db }).findMessage('m1')).resolves.toEqual({
      _key: 'm1',
      conversationId: 'c1'
    });
    expect(db.collection).toHaveBeenCalledWith('messages');
    expect(collection.document).toHaveBeenCalledWith('m1');
  });

  it('propagates a missing-document rejection untouched', async () => {
    const { db, collection } = fakeDb();
    const error = Object.assign(new Error('document not found'), { name: 'ArangoError', errorNum: 1202 });
    collection.document.mockRejectedValue(error);

    await expect(createChatHistory({ getDb: () => db }).findMessage('missing')).rejects.toBe(error);
  });

  it('stores the query-message edge with the default response type', async () => {
    const { db, collection } = fakeDb();
    collection.save.mockResolvedValue({ _key: 'e1', _from: 'queries/q1', _to: 'messages/m1' });

    const edge = await createChatHistory({ getDb: () => db }).appendQueryToConversation({
      queryId: 'q1',
      messageId: 'm1'
    });

    expect(db.collection).toHaveBeenCalledWith('queryMessages');
    const stored = collection.save.mock.calls[0][0];
    expect(stored).toMatchObject({
      _from: 'queries/q1',
      _to: 'messages/m1',
      responseType: 'primary'
    });
    // The stored timestamp is second-precision UTC, as the collection expects.
    expect(stored.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(stored).not.toHaveProperty('confidenceScore');
    expect(stored).not.toHaveProperty('userId');
    expect(edge).toEqual({ _key: 'e1', _from: 'queries/q1', _to: 'messages/m1' });
  });

  it('keeps a confidence of 0 and a caller id, and normalizes prefixed ids', async () => {
    const { db, collection } = fakeDb();
    collection.save.mockResolvedValue({ _key: 'e1' });

    await createChatHistory({ getDb: () => db }).appendQueryToConversation({
      queryId: 'queries/q1',
      messageId: 'messages/m1',
      responseType: 'followup',
      confidenceScore: 0,
      userId: 'u1'
    });

    expect(collection.save.mock.calls[0][0]).toMatchObject({
      _from: 'queries/q1',
      _to: 'messages/m1',
      responseType: 'followup',
      confidenceScore: 0,
      userId: 'u1'
    });
  });

  it('exposes the conversation-store surface it composes', () => {
    const { db } = fakeDb();
    const connector = createChatHistory({ getDb: () => db });
    for (const method of ['findConversationDetail', 'findMessagesForQuery', 'ensureMessageQueryLink', 'findQuery']) {
      expect(typeof connector[method]).toBe('function');
    }
  });
});
