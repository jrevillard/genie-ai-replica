// The local-filesystem connector of the file-store port. It owns the fs calls
// and the path sanitizing; the profile service keeps its policy and logging.
const fs = require('fs');
const path = require('path');
const { sanitizePath } = require('../../domain/security/path-sanitizer');

/**
 * @param {{uploadDir: string, logger?: Object}} deps
 */
function createFileStore({ uploadDir, logger = null }) {
  const root = path.resolve(uploadDir);
  // sanitizePath accepts the base directory itself. The check is on the
  // RESOLVED path, not the raw string: './', 'a/..' or 'user-1/..' all
  // normalize to the root, and a recursive rm there would erase every user's
  // uploads.
  const userDir = (userKey) => {
    if (typeof userKey !== 'string' || userKey.trim() === '') {
      throw new Error('file-store: userKey must name a user directory');
    }
    const dir = sanitizePath(root, userKey, logger);
    if (dir === root) throw new Error('file-store: userKey must name a user directory');
    return dir;
  };

  return {
    async write(userKey, fileName, content) {
      const dir = userDir(userKey);
      // Both segments are validated before anything touches the disk: a
      // rejected name must not leave an empty user directory behind.
      const filePath = sanitizePath(dir, fileName, logger);
      let createdDir = false;
      try {
        const first = await fs.promises.mkdir(dir, { recursive: true });
        createdDir = Boolean(first); // recursive mkdir returns the first created path
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
      }
      await fs.promises.writeFile(filePath, content);
      // The key describes where the file ACTUALLY landed (the sanitized path),
      // not the raw inputs: a normalizing input (a/../b) must not point the
      // public URL elsewhere.
      const key = path.relative(root, filePath).split(path.sep).join('/');
      return { key, createdDir, dir };
    },

    async read(sourcePath) {
      return fs.promises.readFile(sourcePath);
    },

    async removeUserFiles(userKey) {
      // rm is issued only for an existing directory, as before: rm on a
      // missing path is a no-op under force and must not be reported as a
      // deletion (the caller logs it).
      const dir = userDir(userKey);
      let existed = true;
      try {
        await fs.promises.access(dir);
      } catch {
        existed = false;
      }
      if (!existed) return { removed: false };
      await fs.promises.rm(dir, { recursive: true, force: true });
      // A concurrent deletion after the check still succeeds under force:
      // this reports that the directory is GONE, not that this call is the
      // one that removed it (the port says so).
      return { removed: true };
    }
  };
}

module.exports = { createFileStore };
