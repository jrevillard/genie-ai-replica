'use strict';
const fs = require('fs');
const path = require('path');

/** Every file under `dir` whose name ends with one of `extensions`,
 *  recursively. `__tests__` directories are skipped: a fixture there is not
 *  shipped. */
function sourceFiles(dir, extensions = ['.vue'], out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== '__tests__') sourceFiles(full, extensions, out);
    } else if (extensions.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

module.exports = { sourceFiles };
