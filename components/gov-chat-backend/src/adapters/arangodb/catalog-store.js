// The ArangoDB connector of the catalog-store port: translation rows for the
// service categories and the services. It owns the collection names, the
// foreign-key fields and the translation document shape; the catalog service
// keeps its validation, merge-vs-replace policy and logging.
const { aql } = require('arangojs');
const { drain } = require('./cursor');
const { COLLECTIONS } = require('./collections');
const { documentKey, strictDocumentKey } = require('./document-key');
const { inTransaction } = require('./transaction');
const { localeKey, localeFilter } = require('../../domain/catalog/locale');
const { escapeLikePattern } = require('./like-pattern');
const { notFoundOr } = require('./absence');
const { NotFoundError, ValidationError } = require('../../domain/errors');

/**
 * @param {{getDb: () => Object}} deps - resolves the live Arango handle
 */
function createCatalogStore({ getDb }) {
  const all = (query) => drain(getDb(), query);
  // The translation rows are stored UPPER-CASE ('EN', 'FR'): the adapter
  // lower-cases the requested locale so every read compares case-insensitively.
  // One locale rule, shared with the service (src/domain/catalog/locale):
  // stored keys are UPPER-CASE, read filters LOWER-CASE.
  const lowerLocale = localeFilter;

  // The EN row always comes from the English name (the SSOT).
  // `languageCode` is normalized here as well as in the catalog service: the
  // stored _key is case-sensitive while the reads are not, so one language
  // must be one row whatever the caller sent.
  const buildDoc = (ownerKey, fkField, trans) => {
    // The key is case-sensitive while the reads are not: normalizing HERE
    // keeps one row per language even for a caller that did not.
    const locale = localeKey(trans.languageCode);
    return {
      _key: `${documentKey(ownerKey)}_${locale}`,
      [fkField]: documentKey(ownerKey),
      languageCode: locale,
      translation: trans.translation.trim(),
      isActive: true
    };
  };

  async function upsertTranslations(collectionName, fkField, ownerKey, translations, englishName, replace) {
    const db = getDb();
    const collection = db.collection(collectionName);
    const now = new Date().toISOString();
    const docs = [buildDoc(ownerKey, fkField, { languageCode: 'EN', translation: englishName })].concat(
      (translations || []).map((trans) => buildDoc(ownerKey, fkField, trans))
    );
    // Normalization can collapse two spellings onto one key: the upsert would
    // silently keep the last one.
    const keys = docs.map((doc) => doc._key);
    if (new Set(keys).size !== keys.length) {
      throw new ValidationError(`Duplicate languageCode in translations for ${ownerKey}`);
    }

    await db.query(aql`
      FOR doc IN ${docs}
        UPSERT { _key: doc._key }
          INSERT MERGE(doc, { createdAt: ${now}, updatedAt: ${now} })
          UPDATE { translation: doc.translation, isActive: true, updatedAt: ${now} }
          IN ${collection}
    `);

    // The GC pass is the DESTRUCTIVE half, and it runs ONLY on an explicit
    // replace (#2226: a merge once pruned silently, 14 languages down to 2).
    // A merge never removes a row.
    if (replace) {
      await db.query(aql`
        FOR trans IN ${collection}
          FILTER trans[${fkField}] == ${documentKey(ownerKey)}
          FILTER trans._key NOT IN ${keys}
          REMOVE trans IN ${collection}
      `);
    }
    return docs.length;
  }

  // A missing document is the domain's 404, whatever the driver's miss shape.
  // The remove-side twin of documentOr404: an already-gone row is the same
  // typed 404, with the driver error as cause.
  const removeOr404 = async (db, collectionName, key, label) => {
    try {
      return await db.collection(collectionName).remove(key);
    } catch (error) {
      // The driver error rides as `cause`: a remove-side miss is a race worth
      // naming, and the retry wrapper must not log it at ERROR.
      throw notFoundOr(error, `${label} ${key} not found`, { cause: true });
    }
  };

  const documentOr404 = async (collectionName, key, label) => {
    let document;
    try {
      document = await getDb().collection(collectionName).document(documentKey(key));
    } catch (error) {
      // A probe: no cause, there is no race to name.
      throw notFoundOr(error, `${label} ${key} not found`);
    }
<<<<<<< HEAD
    // A missing row reads back as undefined (arangojs).
=======
    // Belt-and-braces: the arangojs driver raises an absence error, which the
    // catch above turns into this same NotFoundError. The guard stays because a
    // driver that resolved an absence silently would report it as an existing
    // record.
>>>>>>> origin/main
    if (!document) throw new NotFoundError(`${label} ${key} not found`);
    return document;
  };

  // The same verdict for a remove: a row that vanished between the caller's
  // existence check and the write is the domain 404, not a raw driver error
  // (which carries `code` but no statusCode, so the HTTP layer would answer
  // 500). The driver error rides as `cause`: "vanished between the check and
  // the write" stays distinguishable from an id that never existed.
  // Only a bare key or this collection's own prefix names a document here:
  // a copied id from another collection is a miss, never another entity.
  const strictKey = (id, collection, label) => {
    const key = strictDocumentKey(id, collection);
    if (key === null) throw new NotFoundError(`${label} ${id} not found`);
    return key;
  };

  return {
    async findCategoryWithServices(categoryId, locale) {
      // Only the collection's own prefix is accepted: a copied multi-segment id
      // must be a miss, not another category.
      const categoryKey = strictDocumentKey(categoryId, COLLECTIONS.SERVICE_CATEGORIES);
      if (categoryKey === null) return null;
      const cursor = await getDb().query(aql`
        LET category = DOCUMENT(${'serviceCategories/' + categoryKey})
        LET categoryTranslation = FIRST(
          FOR trans IN serviceCategoryTranslations
            FILTER trans.serviceCategoryId == category._key
            FILTER LOWER(trans.languageCode) == ${lowerLocale(locale)}
            RETURN trans.translation
        )
        LET services = (
          FOR edge IN categoryServices
            FILTER edge._from == ${'serviceCategories/' + categoryKey}
            FOR service IN services
              FILTER service._id == edge._to
              LET serviceTranslation = FIRST(
                FOR trans IN serviceTranslations
                  FILTER trans.serviceId == service._key
                  FILTER LOWER(trans.languageCode) == ${lowerLocale(locale)}
                  RETURN trans.translation
              )
              SORT edge.order ASC
              RETURN serviceTranslation
        )
        // An unknown id must answer 404, not a row of null fields.
        FILTER category != null
        RETURN {
          catKey: category._key,
          name: categoryTranslation,
          children: services
        }
      `);
      return cursor.next();
    },

    listCategoriesWithServices(localeCode) {
      return all(aql`
      FOR category IN serviceCategories
        SORT category.order ASC
        LET categoryTranslations = (
          FOR trans IN serviceCategoryTranslations
            FILTER trans.serviceCategoryId == category._key
            FILTER LOWER(trans.languageCode) IN [ ${lowerLocale(localeCode)}, 'en' ]
            RETURN { code: LOWER(trans.languageCode), translation: trans.translation }
        )
        LET categoryTranslation = FIRST(
          FOR t IN categoryTranslations
            FILTER t.code == ${lowerLocale(localeCode)}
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
        // The LET's own name is not in scope inside its expression: the
        // FOR below iterates the services COLLECTION.
        LET services = (
          FOR edge IN categoryServices
            FILTER edge._from == category._id
            FOR service IN services
              FILTER service._id == edge._to
              LET serviceTranslations = (
                FOR trans IN serviceTranslations
                  FILTER trans.serviceId == service._key
                  FILTER LOWER(trans.languageCode) IN [ ${lowerLocale(localeCode)}, 'en' ]
                  RETURN { code: LOWER(trans.languageCode), translation: trans.translation }
              )
              LET serviceTranslation = FIRST(
                FOR t IN serviceTranslations
                  FILTER t.code == ${lowerLocale(localeCode)}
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
      `);
    },

    listAdminCategoriesWithServices(localeCode) {
      return all(aql`
          FOR category IN serviceCategories
              SORT category.order ASC
              LET categoryTranslations = (
                  FOR trans IN serviceCategoryTranslations
                      FILTER trans.serviceCategoryId == category._key
                      FILTER LOWER(trans.languageCode) IN [ ${lowerLocale(localeCode)}, 'en' ]
                      RETURN { code: LOWER(trans.languageCode), translation: trans.translation }
              )
              LET categoryTranslation = FIRST(
                  FOR t IN categoryTranslations
                      FILTER t.code == ${lowerLocale(localeCode)}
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
                                  FILTER LOWER(trans.languageCode) IN [ ${lowerLocale(localeCode)}, 'en' ]
                                  RETURN { code: LOWER(trans.languageCode), translation: trans.translation }
                          )
                          LET serviceTranslation = FIRST(
                              FOR t IN serviceTranslations
                                  FILTER t.code == ${lowerLocale(localeCode)}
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
        `);
    },

    async searchCategoriesAndServices(locale, query) {
      // Any case is accepted, and the term is a LITERAL: % and _ are escaped
      // so a search for "50%" cannot match everything.
      // Normalized and checked BEFORE anything is built: null, undefined and
      // whitespace are "no term" (an empty term matches nothing - the policy
      // belongs to the capability, not only to its one caller).
      const lowerQuery = query == null ? '' : String(query).trim().toLowerCase();
      if (!lowerQuery) return { categories: [], services: [] };
      const pattern = `%${escapeLikePattern(lowerQuery)}%`;
      const cursor = await getDb().query(aql`
        LET matchingCategories = (
          FOR trans IN serviceCategoryTranslations
            FILTER LOWER(trans.languageCode) == ${lowerLocale(locale)}
            FILTER LOWER(trans.translation) LIKE ${pattern}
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
            FILTER LOWER(trans.languageCode) == ${lowerLocale(locale)}
            FILTER LOWER(trans.translation) LIKE ${pattern}
            LET service = DOCUMENT(CONCAT('services/', trans.serviceId))
            FILTER service != null
            LET categoryTrans = FIRST(
              FOR catTrans IN serviceCategoryTranslations
                FILTER catTrans.serviceCategoryId == service.categoryId
                FILTER LOWER(catTrans.languageCode) == ${lowerLocale(locale)}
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
      `);
      return cursor.next();
    },

    async findCategory(categoryKey) {
      return documentOr404(
        COLLECTIONS.SERVICE_CATEGORIES,
        strictKey(categoryKey, COLLECTIONS.SERVICE_CATEGORIES, 'Category'),
        'Category'
      );
    },

    async findService(serviceKey) {
      return documentOr404(COLLECTIONS.SERVICES, strictKey(serviceKey, COLLECTIONS.SERVICES, 'Service'), 'Service');
    },

<<<<<<< HEAD
    // The collection and the field are literal on purpose: no dynamic AQL.
=======
    // The collection and the field are literal on purpose: an interpolated
    // name becomes a bind value, and a bind value is not a collection name.
>>>>>>> origin/main
    async findCategoryTranslations(categoryKey) {
      return all(aql`
        FOR trans IN serviceCategoryTranslations
          FILTER trans.serviceCategoryId == ${strictKey(categoryKey, COLLECTIONS.SERVICE_CATEGORIES, 'Category')}
          RETURN { lang: LOWER(trans.languageCode), text: trans.translation }
      `);
    },

    async findServiceTranslations(serviceKey) {
      return all(aql`
        FOR trans IN serviceTranslations
          FILTER trans.serviceId == ${strictKey(serviceKey, COLLECTIONS.SERVICES, 'Service')}
          RETURN { lang: LOWER(trans.languageCode), text: trans.translation }
      `);
    },

    async saveCategoryTranslations(categoryId, translations, englishName, options) {
      const categoryKey = strictKey(categoryId, COLLECTIONS.SERVICE_CATEGORIES, 'Category');
      const { replace = false } = options || {};
      return upsertTranslations(
<<<<<<< HEAD
        COLLECTIONS.SERVICE_CATEGORY_TRANSLATIONS,
=======
        'serviceCategoryTranslations',
>>>>>>> origin/main
        'serviceCategoryId',
        categoryKey,
        translations,
        englishName,
        replace
      );
    },

    async saveServiceTranslations(serviceId, translations, englishName, options) {
      const serviceKey = strictKey(serviceId, COLLECTIONS.SERVICES, 'Service');
      const { replace = false } = options || {};
      return upsertTranslations(
        COLLECTIONS.SERVICE_TRANSLATIONS,
        'serviceId',
        serviceKey,
        translations,
        englishName,
        replace
      );
    },

    // --- catalog structure writes: order, documents and edges ---------------

    // The order a new row gets: one past the current maximum, 1 when the
    // collection is empty. Order is storage layout (a document field for the
    // categories, an edge field for the services), so the arithmetic lives
    // with the collections it reads.

    async appendCategory(nameEN) {
      const db = getDb();
      // One unit (not isolated: two concurrent appends can still read the
      // same MAX(order); the tree has no tie-break - pre-existing).
      return inTransaction(db, [COLLECTIONS.SERVICE_CATEGORIES], async (trx) => {
        const order = await trx.step(async () => {
          const cursor = await db.query(aql`
            FOR c IN serviceCategories
              COLLECT AGGREGATE top = MAX(c.order)
              RETURN top
          `);
          return ((await cursor.next()) || 0) + 1;
        });
        return trx.step(() => db.collection(COLLECTIONS.SERVICE_CATEGORIES).save({ order, nameEN }));
      });
    },

    async appendService(categoryId, nameEN) {
      const db = getDb();
      const key = strictKey(categoryId, COLLECTIONS.SERVICE_CATEGORIES, 'Category');
      return inTransaction(db, [COLLECTIONS.SERVICES, COLLECTIONS.CATEGORY_SERVICES], async (trx) => {
        const order = await trx.step(async () => {
          const cursor = await db.query(aql`
            FOR edge IN categoryServices
              FILTER edge._from == ${'serviceCategories/' + key}
              COLLECT AGGREGATE top = MAX(edge.order)
              RETURN top
          `);
          return ((await cursor.next()) || 0) + 1;
        });
        const saved = await trx.step(() => db.collection(COLLECTIONS.SERVICES).save({ categoryId: key, nameEN }));
        await trx.step(() =>
          db.collection(COLLECTIONS.CATEGORY_SERVICES).save({
            _from: `serviceCategories/${key}`,
            _to: `services/${saved._key}`,
            order
          })
        );
        return saved;
      });
    },

    async renameCategory(categoryKey, nameEN) {
      return getDb()
        .collection(COLLECTIONS.SERVICE_CATEGORIES)
        .update(strictKey(categoryKey, COLLECTIONS.SERVICE_CATEGORIES, 'Category'), { nameEN });
    },

    async renameService(serviceKey, nameEN) {
      return getDb()
        .collection(COLLECTIONS.SERVICES)
        .update(strictKey(serviceKey, COLLECTIONS.SERVICES, 'Service'), { nameEN });
    },

    // The cascade delete of a category: every row that hangs off it goes
    // first, in the one order that keeps the translation graph resolvable
    // (#1185) — the services' translation edges are removed while the
    // services still exist (`_from` anchors resolve), then the services and
    // their category edges, then the category's own translation rows and
    // edges, then the document.
    async deleteCategoryGraph(categoryKey) {
      const db = getDb();
      const key = strictKey(categoryKey, COLLECTIONS.SERVICE_CATEGORIES, 'Category');
      const categoryId = `serviceCategories/${key}`;

      // One unit: the whole cascade commits or nothing does.
      return inTransaction(
        db,
        [
          COLLECTIONS.SERVICE_TRANSLATIONS,
          COLLECTIONS.SERVICE_TRANSLATIONS_EDGE,
          COLLECTIONS.CATEGORY_SERVICES,
          COLLECTIONS.SERVICES,
<<<<<<< HEAD
          COLLECTIONS.SERVICE_CATEGORY_TRANSLATIONS,
          COLLECTIONS.SERVICE_CATEGORY_TRANSLATIONS_EDGE,
=======
          'serviceCategoryTranslations',
          'serviceCategoryTranslationsEdge',
>>>>>>> origin/main
          COLLECTIONS.SERVICE_CATEGORIES
        ],
        async (trx) => {
          await trx.step(() =>
            db.query(aql`
        FOR edge IN categoryServices
          FILTER edge._from == ${categoryId}
          LET service = DOCUMENT(edge._to)
          FOR trans IN serviceTranslations
            FILTER trans.serviceId == service._key
            REMOVE trans IN serviceTranslations
      `)
          );

          await trx.step(() =>
            db.query(aql`
        FOR edge IN categoryServices
          FILTER edge._from == ${categoryId}
          LET service = DOCUMENT(edge._to)
          FOR tedge IN serviceTranslationsEdge
            FILTER tedge._from == service._id
            REMOVE tedge IN serviceTranslationsEdge
      `)
          );

          // The service removal is guarded by the null check: a dangling
          // edge (its service gone out-of-band) must not abort the cascade.
          // The FILTER precedes the REMOVE it guards.
          await trx.step(() =>
            db.query(aql`
        FOR edge IN categoryServices
          FILTER edge._from == ${categoryId}
          LET service = DOCUMENT(edge._to)
          FILTER service != null
          REMOVE service IN services
      `)
          );

          await trx.step(() =>
            db.query(aql`
        FOR edge IN categoryServices
          FILTER edge._from == ${categoryId}
          REMOVE edge IN categoryServices
      `)
          );

          await trx.step(() =>
            db.query(aql`
        FOR trans IN serviceCategoryTranslations
          FILTER trans.serviceCategoryId == ${key}
          REMOVE trans IN serviceCategoryTranslations
      `)
          );

          await trx.step(() =>
            db.query(aql`
        FOR edge IN serviceCategoryTranslationsEdge
          FILTER edge._from == ${categoryId}
          REMOVE edge IN serviceCategoryTranslationsEdge
      `)
          );

          return trx.step(() => removeOr404(db, COLLECTIONS.SERVICE_CATEGORIES, key, 'Category'));
        }
      );
    },

    // The cascade delete of a service: its translation rows, their graph
    // edges, the category edge, then the document.
    async deleteServiceGraph(serviceKey) {
      const db = getDb();
      const key = strictKey(serviceKey, COLLECTIONS.SERVICES, 'Service');
      const serviceId = `services/${key}`;

      // One unit: the whole cascade commits or nothing does.
      return inTransaction(
        db,
        [
          COLLECTIONS.SERVICE_TRANSLATIONS,
          COLLECTIONS.SERVICE_TRANSLATIONS_EDGE,
          COLLECTIONS.CATEGORY_SERVICES,
          COLLECTIONS.SERVICES
        ],
        async (trx) => {
          await trx.step(() =>
            db.query(aql`
              FOR trans IN serviceTranslations
                FILTER trans.serviceId == ${key}
                REMOVE trans IN serviceTranslations
            `)
          );
          await trx.step(() =>
            db.query(aql`
              FOR edge IN serviceTranslationsEdge
                FILTER edge._from == ${serviceId}
                REMOVE edge IN serviceTranslationsEdge
            `)
          );
          await trx.step(() =>
            db.query(aql`
              FOR edge IN categoryServices
                FILTER edge._to == ${serviceId}
                REMOVE edge IN categoryServices
            `)
          );
          return trx.step(() => removeOr404(db, COLLECTIONS.SERVICES, key, 'Service'));
        }
      );
    }
  };
}

module.exports = { createCatalogStore };
