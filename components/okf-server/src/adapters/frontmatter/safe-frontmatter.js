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
const yaml = require('js-yaml');

// W5.2 (SPEC §4, ADR okf-046 G9): front matter is YAML 1.2 with the CORE
// schema. The engines here REPLACE gray-matter's bundled js-yaml 3 pair:
//   load — CORE_SCHEMA, exactly what §4 names: dates and yes/no stay STRINGS
//     (the 1.1 Date artifact is gone), sexagesimals stay strings, numbers
//     coerce per 1.2 core (decimal, 0o, 0x), duplicate keys are rejected
//     (§4: producers MUST NOT write them; consumers MAY reject).
//   dump — the DEFAULT_SCHEMA's quoting decisions: a STRING that some other
//     consumer's schema could resolve to a non-string (a date under a 1.1
//     timestamp resolver, 'yes', '12') dumps QUOTED (§4 SHOULD), while 1.2
//     core values (booleans, numbers, null) dump plain. Load and dump
//     together round-trip every value class byte-stably under THIS engine.
const yaml12Engine = {
  parse: (str) => yaml.load(str, { schema: yaml.CORE_SCHEMA }),
  stringify: (data) => yaml.dump(data, { noRefs: true })
};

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
  // Only the CODE-EXECUTING names need the explicit belt: the shipped-keys
  // loop above already falsifies everything gray-matter ships (yaml/yml/json
  // included), and the forwarding literal below wires the data languages.
  for (const name of ['js', 'javascript', 'coffee', 'coffeescript', 'cson']) {
    engines[name] = false;
  }
  forwarded.engines = {
    ...(options.engines || {}),
    ...engines,
    yaml: yaml12Engine, // W5.2: the §4 engine pair (see the constant above)
    yml: yaml12Engine,
    json: shipped.json
  };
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
