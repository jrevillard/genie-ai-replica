'use strict';

const fs = require('fs');
const path = require('path');

/** Every .vue file under `dir`, recursively. */
function vueFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) vueFiles(full, out);
    else if (entry.name.endsWith('.vue')) out.push(full);
  }
  return out;
}

module.exports = { vueFiles };
