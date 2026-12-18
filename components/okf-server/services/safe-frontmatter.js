'use strict';

// The LEGACY FACE of the frontmatter choke-point (leaf wave L1, #2711):
// gray-matter (CVE-2026-78847's package) lives in the ADAPTER
// (src/adapters/frontmatter/safe-frontmatter.js — C3 territory, the
// zip-intake/adm-zip precedent). This 1-line facade keeps the host
// worker's require on the services path (H1: only the composition root
// requires src/adapters) while the package require stays exactly ONE
// module. The facade dissolves when the ingest worker joins the hexagon
// and the adapter injects at the composition root.
module.exports = require('../src/adapters/frontmatter/safe-frontmatter');
