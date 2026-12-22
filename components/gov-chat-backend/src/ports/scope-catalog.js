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
//   nameEN as the fallback for the labels they did not answer), each id once:
//   the connector sees both answering paths and is the one that can count a
//   service once.
//
// Implemented by adapters/arangodb/scope-catalog.
const PORT_MEMBERS = Object.freeze(['resolveCategoryId', 'resolveServiceIds']);

module.exports = { PORT_MEMBERS };
