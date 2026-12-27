'use strict';
const fs = require('fs');
const path = require('path');

/** Every file under `dir` whose name ends with one of `extensions`,
 *  recursively. Directories named in `skipDirs` are not descended into. */
function sourceFiles(dir, extensions = ['.vue'], skipDirs = [], out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!skipDirs.includes(entry.name)) sourceFiles(full, extensions, skipDirs, out);
    } else if (extensions.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

module.exports = { sourceFiles };
