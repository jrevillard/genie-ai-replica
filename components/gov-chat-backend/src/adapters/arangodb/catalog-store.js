// The ArangoDB connector of the catalog-store port: translation rows for the
// service categories and the services. It owns the collection names, the
// foreign-key fields and the translation document shape; the catalog service
// keeps its validation, merge-vs-replace policy and logging.
const { aql } = require('arangojs');
const { drain } = require('./cursor');
const { documentKey } = require('./document-key');
const { inTransaction } = require('./transaction');
const { isExpectedAbsence } = require('../../../shared-lib/arango-absence');
const { NotFoundError } = require('../../domain/errors');

/**
 * @param {{getDb: () => Object}} deps - resolves the live Arango handle
 */
function createCatalogStore({ getDb }) {
  const all = (query) => drain(getDb(), query);
  // The translation rows carry lower-case codes: the adapter owns the
  // normalization so every method accepts any case.
  const lowerLocale = (locale) => String(locale).toLowerCase();

  // The EN row always comes from the English name (the SSOT).
  // `languageCode` is expected already normalized by the caller (the catalog
  // service owns the locale rule; this connector only stores its key).
  const buildDoc = (ownerKey, fkField, trans) => ({
    _key: `${documentKey(ownerKey)}_${trans.languageCode}`,
    [fkField]: documentKey(ownerKey),
    languageCode: trans.languageCode,
    translation: trans.translation.trim(),
    isActive: true
  });

  async function upsertTranslations(collectionName, fkField, ownerKey, translations, englishName, replace) {
    const db = getDb();
    const collection = db.collection(collectionName);
    const now = new Date().toISOString();
    const docs = [buildDoc(ownerKey, fkField, { languageCode: 'EN', translation: englishName })].concat(
      (translations || []).map((trans) => buildDoc(ownerKey, fkField, trans))
    );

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
      const keys = docs.map((doc) => doc._key);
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
  const documentOr404 = async (collectionName, key, label) => {
    let document;
    try {
      document = await getDb().collection(collectionName).document(documentKey(key));
    } catch (error) {
      if (isExpectedAbsence(error)) throw new NotFoundError(`${label} ${key} not found`);
      throw error;
    }
    // The ArcadeDB adapter resolves a missing row as undefined.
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
    const key = documentKey(id);
    if (typeof id === 'string' && id.includes('/') && id !== `${collection}/${key}`) {
      throw new NotFoundError(`${label} ${id} not found`);
    }
    return key;
  };

  return {
    async findCategoryWithServices(categoryId, locale) {
      const categoryKey = documentKey(categoryId);
      // Only the collection's own prefix is accepted: a copied multi-segment id
      // must be a miss, not another category.
      if (
        typeof categoryId === 'string' &&
        categoryId.includes('/') &&
        categoryId !== `serviceCategories/${categoryKey}`
      ) {
        return null;
      }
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

    findCategory(categoryKey) {
      return documentOr404('serviceCategories', strictKey(categoryKey, 'serviceCategories', 'Category'), 'Category');
    },

    findService(serviceKey) {
      return documentOr404('services', strictKey(serviceKey, 'services', 'Service'), 'Service');
    },

    // The collection and the field are literal on purpose: the ArcadeDB
    // AQL-to-SQL translator cannot rewrite a dynamic collection or attribute
    // (shared/lib/tests pins this form as translatable).
    findCategoryTranslations(categoryKey) {
      return all(aql`
        FOR trans IN serviceCategoryTranslations
          FILTER trans.serviceCategoryId == ${documentKey(categoryKey)}
          RETURN { lang: LOWER(trans.languageCode), text: trans.translation }
      `);
    },

    findServiceTranslations(serviceKey) {
      return all(aql`
        FOR trans IN serviceTranslations
          FILTER trans.serviceId == ${documentKey(serviceKey)}
          RETURN { lang: LOWER(trans.languageCode), text: trans.translation }
      `);
    },

    saveCategoryTranslations(categoryKey, translations, englishName, options) {
      const { replace = false } = options || {};
      return upsertTranslations(
        'serviceCategoryTranslations',
        'serviceCategoryId',
        categoryKey,
        translations,
        englishName,
        replace
      );
    },

    saveServiceTranslations(serviceKey, translations, englishName, options) {
      const { replace = false } = options || {};
      return upsertTranslations('serviceTranslations', 'serviceId', serviceKey, translations, englishName, replace);
    },

    // The cascade delete of a category: every row that hangs off it goes
    // first, in the one order that keeps the translation graph resolvable
    // (#1185) — the services' translation edges are removed while the
    // services still exist (`_from` anchors resolve), then the services and
    // their category edges, then the category's own translation rows and
    // edges, then the document.
    async deleteCategoryGraph(categoryKey) {
      const db = getDb();
      const key = strictKey(categoryKey, 'serviceCategories', 'Category');
      const categoryId = `serviceCategories/${key}`;

      // One unit: the whole cascade commits or nothing does.
      return inTransaction(
        db,
        [
          'serviceTranslations',
          'serviceTranslationsEdge',
          'categoryServices',
          'services',
          'serviceCategoryTranslations',
          'serviceCategoryTranslationsEdge',
          'serviceCategories'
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

          await trx.step(() =>
            db.query(aql`
        FOR edge IN categoryServices
          FILTER edge._from == ${categoryId}
          LET service = DOCUMENT(edge._to)
          REMOVE edge IN categoryServices
          REMOVE service IN services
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

          return trx.step(async () => {
            try {
              return await db.collection('serviceCategories').remove(key);
            } catch (error) {
              if (isExpectedAbsence(error)) {
                const absence = new NotFoundError(`Category ${key} not found`);
                absence.cause = error;
                throw absence;
              }
              throw error;
            }
          });
        }
      );
    },

    // The cascade delete of a service: its translation rows, their graph
    // edges, the category edge, then the document.
    async deleteServiceGraph(serviceKey) {
      const db = getDb();
      const key = strictKey(serviceKey, 'services', 'Service');
      const serviceId = `services/${key}`;

      // One unit: the whole cascade commits or nothing does.
      return inTransaction(
        db,
        ['serviceTranslations', 'serviceTranslationsEdge', 'categoryServices', 'services'],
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
          return trx.step(async () => {
            try {
              return await db.collection('services').remove(key);
            } catch (error) {
              if (isExpectedAbsence(error)) {
                const absence = new NotFoundError(`Service ${key} not found`);
                absence.cause = error;
                throw absence;
              }
              throw error;
            }
          });
        }
      );
    }
  };
}

module.exports = { createCatalogStore };
