<<<<<<< HEAD
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Front-matter parsing that CANNOT execute code.
//
// gray-matter picks its parser from the TEXT right after the opening
// delimiter: a document that starts with "---js" (or "---javascript")
// selects the JavaScript engine, which eval()s the front matter
// (CVE-2026-78847 — every published version is affected, there is no
// upstream fix). The documents parsed here come from crawls, imports and
// uploads, so that path is reachable: an attacker-controlled document
// would execute code inside this container.
//
// Two barriers, both cheap:
//   1. only YAML and JSON front matter is accepted — any other declared
//      language is refused with a clear error, and nothing is evaluated;
//   2. the code-executing engines are unregistered, so a path that still
//      reaches gray-matter's own dispatch throws instead of evaluating.
//
// `stringify` needs barrier 2 as well: gray-matter PARSES string content
// before writing it (index.js:161), so the engine disablement is
// load-bearing there too (see its docstring below).

const matter = require('gray-matter');

// gray-matter reads the language from the line right after the opening
// delimiter ("---js", "--- javascript", ...). A bare "---" declares none.
// Its detection runs on the BOM-STRIPPED content and trims the language line
// with the full Unicode trim — the wrapper mirrors both, or the whitelist
// would miss a declaration gray-matter does see.
const DELIMITER = '---';

const ALLOWED_LANGUAGES = new Set(['', 'yaml', 'yml', 'json']);

/**
 * The front-matter language a document declares, or '' when it declares
 * none. Mirrors gray-matter's own detection (the text after the opening
 * delimiter, up to the first newline, trimmed).
 *
 * @param {string} content - the raw document
 * @returns {string} the declared language, lowercased ('' = none)
 */
function declaredLanguage(content) {
  const text = String(content == null ? '' : content).replace(/^\uFEFF/, '');
  if (!text.startsWith(DELIMITER)) return '';
  // gray-matter's own delimiter rule (index.js:77): a character from the
  // delimiter right after the opening one means it is NOT front matter
  // ("----\n\u2026" is content) \u2014 mirror it, or a 4-dash horizontal rule reads as
  // a language "-" and throws (#2033).
  if (text.charAt(DELIMITER.length) === DELIMITER.slice(-1)) return '';
  const after = text.slice(DELIMITER.length);
  const newline = after.search(/\r?\n/);
  const line = newline === -1 ? after : after.slice(0, newline);
  return line.trim().toLowerCase();
}

/**
 * The options we forward: the caller's, minus the ones that would select
 * an engine by hand (`language` / `lang` — gray-matter's defaults() reads
 * them), plus the disabled code-executing engines.
 *
 * @param {object} options - the caller's options
 * @returns {object} the options to forward
 */
function safeOptions(options) {
  const forwarded = { ...options };
  delete forwarded.language;
  delete forwarded.lang;
  // `parsers` is dropped too: defaults() merges it into engines AFTER the
  // base engines (Object.assign({}, engines, opts.parsers, opts.engines)),
  // and getEngine() resolves options.engines[name] BEFORE the alias
  // (#2008 finding 1, proven empirically). The whitelist below already
  // overwrites every known name, so this is the second belt for a name the
  // whitelist cannot enumerate.
  delete forwarded.parsers;
  // Ours last: a caller cannot re-enable an engine we just disabled.
  // A whitelist, not a denylist of today's aliases: every name the library
  // ships AND every alias getEngine() may resolve (engine.js aliase():
  // js|javascript, coffee|coffeescript|cson, yaml|yml) is disabled except the
  // two data-only ones. The alias keys matter as much as the canonical ones:
  // getEngine reads options.engines[name] BEFORE the alias, so `yml` (an
  // allowed language) reaches a caller-supplied `yml` engine directly.
  const shipped = matter.engines || {};
  const engines = {};
  for (const name of Object.keys(shipped)) engines[name] = false;
  for (const name of ['js', 'javascript', 'coffee', 'coffeescript', 'cson', 'yaml', 'yml', 'json']) {
    engines[name] = false;
  }
  forwarded.engines = { ...(options.engines || {}), ...engines, yaml: shipped.yaml, json: shipped.json };
  return forwarded;
}

/**
 * Parse front matter without ever evaluating it.
 *
 * @param {string} content - the raw document (delimiters included)
 * @param {object} [options] - gray-matter options
 * @returns {object} the parsed file (data / content / excerpt)
 * @throws {Error} when the document declares a language that can execute code
 */
function safeMatter(content, options = {}) {
  const language = declaredLanguage(content);
  if (!ALLOWED_LANGUAGES.has(language)) {
    throw new Error(`Front matter language "${language}" is not allowed (only yaml and json are)`);
  }
  return matter(content, safeOptions(options));
}

/**
 * Serialize a document with its front matter.
 *
 * The engine barrier belongs HERE as well: gray-matter PARSES a string
 * content before writing it (index.js:161 — `if (typeof file === 'string')
 * file = matter(file, options)`), so matter.stringify('---js\n…', data)
 * evaluates the string. The whitelist in safeMatter does not apply here —
 * this path never went through it.
 *
 * @param {string} content - the document body
 * @param {object} data - the front matter
 * @param {object} [options] - gray-matter options
 * @returns {string} the document, front matter included
 */
function stringify(content, data, options = {}) {
  // A pre-parsed file object, not the raw string: gray-matter's stringify
  // wrapper parses a STRING content first (`if (typeof file === 'string')
  // file = matter(file, options)`), which silently consumed and merged the
  // body's own front matter into the written one and selected an engine
  // from the body's `---js` line past the whitelist (#2008 finding 3).
  // Handing over {content, data} keeps the body verbatim and eval-free.
  return matter.stringify({ content: String(content == null ? '' : content), data: {} }, data, safeOptions(options));
}

module.exports = { safeMatter, stringify, declaredLanguage };
=======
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
>>>>>>> origin/main
