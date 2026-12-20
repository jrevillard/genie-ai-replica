// The database-level reads the operations surface needs for its health check
// and its backup. What a collection IS, and how its documents are read, belongs
// to the connector; the service keeps the backup format, the file handling and
// its logging.
//
// @typedef {Object} DatabaseMaintenance
// @property {() => Promise<void>} probeConnection
//   One trivial read proving the database answers; rejects when it does not.
// @property {(collectionName: string) => Promise<AsyncIterable<Object>>} streamCollectionDocuments
//   Every document of one collection, streamed one at a time so a whole
//   collection is never held in memory. Rejects when the collection cannot be
//   read.
//
// Implemented by the arangodb connector; injected by the host.
const PORT_MEMBERS = Object.freeze(['probeConnection', 'streamCollectionDocuments']);

module.exports = { PORT_MEMBERS };
