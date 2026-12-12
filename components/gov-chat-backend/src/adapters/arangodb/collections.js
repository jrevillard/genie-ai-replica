// The ArangoDB collection names more than one connector reads, in one place:
// a rename must not be applied to one connector and missed in another.
const SESSIONS_COLLECTION = 'sessions';
const USER_SESSIONS_COLLECTION = 'userSessions';
const SESSION_QUERIES_COLLECTION = 'sessionQueries';
const ANALYTICS_COLLECTION = 'analytics';
const QUERIES_COLLECTION = 'queries';
const CONVERSATIONS_COLLECTION = 'conversations';
const MESSAGES_COLLECTION = 'messages';
const QUERY_MESSAGES_COLLECTION = 'queryMessages';

module.exports = {
  SESSIONS_COLLECTION,
  USER_SESSIONS_COLLECTION,
  SESSION_QUERIES_COLLECTION,
  ANALYTICS_COLLECTION,
  QUERIES_COLLECTION,
  CONVERSATIONS_COLLECTION,
  MESSAGES_COLLECTION,
  QUERY_MESSAGES_COLLECTION
};
