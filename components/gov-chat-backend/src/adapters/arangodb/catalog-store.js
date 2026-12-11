// The ArangoDB connector of the catalog-store port: translation rows for the
// service categories and the services. It owns the collection names, the
// foreign-key fields and the translation document shape; the catalog service
// keeps its validation, merge-vs-replace policy and logging.
const { aql } = require('arangojs');
const { drain } = require('./cursor');
const { documentKey } = require('./document-key');
const { isExpectedAbsence } = require('../../../shared-lib/arango-absence');
const { NotFoundError } = require('../../domain/errors');

/**
 * @param {{getDb: () => Object}} deps - resolves the live Arango handle
 */
function createCatalogStore({ getDb }) {
  const all = (query) => drain(getDb(), query);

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

  return {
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
