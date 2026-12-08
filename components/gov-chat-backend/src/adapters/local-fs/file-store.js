// The local-filesystem connector of the file-store port. It owns the fs calls
// and the path sanitizing; the profile service keeps its policy and logging.
const fs = require('fs');
const { sanitizePath } = require('../../domain/security/path-sanitizer');

/**
 * @param {{uploadDir: string, logger?: Object}} deps
 */
function createFileStore({ uploadDir, logger = null }) {
  const userDir = (userKey) => sanitizePath(uploadDir, userKey, logger);

  return {
    async write(userKey, fileName, content) {
      const dir = userDir(userKey);
      const createdDir = !fs.existsSync(dir);
      if (createdDir) fs.mkdirSync(dir, { recursive: true });
      const filePath = sanitizePath(dir, fileName, logger);
      await fs.promises.writeFile(filePath, content);
      return { key: `${userKey}/${fileName}`, createdDir };
    },

    async read(sourcePath) {
      return fs.promises.readFile(sourcePath);
    },

    async removeUserFiles(userKey) {
      const dir = userDir(userKey);
      if (!fs.existsSync(dir)) return { removed: false };
      await fs.promises.rm(dir, { recursive: true, force: true });
      return { removed: true };
    }
  };
}

module.exports = { createFileStore };
