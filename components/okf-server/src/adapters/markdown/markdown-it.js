'use strict';

// The markdown-it TOOL home (giant wave L20, #2711): R1 bans packages from
// src/domain, so the ONE instantiation lives here — ZERO-CONFIG, exactly as
// the legacy module built it (the parity suite exercises the real token
// shapes; construction drift silently changes link extraction). Nothing
// else in the component may construct MarkdownIt.
const MarkdownIt = require('markdown-it');

module.exports = { createMarkdownIt: () => new MarkdownIt() };
