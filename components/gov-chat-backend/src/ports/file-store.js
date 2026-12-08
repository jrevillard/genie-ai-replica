// The file storage the profile domain needs for user uploads.
//
// @typedef {Object} FileStore
// @property {(userKey: string, fileName: string, content: Buffer) => Promise<{key: string, createdDir: boolean}>} write
//   Stores content in the user's directory. `key` is the storage key
//   (`<userKey>/<fileName>`), not a web URL: the caller composes the URL.
// @property {(sourcePath: string) => Promise<Buffer>} read
// @property {(userKey: string) => Promise<{removed: boolean}>} removeUserFiles
//
// Implemented by the local-fs connector; injected by the host.
module.exports = {};
