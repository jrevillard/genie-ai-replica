// The file storage the profile domain needs for user uploads.
//
// @typedef {Object} FileStore
// @property {(userKey: string, fileName: string, content: Buffer) => Promise<string>} write
//   Stores content in the user's directory and returns the public URL.
// @property {(userKey: string, sourcePath: string) => Promise<Buffer>} read
// @property {(userKey: string) => Promise<void>} removeUserFiles
// @property {(userKey: string) => string} userDir
//
// Implemented by the local-fs connector; injected by the host.
module.exports = {};
