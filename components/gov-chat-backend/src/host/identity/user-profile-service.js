const path = require('path');
const fs = require('fs');
const { logger, dbService } = require('../../../shared-lib');
const { NotFoundError, isNotFound } = require('../../domain/errors');
const { assertPort } = require('../../domain/port-check');
const { JIT_PROTECTED_FIELDS, RESET_PRESERVED_FIELDS, GOV_PROFILE_SECTIONS } = require('../../domain/user/jit-fields');
const { PORT_MEMBERS: FILE_STORE_MEMBERS } = require('../../ports/file-store');
const { PORT_MEMBERS: USER_PROFILE_STORE_MEMBERS } = require('../../ports/user-profile-store');
const chatHistoryService = require('../chat/history/chat-history-service');

// The connector shape list, ONE home: the constructor (deps optional) and
// setConnectors (the injection point, all required) walk the same pairs.
const CONNECTOR_ASSERTS = [
  ['fileStore', 'file-store', FILE_STORE_MEMBERS],
  ['profileStore', 'user-profile-store', USER_PROFILE_STORE_MEMBERS]
];

class UserProfileService {
  constructor({ fileStore = null, profileStore = null } = {}) {
    this.dbService = dbService;
    this.db = null;
    this.users = null;
    // The connectors are injected by the composition root (main.js):
    // setConnectors at boot, or the constructor's deps. Shape-checked at
    // the injection point.
    this.fileStore = fileStore;
    this.profileStore = profileStore;
    this.uploadDir = process.env.UPLOAD_DIR || path.join(process.cwd(), 'Uploads');
    this.initialized = false;
    if (!fs.existsSync(this.uploadDir)) {
      fs.mkdirSync(this.uploadDir, { recursive: true });
      logger.info('UserProfileService.created_upload_dir', { path: this.uploadDir });
    }
    for (const [key, port, methods] of CONNECTOR_ASSERTS) {
      if (this[key]) assertPort(this[key], port, methods);
    }
    logger.info('UserProfileService.initialized');
  }

  /**
   * Inject the file-store and profile-store connectors (the composition
   * root does this).
   * @param {Object} deps
   * @param {Object} deps.fileStore - the local-fs file-store adapter
   * @param {Object} deps.profileStore - the arangodb user-profile-store adapter
   */
  setConnectors({ fileStore, profileStore }) {
    const deps = { fileStore, profileStore };
    for (const [key, port, methods] of CONNECTOR_ASSERTS) {
      assertPort(deps[key], port, methods);
    }
    this.fileStore = fileStore;
    this.profileStore = profileStore;
  }

  async init() {
    if (this.initialized) {
      logger.debug('UserProfileService already initialized, skipping');
      return;
    }
    try {
      this.db = await this.dbService.getConnection('default');
      this.users = this.db.collection('users');

      this.initialized = true;
      logger.info('UserProfileService database initialized');
    } catch (error) {
      logger.error(`Error initializing UserProfileService: ${error.message}`, { stack: error.stack });
      throw error;
    }
  }

  async updateUserProfile(userKey, profileData, files = {}) {
    const startTime = Date.now();
    try {
      logger.info('UserProfileService.update_user_profile_start', { userKey, incomingKeys: Object.keys(profileData) });

      if (typeof profileData === 'string') {
        try {
          profileData = JSON.parse(profileData);
        } catch (error) {
          logger.error('UserProfileService.parse_profile_data_failed', { userKey, error: error.message });
          profileData = {};
        }
      }

      // Strip JIT-provisioned fields — these are managed by Keycloak, not ArangoDB
      const strippedFields = Object.keys(profileData).filter((k) => JIT_PROTECTED_FIELDS.includes(k));
      if (strippedFields.length > 0) {
        logger.warn('UserProfileService.stripped_jit_fields', { userKey, strippedFields });
        strippedFields.forEach((f) => delete profileData[f]);
      }

      const userExists = await this.userExists(userKey);
      if (!userExists) {
        logger.warn('UserProfileService.user_not_found', { userKey });
        throw new NotFoundError(`User with ID ${userKey} not found`);
      }

      const processedData = await this.process(userKey, profileData, files);

      processedData.updatedAt = new Date().toISOString();

      delete processedData._key;

      const processedKeys = Object.keys(processedData);
      const hasPersonalIdentification = !!processedData.personalIdentification;
      const hasIdentityTravel = !!processedData.identityTravel;
      const hasMuslimPreferences = !!processedData.muslimPreferences;

      logger.debug('UserProfileService.updating_user_document', {
        userKey,
        processedKeys: processedKeys.join(','),
        hasPersonalIdentification,
        hasIdentityTravel,
        hasMuslimPreferences
      });

      logger.info('UserProfileService.updating_user_document', {
        userKey,
        processedKeys,
        hasPersonalIdentification,
        hasIdentityTravel,
        hasMuslimPreferences
      });
      await this.users.update(userKey, processedData);

      // Fetch the complete user document after update to ensure all fields are returned
      // This is necessary because ArangoDB's update() with returnNew: true only returns updated fields
      const completeUser = await this.users.document(userKey, { graceful: true });

      const returnedKeys = Object.keys(completeUser);
      const returnedHasPersonalIdentification = !!completeUser.personalIdentification;
      const returnedHasIdentityTravel = !!completeUser.identityTravel;
      const returnedHasMuslimPreferences = !!completeUser.muslimPreferences;
      const returnedHasCustomSettings = !!completeUser.customSettings;
      const personalIdentificationKeys = completeUser.personalIdentification
        ? Object.keys(completeUser.personalIdentification)
        : [];

      logger.debug('UserProfileService.user_profile_updated_debug', {
        userKey,
        returnedKeys,
        hasPersonalIdentification: returnedHasPersonalIdentification,
        hasIdentityTravel: returnedHasIdentityTravel,
        hasMuslimPreferences: returnedHasMuslimPreferences,
        hasCustomSettings: returnedHasCustomSettings
      });

      // Log what we're returning for debugging
      logger.info('UserProfileService.user_profile_updated', {
        userKey,
        returnedKeys,
        hasPersonalIdentification: returnedHasPersonalIdentification,
        hasIdentityTravel: returnedHasIdentityTravel,
        hasMuslimPreferences: returnedHasMuslimPreferences,
        hasCustomSettings: returnedHasCustomSettings,
        personalIdentificationKeys,
        durationMs: Date.now() - startTime
      });
      return completeUser;
    } catch (error) {
      logger.error('UserProfileService.update_user_profile_failed', {
        userKey,
        error: error.message,
        stack: error.stack,
        durationMs: Date.now() - startTime
      });
      throw error;
    }
  }

  async getUserProfile(userKey) {
    const startTime = Date.now();
    try {
      logger.info('UserProfileService.get_user_profile_start', { userKey });

      const user = await this.users.document(userKey);

      // If customSettings exists, merge it back into the user object
      // for backward compatibility with clients that expect custom sections
      // at the top level (e.g., muslimPreferences, christianPreferences, etc.)
      if (user.customSettings && typeof user.customSettings === 'object') {
        logger.debug('UserProfileService.merging_custom_settings', {
          userKey,
          customSettingsKeys: Object.keys(user.customSettings)
        });

        // Merge each custom setting back to the top level
        // This ensures clients can access data via user.muslimPreferences directly
        for (const key in user.customSettings) {
          if (!user[key]) {
            user[key] = user.customSettings[key];
            logger.debug('UserProfileService.merged_custom_key', { userKey, key });
          }
        }
      }

      logger.info('UserProfileService.user_profile_retrieved', {
        userKey,
        returnedKeys: Object.keys(user),
        hasCustomSettings: !!user.customSettings,
        durationMs: Date.now() - startTime
      });
      return user;
    } catch (error) {
      logger.error('UserProfileService.get_user_profile_failed', {
        userKey,
        error: error.message,
        stack: error.stack,
        durationMs: Date.now() - startTime
      });
      throw error;
    }
  }

  async userExists(userKey) {
    const startTime = Date.now();
    try {
      logger.debug('UserProfileService.check_user_exists', { userKey });

      await this.users.document(userKey);
      logger.debug('UserProfileService.user_exists', { userKey, durationMs: Date.now() - startTime });
      return true;
    } catch (error) {
      if (error.code === 404) {
        logger.debug('UserProfileService.user_not_exists', { userKey });
        return false;
      }
      logger.error('UserProfileService.check_user_exists_failed', {
        userKey,
        error: error.message,
        stack: error.stack,
        durationMs: Date.now() - startTime
      });
      throw error;
    }
  }

  async process(userKey, profileData, files) {
    const startTime = Date.now();
    logger.info('UserProfileService.process_profile_data_start', { userKey, incomingKeys: Object.keys(profileData) });

    if (typeof profileData === 'string') {
      try {
        profileData = JSON.parse(profileData);
      } catch (error) {
        logger.error('UserProfileService.parse_profile_data_failed', { userKey, error: error.message });
        profileData = {};
      }
    }

    const processedData = {};

    // Step 1: Copy all data from profileData to processedData (except _key)
    // This ensures ALL sections are preserved, including custom ones
    for (const key in profileData) {
      if (key !== '_key') {
        processedData[key] = profileData[key];
        logger.debug('UserProfileService.copied_key_to_processed', { userKey, key, dataType: typeof profileData[key] });
      }
    }

    // Step 2: Known sections for file handling only — the shared constant is
    // also the GDPR erasure nuller's source, so a section added there is
    // written here AND erased on account deletion.
    const sections = GOV_PROFILE_SECTIONS;

    // Step 3: Handle file uploads only for known sections
    for (const section of sections) {
      if (!processedData[section]) continue;

      if (files && (Array.isArray(files) || typeof files === 'object')) {
        const fileArray = Array.isArray(files) ? files : Object.values(files);

        for (const file of fileArray) {
          const fileNameParts = (file.fieldname || file.name || '').split('-');
          if (fileNameParts.length >= 2 && fileNameParts[0] === section) {
            const fieldName = fileNameParts[1];
            try {
              const fileUrl = await this.storeFile(file, userKey, `${section}-${fieldName}`);
              if (fileUrl) {
                processedData[section][`${fieldName}Url`] = fileUrl;
                logger.info('UserProfileService.file_stored', {
                  userKey,
                  section,
                  fieldName,
                  fileUrl
                });
              }
            } catch (error) {
              logger.error('UserProfileService.store_file_failed', {
                userKey,
                section,
                fieldName,
                error: error.message
              });
            }
          }
        }
      }
    }

    // Step 4: Identify and aggregate custom/unknown sections into customSettings
    // This provides a generic way for any application to extend user profile data
    const knownSections = new Set([...sections, '_key', 'createdAt', 'updatedAt', 'email']);

    const customSettings = {};
    for (const key in profileData) {
      if (!knownSections.has(key) && key !== '_key' && key !== 'customSettings') {
        // Include any object-type data that's not a known section
        if (profileData[key] !== null && typeof profileData[key] === 'object') {
          customSettings[key] = profileData[key];
          logger.debug('UserProfileService.added_to_custom_settings', { userKey, customKey: key });
        }
      }
    }

    // Step 5: If there are custom settings, store them under customSettings key
    if (Object.keys(customSettings).length > 0) {
      processedData.customSettings = customSettings;
      logger.info('UserProfileService.custom_settings_aggregated', {
        userKey,
        customSettingsKeys: Object.keys(customSettings),
        durationMs: Date.now() - startTime
      });
    }

    logger.info('UserProfileService.process_profile_data_completed', {
      userKey,
      processedKeys: Object.keys(processedData),
      customSettingsCount: Object.keys(customSettings).length,
      durationMs: Date.now() - startTime
    });
    return processedData;
  }

  async storeFile(file, userKey, fieldName) {
    const startTime = Date.now();
    try {
      logger.debug('UserProfileService.store_file_start', { userKey, fieldName });

      const fileExt = path.extname(file.originalname || file.name || 'unknown');
      const fileName = `${fieldName}-${Date.now()}${fileExt}`;

      let content;
      if (file.buffer) content = file.buffer;
      else if (file.path) content = await this.fileStore.read(file.path);
      else throw new Error('Unsupported file object format');

      const { key, createdDir } = await this.fileStore.write(userKey, fileName, content);
      // The directory is the key's parent; the adapter owns the fs, the service the log.
      if (createdDir) {
        logger.info('UserProfileService.created_user_directory', {
          userKey,
          path: path.resolve(this.uploadDir, path.dirname(key))
        });
      }
      const fileUrl = `/Uploads/${key}`;
      logger.info('UserProfileService.file_stored_success', {
        userKey,
        fieldName,
        fileUrl,
        durationMs: Date.now() - startTime
      });
      return fileUrl;
    } catch (error) {
      logger.error('UserProfileService.store_file_failed', {
        userKey,
        fieldName,
        error: error.message,
        stack: error.stack,
        durationMs: Date.now() - startTime
      });
      return null;
    }
  }

  async deleteUserFiles(userKey) {
    const startTime = Date.now();

    logger.info('UserProfileService.delete_user_files_start', { userKey });

    const { removed } = await this.fileStore.removeUserFiles(userKey);
    if (removed) {
      logger.info('UserProfileService.user_directory_deleted', {
        userKey,
        durationMs: Date.now() - startTime
      });
    } else {
      logger.debug('UserProfileService.no_user_directory_found', { userKey });
    }
  }

  /**
   * Reset user profile data while preserving essential account information,
   * and purge the user's server-side chat history (#1473). The two
   * post-commit cleanups (uploaded files, chat history) live HERE, beside
   * each other — one layer, one contract: a cleanup failure after a
   * committed reset must not answer 500 for a reset that happened; it
   * surfaces through the matching flag.
   * @param {string} userKey - User ID
   * @param {string|null} issSub - The caller's iss_sub (the chat purge's
   *   queries-leg owner filter; the reset preserves iss_sub on the document)
   * @returns {Promise<Object>} Result with preserved fields count and the
   *   filesDeletionFailed / chatDeletionFailed flags
   */
  async resetUserData(userKey, issSub = null) {
    const startTime = Date.now();
    try {
      logger.info('UserProfileService.reset_user_data_start', { userKey });

      // Preserve the system-managed fields (RESET_PRESERVED_FIELDS): losing
      // iss_sub/email would make the provisioning UPSERT miss this document
      // on next login and INSERT a husk duplicate; losing the audit markers
      // would destroy soft-delete/GDPR state. The client preference fields
      // (USER_PREFERENCE_FIELDS) are kept too: they are the user's
      // look-and-feel, not profile data — the mobile client reverts its
      // notification toggles and language if the reset drops them. The
      // preserve set is computed SERVER-SIDE (KEEP on the live document) and
      // the REPLACE is atomic with the read — a system write landing in a
      // client-side read→write window can no longer be clobbered by a stale
      // snapshot. updatedAt is excluded from the preserve set and bumped by
      // the query itself. The stored document is read server-side too —
      // getUserProfile() promotes customSettings sub-keys to the top level,
      // and a promoted user-supplied value must never be preserved as a
      // system-managed identity field.
      const preserveFields = RESET_PRESERVED_FIELDS.filter((field) => field !== 'updatedAt');
      // The atomic KEEP+REPLACE is the connector's.
      const fieldsPreserved = await this.profileStore.resetProfileKeeping(userKey, preserveFields);
      // The preserve SET is static; which of its fields the document actually
      // carried is decided server-side by KEEP — so this log reports the set
      // definition, not per-document carried fields.
      logger.debug('UserProfileService.preserve_set', {
        userKey,
        size: preserveFields.length
      });
      logger.info('UserProfileService.user_document_replaced', { userKey });

      // Files are removed only after the write succeeded — a failed reset
      // must not have already destroyed the user's uploads. A deletion
      // failure after a committed write must not answer 500 for a reset
      // that already happened: warn and report success with a flag so the
      // caller knows files may remain on disk.
      let filesDeletionFailed = false;
      try {
        await this.deleteUserFiles(userKey);
      } catch (fileError) {
        filesDeletionFailed = true;
        logger.warn('UserProfileService.user_files_deletion_failed_after_reset', {
          userKey,
          error: fileError.message
        });
      }

      // The chat purge is the second post-commit cleanup (#1473), the same
      // warn-and-report shape as the files removal above.
      let chatDeletionFailed = false;
      try {
        await chatHistoryService.purgeChatData(userKey, issSub);
      } catch (chatError) {
        chatDeletionFailed = true;
        logger.warn('UserProfileService.chat_history_deletion_failed_after_reset', {
          userKey,
          error: chatError.message
        });
      }

      logger.info('UserProfileService.reset_user_data_completed', {
        userKey,
        fieldsPreserved,
        filesDeletionFailed,
        chatDeletionFailed,
        durationMs: Date.now() - startTime
      });
      return {
        userKey,
        fieldsPreserved,
        filesDeletionFailed,
        chatDeletionFailed,
        success: true
      };
    } catch (error) {
      // Only a 404 is an ordinary miss here.
      if (isNotFound(error)) {
        // A missing user is an ordinary 404 — warn, not error-grade with stack
        logger.warn('UserProfileService.reset_user_data_not_found', { userKey, error: error.message });
      } else {
        logger.error('UserProfileService.reset_user_data_failed', {
          userKey,
          error: error.message,
          stack: error.stack,
          durationMs: Date.now() - startTime
        });
      }
      throw error;
    }
  }
}

// Singleton instance
const instance = new UserProfileService();
module.exports = instance;
