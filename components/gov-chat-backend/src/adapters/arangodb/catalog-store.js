// The ArangoDB connector of the catalog-store port: translation rows for the
// service categories and the services. It owns the collection names, the
// foreign-key fields and the translation document shape; the catalog service
// keeps its validation, merge-vs-replace policy and logging.
const { aql } = require('arangojs');
const { drain } = require('./cursor');
const { documentKey } = require('./document-key');
const { localeKey, localeFilter } = require('../../domain/catalog/locale');
const { isExpectedAbsence } = require('../../../shared-lib/arango-absence');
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
      return documentOr404('serviceCategories', categoryKey, 'Category');
    },

    findService(serviceKey) {
      return documentOr404('services', serviceKey, 'Service');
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
    }
  };
}

module.exports = { createCatalogStore };
