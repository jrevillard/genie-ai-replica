// The conversation persistence the chat-history domain needs. One method per
// real need, in business vocabulary: the AQL, the collection names and the
// document-id format stay in the connector.
//
// @typedef {Object} ConversationStore
// @property {(conversationId: string) => Promise<Object>} findConversationDetail
//   The conversation document merged with its messages (each carrying its
//   query id when a query produced it), its categories, its owners and its
//   linked files. Rejects when the conversation does not exist.
//   The conversation document is returned AS STORED, its ArangoDB fields
//   (_key, _id) included: the HTTP surface addresses conversations by _key
//   today, so shaping it to a transport-free DTO is a change to make with
//   its consumers, not under them.
// @property {(conversationId: string, page: {limit: number, offset: number, newestFirst?: boolean}) => Promise<{messages: Array<Object>, totalCount: number}>} findConversationMessages
//   One page of a conversation's messages, each merged with its query info
//   when a query produced it, plus the total count for the pagination block.
// @property {(queryId: string) => Promise<{found: boolean, ownerId: string|null}>} findQueryOwner
//   Whether the query exists and, when it does, the userId that owns it
//   (null on a partial document that carries no userId; undefined when absent).
// @property {(messageId: string) => Promise<{conversationId: string|null}|null>} findMessageConversation
//   The conversation a message belongs to, null when no message carries that
//   key.
// @property {(queryId: string) => Promise<Array<Object>>} findMessagesForQuery
//   The messages a query produced, each with its conversation and the
//   relationship (response type, confidence, created at) that links them.
// @property {(userKey: string, page: {limit: number, offset: number, includeArchived: boolean, filterStarred: boolean, searchTerm: string}) => Promise<{conversations: Array<Object>, totalCount: number}>} findUserConversations
//   One page of a user's conversations (each with its message preview and
//   the caller's role in it), filtered and counted with the same
//   criteria.
//
// @property {(folderId: string) => Promise<Object & {conversations: Array<Object>, owners: Array<Object>, childFolders: Array<Object>}>} findFolderDetail
//   The folder document merged with its conversations, its owners and its
//   child folders. Rejects when the folder does not exist.
// @property {(userKey: string, filters: {includeArchived?: boolean, parentFolderId?: string|null}) => Promise<Array<Object>>} findUserFolders
//   The user's folders (archived ones only when asked, one parent level at a
//   time), each with its conversation and child-folder counts and
//   the caller's role in it.
// @property {(userKey: string, filters: {includeArchived?: boolean, parentFolderId?: string|null}) => Promise<number>} countUserFolders
//   How many folders findUserFolders would list with the same filters.
// @property {(conversationId: string) => Promise<Object|null>} findConversationFolder
//   The folder containing a conversation (with when and by whom it was
//   added), null when it is in none.
// @property {(folderId: string) => Promise<Array<Object>>} findFolderPath
//   The folder and its ancestors, root first. Rejects when the folder does
//   not exist, and when the stored hierarchy is cyclic (the message names
//   the cycle).
// @property {(messageId: string) => Promise<Array<string>>} findMessageQueryOwner
//   The userId of every query linked to the message (one per queryMessages
//   edge) - the owner gate's read, never the full documents.
// @property {(messageId: string, userId: string) => Promise<Object|null>} findOriginatingQuery
//   The CALLER-OWNED query a message answers, with the relationship that
//   links them (bounded to one row), null when the message answers none of
//   the caller's.
// @property {(userKey: string) => Promise<{total: number, active: number, archived: number, starred: number, messageCount: number, avgMessagesPerConversation: number, categoryDistribution: Array<{category: string, count: number}>, timeDistribution: Array<{hour: number, count: number}>, lastUpdated: string}|null>} getConversationStats
//   Totals, per-category and per-hour distributions of a user's
//   conversations. `lastUpdated` is stamped at read time by the store.
// @property {(userKey: string|null, searchTerm: string, page?: {limit?: number, offset?: number, includeArchived?: boolean}) => Promise<Array<Object>>} searchConversations
//   The user's conversations matching the term in title/lastMessage/category/tags
//   or message content, each with its matching messages and the caller's role.
//   A null user key yields no rows.
// @property {(userKey: string|null, searchTerm: string, filters?: {includeArchived?: boolean}) => Promise<Array<Object>>} searchFolders
//   The user's folders matching the term in name/description, with their
//   conversation and child-folder counts. A null user key yields no rows.
// @property {(userKey: string|null, limit?: number) => Promise<Array<Object>>} findRecentConversations
//   The user's most recently updated unarchived conversations, each with its
//   last message details. A null user key yields no rows.
// @property {(link: {queryId: string, messageId: string, responseType: string, confidenceScore: number}) => Promise<{created: boolean, link: {_key: string, _from: string, _to: string, responseType: string, confidenceScore: number, createdAt: string}}>} ensureMessageQueryLink
//   Idempotently links a message to the query it answers: returns the existing
//   link with created=false, or creates it (stamped with the store's clock)
//   and returns created=true. The link is returned AS STORED (its ArangoDB
//   fields included) because the HTTP layer echoes it to the caller; shaping
//   it is a change to make with those consumers.
// @property {(message: {conversationId: string, content: string, sender: string, timestamp?: string, readStatus?: boolean, metadata?: Object}) => Promise<Object>} appendMessage
//   Stores a message as the next one of its conversation (sequence assigned
//   by the store) and returns the saved document AS STORED (its _key/_id
//   included). Defaults: timestamp now, readStatus true, metadata {}. The
//   conversation id is normalized to its key.
// @property {(batch: {conversationId: string, messageId: string, documents: Array<{fileId: string, documentName: string, fileName: string, url: string|null, labels: Array<string>, categoryLabel: string, confidenceScore: number}>}) => Promise<{stored: number, failed: Array<{fileId: string, reason: string}>}>} linkReferenceDocuments
//   Stores the reference-document snapshots of a message, each with the
//   display info captured at link time. Returns the stored count and the
//   failures (file id + reason); one failing snapshot does not abort the others.
// @property {(conversationId: string, messageIds?: Array<string>) => Promise<{count: number, ids: Array<string>}>} markMessagesAsRead
//   Flags unread messages read: the named ones, or (an absent or EMPTY list)
//   all of the conversation. A non-array list rejects with a TypeError.
// @property {(conversationId: string) => Promise<void>} touchUserConversation
//   Stamps the last-viewed time on the owner's conversation edge; the owner
//   is resolved by the connector.
// @property {(folder: {userId: string, userKey: string, name: string, description?: string, created?: string, updated?: string, isArchived?: boolean, color?: string, icon?: string, parentFolderId?: string|null, order?: number, role?: string}) => Promise<Object>} createFolder
//   Creates the folder document (the fields given) and the user's membership edge, returning the stored folder.
// @property {(folderId: string, fields: Object) => Promise<Object>} updateFolder
//   Applies the fields to a folder, returning the updated document.
// @property {(folderId: string, userKey: string) => Promise<boolean>} hasFolderAccess
// @property {(conversationId: string, userKey: string) => Promise<boolean>} hasConversationAccess
//   Whether the user holds the edge to that folder / conversation.
// @property {(conversationId: string, userKey: string) => Promise<boolean>} hasConversationOwnership
//   Whether the user's conversation edge carries the OWNER role (a shared
//   viewer/editor edge is access, not ownership - #2441).
// @property {(folderId: string, conversationId: string) => Promise<Object|null>} findFolderConversation
//   The membership edge of that conversation in that folder, or null.
// @property {(membership: {folderId: string, conversationId: string, addedBy: string}) => Promise<Object>} saveFolderConversation
//   Creates the membership edge (added time stamped by the store).
// @property {(edgeKey: string) => Promise<void>} removeFolderConversation
//   Deletes the membership edge.
// @property {(move: {conversationId: string, targetFolderId: string|null, addedBy: string}) => Promise<{noChangesNeeded: boolean, sourceFolderId: string|null}>} moveConversationMembership
//   Moves a conversation's folder membership in one transaction (to root when
//   targetFolderId is null): reports whether anything changed and where it was.
// @property {(orders: Array<{folderId: string, order: number}>, parentFolderId?: string|null) => Promise<void>} applyFolderOrder
//   Applies the new ordering of several folders in one transaction, rejecting
//   when one no longer belongs to the given parent.
// @property {(folderId: string) => Promise<Array<{edgeKey: string, conversationId: string}>>} findFolderConversationLinks
//   The membership edges out of a folder (edge key + conversation only).
// @property {(folderId: string) => Promise<Array<string>>} findChildFolderKeys
//   The keys of the folders directly under it.
// @property {(categoryId: string) => Promise<string|undefined>} findCategoryName
//   The English name of a service category.
// @property {(fields: Object) => Promise<Object>} saveConversation
//   Stores a new conversation (the store mints the key; messageCount defaults to 0 when not given).
// @property {(owner: {userKey: string, conversationKey: string, role?: string}) => Promise<Object>} saveUserConversation
//   Creates the user's ownership edge on a conversation.
// @property {(conversationId: string, categoryId: string) => Promise<{linked: boolean, reason?: string}>} ensureConversationCategory
//   Links the conversation to the category AND stores its name on the
//   document, in one transaction; linked=false (reason 'unknown-category')
//   when the category does not resolve, and then nothing is written.
// @property {(link: {conversationKey: string, categoryId: string, relevanceScore?: number}) => Promise<Object>} saveConversationCategory
//   Links a conversation to a service category.
// @property {(conversationId: string, fields: Object) => Promise<Object>} updateConversationFields
//   Applies the fields to a conversation, returning the updated document.
// @property {(link: {conversationId: string, categoryId: string, relevanceScore?: number}) => Promise<Object>} replaceConversationCategory
//   Drops every category link of the conversation, then links the given one.
// @property {(conversationId: string) => Promise<number>} deleteConversationGraph
//   Removes, in one transaction, the conversation's messages and message-query
//   edges, its ownership, category and folder edges, its file mappings and
//   the document itself. Returns the number of messages removed.
// @property ({userKey: string, issSub: string|null}) => Promise<{conversations: number, messages: number, folders: number, queries: number, edges: number}>} purgeUserChatGraph
//   Removes, in one transaction, every chat-history row the user OWNS:
//   owned conversations with their messages, message-query, category and
//   file-mapping rows, the queries their iss_sub owns (the Q&A records
//   carrying the feedback), owned folders, and every edge anchored on
//   either side — including edges OTHER users hold to a purged owned
//   conversation or folder (they target a removed row; the target set is
//   owner-derived, so a shared row's own edges are never swept). Contract:
//   ownership is `edge.role == 'owner'` on both legs — a reset never
//   destroys a row another user owns; a null issSub skips the queries
//   leg; analytics rows stay (derived data, not chat history). Returns
//   the per-kind removal counts (all removed edges lumped together).
//   Semantics narrative: see purgeUserChatGraph in the ArangoDB adapter.
// @property {(conversationId: string, messageId: string) => Promise<number>} deleteMessageGraph
//   Removes, in one transaction, ONE message of the conversation: the
//   message-query edges pointing at it, its reference-document rows, the
//   document itself, and one from the conversation's message count. A
//   message that is not in that conversation removes nothing (returns 0) —
//   the pair is the guard, so a foreign id can never delete across
//   conversations.
// @property {(queryId: string) => Promise<Object>} findQuery
//   The stored query document. Rejects when it does not exist.
// @property {(graph: {folderId: string, reparentChildren?: boolean}) => Promise<void>} deleteFolderGraph
//   In one transaction: removes every membership edge from the folder, its
//   user edges, optionally reparents its children to the root, and removes
//   the folder document.
// @property {(conversationId: string, snippet: string) => Promise<void>} touchConversationStats
//   Increments the message count, stores the last-message snippet and the
//   update time on the conversation. NOT idempotent: repeating the call
//   double-increments, so a failed call must not be blindly retried.
// Implemented by adapters/arangodb/conversation-store. Wired by the legacy
// chat-history service during the migration; the host injects it once that
// service moves.
// The member names of this port, frozen data. The connector implements them
// and every consumer imports this one list: the port is the reference for its
// own contract, never the adapter.
const PORT_MEMBERS = Object.freeze([
  'findConversationDetail',
  'findConversationMessages',
  'findQueryOwner',
  'findMessageConversation',
  'findMessagesForQuery',
  'findUserConversations',
  'findFolderDetail',
  'findUserFolders',
  'countUserFolders',
  'findConversationFolder',
  'findFolderPath',
  'findMessageQueryOwner',
  'findOriginatingQuery',
  'getConversationStats',
  'findRecentConversations',
  'appendMessage',
  'linkReferenceDocuments',
  'markMessagesAsRead',
  'touchUserConversation',
  'findQuery',
  'touchConversationStats',
  'ensureMessageQueryLink',
  'searchConversations',
  'searchFolders',
  'createFolder',
  'updateFolder',
  'hasFolderAccess',
  'hasConversationAccess',
  'hasConversationOwnership',
  'findMembershipEdgeByConversation',
  'findMembershipEdgeInFolder',
  'saveFolderConversation',
  'removeFolderConversation',
  'moveConversationMembership',
  'applyFolderOrder',
  'findFolderConversationLinks',
  'deleteFolderGraph',
  'findChildFolderKeys',
  'findCategoryName',
  'saveConversation',
  'saveUserConversation',
  'ensureConversationCategory',
  'saveConversationCategory',
  'updateConversationFields',
  'replaceConversationCategory',
  'deleteConversationGraph',
  'deleteMessageGraph',
  'purgeUserChatGraph'
]);

module.exports = { PORT_MEMBERS };
