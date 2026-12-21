'use strict';

/**
 * The document repository's ArangoDB schema (#2457): the `files` bundle
 * lookup index its service used to ensure on the first versioned publish
 * retry. The migrate tier is its only creator now - a runtime ensure needs
 * DDL rights the serving credential no longer holds (measured on ArangoDB
 * 3.12: database ro + collection rw is refused index creation).
 *
 * The definition is the service's own: the filter runs on every versioned
 * publish-retry over a grow-only collection, and the name is the index's
 * identity (ensureIndex-by-name keeps a mismatched first definition).
 */

module.exports = {
  async up(db) {
    await db.collection('files').ensureIndex({
      type: 'persistent',
      fields: ['repo_id', 'bundle_version'],
      name: 'idx_files_repo_id_bundle_version',
      sparse: false
    });
  }
};
