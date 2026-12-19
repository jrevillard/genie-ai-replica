// The ArangoDB collection names, in one place: a rename must not be applied to
// one connector and missed in another.
//
// This registry is the source for every JS-side access (`db.collection(...)`).
// A name embedded in AQL *query text* is a different thing: an `aql` template
// interpolation is a bind parameter, not text, so a collection name there is
// either inlined by the query author (a plain string / `literal(name)`) or it
// is not a collection reference at all. Connectors that need a name inside an
// `aql` query import it and wrap it in `literal()` (see session-store.js); the
// rest still carry the literal in the query string and are migrated as they
// are touched.
const COLLECTIONS = Object.freeze({
  SESSIONS: 'sessions',
  USER_SESSIONS: 'userSessions',
  SESSION_QUERIES: 'sessionQueries',
  ANALYTICS: 'analytics',
  QUERIES: 'queries',
  CONVERSATIONS: 'conversations',
  MESSAGES: 'messages',
  QUERY_MESSAGES: 'queryMessages',
  USERS: 'users',
  FOLDERS: 'folders',
  FOLDER_CONVERSATIONS: 'folderConversations',
  USER_FOLDERS: 'userFolders',
  USER_CONVERSATIONS: 'userConversations',
  CONVERSATION_CATEGORIES: 'conversationCategories',
  CONVERSATION_FILES: 'conversationFiles',
  QUERY_CATEGORIES: 'queryCategories',
  SERVICE_CATEGORIES: 'serviceCategories',
  SERVICES: 'services',
  CATEGORY_SERVICES: 'categoryServices',
  SERVICE_TRANSLATIONS: 'serviceTranslations',
  SERVICE_CATEGORY_TRANSLATIONS: 'serviceCategoryTranslations',
<<<<<<< HEAD
=======
  CATEGORY_TRANSLATIONS: 'categoryTranslations',
>>>>>>> origin/main
  SERVICE_TRANSLATIONS_EDGE: 'serviceTranslationsEdge',
  SERVICE_CATEGORY_TRANSLATIONS_EDGE: 'serviceCategoryTranslationsEdge'
});

// Named exports for the connectors that already import them.
const SESSIONS_COLLECTION = COLLECTIONS.SESSIONS;
const USER_SESSIONS_COLLECTION = COLLECTIONS.USER_SESSIONS;
const SESSION_QUERIES_COLLECTION = COLLECTIONS.SESSION_QUERIES;
const ANALYTICS_COLLECTION = COLLECTIONS.ANALYTICS;
const QUERIES_COLLECTION = COLLECTIONS.QUERIES;
const CONVERSATIONS_COLLECTION = COLLECTIONS.CONVERSATIONS;
const MESSAGES_COLLECTION = COLLECTIONS.MESSAGES;
const QUERY_MESSAGES_COLLECTION = COLLECTIONS.QUERY_MESSAGES;

module.exports = {
  COLLECTIONS,
  SESSIONS_COLLECTION,
  USER_SESSIONS_COLLECTION,
  SESSION_QUERIES_COLLECTION,
  ANALYTICS_COLLECTION,
  QUERIES_COLLECTION,
  CONVERSATIONS_COLLECTION,
  MESSAGES_COLLECTION,
  QUERY_MESSAGES_COLLECTION
};
