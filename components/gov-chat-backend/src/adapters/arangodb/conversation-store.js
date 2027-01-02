// The ArangoDB connector of the conversation-store port. It owns the AQL, the
// collection names and the document-id format; the chat-history service keeps
// its logging and error policy.
const { aql } = require('arangojs');
const { literal } = require('arangojs/aql');
const { documentKey } = require('./document-key');
const { COLLECTIONS } = require('./collections');
const { drain } = require('./cursor');
const { inTransaction } = require('./transaction');

const { notFoundOr } = require('./absence');
const { findQueryDocument } = require('./query-document');
const { isExpectedAbsence } = require('../../../shared-lib/arango-absence');

// One visibility rule for a folder edge row, as a PURE AQL predicate (no
// FILTER keyword): the archived gate always, the parent-scope gate when a
// parentFolderId rides (undefined = no parent filter — the child-count
// subqueries gate on archived alone). Every call site writes its own FILTER,
// so a fragment can never smuggle a second one in.
// `folderVar` is the AQL row variable the rule reads.
function folderVisibilityPredicate(includeArchived, folderVar, parentFolderId) {
  const v = literal(folderVar);
  const archived = aql`(${includeArchived} ? true : (${v}.isArchived == false || ${v}.isArchived == null))`;
  if (parentFolderId === undefined) {
    return archived;
  }
  return aql`${archived} && (${parentFolderId} != null ? ${v}.parentFolderId == ${parentFolderId} : (${v}.parentFolderId == null || ${v}.parentFolderId == "" || !HAS(${v}, "parentFolderId")))`;
}

// The last message of a conversation, used by both list readers.
// `convRef` is an AQL fragment naming the conversation key.
const lastMessageOf = (convRef) => aql`
  FOR msg IN messages
    FILTER msg.conversationId == ${convRef}
    SORT msg.sequence DESC
    LIMIT 1
    RETURN msg
`;

// How a message links to the query that produced it. One copy: the predicate
// is the part that must not drift between the readers. `messageRef` is an AQL
// fragment naming the message document id (a loop variable or a bound value).
const queryLinkTraversal = (messageRef) => aql`
  FOR edge IN queryMessages
    FILTER edge._to == ${messageRef}
    FOR q IN queries // the literal: an interpolated name would become a bind value
      FILTER q._id == edge._from
`;

// The ONE ownership predicate of the chat purge (#1473, the #2441 rule):
// the caller's OWNER edge. A shared (viewer/editor) edge gives access, not
// ownership. The id-set reads and the ownership legs of purgeUserChatGraph
// MUST use this same predicate — drift would delete a shared row or leave
// an owned document dangling. Each user-edge removal adds a SWEEP leg,
// `OR edge._to IN <the owner-derived purged ids>` (#3391): an edge
// targeting a removed conversation or folder is garbage and goes with the
// purge, whatever user holds it — the target set is the owner-derived one,
// so a row another user still owns is never swept. `fromRef` is an AQL
// fragment naming the user document id (a bound value or an AQL variable).
const ownerEdgeFrom = (fromRef) => aql`edge._from == ${fromRef} AND edge.role == 'owner'`;

/**
 * @param {{getDb: () => Object}} deps - resolves the live Arango handle on
 *   each call (the service may reconnect)
 */
function createConversationStore({ getDb }) {
  const conversations = () => getDb().collection(COLLECTIONS.CONVERSATIONS);
  // A caller may hand a full document id ('users/u1') or the bare key; a
  // missing key stays null so the filter matches nothing (the old answer)
  // instead of throwing.
  const userDocId = (userKey) => (userKey == null ? null : `users/${documentKey(userKey)}`);
  const conversationDocId = (conversationId) => `conversations/${documentKey(conversationId)}`;
  const categoryDocId = (categoryId) => `serviceCategories/${documentKey(categoryId)}`;
  const all = (query) => drain(getDb(), query);
  // One existence idiom for every edge collection. The AQL must answer one
  // batch (LIMIT 1): inside a transaction step only the first arangojs call
  // carries the transaction id.
  const edgeExists = async (query) => {
    const cursor = await getDb().query(query);
    return Boolean(await cursor.next());
  };

  return {
    async findConversationDetail(conversationId) {
      const convKey = documentKey(conversationId);
      const conversationIdFull = `conversations/${convKey}`;

      // The document read first: when the conversation does not exist (a
      // stale link, a typo id) the four queries below would run for nothing.
      // A missing document is the domain 404, not the driver's raw error.
      const conversation = await conversations()
        .document(convKey)
        .catch((error) => {
          throw notFoundOr(error, `Conversation ${convKey} not found`, { cause: true });
        });

      const [messages, categories, owners, files] = await Promise.all([
        all(aql`
          FOR msg IN messages
            FILTER msg.conversationId == ${convKey}
            SORT msg.sequence ASC
            LET queryLink = (
              ${queryLinkTraversal(aql`CONCAT('messages/', msg._key)`)}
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
              // The okf-concept stable ids ride the read path too: the
              // snapshot rows carry them (addMessage), and without this
              // projection a restored conversation's sidebar could not tell a
              // concept row from a document row (it would build the dead
              // /api/files/<concept_id>/download URL). Absent (null) on
              // legacy rows.
              source: doc.source || null,
              concept_id: doc.concept_id || null,
              repo_id: doc.repo_id || null,
              // Null-safe, mirroring the write side: only "absent" becomes
              // null - a pinned bundle_version 0 must survive the read.
              bundle_version: doc.bundle_version == null ? null : doc.bundle_version,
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
              ${queryLinkTraversal(aql`CONCAT('messages/', msg._key)`)}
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
      const ownerIds = await all(aql`FOR q IN queries FILTER q._key == ${documentKey(queryId)} RETURN q.userId`); // the literal: an interpolated name would become a bind value
      // `found` is separate from the owner: a document without userId exists
      // but has no owner to compare against.
      return { found: ownerIds.length > 0, ownerId: ownerIds[0] };
    },

    async findMessageConversation(messageId) {
      const cursor = await getDb().query(aql`
        FOR msg IN messages
          FILTER msg._key == ${messageId}
          RETURN { conversationId: msg.conversationId }
      `);
      const row = await cursor.next();
      return row ? { conversationId: row.conversationId ?? null } : null;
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

    async findUserConversations(
      userKey,
      { limit = 20, offset = 0, includeArchived = false, filterStarred = false, searchTerm = '' } = {}
    ) {
      const userIdWithPrefix = userDocId(userKey);

      // The search filter cannot be a ternary inside aql (a falsy '' becomes a
      // bind var that breaks AQL syntax), hence the fragment: one filter chain,
      // shared by the page and the count.
      const searchFilter = searchTerm
        ? aql`FILTER (
            LIKE(LOWER(conversation.title), CONCAT("%", LOWER(${searchTerm}), "%")) OR
            LIKE(LOWER(conversation.lastMessage), CONCAT("%", LOWER(${searchTerm}), "%")) OR
            LIKE(LOWER(conversation.category), CONCAT("%", LOWER(${searchTerm}), "%"))
          )`
        : aql``;
      const filterChain = aql`
        FOR edge IN userConversations
          FILTER edge._from == ${userIdWithPrefix}
          LET conversation = DOCUMENT(edge._to)
          FILTER conversation != null
          FILTER ${includeArchived} ? true : conversation.isArchived == false
          FILTER ${filterStarred} ? conversation.isStarred == true : true
          ${searchFilter}
      `;

      // Page and count are independent: one latency unit, not two.
      const [page, totalCount] = await Promise.all([
        all(aql`
          ${filterChain}
          SORT conversation.updated DESC
          LIMIT ${offset}, ${limit}
          LET messagePreview = (${lastMessageOf(aql`PARSE_IDENTIFIER(conversation._id).key`)})[0]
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
        `),
        all(aql`
          ${filterChain}
          COLLECT WITH COUNT INTO total
          RETURN total
        `).then(([total]) => total || 0)
      ]);

      return { conversations: page, totalCount };
    },

    async findFolderDetail(folderId) {
      // Accept a full document id like every sibling read: the relations
      // address folders/<key>, never folders/folders/<key>.
      const folderKey = documentKey(folderId);
      const folder = await getDb().collection(COLLECTIONS.FOLDERS).document(folderKey);
      const folderFullId = `folders/${folderKey}`;

      const [conversations, owners, childFolders] = await Promise.all([
        all(aql`
          FOR edge IN folderConversations
            FILTER edge._from == ${folderFullId}
            FOR conv IN conversations
              FILTER conv._id == edge._to
              SORT conv.updated DESC
              RETURN conv
        `),
        all(aql`
          FOR edge IN userFolders
            FILTER edge._to == ${folderFullId}
            FOR user IN users
              FILTER user._id == edge._from
              RETURN {
                _id: user._id,
                _key: user._key,
                iss_sub: user.iss_sub,
                role: edge.role,
                lastAccessedAt: edge.lastAccessedAt
              }
        `),
        all(aql`
          FOR folder IN folders
            FILTER folder.parentFolderId == ${folderKey}
            SORT folder.order ASC, folder.created ASC
            RETURN folder
        `)
      ]);

      return { ...folder, conversations, owners, childFolders };
    },

    async findUserFolders(userKey, { includeArchived = false, parentFolderId = null } = {}) {
      const userIdWithPrefix = userDocId(userKey);
      return all(aql`
        // One grouped pass over the caller's own folder edges, joined on the
        // outer rows: the previous shape re-ran this scan for every listed
        // folder, and counted children the caller cannot see.
        LET childFolderCounts = (
          FOR childEdge IN userFolders
            FILTER childEdge._from == ${userIdWithPrefix}
            LET childFolder = DOCUMENT(childEdge._to)
            FILTER childFolder != null
            FILTER ${folderVisibilityPredicate(includeArchived, 'childFolder')}
            COLLECT parentFolderId = childFolder.parentFolderId WITH COUNT INTO count
            RETURN { parentFolderId, count }
        )

        FOR edge IN userFolders
          FILTER edge._from == ${userIdWithPrefix}

          LET folder = DOCUMENT(edge._to)
          // A dangling edge (folder deleted, edge survived) must not render
          // a phantom all-null row.
          FILTER folder != null

          FILTER ${folderVisibilityPredicate(includeArchived, 'folder', parentFolderId)}

          LET conversationCount = LENGTH(
            FOR convEdge IN folderConversations
              FILTER convEdge._from == folder._id
              // A dangling edge (conversation removed without it) must not
              // inflate the badge forever.
              FOR conv IN conversations
                FILTER conv._id == convEdge._to
                RETURN 1
          )

          LET childFolderCount = FIRST(
            FOR childCount IN childFolderCounts
              FILTER childCount.parentFolderId == folder._key
              RETURN childCount.count
          ) || 0

          SORT folder.order ASC, folder.name ASC

          RETURN {
            _id: folder._id,
            _key: folder._key,
            name: folder.name,
            description: folder.description || "",
            created: folder.created || null,
            updated: folder.updated || null,
            isArchived: folder.isArchived || false,
            color: folder.color || "#808080",
            icon: folder.icon || "folder",
            parentFolderId: folder.parentFolderId || null,
            order: folder.order || 0,
            conversationCount: conversationCount,
            childFolderCount: childFolderCount,
            // No role means no elevated rights: defaulting to owner showed a
            // viewer the owner controls (a partially written or legacy edge).
            userRole: edge.role || null,
            lastAccessedAt: edge.lastAccessedAt || null
          }
      `);
    },

    async countUserFolders(userKey, { includeArchived = false, parentFolderId = null } = {}) {
      const userIdWithPrefix = userDocId(userKey);
      // The same visibility filters as findUserFolders (the shared fragment
      // below), without the projection: the create route only needs the
      // sibling count for the next order.
      const [count] = await all(aql`
        LET n = LENGTH(
          FOR edge IN userFolders
            FILTER edge._from == ${userIdWithPrefix}

            LET folder = DOCUMENT(edge._to)
            FILTER folder != null

            FILTER ${folderVisibilityPredicate(includeArchived, 'folder', parentFolderId)}
            RETURN 1
        )
        RETURN n
      `);
      return count ?? 0;
    },

    async findConversationFolder(conversationId) {
      const rows = await all(aql`
        FOR edge IN folderConversations
          FILTER edge._to == ${'conversations/' + documentKey(conversationId)}

          LET folder = DOCUMENT(edge._from)
          // A dangling edge (folder deleted, edge survived) is "no folder",
          // never an all-null phantom.
          FILTER folder != null

          RETURN {
            _id: folder._id,
            _key: folder._key,
            name: folder.name,
            parentFolderId: folder.parentFolderId,
            relationship: {
              addedAt: edge.addedAt,
              addedBy: edge.addedBy
            }
          }
      `);
      return rows[0] || null;
    },

    async findFolderPath(folderId) {
      const folders = getDb().collection(COLLECTIONS.FOLDERS);
      const path = [];
      const seen = new Set();
      let currentId = documentKey(folderId);
      while (currentId) {
        // A cyclic parent chain in the data must not hang the request.
        if (seen.has(currentId)) {
          throw new Error(`folder hierarchy cycle at ${currentId}`);
        }
        seen.add(currentId);
        const folder = await folders.document(currentId);
        path.unshift(folder);
        currentId = folder.parentFolderId;
      }
      return path;
    },

    async findMessageQueryOwner(messageId) {
      // The owner gate: every candidate query's userId, never the full
      // document. Deliberately unbounded (no LIMIT): the gate must see every
      // edge before deciding, so its width follows the message's edge count.
      const cursor = await getDb().query(aql`
        ${queryLinkTraversal('messages/' + documentKey(messageId))}
        RETURN q.userId
      `);
      return cursor.all();
    },

    async findOriginatingQuery(messageId, userId) {
      // One document for the caller: the owner filter runs INSIDE the read,
      // and LIMIT 1 bounds it to the row cursor.next() consumes.
      const cursor = await getDb().query(aql`
        ${queryLinkTraversal('messages/' + documentKey(messageId))}
        FILTER q.userId == ${userId}
        LIMIT 1
        RETURN {
          query: q,
          relationship: {
            responseType: edge.responseType,
            confidenceScore: edge.confidenceScore,
            createdAt: edge.createdAt
          }
        }
      `);
      return (await cursor.next()) || null;
    },

    async getConversationStats(userKey) {
      const userDoc = userDocId(userKey);
      const cursor = await getDb().query(aql`
        LET userConvs = (
          FOR edge IN userConversations
            FILTER edge._from == ${userDoc}
            FOR conv IN conversations
              FILTER conv._id == edge._to
              RETURN conv
        )

        LET totalCount = LENGTH(userConvs)
        LET activeCount = LENGTH(FOR c IN userConvs FILTER c.isArchived == false RETURN c)
        LET archivedCount = LENGTH(FOR c IN userConvs FILTER c.isArchived == true RETURN c)
        LET starredCount = LENGTH(FOR c IN userConvs FILTER c.isStarred == true RETURN c)

        LET messageCount = (
          FOR conv IN userConvs
            FOR msg IN messages
              FILTER msg.conversationId == conv._key
              COLLECT WITH COUNT INTO count
              RETURN count
        )[0] OR 0

        LET categoryDistribution = (
          FOR conv IN userConvs
            COLLECT category = conv.category WITH COUNT INTO count
            FILTER category != null AND category != ""
            SORT count DESC
            RETURN {
              category: category,
              count: count
            }
        )

        LET timeDistribution = (
          FOR conv IN userConvs
            LET hour = DATE_HOUR(DATE_ISO8601(conv.created))
            COLLECT timeSlot = hour WITH COUNT INTO count
            SORT timeSlot ASC
            RETURN {
              hour: timeSlot,
              count: count
            }
        )

        RETURN {
          total: totalCount,
          active: activeCount,
          archived: archivedCount,
          starred: starredCount,
          messageCount: messageCount,
          avgMessagesPerConversation: totalCount > 0 ? messageCount / totalCount : 0,
          categoryDistribution: categoryDistribution,
          timeDistribution: timeDistribution,
          lastUpdated: DATE_ISO8601(DATE_NOW())
        }
      `);
      return (await cursor.next()) || null;
    },

    async findRecentConversations(userKey, limit) {
      // ?? keeps a legal limit of 0 and defaults only nullish values.
      const n = limit ?? 5;
      return all(aql`
        FOR edge IN userConversations
          FILTER edge._from == ${userDocId(userKey)}

          FOR conv IN conversations
            FILTER conv._id == edge._to
            FILTER conv.isArchived == false

            SORT conv.updated DESC
            LIMIT ${n}

            LET lastMessage = (${lastMessageOf(aql`conv._key`)})[0]

            RETURN {
              _id: conv._id,
              _key: conv._key,
              title: conv.title,
              lastMessage: conv.lastMessage,
              updated: conv.updated,
              messageCount: conv.messageCount,
              isStarred: conv.isStarred,
              category: conv.category,
              lastMessageDetails: lastMessage
            }
      `);
    },

    async appendMessage({ conversationId, content, sender, timestamp, readStatus, metadata }) {
      const convKey = documentKey(conversationId);
      const db = getDb();
      // The next sequence is read then written: an exclusive lock on the
      // collection, taken before the read, serializes concurrent appends so
      // two of them cannot pick the same number (#2497).
      return inTransaction(db, { exclusive: [COLLECTIONS.MESSAGES] }, async (trx) => {
        // LIMIT 1 keeps the read to one batch: inside a step callback only the
        // first arangojs call carries the transaction id.
        const latest = await trx.step(() => db.query(lastMessageOf(aql`${convKey}`)).then((cursor) => cursor.next()));
        // ?? 0: a legacy row without the field must not poison the sequence to NaN.
        const latestSequence = latest?.sequence ?? 0;

        const saved = await trx.step(() =>
          db.collection(COLLECTIONS.MESSAGES).save(
            {
              conversationId: convKey,
              content,
              timestamp: timestamp || new Date().toISOString(),
              sender,
              sequence: latestSequence + 1,
              readStatus: readStatus ?? true,
              metadata: metadata || {}
            },
            { returnNew: true }
          )
        );
        // save() answers metadata only; the port promises the stored document.
        return saved.new;
      });
    },

    async linkReferenceDocuments({ conversationId, messageId, documents }) {
      const conversationFiles = getDb().collection(COLLECTIONS.CONVERSATION_FILES);
      const rows = documents.map((document) => {
        const fileId = String(document.fileId);
        return {
          ...document,
          // The readers resolve fileId as a full document id.
          fileId: fileId.includes('/') ? fileId : `files/${fileId}`,
          conversationId,
          messageId,
          createdAt: new Date().toISOString()
        };
      });
      // One failing snapshot must not abort the others (the message is
      // already stored); the caller reports what failed.
      // The async arrow turns a synchronous driver throw into a rejection,
      // so one bad row never drops the others.
      const results = await Promise.allSettled(rows.map(async (row) => conversationFiles.save(row)));
      const failed = [];
      results.forEach((result, i) => {
        if (result.status === 'rejected') {
          failed.push({ fileId: rows[i].fileId, reason: result.reason?.message || String(result.reason) });
        }
      });
      return { stored: rows.length - failed.length, failed };
    },

    async markMessagesAsRead(conversationId, messageIds) {
      const convKey = documentKey(conversationId);
      if (messageIds != null && !Array.isArray(messageIds)) {
        throw new TypeError('messageIds must be an array when provided');
      }
      const ids = messageIds || [];
      // Two statements on purpose: a `LENGTH(@ids) == 0 OR msg._key IN @ids`
      // filter may stop ArangoDB from using the _key primary index, and the
      // named case is exactly the indexed one. Both filter BEFORE the update
      // (after it, they would only hide rows while still writing them).
      const updated = ids.length
        ? await all(aql`
            FOR msg IN messages
              FILTER msg._key IN ${ids} AND msg.conversationId == ${convKey} AND msg.readStatus == false
              UPDATE msg WITH { readStatus: true } IN messages
              RETURN NEW._key
          `)
        : await all(aql`
            FOR msg IN messages
              FILTER msg.conversationId == ${convKey} AND msg.readStatus == false
              UPDATE msg WITH { readStatus: true } IN messages
              RETURN NEW._key
          `);
      return { count: updated.length, ids: updated };
    },

    async touchUserConversation(conversationId) {
      // The owner edge is resolved here: the caller knows a conversation, not
      // a user document id. One round trip, no owner lookup in the service.
      await all(aql`
        FOR edge IN userConversations
          FILTER edge._to == ${'conversations/' + documentKey(conversationId)} AND edge.role == 'owner'
          UPDATE edge WITH { lastViewedAt: ${new Date().toISOString()} } IN userConversations
      `);
    },

    async findQuery(queryId) {
      // The id rule and the absence grading are the shared query-document
      // helper's (document-key.js + query-document.js): one copy in the tool
      // dir, this adapter included.
      return findQueryDocument(getDb(), queryId);
    },

    async touchConversationStats(conversationId, snippet) {
      await all(aql`
        FOR doc IN conversations
          FILTER doc._key == ${documentKey(conversationId)}
          UPDATE doc WITH {
            messageCount: doc.messageCount + 1,
            lastMessage: ${snippet},
            updated: ${new Date().toISOString()}
          } IN conversations
      `);
    },

    async ensureMessageQueryLink({ queryId, messageId, responseType, confidenceScore }) {
      const queryKey = documentKey(queryId);
      const messageKey = documentKey(messageId);
      const from = `queries/${queryKey}`;
      const to = `messages/${messageKey}`;
      const existingCursor = await getDb().query(aql`
        FOR edge IN queryMessages
          FILTER edge._from == ${from} AND edge._to == ${to}
          RETURN edge
      `);
      const existing = await existingCursor.next();
      if (existing) return { created: false, link: existing };

      // Deterministic key, length-prefixed so two pairs can never collide:
      // a concurrent call for the same pair hits the primary index instead of
      // inserting a duplicate edge (which made the message list it twice).
      const linkKey = `${queryKey.length}-${queryKey}-${messageKey.length}-${messageKey}`;
      const queryMessages = getDb().collection(COLLECTIONS.QUERY_MESSAGES);
      try {
        const link = await queryMessages.save({
          _key: linkKey,
          _from: from,
          _to: to,
          responseType,
          confidenceScore,
          createdAt: new Date().toISOString()
        });
        return { created: true, link };
      } catch (error) {
        // 1210 = unique constraint: the concurrent caller won the insert.
        if (error.errorNum === 1210) {
          return { created: false, link: await queryMessages.document(linkKey) };
        }
        throw error;
      }
    },

    async searchConversations(userKey, searchTerm, page = {}) {
      // ?? not a destructuring default: nullish is normalized too, and a
      // legal limit of 0 stays 0.
      const limit = page.limit ?? 20;
      const offset = page.offset ?? 0;
      const includeArchived = page.includeArchived ?? false;
      return all(aql`
        FOR edge IN userConversations
          FILTER edge._from == ${userDocId(userKey)}

          FOR conv IN conversations
            FILTER conv._id == edge._to
            FILTER ${includeArchived} OR conv.isArchived == false

            FILTER (
              LIKE(LOWER(conv.title), CONCAT("%", LOWER(${searchTerm}), "%")) OR
              LIKE(LOWER(conv.lastMessage), CONCAT("%", LOWER(${searchTerm}), "%")) OR
              LIKE(LOWER(conv.category), CONCAT("%", LOWER(${searchTerm}), "%")) OR
              ${searchTerm} IN conv.tags
            )

            // Also search in messages content
            LET matchingMessages = (
              FOR msg IN messages
                FILTER msg.conversationId == conv._key
                FILTER LIKE(LOWER(msg.content), CONCAT("%", LOWER(${searchTerm}), "%"))
                SORT msg.timestamp DESC
                LIMIT 3
                RETURN msg
            )

            SORT LENGTH(matchingMessages) > 0 ? 1 : 0 DESC,
                 conv.updated DESC

            LIMIT ${offset}, ${limit}

            RETURN {
              conversation: conv,
              matchingMessages: matchingMessages,
              role: edge.role
            }
      `);
    },

    async searchFolders(userKey, searchTerm, filters = {}) {
      const includeArchived = filters.includeArchived ?? false;
      return all(aql`
        FOR edge IN userFolders
          FILTER edge._from == ${userDocId(userKey)}

          FOR folder IN folders
            FILTER folder._id == edge._to
            FILTER ${includeArchived} OR folder.isArchived == false OR folder.isArchived == null

            FILTER (
              LIKE(LOWER(folder.name), CONCAT("%", LOWER(${searchTerm}), "%")) OR
              LIKE(LOWER(folder.description), CONCAT("%", LOWER(${searchTerm}), "%"))
            )

            LET conversationCount = LENGTH(
              FOR convEdge IN folderConversations
                FILTER convEdge._from == folder._id
                RETURN 1
            )

            LET childFolderCount = LENGTH(
              FOR childFolder IN folders
                FILTER childFolder.parentFolderId == folder._key
                FILTER ${folderVisibilityPredicate(includeArchived, 'childFolder')}
                RETURN 1
            )

            SORT folder.name ASC

            RETURN {
              folder: folder,
              conversationCount: conversationCount,
              childFolderCount: childFolderCount,
              role: edge.role
            }
      `);
    },

    async createFolder({ userId, userKey, role, ...fields }) {
      const db = getDb();
      // No hand-made key: Date.now() collided for two creates in one
      // millisecond, and a predictable key weakens every id-based lookup.
      const folderDoc = { userId };
      for (const [name, value] of Object.entries(fields)) {
        if (value !== undefined) folderDoc[name] = value;
      }
      if (folderDoc.parentFolderId != null) folderDoc.parentFolderId = documentKey(folderDoc.parentFolderId);

      const folder = await db.collection(COLLECTIONS.FOLDERS).save(folderDoc);
      try {
        await db.collection(COLLECTIONS.USER_FOLDERS).save({
          _from: userDocId(userKey),
          _to: `folders/${folder._key}`,
          role: role || 'owner',
          lastAccessedAt: new Date().toISOString()
        });
      } catch (error) {
        // The folder without its edge is invisible everywhere: remove it.
        await db
          .collection(COLLECTIONS.FOLDERS)
          .remove(folder._key)
          .catch(() => {});
        throw error;
      }
      return { ...folderDoc, ...folder };
    },

    async updateFolder(folderId, fields) {
      const normalized = { ...fields };
      if (normalized.parentFolderId != null) normalized.parentFolderId = documentKey(normalized.parentFolderId);
      const updated = await getDb()
        .collection(COLLECTIONS.FOLDERS)
        .update(documentKey(folderId), normalized, { returnNew: true });
      return updated.new;
    },

    async hasFolderAccess(folderId, userKey) {
      return edgeExists(aql`
        FOR edge IN userFolders
          FILTER edge._to == ${'folders/' + documentKey(folderId)} AND edge._from == ${userDocId(userKey)}
          LIMIT 1
          RETURN 1
      `);
    },

    async hasConversationAccess(conversationId, userKey) {
      return edgeExists(aql`
        FOR edge IN userConversations
          FILTER edge._to == ${conversationDocId(conversationId)} AND edge._from == ${userDocId(userKey)}
          LIMIT 1
          RETURN 1
      `);
    },

    async hasConversationOwnership(conversationId, userKey) {
      // Owner-only (the #2441 rule): a shared (viewer/editor) edge gives
      // ACCESS but not ownership, and the link route must not write a query
      // edge into a conversation the caller merely participates in.
      return edgeExists(aql`
        FOR edge IN userConversations
          FILTER edge._to == ${conversationDocId(conversationId)} AND edge._from == ${userDocId(userKey)} AND edge.role == 'owner'
          LIMIT 1
          RETURN 1
      `);
    },

    async findMembershipEdgeByConversation(conversationId) {
      const cursor = await getDb().query(aql`
        FOR edge IN folderConversations
          FILTER edge._to == ${'conversations/' + documentKey(conversationId)}
          LIMIT 1
          RETURN edge
      `);
      return (await cursor.next()) || null;
    },

    async findMembershipEdgeInFolder(folderId, conversationId) {
      const cursor = await getDb().query(aql`
        FOR edge IN folderConversations
          FILTER edge._from == ${'folders/' + documentKey(folderId)} AND edge._to == ${'conversations/' + documentKey(conversationId)}
          LIMIT 1
          RETURN edge
      `);
      return (await cursor.next()) || null;
    },

    async saveFolderConversation({ folderId, conversationId, addedBy }) {
      return getDb()
        .collection(COLLECTIONS.FOLDER_CONVERSATIONS)
        .save({
          _from: `folders/${documentKey(folderId)}`,
          _to: `conversations/${documentKey(conversationId)}`,
          addedAt: new Date().toISOString(),
          addedBy
        });
    },

    async removeFolderConversation(edgeKey) {
      await getDb().collection(COLLECTIONS.FOLDER_CONVERSATIONS).remove(edgeKey);
    },

    async moveConversationMembership({ conversationId, targetFolderId, addedBy }) {
      const db = getDb();
      const convFullId = conversationDocId(conversationId);
      const targetFullId = targetFolderId ? `folders/${documentKey(targetFolderId)}` : null;

      return inTransaction(db, [COLLECTIONS.FOLDER_CONVERSATIONS], async (trx) => {
        // The read must run INSIDE the transaction, or the read/remove/save
        // sequence is not atomic and two moves can both see the same state.
        // LIMIT 1 keeps the read to one batch: inside a step callback only
        // the first arangojs call carries the transaction id, so the cursor
        // must never need a second round trip.
        const existing = await trx.step(() =>
          db
            .query(
              aql`
            FOR edge IN folderConversations
              FILTER edge._to == ${convFullId}
              LIMIT 1
              RETURN edge
          `
            )
            .then((cursor) => cursor.next())
        );
        const sourceFolderId = existing ? documentKey(existing._from) : null;

        if (existing) {
          if (!targetFullId) {
            await trx.step(() => db.collection(COLLECTIONS.FOLDER_CONVERSATIONS).remove(existing._key));
          } else if (existing._from === targetFullId) {
            return { noChangesNeeded: true, sourceFolderId };
          } else {
            await trx.step(() => db.collection(COLLECTIONS.FOLDER_CONVERSATIONS).remove(existing._key));
            await trx.step(() =>
              db.collection(COLLECTIONS.FOLDER_CONVERSATIONS).save({
                _from: targetFullId,
                _to: convFullId,
                addedAt: new Date().toISOString(),
                addedBy
              })
            );
          }
        } else if (targetFullId) {
          await trx.step(() =>
            db.collection(COLLECTIONS.FOLDER_CONVERSATIONS).save({
              _from: targetFullId,
              _to: convFullId,
              addedAt: new Date().toISOString(),
              addedBy
            })
          );
        } else {
          return { noChangesNeeded: true, sourceFolderId };
        }

        return { noChangesNeeded: false, sourceFolderId };
      });
    },

    async applyFolderOrder(orders, parentFolderId = null) {
      if (!Array.isArray(orders)) {
        throw new TypeError('orders must be an array');
      }
      // An entry without an order would write null over the stored value.
      const entries = orders
        .filter((item) => item && item.order != null)
        .map((item) => ({ folderId: documentKey(item.folderId), order: item.order }));
      if (entries.length === 0) return;

      const db = getDb();
      const parentKey = parentFolderId == null ? null : documentKey(parentFolderId);
      await inTransaction(db, [COLLECTIONS.FOLDERS], async (trx) => {
        // One statement owns the invariant: it re-checks the parent at write
        // time (a folder moved since the caller's check would otherwise be
        // reordered at the wrong level) and applies every order at once.
        const touched = await trx.step(async () => {
          const cursor = await db.query(aql`
            FOR o IN ${entries}
              FOR f IN folders
                FILTER f._key == o.folderId
                FILTER f.parentFolderId == ${parentKey} OR (f.parentFolderId == '' AND ${parentKey} == null)
                UPDATE f WITH { order: o.order } IN folders
                RETURN NEW._key
          `);
          return cursor.all();
        });
        if (touched.length !== entries.length) {
          const missed = entries.map((entry) => entry.folderId).filter((key) => !touched.includes(key));
          throw new Error(`folder(s) ${missed.join(', ')} no longer belong to parent ${parentKey || 'root'}`);
        }
      });
    },

    async findFolderConversationLinks(folderId) {
      // Only what the callers use: the edge key and the conversation.
      return all(aql`
        FOR edge IN folderConversations
          FILTER edge._from == ${'folders/' + documentKey(folderId)}
          RETURN { edgeKey: edge._key, conversationId: PARSE_IDENTIFIER(edge._to).key }
      `);
    },

    async deleteFolderGraph({ folderId }) {
      const db = getDb();
      const folderKey = documentKey(folderId);
      const folderFullId = `folders/${folderKey}`;
      // Only what this call writes is locked.
      const write = [COLLECTIONS.FOLDERS, COLLECTIONS.USER_FOLDERS, COLLECTIONS.FOLDER_CONVERSATIONS];

      return inTransaction(db, write, async (trx) => {
        // Every membership edge FROM this folder, read inside the transaction:
        // a key list read before it goes stale, and an edge added meanwhile
        // would survive as a dangling edge to the removed folder.
        await trx.step(() =>
          db.query(aql`
            FOR edge IN folderConversations
              FILTER edge._from == ${folderFullId}
              REMOVE edge IN folderConversations
          `)
        );
        await trx.step(() =>
          db.query(aql`
            FOR edge IN userFolders
              FILTER edge._to == ${folderFullId}
              REMOVE edge IN userFolders
          `)
        );
        // Whatever is STILL attached is reparented: a key list read before the
        // long deletions goes stale (a subfolder created meanwhile would be
        // orphaned under the removed parent).
        await trx.step(() =>
          db.query(aql`
            FOR folder IN folders
              FILTER folder.parentFolderId == ${folderKey}
              UPDATE folder WITH { parentFolderId: null } IN folders
          `)
        );
        await trx.step(async () => {
          try {
            await db.collection(COLLECTIONS.FOLDERS).remove(folderKey);
          } catch (error) {
            // Idempotent: a concurrent delete already did it (the port says so).
            if (!isExpectedAbsence(error)) throw error;
          }
        });
      });
    },

    async findChildFolderKeys(folderId) {
      return all(aql`
        FOR folder IN folders
          FILTER folder.parentFolderId == ${documentKey(folderId)}
          RETURN folder._key
      `);
    },

    async findCategoryName(categoryId) {
      const cursor = await getDb().query(aql`
        FOR cat IN serviceCategories
          FILTER cat._key == ${documentKey(categoryId)}
          RETURN cat.nameEN
      `);
      return cursor.next();
    },

    async saveConversation(fields) {
      // Arango mints the key (createFolder's policy: a hand-made Date.now()
      // key collides and weakens id-based lookups).
      const saved = await conversations().save(
        { ...fields, messageCount: fields.messageCount ?? 0 },
        { returnNew: true }
      );
      // save() answers metadata only; the callers echo the document.
      return saved.new;
    },

    async saveUserConversation({ userKey, conversationKey, role }) {
      return getDb()
        .collection(COLLECTIONS.USER_CONVERSATIONS)
        .save({
          _from: userDocId(userKey),
          _to: conversationDocId(conversationKey),
          role: role || 'owner',
          lastViewedAt: new Date().toISOString()
        });
    },

    async ensureConversationCategory(conversationId, categoryId) {
      const db = getDb();
      const convKey = documentKey(conversationId);
      const convFullId = conversationDocId(convKey);
      const catFullId = categoryDocId(categoryId);

      const nameCursor = await db.query(aql`
        FOR cat IN serviceCategories
          FILTER cat._key == ${documentKey(categoryId)}
          RETURN cat.nameEN
      `);
      const name = await nameCursor.next();
      // No name, no link: an edge toward a missing category is worse than none.
      // Best effort: the check runs before the transaction (a category deleted
      // in between still gets its edge).
      if (!name) return { linked: false, reason: 'unknown-category' };

      // One operation, one transaction: the edge and the displayed name are
      // two representations of one fact and cannot be written apart.
      return inTransaction(db, [COLLECTIONS.CONVERSATION_CATEGORIES, COLLECTIONS.CONVERSATIONS], async (trx) => {
        const exists = await trx.step(() =>
          edgeExists(aql`
          FOR edge IN conversationCategories
            FILTER edge._from == ${convFullId} AND edge._to == ${catFullId}
            LIMIT 1
            RETURN 1
        `)
        );
        if (!exists) {
          await trx.step(() =>
            db.query(aql`
              INSERT { _from: ${convFullId}, _to: ${catFullId}, relevanceScore: 1.0 } INTO conversationCategories
            `)
          );
        }
        const updated = await trx.step(async () => {
          const cursor = await db.query(aql`
            FOR conv IN conversations
              FILTER conv._key == ${convKey}
              UPDATE conv WITH { category: ${name} } IN conversations
              RETURN NEW._key
          `);
          return cursor.next();
        });
        // The conversation may have been deleted meanwhile: say so.
        return updated ? { linked: true } : { linked: false, reason: 'conversation-gone' };
      });
    },

    async saveConversationCategory({ conversationKey, categoryId, relevanceScore = 1.0 }) {
      return getDb()
        .collection(COLLECTIONS.CONVERSATION_CATEGORIES)
        .save({
          _from: conversationDocId(conversationKey),
          _to: categoryDocId(categoryId),
          relevanceScore
        });
    },

    async updateConversationFields(conversationId, fields) {
      const updated = await conversations().update(documentKey(conversationId), fields, { returnNew: true });
      return updated.new;
    },

    async replaceConversationCategory({ conversationId, categoryId, relevanceScore = 1.0 }) {
      const db = getDb();
      const convFullId = conversationDocId(conversationId);
      // Both writes or neither: a failed save must not leave the conversation
      // uncategorized.
      return inTransaction(db, [COLLECTIONS.CONVERSATION_CATEGORIES], async (trx) => {
        await trx.step(() =>
          db.query(aql`
            FOR edge IN conversationCategories
              FILTER edge._from == ${convFullId}
              REMOVE edge IN conversationCategories
          `)
        );
        return trx.step(() =>
          db.collection(COLLECTIONS.CONVERSATION_CATEGORIES).save({
            _from: convFullId,
            _to: categoryDocId(categoryId),
            relevanceScore
          })
        );
      });
    },

    async deleteConversationGraph(conversationId) {
      const db = getDb();
      const convKey = documentKey(conversationId);
      const convFullId = conversationDocId(convKey);
      return inTransaction(
        db,
        [
          COLLECTIONS.MESSAGES,
          COLLECTIONS.QUERY_MESSAGES,
          COLLECTIONS.USER_CONVERSATIONS,
          COLLECTIONS.CONVERSATION_CATEGORIES,
          COLLECTIONS.CONVERSATIONS,
          COLLECTIONS.CONVERSATION_FILES,
          COLLECTIONS.FOLDER_CONVERSATIONS
        ],
        async (trx) => {
          await trx.step(() =>
            db.query(aql`
              FOR msg IN messages
                FILTER msg.conversationId == ${convKey}
                FOR edge IN queryMessages
                  FILTER edge._to == msg._id
                  REMOVE edge IN queryMessages
            `)
          );

          // One statement for the whole removal: the aggregation runs
          // server-side, so the cursor is a single row whatever the count --
          // no paging, no second round trip outside the transaction id.
          const messagesDeleted = await trx.step(async () => {
            const cursor = await db.query(
              aql`
              LET removed = (
                FOR msg IN messages
                  FILTER msg.conversationId == ${convKey}
                  REMOVE msg IN messages
                  RETURN 1
              )
              RETURN LENGTH(removed)
            `,
              {},
              // The aggregate answers exactly one row: one batch, always.
              { batchSize: 1 }
            );
            return cursor.next();
          });

          for (const query of [
            aql`FOR edge IN userConversations FILTER edge._to == ${convFullId} REMOVE edge IN userConversations`,
            aql`FOR edge IN conversationCategories FILTER edge._from == ${convFullId} REMOVE edge IN conversationCategories`,
            aql`FOR doc IN conversationFiles FILTER doc.conversationId == ${convKey} REMOVE doc IN conversationFiles`,
            aql`FOR edge IN folderConversations FILTER edge._to == ${convFullId} REMOVE edge IN folderConversations`
          ]) {
            await trx.step(() => db.query(query));
          }

          await trx.step(() => conversations().remove(convKey));
          return messagesDeleted;
        }
      );
    },

    // The reset's server-side chat purge (#1473): in one transaction, every
    // chat-history row the user OWNS — the conversations their
    // userConversations OWNER edge names, their messages and message-query
    // edges, their queries (the Q&A records that carry the feedback), the
    // folders their userFolders OWNER edge names, and every edge or
    // reference row anchored on either side. Both ownership legs filter on
    // edge.role == 'owner' — the #2441 predicate: a shared (viewer/editor)
    // edge gives ACCESS, not ownership, so a reset must never destroy a
    // conversation or folder another user created and shared (the id sets
    // and the ownership legs use the same filter, so no shared row is
    // removed and no owned document is left dangling). Each user-edge
    // removal adds a sweep leg on the target id (#3391): another user's
    // viewer/editor edge to a purged OWNED conversation or folder points
    // at a removed row — garbage — and is removed with the purge; the
    // target set is owner-derived, so a shared row's own edges are never
    // swept. The id sets
    // are read in the first step and bound into the removal query, so the
    // removal can never race past a set it already computed. Analytics rows are NOT
    // touched: they are derived data, and the reset contract
    // (api-contracts.md) promises chat history, not usage statistics.
    async purgeUserChatGraph({ userKey, issSub }) {
      const db = getDb();
      const uid = userDocId(userKey);
      // The queries leg needs the caller's iss_sub; a partial document
      // without one (never the case on reset, which preserves iss_sub)
      // skips the leg instead of matching every ownerless query.
      const queryLeg =
        issSub == null
          ? aql`LET queryIds = []`
          : aql`LET queryIds = (FOR q IN queries FILTER q.userId == ${issSub} RETURN q._id)`;
      return inTransaction(
        db,
        [
          COLLECTIONS.MESSAGES,
          COLLECTIONS.QUERY_MESSAGES,
          COLLECTIONS.QUERIES,
          COLLECTIONS.USER_CONVERSATIONS,
          COLLECTIONS.CONVERSATION_CATEGORIES,
          COLLECTIONS.CONVERSATIONS,
          COLLECTIONS.CONVERSATION_FILES,
          COLLECTIONS.FOLDER_CONVERSATIONS,
          COLLECTIONS.FOLDERS,
          COLLECTIONS.USER_FOLDERS
        ],
        async (trx) => {
          // Step 1: the ownership sets, read before anything is removed.
          const sets = await trx.step(async () => {
            const cursor = await db.query(aql`
              LET uid = ${uid}
              LET convIds = (FOR edge IN userConversations FILTER ${ownerEdgeFrom(aql`uid`)} RETURN edge._to)
              LET folderIds = (FOR edge IN userFolders FILTER ${ownerEdgeFrom(aql`uid`)} RETURN edge._to)
              LET convKeys = (FOR c IN conversations FILTER c._id IN convIds RETURN c._key)
              LET msgIds = (FOR m IN messages FILTER m.conversationId IN convKeys RETURN m._id)
              ${queryLeg}
              RETURN { convIds, folderIds, convKeys, msgIds, queryIds }
            `);
            return cursor.next();
          });

          // Step 2: ONE query carries every removal — the transaction's
          // write locks on ten collections (including messages and
          // conversations, the hottest chat-write collections) are held
          // across each round trip, so eleven sequential round trips would
          // queue every concurrent chat write behind them. Every filter
          // reads ONLY the bound id sets of step 1 — no removal reads a
          // collection another removal modifies — so order-independence
          // holds inside the single query. (Some id sets interpolate in
          // more than one subquery — msgIds, queryIds, convIds, folderIds
          // — arangojs composes the repeated fragments as separate bind
          // values safely.)
          const counts = await trx.step(async () => {
            const cursor = await db.query(aql`
              LET removedMessages = (FOR doc IN messages FILTER doc._id IN ${sets.msgIds} REMOVE doc IN messages RETURN 1)
              LET removedQueries = (FOR q IN queries FILTER q._id IN ${sets.queryIds} REMOVE q IN queries RETURN 1)
              LET removedQueryMessages = (FOR edge IN queryMessages FILTER edge._to IN ${sets.msgIds} OR edge._from IN ${sets.queryIds} REMOVE edge IN queryMessages RETURN 1)
              LET removedCategories = (FOR edge IN conversationCategories FILTER edge._from IN ${sets.convIds} REMOVE edge IN conversationCategories RETURN 1)
              LET removedFiles = (FOR doc IN conversationFiles FILTER doc.conversationId IN ${sets.convKeys} REMOVE doc IN conversationFiles RETURN 1)
              LET removedFolderConversations = (FOR edge IN folderConversations FILTER edge._to IN ${sets.convIds} OR edge._from IN ${sets.folderIds} REMOVE edge IN folderConversations RETURN 1)
              LET removedUserConversations = (FOR edge IN userConversations FILTER (${ownerEdgeFrom(uid)}) OR edge._to IN ${sets.convIds} REMOVE edge IN userConversations RETURN 1)
              LET removedUserFolders = (FOR edge IN userFolders FILTER (${ownerEdgeFrom(uid)}) OR edge._to IN ${sets.folderIds} REMOVE edge IN userFolders RETURN 1)
              LET removedConversations = (FOR c IN conversations FILTER c._id IN ${sets.convIds} REMOVE c IN conversations RETURN 1)
              LET removedFolders = (FOR f IN folders FILTER f._id IN ${sets.folderIds} REMOVE f IN folders RETURN 1)
              RETURN {
                conversations: LENGTH(removedConversations),
                messages: LENGTH(removedMessages),
                folders: LENGTH(removedFolders),
                queries: LENGTH(removedQueries),
                edges: LENGTH(removedQueryMessages) + LENGTH(removedCategories) + LENGTH(removedFiles) + LENGTH(removedFolderConversations) + LENGTH(removedUserConversations) + LENGTH(removedUserFolders)
              }
            `);
            return cursor.next();
          });

          return counts;
        }
      );
    },

    // ONE saved message leaves its conversation: the edges and rows that
    // hang off it go with it, in the same transaction. The (conversation,
    // message) pair is the guard — a message of another conversation is
    // answered 0, never deleted.
    async deleteMessageGraph(conversationId, messageId) {
      const db = getDb();
      const convKey = documentKey(conversationId);
      const msgKey = documentKey(messageId);
      const msgFullId = `messages/${msgKey}`;
      return inTransaction(
        db,
        [COLLECTIONS.MESSAGES, COLLECTIONS.QUERY_MESSAGES, COLLECTIONS.CONVERSATION_FILES, COLLECTIONS.CONVERSATIONS],
        async (trx) => {
          // The (conversation, message) pair is the guard AND the removal, in
          // one statement: a message of another conversation removes nothing.
          const removed = await trx.step(async () => {
            const cursor = await db.query(aql`
              FOR msg IN messages
                FILTER msg._key == ${msgKey} AND msg.conversationId == ${convKey}
                REMOVE msg IN messages
                RETURN OLD._key
            `);
            return cursor.next();
          });
          if (!removed) return 0;

          await trx.step(() =>
            db.query(aql`
              FOR edge IN queryMessages
                FILTER edge._to == ${msgFullId}
                REMOVE edge IN queryMessages
            `)
          );
          // The snapshot rows carry the message id as the service stored it
          // (the bare key today); the full id stays accepted for a legacy row.
          await trx.step(() =>
            db.query(aql`
              FOR doc IN conversationFiles
                FILTER doc.messageId IN ${[msgKey, msgFullId]}
                REMOVE doc IN conversationFiles
            `)
          );
          // The stats projection follows the append: the count is
          // decremented, and lastMessage is re-derived from the remaining
          // messages so the preview and the search snippet cannot name a
          // message that no longer exists. The remaining content is stored
          // in FULL (the append's snippet rule lives in the service and is
          // not duplicated here); the empty string is the no-message truth.
          await trx.step(() =>
            db.query(aql`
              FOR doc IN conversations
                FILTER doc._key == ${convKey}
                LET lastContent = (
                  FOR msg IN messages
                    FILTER msg.conversationId == ${convKey}
                    SORT msg.sequence DESC
                    LIMIT 1
                    RETURN msg.content
                )
                UPDATE doc WITH {
                  messageCount: doc.messageCount > 0 ? doc.messageCount - 1 : 0,
                  lastMessage: LENGTH(lastContent) > 0 ? lastContent[0] : ''
                } IN conversations
            `)
          );
          return 1;
        }
      );
    }
  };
}

// The port owns the member list (src/ports/conversation-store.js); this
// connector imports it only to guard against drift. A RENAME on either side
// alone fails the guard below instead of passing with a shrunken list.
const { PORT_MEMBERS } = require('../../ports/conversation-store');
const _implementedMethods = Object.keys(createConversationStore({ getDb: () => null }));
if (_implementedMethods.length !== PORT_MEMBERS.length || !PORT_MEMBERS.every((m) => _implementedMethods.includes(m))) {
  throw new Error('conversation-store: the port method list drifted from the connector');
}

module.exports = { createConversationStore };
