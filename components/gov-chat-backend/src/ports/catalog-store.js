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
// @property {(categoryKey: string) => Promise<Array<{lang: string, text: string}>>} findCategoryTranslations
//   Every translation row of the category, locale lower-cased for the client.
// @property {(serviceKey: string) => Promise<Array<{lang: string, text: string}>>} findServiceTranslations
//   The same for a service.
// @property {(categoryKey: string, translations: Array<{languageCode: string, translation: string}>, englishName: string, options?: {replace?: boolean}) => Promise<number>} saveCategoryTranslations
//   Upserts the EN row (from englishName) and the given rows, returning how
//   many were written. An omitted/empty list writes only the EN row.
//   `replace: true` additionally removes the rows of that category the payload
//   no longer carries; a merge never removes (#2226: a merge once pruned 14
//   languages down to 2). The upsert sets createdAt on INSERT only, so an
//   existing row keeps its creation time. The two writes (upsert, prune) are
//   not atomic: a connector documents its own engine's limits.
// @property {(serviceKey: string, translations: Array<{languageCode: string, translation: string}>, englishName: string, options?: {replace?: boolean}) => Promise<number>} saveServiceTranslations
//   The same for a service.
// @property {() => Promise<number>} nextCategoryOrder
//   The order a new category gets: one past the current maximum, 1 when there
//   is none. Order is display order of the tree.
// @property {(categoryKey: string) => Promise<number>} nextServiceOrder
//   The same for a service inside one category: the category's edges carry
//   the order.
// @property {(category: {order: number, nameEN: string}) => Promise<Object>} createCategoryDocument
//   Stores a category document and resolves with it (its `_key`).
// @property {(categoryKey: string, nameEN: string) => Promise<Object>} renameCategory
//   Updates the English name cached on the category document.
// @property {(service: {categoryId: string, nameEN: string}) => Promise<Object>} createServiceDocument
//   Stores a service document and resolves with it (its `_key`).
// @property {(categoryKey: string, serviceKey: string, order: number) => Promise<Object>} linkServiceToCategory
//   Stores the category-service edge carrying the service's order.
// @property {(serviceKey: string, nameEN: string) => Promise<Object>} renameService
//   Updates the English name cached on the service document.
// @property {(categoryKey: string) => Promise<Object>} deleteCategoryGraph
//   Removes a category with everything that hangs off it: its services'
//   translation rows and their graph edges, the services and their category
//   edges, the category's translation rows and edges, then the category
//   document. Resolves with the removed document; rejects with the domain 404
//   when the category is absent.
// @property {(serviceKey: string) => Promise<Object>} deleteServiceGraph
//   Removes a service with its translation rows, their graph edges, its
//   category edge, then the document. Same 404 contract.
//
// Implemented by adapters/arangodb/catalog-store.
module.exports = {};
