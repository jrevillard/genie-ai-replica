// The profile persistence the identity domain needs. The AQL, the collection
// names and the document shape stay in the connector.
//
// @typedef {Object} UserProfileStore
// @property {(userKey: string, preserveFields: string[]) => Promise<number>} resetProfileKeeping
//   Replaces the user's profile document with only the preserved fields (a
//   server-side KEEP, so the read and the write are atomic) and a fresh
//   updatedAt. Resolves to the number of fields the document actually carried;
//   rejects with the domain 404 when the user does not exist.
//
// Implemented by adapters/arangodb/user-profile-store.
const PORT_MEMBERS = Object.freeze(['resetProfileKeeping']);

module.exports = { PORT_MEMBERS };
