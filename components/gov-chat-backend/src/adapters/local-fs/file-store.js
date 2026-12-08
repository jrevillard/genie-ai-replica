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
    userDir,

    async write(userKey, fileName, content) {
      const dir = userDir(userKey);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const filePath = sanitizePath(dir, fileName, logger);
      await fs.promises.writeFile(filePath, content);
      return `/Uploads/${userKey}/${fileName}`;
    },

    async read(userKey, sourcePath) {
      return fs.promises.readFile(sourcePath);
    },

    async removeUserFiles(userKey) {
      const dir = userDir(userKey);
      if (fs.existsSync(dir)) await fs.promises.rm(dir, { recursive: true, force: true });
    }
  };
}

module.exports = { createFileStore };
