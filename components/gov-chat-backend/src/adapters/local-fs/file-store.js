// The local-filesystem connector of the file-store port. It owns the fs calls
// and the path sanitizing; the profile service keeps its policy and logging.
const fs = require('fs');
const path = require('path');
const { sanitizePath } = require('../../domain/security/path-sanitizer');

/**
 * @param {{uploadDir: string, logger?: Object}} deps
 */
function createFileStore({ uploadDir, logger = null }) {
  // sanitizePath accepts the base directory itself; a '' or '.' user key would
  // resolve to it and a recursive rm there would erase every user's uploads.
  const userDir = (userKey) => {
    if (typeof userKey !== 'string' || userKey.trim() === '' || userKey === '.') {
      throw new Error('file-store: userKey must name a user directory');
    }
    return sanitizePath(uploadDir, userKey, logger);
  };

  return {
    async write(userKey, fileName, content) {
      const dir = userDir(userKey);
      // Both segments are validated before anything touches the disk: a
      // rejected name must not leave an empty user directory behind.
      const filePath = sanitizePath(dir, fileName, logger);
      const createdDir = !fs.existsSync(dir);
      if (createdDir) fs.mkdirSync(dir, { recursive: true });
      await fs.promises.writeFile(filePath, content);
      // The key describes where the file ACTUALLY landed (the sanitized path),
      // not the raw inputs: a normalizing input (a/../b) must not point the
      // public URL elsewhere.
      const key = path.relative(uploadDir, filePath).split(path.sep).join('/');
      return { key, createdDir, dir };
    },

    async read(sourcePath) {
      return fs.promises.readFile(sourcePath);
    },

    async removeUserFiles(userKey) {
      const dir = userDir(userKey);
      if (!fs.existsSync(dir)) return { removed: false };
      await fs.promises.rm(dir, { recursive: true, force: true });
      // force:true succeeds on a path that vanished meanwhile: report that the
      // directory is GONE, not that this call is the one that removed it.
      return { removed: true };
    }
  };
}

module.exports = { createFileStore };
