// The catalog persistence the service-category domain needs: the translation
// rows of the categories and of the services. The collections, their
// foreign-key fields and the stored document shape stay in the connector.
//
// Locale codes are expected ALREADY normalized by the caller (the service owns
// the locale rule; the stored _key is built from it).
//
// @typedef {Object} CatalogStore
// @property {(categoryKey: string, translations: Array<{languageCode: string, translation: string}>, englishName: string, options?: {replace?: boolean}) => Promise<number>} saveCategoryTranslations
//   Upserts the EN row (from englishName) and the given rows, returning how
//   many were written. `replace: true` additionally removes the rows of that
//   category the payload no longer carries; a merge never removes.
// @property {(serviceKey: string, translations: Array<{languageCode: string, translation: string}>, englishName: string, options?: {replace?: boolean}) => Promise<number>} saveServiceTranslations
//   The same for a service.
//
// Implemented by adapters/arangodb/catalog-store.
module.exports = {};
