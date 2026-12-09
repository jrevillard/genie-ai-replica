// The ArangoDB connector of the conversation-store port. It owns the AQL, the
// collection names and the document-id format; the chat-history service keeps
// its logging and error policy.
const { aql } = require('arangojs');
const { documentKey } = require('./document-key');

/**
 * @param {{getDb: () => Object, getCollections: () => Object}} deps
 *   getDb resolves the live Arango handle; getCollections the bound handles
 *   the service initialized (conversations, ...).
 */
function createConversationStore({ getDb, getCollections }) {
  return {
    async findConversationDetail(conversationId) {
      const db = getDb();
      const { conversations } = getCollections();
      const convKey = documentKey(conversationId);
      const conversationIdFull = `conversations/${convKey}`;

      const conversation = await conversations.document(convKey);

      const [messages, categories, owners, files] = await Promise.all([
        db
          .query(
            aql`
          FOR msg IN messages
            FILTER msg.conversationId == ${convKey}
            SORT msg.sequence ASC
            LET queryLink = (
              FOR edge IN queryMessages
                FILTER edge._to == CONCAT('messages/', msg._key)
                FOR q IN queries
                  FILTER q._id == edge._from
                  RETURN q._key
            )[0]
            RETURN MERGE(msg, { queryId: queryLink })
        `
          )
          .then((cursor) => cursor.all()),

        db
          .query(
            aql`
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
        `
          )
          .then((cursor) => cursor.all()),

        db
          .query(
            aql`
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
        `
          )
          .then((cursor) => cursor.all()),

        db
          .query(
            aql`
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
        `
          )
          .then((cursor) => cursor.all())
      ]);

      return { ...conversation, messages, categories, owners, files };
    }
  };
}

module.exports = { createConversationStore };
