// The local-filesystem connector of the file-store port. It owns the fs calls
// and the path sanitizing; the profile service keeps its policy and logging.
const fs = require('fs');
const path = require('path');
const { sanitizePath } = require('../../domain/security/path-sanitizer');

const USER_KEY_REQUIRED = 'file-store: userKey must name a user directory';

/**
 * @param {{uploadDir: string, logger?: Object}} deps
 */
function createFileStore({ uploadDir, logger = null }) {
  const root = path.resolve(uploadDir);
  // sanitizePath accepts the base directory itself. The check is on the
  // RESOLVED path, not the raw string: './', 'a/..' or 'user-1/..' all
  // normalize to the root, and a recursive rm there would erase every user's
  // uploads. (A `sanitizeChildPath` in the domain helper would own this once
  // a second caller needs it; one caller keeps it local.)
  const userDir = (userKey) => {
    if (typeof userKey !== 'string' || userKey.trim() === '') throw new Error(USER_KEY_REQUIRED);
    const dir = sanitizePath(root, userKey, logger);
    if (dir === root) throw new Error(USER_KEY_REQUIRED);
    return dir;
  };

  return {
    async write(userKey, fileName, content) {
      const dir = userDir(userKey);
      // Both segments are validated before anything touches the disk: a
      // rejected name must not leave an empty user directory behind.
      const filePath = sanitizePath(dir, fileName, logger);
      // recursive mkdir resolves for an existing directory (no EEXIST): the
      // returned path is set only when it created something.
      const createdDir = Boolean(await fs.promises.mkdir(dir, { recursive: true }));
      await fs.promises.writeFile(filePath, content);
      // The key describes where the file ACTUALLY landed (the sanitized path),
      // not the raw inputs: a normalizing input (a/../b) must not point the
      // public URL elsewhere.
      const key = path.relative(root, filePath).split(path.sep).join('/');
      return { key, createdDir };
    },

    async read(sourcePath) {
      return fs.promises.readFile(sourcePath);
    },

    async removeUserFiles(userKey) {
      const dir = userDir(userKey);
      try {
        // No `force`: a missing path rejects, so one call answers
        // "was it there" and "remove it" without a check-then-act window.
        await fs.promises.rm(dir, { recursive: true });
        return { removed: true };
      } catch (err) {
        if (err.code === 'ENOENT') return { removed: false };
        throw err;
      }
    }
  };
}

module.exports = { createFileStore };
