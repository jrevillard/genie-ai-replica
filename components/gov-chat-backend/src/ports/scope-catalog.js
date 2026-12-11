// The catalog lookups the query scope needs: resolve the wire's EN labels to
// the category and service entities they name, so the query record can link
// them. The EN translation is the SSOT; an entity imported outside the write
// path carries no translation row, so its cached nameEN is the FALLBACK. The
// collections, the foreign-key fields and that fallback's AQL stay in the
// connector.
//
// @typedef {Object} ScopeCatalog
// @property {(englishLabel: string) => Promise<string|null>} resolveCategoryId
//   The id of the category the EN label names (translation row first, nameEN
//   as the fallback). Null when nothing matches.
// @property {(englishLabels: string[]) => Promise<string[]>} resolveServiceIds
//   The ids of the services the EN labels name (translation rows first,
//   nameEN as the fallback for the labels they did not answer). One service
//   can answer through both paths, so the result may repeat an id; the caller
//   owns de-duplication.
//
// Implemented by adapters/arangodb/scope-catalog.
module.exports = {};
