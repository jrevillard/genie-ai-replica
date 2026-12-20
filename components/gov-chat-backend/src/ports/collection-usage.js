// The storage figures the admin surface needs: one row per collection with
// its document count and byte size. What a collection IS (its name, its
// driver figures) belongs to the connector; how the numbers are formatted,
// summed and reported stays in the service.
//
// @typedef {Object} CollectionUsage
// @property {() => Promise<Array<{name: string, count: number, size: number}>>} summarizeCollectionUsage
//   Every collection with its document count and byte size. A collection
//   whose figures cannot be decoded rejects, naming the collection.
//
// Implemented by the arangodb connector; injected by the host.
const PORT_MEMBERS = Object.freeze(['summarizeCollectionUsage']);

module.exports = { PORT_MEMBERS };
