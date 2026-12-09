// The ArangoDB connector of the conversation-store port. It owns the AQL, the
// collection names and the document-id format; the chat-history service keeps
// its logging and error policy.
const { aql } = require('arangojs');
const { documentKey } = require('./document-key');

// How a message links to the query that produced it. One copy: the predicate
// is the part that must not drift between the readers below.
const QUERY_LINK_TRAVERSAL = aql`
  FOR edge IN queryMessages
    FILTER edge._to == CONCAT('messages/', msg._key)
    FOR q IN queries
      FILTER q._id == edge._from
`;

/**
 * @param {{getDb: () => Object}} deps - resolves the live Arango handle on
 *   each call (the service may reconnect)
 */
function createConversationStore({ getDb }) {
  const conversations = () => getDb().collection('conversations');
  const all = (query) =>
    getDb()
      .query(query)
      .then((cursor) => cursor.all());

  return {
    async findConversationDetail(conversationId) {
      const convKey = documentKey(conversationId);
      const conversationIdFull = `conversations/${convKey}`;

      // The document read first: when the conversation does not exist (a
      // stale link, a typo id) the four queries below would run for nothing.
      const conversation = await conversations().document(convKey);

      const [messages, categories, owners, files] = await Promise.all([
        all(aql`
          FOR msg IN messages
            FILTER msg.conversationId == ${convKey}
            SORT msg.sequence ASC
            LET queryLink = (
              ${QUERY_LINK_TRAVERSAL}
              RETURN q._key
            )[0]
            RETURN MERGE(msg, { queryId: queryLink })
        `),
        all(aql`
          FOR edge IN conversationCategories
            FILTER edge._from == ${conversationIdFull}
            FOR cat IN serviceCategories
              FILTER cat._id == edge._to
              RETURN {
                _id: cat._id,
                _key: cat._key,
                nameEN: cat.nameEN,
                nameFR: cat.nameFR,
                nameSW: cat.nameSW,
                relevanceScore: edge.relevanceScore
              }
        `),
        all(aql`
          FOR edge IN userConversations
            FILTER edge._to == ${conversationIdFull}
            FOR user IN users
              FILTER user._id == edge._from
              RETURN {
                _id: user._id,
                _key: user._key,
                role: edge.role,
                lastViewedAt: edge.lastViewedAt
              }
        `),
        all(aql`
          FOR doc IN conversationFiles
            FILTER doc.conversationId == ${convKey}
            SORT doc.createdAt DESC
            LET fileDoc = DOCUMENT(doc.fileId) || {}
            RETURN {
              id: PARSE_IDENTIFIER(doc.fileId).key,
              labels: doc.labels,
              categoryLabel: doc.categoryLabel,
              score: doc.confidenceScore,
              createdAt: doc.createdAt,
              documentName: doc.documentName || fileDoc.file_name || fileDoc.name || "Unknown Document",
              fileName: doc.fileName || fileDoc.file_name || fileDoc.name || "Unknown File",
              url: doc.url || fileDoc.source_url || fileDoc.url || null
            }
        `)
      ]);

      return { ...conversation, messages, categories, owners, files };
    },

    async findConversationMessages(conversationId, { limit = 50, offset = 0, newestFirst = false } = {}) {
      // Messages are stored under the bare key; accept a full document id the
      // way the detail read does.
      const convKey = documentKey(conversationId);
      // SORT direction must be a literal: ArangoDB does not accept bind vars
      // there, hence the two branches. Everything else is shared.
      const sort = newestFirst ? aql`SORT msg.sequence DESC` : aql`SORT msg.sequence ASC`;
      // Page and count are independent: one latency unit, not two.
      const [page, countCursor] = await Promise.all([
        all(aql`
          FOR msg IN messages
            FILTER msg.conversationId == ${convKey}
            ${sort}
            LIMIT ${offset}, ${limit}
            LET queryInfo = (
              ${QUERY_LINK_TRAVERSAL}
              RETURN {
                _id: q._id,
                _key: q._key,
                text: q.text,
                responseType: edge.responseType,
                confidenceScore: edge.confidenceScore
              }
            )[0]
            RETURN MERGE(msg, { queryInfo: queryInfo })
        `),
        getDb().query(aql`
          FOR msg IN messages
            FILTER msg.conversationId == ${convKey}
            COLLECT WITH COUNT INTO total
            RETURN total
        `)
      ]);
      const totalCount = (await countCursor.next()) || 0;

      return { messages: page, totalCount };
    },

    async findQueryOwner(queryId) {
      const queryKey = documentKey(queryId);
      const ownerIds = await all(aql`FOR q IN queries FILTER q._key == ${queryKey} RETURN q.userId`);
      // `found` is separate from the owner: a document without userId exists
      // but has no owner to compare against.
      return { found: ownerIds.length > 0, ownerId: ownerIds[0] };
    },

    async findMessagesForQuery(queryId) {
      const queryKey = documentKey(queryId);
      return all(aql`
        FOR edge IN queryMessages
          FILTER edge._from == ${'queries/' + queryKey}

          FOR msg IN messages
            FILTER msg._id == edge._to

            LET conversation = (
              FOR conv IN conversations
                FILTER conv._key == msg.conversationId
                RETURN conv
            )[0]

            RETURN {
              message: msg,
              conversation: conversation,
              relationship: {
                responseType: edge.responseType,
                confidenceScore: edge.confidenceScore,
                createdAt: edge.createdAt
              }
            }
      `);
    },

    async findUserConversations(userKey, { limit, offset, includeArchived, filterStarred, searchTerm }) {
      const userIdWithPrefix = `users/${userKey}`;

      // The search filter cannot be a ternary inside aql (a falsy '' becomes a
      // bind var that breaks AQL syntax), hence the branch.
      const query = searchTerm
        ? aql`
          FOR edge IN userConversations
            FILTER edge._from == ${userIdWithPrefix}
            LET conversation = DOCUMENT(edge._to)
            FILTER ${includeArchived} ? true : conversation.isArchived == false
            FILTER ${filterStarred} ? conversation.isStarred == true : true
            FILTER (
              LIKE(LOWER(conversation.title), CONCAT("%", LOWER(${searchTerm}), "%")) OR
              LIKE(LOWER(conversation.lastMessage), CONCAT("%", LOWER(${searchTerm}), "%")) OR
              LIKE(LOWER(conversation.category), CONCAT("%", LOWER(${searchTerm}), "%"))
            )
            SORT conversation.updated DESC
            LIMIT ${offset}, ${limit}
            LET messagePreview = (
              FOR msg IN messages
                FILTER msg.conversationId == PARSE_IDENTIFIER(conversation._id).key
                SORT msg.sequence DESC
                LIMIT 1
                RETURN msg
            )[0]
            RETURN {
              _id: conversation._id,
              _key: conversation._key,
              title: conversation.title,
              lastMessage: conversation.lastMessage,
              created: conversation.created,
              updated: conversation.updated,
              messageCount: conversation.messageCount,
              isStarred: conversation.isStarred,
              isArchived: conversation.isArchived,
              category: conversation.category,
              tags: conversation.tags,
              userRole: edge.role,
              lastViewedAt: edge.lastViewedAt,
              lastMessagePreview: messagePreview
            }
        `
        : aql`
          FOR edge IN userConversations
            FILTER edge._from == ${userIdWithPrefix}
            LET conversation = DOCUMENT(edge._to)
            FILTER ${includeArchived} ? true : conversation.isArchived == false
            FILTER ${filterStarred} ? conversation.isStarred == true : true
            SORT conversation.updated DESC
            LIMIT ${offset}, ${limit}
            LET messagePreview = (
              FOR msg IN messages
                FILTER msg.conversationId == PARSE_IDENTIFIER(conversation._id).key
                SORT msg.sequence DESC
                LIMIT 1
                RETURN msg
            )[0]
            RETURN {
              _id: conversation._id,
              _key: conversation._key,
              title: conversation.title,
              lastMessage: conversation.lastMessage,
              created: conversation.created,
              updated: conversation.updated,
              messageCount: conversation.messageCount,
              isStarred: conversation.isStarred,
              isArchived: conversation.isArchived,
              category: conversation.category,
              tags: conversation.tags,
              userRole: edge.role,
              lastViewedAt: edge.lastViewedAt,
              lastMessagePreview: messagePreview
            }
        `;
      const cursor = await getDb().query(query);
      const conversations = await cursor.all();

      const countQuery = searchTerm
        ? aql`
          RETURN LENGTH(
            FOR edge IN userConversations
              FILTER edge._from == ${userIdWithPrefix}
              LET conversation = DOCUMENT(edge._to)
              FILTER ${includeArchived} ? true : conversation.isArchived == false
              FILTER ${filterStarred} ? conversation.isStarred == true : true
              FILTER (
                LIKE(LOWER(conversation.title), CONCAT("%", LOWER(${searchTerm}), "%")) OR
                LIKE(LOWER(conversation.lastMessage), CONCAT("%", LOWER(${searchTerm}), "%")) OR
                LIKE(LOWER(conversation.category), CONCAT("%", LOWER(${searchTerm}), "%"))
              )
              RETURN 1
          )
        `
        : aql`
          RETURN LENGTH(
            FOR edge IN userConversations
              FILTER edge._from == ${userIdWithPrefix}
              LET conversation = DOCUMENT(edge._to)
              FILTER ${includeArchived} ? true : conversation.isArchived == false
              FILTER ${filterStarred} ? conversation.isStarred == true : true
              RETURN 1
          )
        `;
      const countCursor = await getDb().query(countQuery);
      const totalCount = (await countCursor.next()) || 0;

      return { conversations, totalCount };
    }
  };
}

module.exports = { createConversationStore };
