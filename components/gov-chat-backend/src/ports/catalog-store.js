// The catalog persistence the service-category domain needs: the translation
// rows and the structure (order, documents, category-service edges) of the
// categories and of the services. The collections, their foreign-key fields
// and the stored document shape stay in the connector.
//
// Locale rule: the connector normalizes (idempotently) on both sides -- the
// write key is upper-case, the read filters lower-case -- so any case is
// accepted everywhere. The service normalizes too, for its own validation.
//
// Ids are accepted as a bare key or as this collection's own <collection>/<key>
// form; the connector normalizes them. An id naming another collection is a
// miss (a 404 for reads that reject).
//
// @typedef {Object} CatalogStore
// @property {(nameEN: string) => Promise<Object>} appendCategory
//   Stores a category with the next order, one transaction; returns the stored document.
// @property {(categoryId: string, nameEN: string) => Promise<Object>} appendService
//   Stores a service and its ordered category edge, one transaction; returns
//   the stored service document.
// @property {(categoryId: string, locale: string) => Promise<{catKey: string, name: string|null, children: Array<string|null>}|null>} findCategoryWithServices
//   The category with its services' translated names for a locale, null when
//   it does not exist. `categoryId` is a bare key or `serviceCategories/<key>`:
//   any other multi-segment id is a miss (null), never another collection's
//   document. The locale's case is normalized by the connector.
// @property {(categoryKey: string) => Promise<Object>} findCategory
//   The stored category document. Rejects with the domain 404 when absent.
// @property {(serviceKey: string) => Promise<Object>} findService
//   The stored service document. Rejects with the domain 404 when absent.
// @property {(locale: string) => Promise<Array<{catKey: string, name: string|null, nameEN: string|null, children: Array<Object>}>>} listCategoriesWithServices
//   The whole category tree for a locale (any case: the connector normalizes), each entity carrying its displayed name and its English one.
// @property {(locale: string) => Promise<Array<Object>>} listAdminCategoriesWithServices
//   The admin variant of the tree: detailed services, and the display name is
//   the locale's translation only (no EN fallback by design).
// @property {(locale: string, query: string) => Promise<{categories: Array<Object>, services: Array<Object>}>} searchCategoriesAndServices
//   The entities whose translation contains the term (any case, treated as a LITERAL), each with its key and name (and its category for a service), ordered like the tree.
// @property {(categoryKey: string) => Promise<Array<{lang: string, text: string}>>} findCategoryTranslations
//   Every translation row of the category, locale lower-cased for the client.
// @property {(serviceKey: string) => Promise<Array<{lang: string, text: string}>>} findServiceTranslations
//   The same for a service.
// @property {(categoryId: string, translations: Array<{languageCode: string, translation: string}>, englishName: string, options?: {replace?: boolean}) => Promise<number>} saveCategoryTranslations
//   Upserts the EN row (from englishName) and the given rows, returning how
//   many were written. An omitted/empty list writes only the EN row.
//   `replace: true` additionally removes the rows of that category the payload
//   no longer carries; a merge never removes (#2226: a merge once pruned 14
//   languages down to 2). The upsert sets createdAt on INSERT only, so an
//   existing row keeps its creation time. The two writes (upsert, prune) are
//   not atomic: a connector documents its own engine's limits.
// @property {(serviceId: string, translations: Array<{languageCode: string, translation: string}>, englishName: string, options?: {replace?: boolean}) => Promise<number>} saveServiceTranslations
//   The same for a service.
// @property {(categoryId: string, nameEN: string) => Promise<Object>} renameCategory
//   Renames a category document, returning the updated one.
// @property {(serviceId: string, nameEN: string) => Promise<Object>} renameService
//   Renames a service document, returning the updated one.
// @property {(categoryId: string) => Promise<Object>} deleteCategoryGraph
//   Removes a category, its services and every row and edge that hangs off them, in one transaction; returns the removed document. Rejects with the domain 404 when the category is absent.
// @property {(serviceId: string) => Promise<Object>} deleteServiceGraph
//   Removes a service and every row and edge that hangs off it, in one transaction; returns the removed document. Rejects with the domain 404 when the service is absent.
//
// Implemented by adapters/arangodb/catalog-store.
const PORT_MEMBERS = Object.freeze([
  'saveCategoryTranslations',
  'saveServiceTranslations',
  'findCategory',
  'findService',
  'findCategoryTranslations',
  'findServiceTranslations',
  'listCategoriesWithServices',
  'listAdminCategoriesWithServices',
  'findCategoryWithServices',
  'searchCategoriesAndServices',
  'deleteCategoryGraph',
  'deleteServiceGraph',
  'appendCategory',
  'appendService',
  'renameCategory',
  'renameService'
]);

module.exports = { PORT_MEMBERS };
