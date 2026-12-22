// The file storage the profile domain needs for user uploads.
//
// @typedef {Object} FileStore
// @property {(userKey: string, fileName: string, content: Buffer) => Promise<{key: string, createdDir: boolean}>} write
//   Stores content in the user's directory. `key` is the storage-relative path
//   the file actually landed at (not a concatenation of the inputs: a
//   normalizing userKey is resolved first) - never a web URL, the caller
//   composes it.
// @property {(sourcePath: string) => Promise<Buffer>} read
//   sourcePath is TRUSTED SERVER-SIDE input (a temp path of the upload
//   middleware), never request data: the adapter does not sandbox it.
// @property {(userKey: string) => Promise<{removed: boolean}>} removeUserFiles
//   removed means the user's directory is gone after the call (best effort).
//
// Implemented by the local-fs connector; injected by the host.
const PORT_MEMBERS = Object.freeze(['read', 'write', 'removeUserFiles']);

module.exports = { PORT_MEMBERS };
