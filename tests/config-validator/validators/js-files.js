// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
const fs = require('fs');
const path = require('path');

/**
 * The shape of a spec file's NAME (#1800): the one spelling of "a
 * spec/test file" the gates of THIS package that must agree with each
 * other share — the executed-set derivation, the stream-route gate's
 * test-file exclusion, and any future consumer here. Anchored at the
 * end, so it tests a path's tail or a bare file name equally. The
 * failure-path dedupe in tests/e2e (a SEPARATE package) carries the
 * deliberate sibling copy (`SPEC_FILE_RE` in run/file-failure-issues.js)
 * — sharing the constant would invert the dependency direction; if one
 * changes, change both.
 *
 * The shape mirrors Playwright's default testMatch
 * `*.(spec|test).?(c|m)[jt]s?(x)` for the installed runner generation; the
 * config-validation suite pins the installed Playwright to the verified
 * major range (floor 1.51, ceiling the 2.x boundary — #1392, #1511), so a
 * bump past it forces a conscious re-check of this spelling against the
 * new default.
 */
const SPEC_FILE_RE = /\.(?:spec|test)\.[cm]?[jt]sx?$/;

/**
 * Escape regex special characters in a string interpolated into a RegExp
 * source (#1800) — the metacharacter set spelled once, so a forgotten one
 * is fixed once. The gates build patterns from paths and markers read off
 * the tree; a test gate does not execute production source, so this copy
 * is not a twin of anything.
 * @param {string} value - the literal to embed in a RegExp source
 * @returns {string} the escaped literal
 */
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The path with POSIX separators (#2552): `path.relative` answers
 * OS-native separators, and every exclusion list and expected value these
 * gates compare against is spelled with '/'. Normalizing at the comparison
 * site keeps a Windows checkout matching the same lists a Linux CI run
 * matches — the native spelling silently misses every exclusion (the
 * grandfathered files, the allowance entries) and every equality pin.
 * @param {string} value - the native path spelling
 * @returns {string} the POSIX spelling ('/' separators)
 */
const toPosix = (value) => value.split(path.sep).join('/');

/**
 * Every .js file under a root, with the dependency tree pruned.
 *
 * The tree under tests/e2e holds hundreds of .js files inside
 * node_modules — a copy of a contract inside a dependency is not a drift
 * these gates are for, and reading them costs time on every run.
 *
 * The pruning happens on the RESULT, before anything is read: the
 * recursive listing names the dependency files, and they are filtered out
 * here — the gates never open them.
 *
 * @param {string} root - the directory to walk
 * @returns {string[]} the absolute paths of the .js files
 */
const jsFiles = (root) =>
  fs
    .readdirSync(root, { recursive: true })
    .filter((entry) => entry.endsWith('.js'))
    .filter((entry) => !entry.split(path.sep).includes('node_modules'))
    .map((entry) => path.join(root, entry));

// Comments are prose about the code, not the code: a comment that names
// the contract a gate watches must not fail that gate. One pass over the
// whole source — string state (including multi-line template literals)
// must survive across lines, or a `//` inside a backtick template would
// cut real code as a comment. A `//` inside a string (a URL) is not a
// comment, so the scanner skips those. A `/` that OPENS a regex literal
// is not a comment either: the classic heuristic (JSLint's) says a
// slash after `(,=:[!&|?{};` or line start or an operator is a regex,
// one after an identifier/`)`/`]` is division — a quote inside the regex
// therefore cannot flip the scanner into string state.
/**
 * The end of a template's ${...} expression, given the position of its
 * opening brace. The braces are counted, and the strings inside (a
 * nested template among them) are skipped whole.
 */
/**
 * The end of a block comment that starts at `from` — the index of its
 * closing marker (a star followed by a slash), or -1 when the comment is
 * not closed.
 *
 * A closing marker inside a QUOTED string does not end the comment: the
 * string is part of the comment's text, and the comment ends at the
 * marker that follows it. Only the double quote and the backtick open
 * such a string — an apostrophe in prose must not, or every comment
 * that says "it's" would swallow the file.
 *
 * When no marker follows outside a quoted string, the FIRST marker wins
 * (what a JavaScript parser does): a comment with an odd number of
 * double quotes in its prose must not swallow the code after it.
 */
function blockCommentEnd(source, from) {
  // What a JavaScript parser does: the comment ends at the FIRST
  // marker, whatever the prose says.
  const firstMarker = source.indexOf('*/', from);
  let quote = null;
  for (let i = from; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '*' && source[i + 1] === '/') return i;
  }
  // No marker outside a quoted string: the first one wins (the parser's
  // rule), so a comment with an odd number of double quotes in its prose
  // does not swallow the code after it.
  return firstMarker;
}

const skipTemplateExpression = (source, start) => {
  let depth = 0;
  let i = start;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '{') {
      depth++;
      i++;
      continue;
    }
    if (ch === '}') {
      depth--;
      i++;
      if (depth === 0) return i - 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i++;
      while (i < source.length && source[i] !== quote) {
        if (source[i] === '\\') i++;
        i++;
      }
      i++;
      continue;
    }
    i++;
  }
  return source.length - 1;
};

const stripJsComments = (source) => {
  let out = '';
  let state = null; // null | "'" | '"' | '`' | '/'
  let prevSignificant = ''; // last non-whitespace character kept
  let inCharClass = false; // inside a regex character class
  let wordBuffer = ''; // the word being read
  let lastWord = ''; // the last COMPLETED word
  let wordAfterDot = false; // was that word a member name (obj.return)?
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (state === '`') {
      // Inside a template literal, an embedded ${...} is CODE — and it
      // may hold a nested template. Skipping it as a balanced brace
      // group keeps the scanner in the template: reading the nested
      // backtick as the template's end would close the template early
      // and leave the rest of the file in the wrong state.
      if (ch === '\\') {
        out += ch;
        out += source[i + 1] || '';
        i++;
        continue;
      }
      if (ch === '$' && source[i + 1] === '{') {
        const end = skipTemplateExpression(source, i + 1);
        out += source.slice(i, end + 1);
        i = end;
        continue;
      }
      out += ch;
      if (ch === '`') state = null;
      continue;
    }
    if (state && state !== '/') {
      out += ch;
      if (ch === '\\') {
        out += source[i + 1] || '';
        i++;
      } else if (ch === state) {
        state = null;
      }
      continue;
    }
    if (state === '/') {
      // Inside a regex literal: a `\` escapes the next character, and a
      // character class may hold a slash ([A-Za-z0-9_./-]) — the slash
      // inside it does not end the literal.
      out += ch;
      if (ch === '\\') {
        out += source[i + 1] || '';
        i++;
      } else if (ch === '[') {
        inCharClass = true;
      } else if (ch === ']') {
        inCharClass = false;
      } else if (ch === '/' && !inCharClass) {
        state = null;
        prevSignificant = ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      state = ch;
      out += ch;
      prevSignificant = ch;
      wordBuffer = '';
      continue;
    }
    if (ch === '/') {
      // The word before the slash is complete: flush it before the
      // regex heuristic looks at it.
      if (wordBuffer) {
        lastWord = wordBuffer;
        wordBuffer = '';
      }
      if (source[i + 1] === '/') {
        while (i < source.length && source[i] !== '\n') i++;
        out += '\n';
        continue;
      }
      if (source[i + 1] === '*') {
        // The comment ends at the marker that is NOT inside a quoted
        // string. It USED to end at the first marker, so a comment that
        // QUOTES the sequence (a glob — `/* the globs are "**/*" */`) ended
        // at the marker inside the quotes, and the leftover opened a
        // string state that swallowed the code after it — an origin the
        // gate then did not see.
        const end = blockCommentEnd(source, i + 2);
        i = end === -1 ? source.length : end + 1;
        continue;
      }
      // A regex literal can follow a keyword too: `return /…/` is a
      // regex, not a division — reading it as division flips the scanner
      // into string state and the rest of the file (comments included)
      // survives the strip.
      const regexStart =
        '(,=:[!&|?{};+-*%~^<>'.includes(prevSignificant) ||
        prevSignificant === '' ||
        // A keyword may open a regex — but only as a STANDALONE word:
        // `obj.return / 2` is a division.
        (!wordAfterDot &&
          ['return', 'typeof', 'case', 'in', 'of', 'new', 'delete', 'void', 'do', 'else', 'yield', 'await'].includes(
            lastWord
          ));
      if (regexStart && source[i + 1] !== '=') {
        state = '/';
        out += ch;
        continue;
      }
      out += ch;
      prevSignificant = ch;
      continue;
    }
    out += ch;
    // The character BEFORE this one — the word's first character reads
    // it, to know whether the word is a member name (obj.return).
    const before = prevSignificant;
    if (!/\s/.test(ch)) prevSignificant = ch;
    if (/[A-Za-z0-9_$]/.test(ch)) {
      // The first character of a word: what came before it decides
      // whether it is a member name (obj.return) or a keyword.
      if (!wordBuffer) wordAfterDot = before === '.';
      wordBuffer += ch;
    } else {
      // Whitespace ENDS the word (a keyword may be followed by a
      // space); the completed word is what the regex heuristic reads.
      if (wordBuffer) {
        lastWord = wordBuffer;
        wordBuffer = '';
      }
    }
  }
  return out;
};

module.exports = { jsFiles, stripJsComments, SPEC_FILE_RE, escapeRegExp, toPosix };
