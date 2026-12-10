// Front-matter parsing that CANNOT execute code.
//
// gray-matter picks its parser from the TEXT right after the opening
// delimiter: a document that starts with "---js" selects the JavaScript
// engine, which eval()s the front matter (CVE-2026-78847 — every published
// version is affected, there is no upstream fix). The documents that reach
// this code come from crawls, imports, uploads and pasted content, so that
// path is reachable: a document would execute attacker JavaScript in the
// steward's browser, with the admin session.
//
// Two barriers, both cheap:
//   1. only YAML and JSON front matter is accepted — any other declared
//      language is refused with a clear error, and nothing is evaluated;
//   2. the code-executing engines are unregistered, so a path that still
//      reaches gray-matter's own dispatch throws instead of evaluating.
//
// stringify needs the barrier too: gray-matter PARSES a string content
// before writing it (index.js:161), so matter.stringify('---js\\n…')
// evaluates the string — the whitelist alone would not close that path.
//
// The server-side counterpart is components/okf-server/services/safe-frontmatter.js
// (same two barriers, same reasoning).

import matter from 'gray-matter';

const DELIMITER = '---';

// gray-matter strips the BOM, then takes the language from the text right
// after the opening delimiter, up to the first newline, trimmed.
function declaredLanguage(content) {
  const text = String(content == null ? '' : content).replace(/^\uFEFF/, '');
  if (!text.startsWith(DELIMITER)) return '';
  // gray-matter's own delimiter rule (index.js:77): a character from the
  // delimiter right after the opening one means it is NOT front matter
  // ("----\n…" is content) — mirror it, or a 4-dash horizontal rule reads as
  // a language "-" and throws (#2033).
  if (text.charAt(DELIMITER.length) === DELIMITER.slice(-1)) return '';
  const after = text.slice(DELIMITER.length);
  const newline = after.search(/\r?\n/);
  const line = newline === -1 ? after : after.slice(0, newline);
  return line.trim().toLowerCase();
}

const ALLOWED_LANGUAGES = new Set(['', 'yaml', 'yml', 'json']);

// The engines that can EXECUTE code are unregistered: gray-matter merges the
// default engines with the caller's, so `false` here replaces the eval-based
// ones and their dispatch throws instead of evaluating.
function safeEngines(options) {
  // A whitelist, not a denylist of today's aliases: every name the library
  // ships AND every alias getEngine() may resolve (js|javascript,
  // coffee|coffeescript|cson, yaml|yml) is disabled except the two data-only
  // ones, so a key added upstream or a caller alias cannot re-enable eval
  // (#2008 finding 1). The alias keys matter as much as the canonical ones:
  // getEngine reads options.engines[name] BEFORE the alias, so `yml` (an
  // allowed language) reaches a caller-supplied `yml` engine directly.
  const shipped = matter.engines || {};
  const engines = {};
  for (const name of Object.keys(shipped)) engines[name] = false;
  for (const name of ['js', 'javascript', 'coffee', 'coffeescript', 'cson', 'yaml', 'yml', 'json']) {
    engines[name] = false;
  }
  return { ...(options.engines || {}), ...engines, yaml: shipped.yaml, json: shipped.json };
}

// The options we forward: the caller's, minus the ones that would select an
// engine by hand (`language` / `lang` — gray-matter's defaults() reads
// them), plus the disabled code-executing engines.
function safeOptions(options) {
  const forwarded = { ...options };
  delete forwarded.language;
  delete forwarded.lang;
  delete forwarded.parsers;
  forwarded.engines = safeEngines(options);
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
export function safeMatter(content, options = {}) {
  const language = declaredLanguage(content);
  if (!ALLOWED_LANGUAGES.has(language)) {
    throw new Error(`Front matter language "${language}" is not allowed (only yaml and json are)`);
  }
  return matter(content, safeOptions(options));
}

/**
 * Serialize a document with its front matter, without ever evaluating the
 * content it is given.
 *
 * @param {string} content - the document body
 * @param {object} data - the front matter
 * @param {object} [options] - gray-matter options
 * @returns {string} the document, front matter included
 */
export function safeStringify(content, data, options = {}) {
  // A pre-parsed file object, never the raw string: gray-matter's stringify
  // wrapper parses a STRING content first (`if (typeof file === 'string')
  // file = matter(file, options)`), which silently consumed and merged the
  // body's own front matter into the written one and selected an engine from
  // the body's `---js` line past the whitelist (#2008 finding 3). The body is
  // kept verbatim by handing over {content, data}.
  return matter.stringify({ content: String(content == null ? '' : content), data: {} }, data, safeOptions(options));
}

export { declaredLanguage };
