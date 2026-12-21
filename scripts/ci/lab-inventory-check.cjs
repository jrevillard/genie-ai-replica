#!/usr/bin/env node
'use strict';
/* Every lab script must be named by the lab README.
 *
 * scripts/okf-testing-lab/ grows by salvage: experiment scratch copied into
 * the tree "so it cannot be lost", one file per experiment, no owner and no
 * next reader. The 2026-12-04 prune removed 19 such files and rewrote the
 * README as the directory's curated manifest — this gate keeps the manifest
 * true. It reads the .js/.py files actually in the directory and the script
 * names the README's tables carry, and refuses a file the manifest does not
 * name (a new script lands without a row → red, the author writes the row or
 * does not land the script).
 *
 * Deleting a script without updating the README also turns this gate red —
 * the README is the inventory, not a best-effort description.
 *
 * SCOPE: name presence only. The gate does not judge what a row SAYS — a row
 * describing the wrong behaviour passes by design; that belongs to review.
 *
 * Lives in lint:root-scripts (node:22-alpine, stdlib only — no python3 in
 * that image), beside the scripts/ Prettier gate it complements: the format
 * gate keeps the files well-formed, this one keeps them INVENTORIED.
 */
const fs = require('fs');
const path = require('path');

const LAB = path.join(__dirname, '..', 'okf-testing-lab');
const README = path.join(LAB, 'README.md');

const scripts = fs
  .readdirSync(LAB)
  .filter((f) => /\.(js|py)$/.test(f))
  .sort();
if (scripts.length === 0) {
  console.error(`lab-inventory: no scripts found under ${LAB} — wrong checkout?`);
  process.exit(2);
}
const text = fs.readFileSync(README, 'utf8');
const named = new Set(text.match(/`[A-Za-z0-9._-]+\.(?:js|py)`/g) || []);
const missing = scripts.filter((s) => !named.has(`\`${s}\``));
if (missing.length > 0) {
  console.error('lab-inventory: scripts with no README row:');
  for (const name of missing) console.error(`  ${name}`);
  console.error('add a row to scripts/okf-testing-lab/README.md (or remove the script)');
  process.exit(1);
}
console.log(`lab-inventory: ${scripts.length} scripts, all named in the README`);
