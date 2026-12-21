'use strict';

/**
 * 002-create-indexes.js
 *
 * Creates all indexes required by GENIE.AI services.
 * Idempotent — uses named indexes, so re-running is safe.
 */

module.exports = {
  async up(db) {
    const indexDefs = [
      // users
      {
        collection: 'users',
        type: 'persistent',
        fields: ['iss_sub'],
        unique: true,
        sparse: true,
        name: 'idx_users_iss_sub_unique'
      },
      {
        collection: 'users',
        type: 'persistent',
        fields: ['email'],
        unique: false,
        sparse: true,
        name: 'idx_users_email'
      },
      // idx_users_erased_key (erasure tombstone lookup) is NOT declared here:
      // userProvisioningService.initialize() ensures it idempotently on every
      // boot, which also covers deployments upgraded without re-running this
      // migration. Keep exactly one definition — ensureIndex-by-name silently
      // keeps a mismatched definition if the two ever drift.

      // queries — the sticky lookup (#2434): equality on (sessionId, userId)
      // + SORT timestamp DESC; the compound index serves BOTH (EXPLAIN on a
      // 412-row collection: cost 4097 unindexed vs 14, no SortNode). NOT
      // sparse — the AQL binds `userId || null` (see the erased_key note
      // above: a sparse index may be skipped where the bound's null-ness is
      // unprovable). ALSO ensured at boot by QueryService.init() and declared
      // in new-schema-scripts/arango-schema.json — the THREE surfaces must
      // carry exactly the same five keys, or ensureIndex-by-name silently
      // keeps whichever definition arrived first.
      {
        collection: 'queries',
        type: 'persistent',
        fields: ['sessionId', 'userId', 'timestamp'],
        unique: false,
        sparse: false,
        deduplicate: false,
        name: 'idx_queries_sessionId_userId_timestamp'
      },

      // sessions
      {
        collection: 'sessions',
        type: 'persistent',
        fields: ['active', 'lastActiveTime'],
        name: 'idx-active-lastActiveTime'
      },
      // The MAU/CAU readers and cleanupExpiredSessions all filter
      // sessions.startTime (#2677); sessions are never purged, so without
      // the index the five scans grow with collection age. NOT sparse: the
      // optimizer cannot prove a range bound non-null, and a sparse index
      // may be skipped.
      {
        collection: 'sessions',
        type: 'persistent',
        fields: ['startTime'],
        unique: false,
        sparse: false,
        name: 'idx_sessions_startTime'
      },
      // The analytics window filters read a.timestamp — the field the
      // service writes (#2678). NOT sparse, same optimizer rule.
      {
        collection: 'analytics',
        type: 'persistent',
        fields: ['timestamp'],
        unique: false,
        sparse: false,
        name: 'idx_analytics_timestamp'
      },

      // conversationFiles
      {
        collection: 'conversationFiles',
        type: 'persistent',
        fields: ['conversationId'],
        name: 'idx_conversationFiles_conversationId'
      },

      // serviceCategoryTranslations
      {
        collection: 'serviceCategoryTranslations',
        type: 'hash',
        fields: ['serviceCategoryId', 'languageCode'],
        unique: true,
        name: 'idx_serviceCategory_language'
      },
      {
        collection: 'serviceCategoryTranslations',
        type: 'skiplist',
        fields: ['serviceCategoryId'],
        name: 'idx_serviceCategoryId'
      },
      {
        collection: 'serviceCategoryTranslations',
        type: 'skiplist',
        fields: ['languageCode'],
        name: 'idx_languageCode_sct'
      },
      { collection: 'serviceCategoryTranslations', type: 'skiplist', fields: ['createdAt'], name: 'idx_createdAt_sct' },

      // serviceTranslations
      {
        collection: 'serviceTranslations',
        type: 'hash',
        fields: ['serviceId', 'languageCode'],
        unique: true,
        name: 'idx_service_language'
      },
      { collection: 'serviceTranslations', type: 'skiplist', fields: ['serviceId'], name: 'idx_serviceId_st' },
      { collection: 'serviceTranslations', type: 'skiplist', fields: ['languageCode'], name: 'idx_languageCode_st' },
      { collection: 'serviceTranslations', type: 'skiplist', fields: ['createdAt'], name: 'idx_createdAt_st' },

      // services
      {
        collection: 'services',
        type: 'hash',
        fields: ['categoryId', 'order'],
        unique: false,
        name: 'idx_categoryId_order'
      },
      { collection: 'services', type: 'skiplist', fields: ['createdAt'], name: 'idx_createdAt_services' },

      // ingestion_log
      { collection: 'ingestion_log', type: 'persistent', fields: ['file_id'], name: 'idx_ingestion_log_file_id' },
      { collection: 'ingestion_log', type: 'persistent', fields: ['timestamp'], name: 'idx_ingestion_log_timestamp' },

      // crawl_job (document-repository)
      { collection: 'crawl_job', type: 'persistent', fields: ['file_id'], unique: true, name: 'idx_crawl_job_file_id' },
      { collection: 'crawl_job', type: 'persistent', fields: ['status'], name: 'idx_crawl_job_status' },

      // crawl_log (document-repository)
      { collection: 'crawl_log', type: 'persistent', fields: ['file_id'], name: 'idx_crawl_log_file_id' },
      { collection: 'crawl_log', type: 'persistent', fields: ['timestamp'], name: 'idx_crawl_log_timestamp' },

      // crawl_metrics (document-repository)
      {
        collection: 'crawl_metrics',
        type: 'persistent',
        fields: ['file_id'],
        unique: true,
        name: 'idx_crawl_metrics_file_id'
      }
    ];

    for (const idx of indexDefs) {
      try {
        const collection = db.collection(idx.collection);
        await collection.ensureIndex({
          type: idx.type,
          fields: idx.fields,
          unique: idx.unique || false,
          sparse: idx.sparse || false,
          // #2434 review round — forwarded ONLY when an entry declares it:
          // the pre-existing entries above never set it, and changing their
          // effective value (server default true for persistent) would make
          // ensureIndex-by-name keep-or-fight definitions that were fine.
          ...(idx.deduplicate !== undefined ? { deduplicate: idx.deduplicate } : {}),
          name: idx.name
        });
        console.log(`  Ensured index: ${idx.collection}.${idx.name}`);
      } catch (err) {
        console.error(`  Error creating index ${idx.collection}.${idx.name}: ${err.message}`);
        throw err;
      }
    }
  }
};
