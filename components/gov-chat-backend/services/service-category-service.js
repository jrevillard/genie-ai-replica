require('dotenv').config();
const { aql } = require('arangojs');
const { logger, dbService, isExpectedAbsence } = require('../shared-lib');
const { NotFoundError, ValidationError, isClientError } = require('../middleware/errors');

class ServiceCategoryService {
  constructor() {
    logger.info('ServiceCategoryService constructor called');
    this.db = null;
    this.serviceCategories = null;
    this.services = null;
    this.categoryServices = null;
    this.serviceCategoryTranslations = null;
    this.serviceTranslations = null;
    this.initialized = false;
  }

  async init() {
    if (this.initialized) {
      logger.debug('ServiceCategoryService already initialized, skipping');
      return;
    }
    try {
      this.db = await dbService.getConnection('default');
      this.serviceCategories = this.db.collection('serviceCategories');
      this.services = this.db.collection('services');
      this.categoryServices = this.db.collection('categoryServices');
      this.serviceCategoryTranslations = this.db.collection('serviceCategoryTranslations');
      this.serviceTranslations = this.db.collection('serviceTranslations');
      this.initialized = true;
      logger.info('ServiceCategoryService initialized successfully with translation collections');
    } catch (error) {
      logger.error(`Error initializing ServiceCategoryService: ${error.message}`, { stack: error.stack });
      throw error;
    }
  }

  /**
   * Creates a single service under a category with its translations.
   * @param {String} categoryKey - The _key of the parent category.
   * @param {Object} payload - The service data { nameEN, translations }.
   * @returns {Promise<Object>} The newly created service document.
   */
  async createServiceWithTranslations(categoryKey, payload) {
    await this.init();
    try {
      if (!payload.nameEN || typeof payload.nameEN !== 'string' || payload.nameEN.trim() === '') {
        throw new ValidationError('nameEN is required and must be a non-empty string');
      }
      // Validate before any write: a rejected payload must not leave a
      // half-created service (or its category edge) behind. The parent
      // category must exist too — the edge save would otherwise fail after
      // the service document was already written. Direct document read (not
      // categoryExists) so a DB outage surfaces as 5xx, not a fake 404.
      await this._documentOr404(this.serviceCategories, categoryKey, 'Category');
      this._validateTranslationsPayload(payload.translations);
      this._validateReplaceTranslations(payload);
      logger.info(`Creating service "${payload.nameEN}" under category ${categoryKey}`);

      // 1. Get the current maximum order number for services IN THIS CATEGORY
      const cursor = await this.db.query(aql`
        FOR edge IN categoryServices
          FILTER edge._from == ${'serviceCategories/' + categoryKey}
          COLLECT AGGREGATE maxOrder = MAX(edge.order)
          RETURN maxOrder
      `);
      const maxOrder = (await cursor.next()) || 0;
      const newOrder = maxOrder + 1;
      logger.info(`Determined new service order: ${newOrder}`);

      // 2. Create the main service document
      const serviceDoc = {
        categoryId: categoryKey,
        nameEN: payload.nameEN.trim()
      };
      const newService = await this.services.save(serviceDoc);
      logger.info(`Service document created with key: ${newService._key}`);

      // 3. Create the edge with the correct order
      const edgeDoc = {
        _from: `serviceCategories/${categoryKey}`,
        _to: `services/${newService._key}`,
        order: newOrder // Set the correct order here
      };
      await this.categoryServices.save(edgeDoc);
      logger.info(`Edge created from category ${categoryKey} to service ${newService._key} with order ${newOrder}`);

      // 4. Save all translations — via the update path, with the replace
      // flag STRIPPED (#2226): a create has nothing to replace, so creation
      // can never destroy a row no matter what the caller sent.
      await this.updateServiceWithTranslations(newService._key, { ...payload, replaceTranslations: undefined });

      return newService;
    } catch (error) {
      this._rethrowFailure(error, `Error creating service under category ${categoryKey}`);
    }
  }

  /**
   * Validates the translations array of a write payload BEFORE any mutation.
   * The update paths are upsert-then-GC: a malformed entry that only
   * surfaces mid-write would leave stale rows behind (the GC pass that
   * removes them never runs), so the whole array is checked up front and
   * bad entries reject the request.
   * @param {*} translations - The payload translations array (optional).
   */
  _validateTranslationsPayload(translations) {
    if (translations === undefined || translations === null) {
      return;
    }
    if (!Array.isArray(translations)) {
      throw new ValidationError('translations must be an array of {languageCode, translation}');
    }
    const seenLocales = new Set();
    for (let i = 0; i < translations.length; i++) {
      const trans = translations[i];
      if (
        !trans ||
        typeof trans !== 'object' ||
        typeof trans.languageCode !== 'string' ||
        !trans.languageCode.trim() ||
        typeof trans.translation !== 'string' ||
        !trans.translation.trim()
      ) {
        const keys = trans && typeof trans === 'object' ? Object.keys(trans).join(',') : typeof trans;
        throw new ValidationError(
          `Translation entry ${i} has an unexpected shape (expected {languageCode, translation}, got keys: ${keys})`
        );
      }
      const locale = this._normalizeLocale(trans.languageCode);
      // Same normalized code = same stored _key: the second entry would
      // UPSERT onto the first row's key and silently replace it — hence
      // the rejection.
      if (seenLocales.has(locale)) {
        throw new ValidationError(`Duplicate languageCode '${locale}' in translations`);
      }
      // The English name is owned by the nameEN field of the same payload;
      // an EN entry here would silently overwrite it and desync the parent.
      if (locale === 'EN') {
        throw new ValidationError("translations must not include 'EN' — the English name is owned by nameEN");
      }
      seenLocales.add(locale);
    }
  }

  /**
   * Validates the `replaceTranslations` flag of a write payload (#2226).
   *
   * The flag is the ONLY way to remove a language, so it must mean exactly
   * one thing: "the rows this payload does not name are removed". A replace
   * without the array it replaces with is a contradiction — it would read
   * as "remove everything that is not in a payload that says nothing" —
   * so it is rejected instead of guessed.
   *
   * @param {Object} payload - The write payload { translations, replaceTranslations }.
   */
  _validateReplaceTranslations(payload) {
    const flag = payload.replaceTranslations;
    if (flag === undefined || flag === null) {
      return;
    }
    if (typeof flag !== 'boolean') {
      throw new ValidationError('replaceTranslations must be a boolean');
    }
    if (flag && !Array.isArray(payload.translations)) {
      throw new ValidationError(
        'replaceTranslations requires a translations array — a replace needs the set it replaces with'
      );
    }
  }

  /**
   * Normalizes a language code to its stored form. The storage key of a
   * translation is `${ownerKey}_${LOCALE}`, so the validator's duplicate
   * detection and the document builder MUST normalize identically.
   * @param {String} code - The raw language code.
   * @returns {String} The uppercased, trimmed code.
   */
  _normalizeLocale(code) {
    return code.trim().toUpperCase();
  }

  /**
   * Builds a translation document for the given owner (category or service).
   * The timestamps are NOT set here: they are assigned by the UPSERT write
   * (`_upsertTranslations`), which must set `createdAt` only on INSERT so
   * the creation timestamp of an existing row survives every edit.
   * @param {String} ownerKey - The _key of the owning category or service.
   * @param {String} fkField - The foreign-key field name ('serviceCategoryId' or 'serviceId').
   * @param {Object} trans - A validated {languageCode, translation} entry.
   * @returns {Object} The translation document to upsert.
   */
  _buildTranslationDoc(ownerKey, fkField, trans) {
    const transLocale = this._normalizeLocale(trans.languageCode);
    return {
      _key: `${ownerKey}_${transLocale}`,
      [fkField]: ownerKey,
      languageCode: transLocale,
      translation: trans.translation.trim(),
      isActive: true
    };
  }

  /**
   * Upserts the translations of an owner (category or service) — the
   * ENGLISH row first, then every non-EN entry of the payload — in ONE
   * round trip, and removes the rows the payload no longer carries in a
   * second one.
   *
   * The upsert sets `createdAt` only on INSERT; UPDATE refreshes only
   * `translation`, `isActive` and `updatedAt`, so the creation timestamp
   * of an existing row survives every edit of its owner. Rows are
   * identified by their stored `_key` (`${ownerKey}_${LOCALE}`): a row
   * kept under any other key is not matched by the UPDATE branch and is
   * removed by the GC pass.
   *
   * MERGE BY DEFAULT (#2226). The GC pass — the removal of the rows the
   * payload does not carry — runs ONLY on an explicit replace
   * (`replaceTranslations: true`). A write that carries SOME of the
   * languages used to DELETE every other language of the owner, silently: a
   * writer that did not know about a language destroyed it. Two real losses
   * on 2026-11-30 (a scripted localization sweep, then a rename through the
   * admin UI) took the knowledge hierarchy from 14 languages to 2 on every
   * node, with no error anywhere.
   *
   * The contract:
   * - `translations` omitted or null → the EN row is upserted (it carries
   *   the payload's nameEN), nothing else is touched, no GC pass.
   * - `translations` present → those rows are upserted; the rows the
   *   payload does not name are LEFT ALONE (the merge).
   * - `replaceTranslations: true` → the rows the payload does not name are
   *   removed (the old replace-all). An empty array with the flag is the
   *   clear-all.
   *
   * THE ATOMICITY WINDOW, accepted and documented: the upsert and the GC
   * pass are TWO queries — a DB failure between them leaves the dropped
   * rows behind until the owner's next successful replace-save (the
   * window is on the replace path only: a merge never removes). The
   * single-statement direction is closed by the engine, not by preference:
   * ArangoDB refuses any same-statement shape that reads the collection
   * after (or around) the UPSERT — the UPSERT's own UPDATE branch counts
   * as a read — with errorNum 1579 (« access after data-modification »),
   * verified live against 3.12.14 on every arrangement (read-then-write,
   * eagerly-materialised candidates, write-then-read). A
   * `db.transaction` is the heavier fix. Revisit trigger: an ArangoDB
   * relaxing the 1579 rule.
   *
   * The caller has already validated the entries (shape, duplicates, EN)
   * BEFORE any mutation — this helper must only ever see valid rows.
   * @param {Object} collection - The ArangoDB translation collection handle.
   * @param {String} fkField - The foreign-key field name ('serviceCategoryId' or 'serviceId').
   * @param {String} ownerKey - The _key of the owning category or service.
   * @param {Array|null|undefined} translations - Validated {languageCode, translation}
   *   entries. `null` is accepted as a third spelling of "leave untouched":
   *   like an omitted field, it writes no payload row (the English row
   *   still is) and runs no GC pass.
   * @param {String} englishName - The English name (the payload's nameEN), stored as the EN row.
   * @param {Boolean} replace - TRUE to remove the rows the payload does not
   *   carry (the explicit replace). FALSE (the default) merges.
   */
  async _upsertTranslations(collection, fkField, ownerKey, translations, englishName, replace = false) {
    const now = new Date().toISOString();
    const docs = [
      this._buildTranslationDoc(ownerKey, fkField, { languageCode: 'EN', translation: englishName })
    ].concat((translations || []).map((trans) => this._buildTranslationDoc(ownerKey, fkField, trans)));

    await this.db.query(aql`
      FOR doc IN ${docs}
        UPSERT { _key: doc._key }
          INSERT MERGE(doc, { createdAt: ${now}, updatedAt: ${now} })
          UPDATE { translation: doc.translation, isActive: true, updatedAt: ${now} }
          IN ${collection}
    `);
    logger.info(`Upserted ${docs.length} translations for ${fkField} ${ownerKey}`);

    // The GC pass is the DESTRUCTIVE half, and it runs ONLY on an
    // explicit replace (#2226). A merge never removes a row.
    if (replace) {
      const keys = docs.map((doc) => doc._key);
      await this.db.query(aql`
        FOR trans IN ${collection}
          FILTER trans[${fkField}] == ${ownerKey}
          FILTER trans._key NOT IN ${keys}
          REMOVE trans IN ${collection}
      `);
    }
  }

  /**
   * Updates a single service and its translations.
   * @param {String} serviceKey - The _key of the service to update.
   * @param {Object} payload - The service data { nameEN, translations }.
   * @returns {Promise<Object>} The result of the update operation.
   */
  async updateServiceWithTranslations(serviceKey, payload) {
    await this.init();
    try {
      // Existence first: an unknown id must answer 404 even when the
      // payload is also malformed. Validation still runs before any write.
      await this._documentOr404(this.services, serviceKey, 'Service');
      if (!payload.nameEN || typeof payload.nameEN !== 'string' || payload.nameEN.trim() === '') {
        throw new ValidationError('nameEN is required and must be a non-empty string');
      }
      this._validateTranslationsPayload(payload.translations);
      this._validateReplaceTranslations(payload);
      const nameEN = payload.nameEN.trim();
      logger.info(`Updating service ${serviceKey} with name "${nameEN}"`);

      // 2. Keep nameEN in sync on the parent service document BEFORE the
      // translation write: the GC pass removes rows, so a failure after it
      // must not leave the payload's dropped rows already gone while the
      // parent still carries the old name.
      await this.services.update(serviceKey, { nameEN });

      // 3. Upsert the English translation beside the payload's rows in one
      // round trip. The rows the payload does not carry are removed ONLY
      // on an explicit replace (#2226) — a partial write merges.
      // nameEN stays the SSOT of the EN row — see _upsertTranslations for
      // the merge-vs-replace contract.
      await this._upsertTranslations(
        this.serviceTranslations,
        'serviceId',
        serviceKey,
        payload.translations,
        nameEN,
        payload.replaceTranslations === true
      );

      return { _key: serviceKey, status: 'updated' };
    } catch (error) {
      // A document deleted between the existence check and the update
      // raises a raw driver 404 (no statusCode — the global middleware
      // would render it a 500). Classify by the canonical predicate, the
      // same race deleteService classifies.
      this._absenceOrRethrow(error, 'Service', serviceKey, `Error updating service ${serviceKey}`);
    }
  }

  /**
   * Loads a document, converting an arangojs not-found error (which carries
   * `code: 404` but no HTTP statusCode, so the global error middleware would
   * answer 500) into a typed NotFoundError. Non-absence errors propagate.
   *
   * The verdict comes from the canonical absence classifier
   * (components/shared/lib/arango-absence.js), NOT from the HTTP status: a
   * missing COLLECTION also answers 404 (errorNum 1203), and reporting that
   * as "no such document" would render a broken deployment as an empty
   * result.
   * @param {Object} collection - The ArangoDB collection handle.
   * @param {String} key - The document _key.
   * @param {String} label - Resource label for the error message.
   * @returns {Promise<Object>} The document.
   */
  async _documentOr404(collection, key, label) {
    let document;
    try {
      document = await collection.document(key);
    } catch (error) {
      if (isExpectedAbsence(error)) {
        throw new NotFoundError(`${label} ${key} not found`);
      }
      throw error;
    }
    // Belt-and-braces: the arangojs driver raises an absence error, which the
    // catch above turns into this same NotFoundError. The guard stays because a
    // driver that resolved an absence silently would report it as an existing
    // record.
    if (!document) {
      throw new NotFoundError(`${label} ${key} not found`);
    }
    return document;
  }

  /**
   * Rethrows a failure caught on a service-category path, logging it only
   * when it is a genuine fault.
   *
   * A typed client error (an AppError below 500 — the 404 of an unknown id,
   * the 400 of a malformed payload) is an EXPECTED OUTCOME, not a fault: it
   * is NOT logged here — the route layer logs it once, at warn grade and
   * without a stack, and answers it. Any other error is a genuine fault: it
   * is logged at error grade, with its stack.
   *
   * The grading is `isClientError` (middleware/errors.js) — one predicate,
   * so the layers cannot drift apart on what counts as an outcome.
   *
   * The contract this leaves to the caller: a client error carries NO log
   * line from the service, so whoever catches it must log it. The router
   * does (one warn line, with the request context); the analytics service
   * does (in its own catch block). A caller that swallowed the error
   * instead would leave no trace — the service deliberately does not log
   * it a second time, because the point of the split is ONE line per
   * outcome.
   *
   * A genuine fault costs two error-grade lines today: this one and the
   * global error middleware's. Settling which layer owns it is a
   * repo-wide decision, not one this file makes alone.
   * @param {Error} error - The caught error.
   * @param {String} context - Log context of the failing operation.
   */
  _rethrowFailure(error, context) {
    if (!isClientError(error)) {
      logger.error(`${context}: ${error.message}`, { stack: error.stack });
    }
    throw error;
  }

  /**
   * Classifies a failure caught on a service-category path and rethrows it.
   *
   * An EXPECTED ABSENCE (the row is simply not there, per the canonical
   * predicate) is re-raised as a typed NotFoundError: the raw driver 404
   * carries no statusCode, so the global error middleware would render it
   * a 500. Every other failure is rethrown unchanged — a genuine fault is
   * logged, an expected client outcome is not (see _rethrowFailure).
   *
   * An already-typed client error (`isClientError`) is rethrown as it is:
   * the driver predicate reads raw driver errors, and a typed error that
   * happened to carry its text would be rebuilt with its real message
   * lost — a 400 would even become a 404.
   *
   * @param {Error} error - The caught error.
   * @param {String} label - Resource label ('Service', 'Category').
   * @param {String} key - The _key of the resource.
   * @param {String} context - Log context of the failing operation.
   */
  _absenceOrRethrow(error, label, key, context) {
    // Any already-typed client error is the verdict: the driver predicate
    // must not re-grade it (its last-resort rule reads a bare message, so
    // a typed error that happened to carry the text "no match" would be
    // rebuilt and its real message lost).
    if (isClientError(error)) {
      throw error;
    }
    if (isExpectedAbsence(error)) {
      // The race verdict rides on the typed error: without it, "vanished
      // between the check and the write" and "never existed" are
      // indistinguishable in the logs.
      const absence = new NotFoundError(`${label} ${key} not found`);
      absence.cause = error;
      throw absence;
    }
    this._rethrowFailure(error, context);
  }

  /**
   * Check if a category exists
   * @param {String} categoryKey - Category key
   * @returns {Promise<Boolean>} True if the category exists
   * @throws {Error} Real faults (a missing collection, a DB outage) — the
   *   caller's error path turns them into 5xx; only an expected absence
   *   answers false.
   */
  async categoryExists(categoryKey) {
    if (!categoryKey) {
      logger.warn('Invalid category key provided');
      return false;
    }
    try {
      await this.init();
      logger.info(`Checking if category ${categoryKey} exists`);
      // The absence verdict comes from _documentOr404: it classifies a
      // missing row, the 3.12 no-match and the undefined-resolving adapter
      // as a typed NotFoundError, and rethrows every real fault (a missing
      // collection, a DB outage) untouched. A missing COLLECTION also
      // answers HTTP 404 (errorNum 1203), and reporting that as "no such
      // category" would render a broken deployment as an ordinary missing
      // resource.
      await this._documentOr404(this.serviceCategories, categoryKey, 'Category');
      logger.info(`Category existence check successful: ${categoryKey} exists`);
      return true;
    } catch (error) {
      if (error instanceof NotFoundError) {
        logger.info(`Category existence check: ${categoryKey} does not exist`);
        return false;
      }
      logger.error(`Error checking if category ${categoryKey} exists: ${error.message}`, { stack: error.stack });
      throw error;
    }
  }

  /**
   * Get all categories with their services (for public-facing components)
   * @param {String} locale - Locale code (e.g., 'en', 'fr', 'sw')
   * @returns {Promise<Array>} Categories with their services, each carrying
   *   the display name (`name` — the localized translation, or the ENGLISH
   *   one when the locale has no translation) and the ENGLISH name
   *   (`nameEN` — the English translation row, or the entity document's own
   *   `nameEN` when there is no row) the filter wire speaks.
   */
  async getAllCategoriesWithServices(locale = 'en') {
    await this.init();
    try {
      const upperLocale = locale.toUpperCase();
      logger.info(`Fetching all categories with services for locale ${upperLocale}`);

      // The tree carries BOTH spellings of every entity: the name the UI
      // displays, and the ENGLISH translation the retrieval corpus filters
      // on. English is the SSOT of the filter wire — a client that sent a
      // localized name would scope against labels no chunk carries. The
      // DISPLAY name is the locale's translation when there is one and the
      // ENGLISH one otherwise: an entity with no translation in the active
      // locale is still named and offered, and the label the user reads is
      // the label that scopes the query. Both spellings come out of ONE
      // translation pass per entity — the dataprep walks this tree once
      // per ingest.
      const localeCode = upperLocale.toLowerCase();
      const query = aql`
      FOR category IN serviceCategories
        SORT category.order ASC
        LET categoryTranslations = (
          FOR trans IN serviceCategoryTranslations
            FILTER trans.serviceCategoryId == category._key
            FILTER LOWER(trans.languageCode) IN [ ${localeCode}, 'en' ]
            RETURN { code: LOWER(trans.languageCode), translation: trans.translation }
        )
        LET categoryTranslation = FIRST(
          FOR t IN categoryTranslations
            FILTER t.code == ${localeCode}
            RETURN t.translation
        )
        LET categoryTranslationEN = FIRST(
          FOR t IN categoryTranslations
            FILTER t.code == 'en'
            RETURN t.translation
        )
        // The EN translation row is the SSOT; the document's cached nameEN
        // is the FALLBACK for an entity seeded outside the write path (the
        // taxonomy seed script writes the document field and no translation
        // row at all) — the same resolution the admin tree applies, and the
        // one the corpus's own EN lookup applies. The write path keeps the
        // two in sync, so the fallback can only fill a missing row with
        // the very text the row would have carried. A BLANK row counts as
        // no row: a blank name is the very symptom this tree must not
        // publish.
        LET categoryNameEN = LENGTH(TRIM(categoryTranslationEN)) > 0
            ? categoryTranslationEN
            : (LENGTH(TRIM(category.nameEN)) > 0 ? category.nameEN : null)
        // The DISPLAY name: the locale's translation when there is one, the
        // ENGLISH one otherwise. An entity with neither keeps a null name —
        // it has nothing to show and nothing to scope on.
        LET categoryName = LENGTH(TRIM(categoryTranslation)) > 0 ? categoryTranslation : categoryNameEN
        LET services = (
          FOR edge IN categoryServices
            FILTER edge._from == category._id
            FOR service IN services
              FILTER service._id == edge._to
              LET serviceTranslations = (
                FOR trans IN serviceTranslations
                  FILTER trans.serviceId == service._key
                  FILTER LOWER(trans.languageCode) IN [ ${localeCode}, 'en' ]
                  RETURN { code: LOWER(trans.languageCode), translation: trans.translation }
              )
              LET serviceTranslation = FIRST(
                FOR t IN serviceTranslations
                  FILTER t.code == ${localeCode}
                  RETURN t.translation
              )
              LET serviceTranslationEN = FIRST(
                FOR t IN serviceTranslations
                  FILTER t.code == 'en'
                  RETURN t.translation
              )
              // The same EN resolution the category gets.
              LET serviceNameEN = LENGTH(TRIM(serviceTranslationEN)) > 0
                  ? serviceTranslationEN
                  : (LENGTH(TRIM(service.nameEN)) > 0 ? service.nameEN : null)
              // And the same DISPLAY name: the locale's translation when
              // there is one, the ENGLISH one otherwise — a service with
              // no translation in the active locale stays offered.
              LET serviceName = LENGTH(TRIM(serviceTranslation)) > 0 ? serviceTranslation : serviceNameEN
              SORT edge.order ASC
              // The KEY travels with the spellings: a client identifies a
              // service by it, never by a name — neither spelling is
              // unique inside a category.
              RETURN { _key: service._key, name: serviceName, nameEN: serviceNameEN }
        )
        RETURN {
          catKey: category._key,
          name: categoryName,
          nameEN: categoryNameEN,
          children: services
        }
    `;

      const cursor = await this.db.query(query);
      const categories = await cursor.all();
      logger.info(`Categories with services retrieved successfully: ${categories.length} categories`);

      return categories;
    } catch (error) {
      this._rethrowFailure(error, 'Error getting all categories with services');
    }
  }

  // Add this new method to your ServiceCategoryService class

  /**
   * Get all categories with DETAILED services for the admin panel
   * @param {String} locale - Locale code (e.g., 'en', 'fr', 'sw')
   * @returns {Promise<Array>} Categories with detailed service objects,
   *   each carrying the localized display name (`name` — the admin panel
   *   keys its label map by it) and the ENGLISH name (`nameEN` — the
   *   English translation row, or the entity document's own `nameEN` when
   *   there is no row) the filter wire speaks
   */
  async getAdminAllCategoriesWithServices(locale = 'en') {
    await this.init();
    try {
      const upperLocale = locale.toUpperCase();
      logger.info(`Fetching all categories with DETAILED services for admin panel, locale ${upperLocale}`);

      // The admin variant of getAllCategoriesWithServices: the category
      // level is the same, but the services subquery returns the entity KEY
      // (the hierarchy editor acts on entities) beside the wire spellings.
      // Both spellings come out of ONE translation pass per entity, the
      // same shape as the public tree: the hierarchy editor renames the
      // EN name, so the tree must publish it.
      const localeCode = upperLocale.toLowerCase();
      const query = aql`
          FOR category IN serviceCategories
              SORT category.order ASC
              LET categoryTranslations = (
                  FOR trans IN serviceCategoryTranslations
                      FILTER trans.serviceCategoryId == category._key
                      FILTER LOWER(trans.languageCode) IN [ ${localeCode}, 'en' ]
                      RETURN { code: LOWER(trans.languageCode), translation: trans.translation }
              )
              LET categoryTranslation = FIRST(
                  FOR t IN categoryTranslations
                      FILTER t.code == ${localeCode}
                      RETURN t.translation
              )
              LET categoryTranslationEN = FIRST(
                  FOR t IN categoryTranslations
                      FILTER t.code == 'en'
                      RETURN t.translation
              )
              // The EN translation row is the SSOT; the document's cached
              // nameEN is the FALLBACK for an entity seeded outside the
              // write path (the taxonomy seed script writes the document
              // field and no translation row at all) — the same
              // resolution the corpus's own EN lookup applies. A BLANK
              // row counts as no row.
              LET categoryNameEN = LENGTH(TRIM(categoryTranslationEN)) > 0
                  ? categoryTranslationEN
                  : (LENGTH(TRIM(category.nameEN)) > 0 ? category.nameEN : null)
              // The DISPLAY name (name below) is the locale's translation,
              // and NOTHING else — the public tree falls back to the
              // ENGLISH name, the admin tree does not. The admin panel
              // keys its label map by this display name (the file's labels
              // ARE locale names), so an English fallback here would let
              // two entities share one key and file a label under the
              // wrong entity.
              LET services = (
                  FOR edge IN categoryServices
                      FILTER edge._from == category._id
                      FOR service IN services
                          FILTER service._id == edge._to
                          LET serviceTranslations = (
                              FOR trans IN serviceTranslations
                                  FILTER trans.serviceId == service._key
                                  FILTER LOWER(trans.languageCode) IN [ ${localeCode}, 'en' ]
                                  RETURN { code: LOWER(trans.languageCode), translation: trans.translation }
                          )
                          LET serviceTranslation = FIRST(
                              FOR t IN serviceTranslations
                                  FILTER t.code == ${localeCode}
                                  RETURN t.translation
                          )
                          LET serviceTranslationEN = FIRST(
                              FOR t IN serviceTranslations
                                  FILTER t.code == 'en'
                                  RETURN t.translation
                          )
                          LET serviceNameEN = LENGTH(TRIM(serviceTranslationEN)) > 0
                              ? serviceTranslationEN
                              : (LENGTH(TRIM(service.nameEN)) > 0 ? service.nameEN : null)
                          // The display name stays the locale's translation —
                          // the admin panel keys its label map by it (see
                          // the category level above).
                          SORT edge.order ASC
                          RETURN {
                              _key: service._key,
                              name: serviceTranslation,
                              nameEN: serviceNameEN
                          }
              )
              RETURN {
                  catKey: category._key,
                  name: categoryTranslation,
                  nameEN: categoryNameEN,
                  children: services
              }
      `;

      const cursor = await this.db.query(query);
      const categories = await cursor.all();
      logger.info(`Admin categories with detailed services retrieved successfully: ${categories.length} categories`);
      return categories;
    } catch (error) {
      this._rethrowFailure(error, 'Error getting all admin categories with services');
    }
  }

  /**
   * Get category with services by key
   * @param {String} categoryKey - Category key
   * @param {String} locale - Locale code (e.g., 'en', 'fr', 'sw')
   * @returns {Promise<Object>} Category with services
   */
  async getCategoryWithServices(categoryKey, locale = 'en') {
    await this.init();
    try {
      const upperLocale = locale.toUpperCase();
      logger.info(`Fetching category ${categoryKey} with services for locale ${upperLocale}`);
      if (!categoryKey) {
        logger.warn('Invalid category key provided');
        throw new Error('Invalid category key');
      }

      const query = aql`
        LET category = DOCUMENT(${`serviceCategories/${categoryKey}`})
        LET categoryTranslation = FIRST(
          FOR trans IN serviceCategoryTranslations
            FILTER trans.serviceCategoryId == category._key
            FILTER LOWER(trans.languageCode) == LOWER(${upperLocale})
            RETURN trans.translation
        )
        LET services = (
          FOR edge IN categoryServices
            FILTER edge._from == ${`serviceCategories/${categoryKey}`}
            FOR service IN services
              FILTER service._id == edge._to
              LET serviceTranslation = FIRST(
                FOR trans IN serviceTranslations
                  FILTER trans.serviceId == service._key
                  FILTER LOWER(trans.languageCode) == LOWER(${upperLocale})
                  RETURN trans.translation
              )
              SORT edge.order ASC
              RETURN serviceTranslation
        )
        // An unknown id must answer 404, not a row of null fields: without
        // this filter the projection emits exactly one shell row and the
        // absence below never fires.
        FILTER category != null
        RETURN {
          catKey: category._key,
          name: categoryTranslation,
          children: services
        }
      `;

      const cursor = await this.db.query(query);
      const result = await cursor.next();

      if (!result) {
        // No extra log line here: the typed NotFoundError below is logged
        // once by the route layer, which is the layer that knows the request.
        throw new NotFoundError(`Category ${categoryKey} not found`);
      }

      if (!result.name) {
        logger.warn(`Category ${categoryKey} has no translation in ${upperLocale}`);
      }

      logger.info(`Category with services retrieved successfully: ${categoryKey}`);
      return result;
    } catch (error) {
      this._rethrowFailure(error, `Error getting category ${categoryKey} with services`);
    }
  }

  /**
   * Delete a category and its services
   * @param {String} categoryKey - Category key
   * @returns {Promise<Object>} Deletion result
   */
  async deleteCategory(categoryKey) {
    try {
      logger.info(`Deleting category ${categoryKey} and all related data`);
      if (!categoryKey) {
        logger.warn('Invalid category key provided');
        throw new Error('Invalid category key');
      }

      // Delete all service translations for services in this category
      logger.info(`Deleting service translations for category ${categoryKey}`);
      await this.db.query(aql`
        FOR edge IN categoryServices
          FILTER edge._from == ${`serviceCategories/${categoryKey}`}
          LET service = DOCUMENT(edge._to)
          FOR trans IN serviceTranslations
            FILTER trans.serviceId == service._key
            REMOVE trans IN serviceTranslations
      `);

      // Delete the services' translation-graph edges (#1185) — BEFORE the
      // services themselves are removed, so the edges' `_from` anchors are
      // still resolvable: the graph must not keep links to translation
      // documents this delete removes.
      logger.info(`Deleting service translation edges for category ${categoryKey}`);
      await this.db.query(aql`
        FOR edge IN categoryServices
          FILTER edge._from == ${`serviceCategories/${categoryKey}`}
          LET service = DOCUMENT(edge._to)
          FOR tedge IN serviceTranslationsEdge
            FILTER tedge._from == service._id
            REMOVE tedge IN serviceTranslationsEdge
      `);

      // Delete all services and edges
      logger.info(`Deleting services and edges for category ${categoryKey}`);
      await this.db.query(aql`
        FOR edge IN categoryServices
          FILTER edge._from == ${`serviceCategories/${categoryKey}`}
          LET service = DOCUMENT(edge._to)
          REMOVE edge IN categoryServices
          REMOVE service IN services
      `);

      // Delete category translations
      logger.info(`Deleting category translations for category ${categoryKey}`);
      await this.db.query(aql`
        FOR trans IN serviceCategoryTranslations
          FILTER trans.serviceCategoryId == ${categoryKey}
          REMOVE trans IN serviceCategoryTranslations
      `);

      // Delete the category's own translation edges (#1185): the graph
      // must not keep links to the category translation documents just
      // removed above.
      logger.info(`Deleting category translation edges for ${categoryKey}`);
      await this.db.query(aql`
        FOR edge IN serviceCategoryTranslationsEdge
          FILTER edge._from == ${`serviceCategories/${categoryKey}`}
          REMOVE edge IN serviceCategoryTranslationsEdge
      `);

      // Delete the category itself
      const result = await this.serviceCategories.remove(categoryKey);
      logger.info(`Category deleted successfully: ${categoryKey}`);
      return result;
    } catch (error) {
      // The same race deleteService classifies: the category can vanish
      // between the caller's existence check and this remove.
      this._absenceOrRethrow(error, 'Category', categoryKey, `Error deleting category ${categoryKey}`);
    }
  }

  /**
   * Deletes a single service and its related data (translations, edges).
   * @param {String} serviceKey - The _key of the service to delete.
   * @returns {Promise<Object>} A confirmation object.
   */
  async deleteService(serviceKey) {
    await this.init();
    try {
      logger.info(`Deleting service ${serviceKey} and all related data`);
      if (!serviceKey) {
        throw new Error('Invalid service key provided');
      }

      // Absence is classified by the canonical predicate and raised typed:
      // a raw driver 404 carries `code` but no `statusCode`, so the global
      // error middleware would render it a 500.
      await this._documentOr404(this.services, serviceKey, 'Service');

      // 1. Delete all translations for this service
      await this.db.query(aql`
      FOR trans IN serviceTranslations
        FILTER trans.serviceId == ${serviceKey}
        REMOVE trans IN serviceTranslations
    `);
      logger.info(`Deleted translations for service ${serviceKey}`);

      // 1b. Delete the translation-graph edges pointing at this service's
      // translations (#1185): the graph must not keep links to the
      // translation documents step 1 just removed.
      await this.db.query(aql`
      FOR edge IN serviceTranslationsEdge
        FILTER edge._from == ${'services/' + serviceKey}
        REMOVE edge IN serviceTranslationsEdge
    `);
      logger.info(`Deleted translation edges for service ${serviceKey}`);

      // 2. Delete the edge connecting the category to this service
      await this.db.query(aql`
      FOR edge IN categoryServices
        FILTER edge._to == ${'services/' + serviceKey}
        REMOVE edge IN categoryServices
    `);
      logger.info(`Deleted edge for service ${serviceKey}`);

      // 3. Delete the service document itself
      await this.services.remove(serviceKey);
      logger.info(`Service document ${serviceKey} deleted successfully`);

      return { _key: serviceKey, status: 'deleted' };
    } catch (error) {
      // A document deleted between the existence check and the remove
      // raises a raw driver 404 (no statusCode — the global middleware
      // would render it a 500). Classify by the canonical predicate.
      this._absenceOrRethrow(error, 'Service', serviceKey, `Error deleting service ${serviceKey}`);
    }
  }

  /**
   * Search categories and services
   * @param {String} searchQuery - Search query string
   * @param {String} locale - Locale code (e.g., 'en', 'fr', 'sw')
   * @returns {Promise<Object>} Search results
   */
  async searchCategoriesAndServices(searchQuery, locale = 'en') {
    try {
      const upperLocale = locale.toUpperCase();
      logger.info(`Searching categories and services for query "${searchQuery}" in locale ${upperLocale}`);
      if (!searchQuery) {
        logger.info('No search query provided, returning empty results');
        return { categories: [], services: [] };
      }

      const lowerQuery = String(searchQuery).toLowerCase();

      const query = aql`
        LET matchingCategories = (
          FOR trans IN serviceCategoryTranslations
            FILTER LOWER(trans.languageCode) == LOWER(${upperLocale})
            FILTER LOWER(trans.translation) LIKE ${'%' + lowerQuery + '%'}
            LET category = DOCUMENT(CONCAT('serviceCategories/', trans.serviceCategoryId))
            FILTER category != null
            SORT category.order ASC
            RETURN {
              type: 'category',
              key: category._key,
              name: trans.translation
            }
        )

        LET matchingServices = (
          FOR trans IN serviceTranslations
            FILTER LOWER(trans.languageCode) == LOWER(${upperLocale})
            FILTER LOWER(trans.translation) LIKE ${'%' + lowerQuery + '%'}
            LET service = DOCUMENT(CONCAT('services/', trans.serviceId))
            FILTER service != null
            LET category = DOCUMENT(CONCAT('serviceCategories/', service.categoryId))
            LET categoryTrans = FIRST(
              FOR catTrans IN serviceCategoryTranslations
                FILTER catTrans.serviceCategoryId == service.categoryId
                FILTER LOWER(catTrans.languageCode) == LOWER(${upperLocale})
                RETURN catTrans.translation
            )
            // ONE ordering contract (#1184): the categoryServices edge is
            // the only writer of a service's order (the API write path
            // sets it there — see createServiceWithTranslations); a
            // service document carries no order of its own. Sorting on the
            // edge keeps this endpoint's per-category order identical to
            // the tree endpoints' instead of sorting on a field only the
            // seed script writes (null on API-created services, which
            // ArangoDB sorts before every number).
            LET serviceEdge = FIRST(
              FOR e IN categoryServices
                FILTER e._to == service._id
                RETURN e
            )
            SORT serviceEdge.order ASC
            RETURN {
              type: 'service',
              key: service._key,
              name: trans.translation,
              categoryKey: service.categoryId,
              categoryName: categoryTrans
            }
        )

        RETURN {
          categories: matchingCategories,
          services: matchingServices
        }
      `;

      const cursor = await this.db.query(query);
      const result = await cursor.next();
      logger.info(
        `Search completed successfully: ${result.categories.length} categories, ${result.services.length} services matching query`
      );
      return result;
    } catch (error) {
      logger.error(`Error searching categories and services for "${searchQuery}": ${error.message}`, {
        stack: error.stack
      });
      return { categories: [], services: [] };
    }
  }

  /**
   * Get all translations for a specific category
   * @param {String} categoryKey - The _key of the category
   * @returns {Promise<Array>} A list of translation objects (possibly empty
   *   — an existing category with no translation yet is a valid empty set)
   * @throws {NotFoundError} The category does not exist (typed 404, same
   *   contract as the write paths)
   */
  async getCategoryTranslations(categoryKey) {
    await this.init(); // Ensure service is initialized
    try {
      logger.info(`Fetching all translations for category: ${categoryKey}`);
      if (!categoryKey) {
        throw new ValidationError('Invalid category key provided');
      }

      // Typed 404 for an unknown id, matching the write paths for the same
      // id: "no translation yet" and "no such category" must not share a
      // 200 [] answer.
      await this._documentOr404(this.serviceCategories, categoryKey, 'Category');

      // Query to find all translations for the given serviceCategoryId
      const query = aql`
          FOR trans IN serviceCategoryTranslations
            FILTER trans.serviceCategoryId == ${categoryKey}
            RETURN {
              lang: LOWER(trans.languageCode),
              text: trans.translation
            }
        `;

      const cursor = await this.db.query(query); //
      const translations = await cursor.all();
      logger.info(`Found ${translations.length} translations for category ${categoryKey}`);
      return translations;
    } catch (error) {
      this._rethrowFailure(error, `Error fetching translations for category ${categoryKey}`);
    }
  }

  /**
   * Get all translations for a specific service
   * @param {String} serviceKey - The _key of the service
   * @returns {Promise<Array>} A list of translation objects (possibly empty
   *   — an existing service with no translation yet is a valid empty set)
   * @throws {NotFoundError} The service does not exist (typed 404, same
   *   contract as the write paths)
   */
  async getServiceTranslations(serviceKey) {
    await this.init(); // Ensure service is initialized
    try {
      logger.info(`Fetching all translations for service: ${serviceKey}`);
      if (!serviceKey) {
        throw new ValidationError('Invalid service key provided');
      }

      // Typed 404 for an unknown id, matching the write paths (see the
      // category read above).
      await this._documentOr404(this.services, serviceKey, 'Service');

      // Query to find all translations for the given serviceId
      const query = aql`
          FOR trans IN serviceTranslations
            FILTER trans.serviceId == ${serviceKey}
            RETURN {
              lang: LOWER(trans.languageCode),
              text: trans.translation
            }
        `;

      const cursor = await this.db.query(query); //
      const translations = await cursor.all();
      logger.info(`Found ${translations.length} translations for service ${serviceKey}`);
      return translations;
    } catch (error) {
      this._rethrowFailure(error, `Error fetching translations for service ${serviceKey}`);
    }
  }

  /**
   * Creates a single new category, calculating its order to be last.
   * @param {Object} payload - The category data { nameEN, translations }.
   * @returns {Promise<Object>} The newly created category document.
   */
  async createCategory(payload) {
    await this.init();
    try {
      if (!payload.nameEN || typeof payload.nameEN !== 'string' || payload.nameEN.trim() === '') {
        throw new ValidationError('nameEN is required and must be a non-empty string');
      }
      // Validate before any write: a rejected payload must not leave a
      // half-created category behind.
      this._validateTranslationsPayload(payload.translations);
      this._validateReplaceTranslations(payload);
      logger.info(`Creating new category "${payload.nameEN}"`);

      // 1. Get the current maximum order number for categories
      const cursor = await this.db.query(aql`
      FOR c IN serviceCategories
        COLLECT AGGREGATE maxOrder = MAX(c.order)
        RETURN maxOrder
    `);
      const maxOrder = (await cursor.next()) || 0;
      const newOrder = maxOrder + 1;
      logger.info(`Determined new category order: ${newOrder}`);

      // 2. Create the category document with the correct order and nameEN
      const categoryDoc = {
        order: newOrder,
        nameEN: payload.nameEN.trim()
      };
      const newCategory = await this.serviceCategories.save(categoryDoc);

      // 3. Create the English and other translations (same logic as before)
      // The replace flag is STRIPPED (#2226): a create has nothing to
      // replace — creation can never destroy a row.
      await this.updateCategoryWithTranslations(newCategory._key, { ...payload, replaceTranslations: undefined });

      return newCategory;
    } catch (error) {
      this._rethrowFailure(error, 'Error in createCategory');
    }
  }

  /**
   * Updates a single category and its translations.
   * @param {String} categoryKey - The _key of the category to update.
   * @param {Object} payload - The category data { nameEN, translations }.
   * @returns {Promise<Object>} The result of the update operation.
   */
  async updateCategoryWithTranslations(categoryKey, payload) {
    await this.init();
    try {
      // Existence first: an unknown id must answer 404 even when the
      // payload is also malformed. Validation still runs before any write.
      await this._documentOr404(this.serviceCategories, categoryKey, 'Category');
      if (!payload.nameEN || typeof payload.nameEN !== 'string' || payload.nameEN.trim() === '') {
        throw new ValidationError('nameEN is required and must be a non-empty string');
      }
      this._validateTranslationsPayload(payload.translations);
      this._validateReplaceTranslations(payload);
      const nameEN = payload.nameEN.trim();
      logger.info(`Updating category ${categoryKey} with name "${nameEN}"`);

      // 1. Keep nameEN in sync on the parent category document BEFORE the
      // translation write (see the service path for the ordering rationale).
      await this.serviceCategories.update(categoryKey, { nameEN });

      // 2. Upsert the English translation beside the payload's rows in one
      // round trip. The rows the payload does not carry are removed ONLY
      // on an explicit replace (#2226) — a partial write merges (same
      // write as the service path — see _upsertTranslations for the
      // merge-vs-replace contract).
      await this._upsertTranslations(
        this.serviceCategoryTranslations,
        'serviceCategoryId',
        categoryKey,
        payload.translations,
        nameEN,
        payload.replaceTranslations === true
      );

      return { _key: categoryKey, status: 'updated' };
    } catch (error) {
      // A document deleted between the existence check and the update
      // raises a raw driver 404 (no statusCode — the global middleware
      // would render it a 500). Classify by the canonical predicate, the
      // same race deleteService classifies.
      this._absenceOrRethrow(error, 'Category', categoryKey, `Error updating category ${categoryKey}`);
    }
  }
}

// Singleton instance
const instance = new ServiceCategoryService();
module.exports = instance;
