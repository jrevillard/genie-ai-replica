'use strict';

/**
 * Shared source-text CSS reader for the style gates (#3195).
 *
 * jsdom has no layout engine (no box, no overflow), so the chip-containment
 * and dashboard-card-wrap gates read the components' style blocks directly.
 * Three specs used to carry their own copy of this reader — the two gate
 * specs had already drifted (#3162 matched anchored declarations while #3176
 * used substring needles) — so the mechanism lives here once and every spec
 * imports it.
 */

/** Every <style> block of one component source, in document order. */
function styleBlocks(source) {
  return Array.from(source.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g), (m) => m[1]);
}

/** True when `css` carries an unquoted `url(` token at `i` (start of the
 *  identifier, not the tail of a longer one). */
function isUrlOpen(css, i) {
  if (i > 0 && /[A-Za-z0-9_-]/.test(css[i - 1])) return false;
  return css.slice(i, i + 4).toLowerCase() === 'url(';
}

/** Index just past the closing paren of the `url(` token opening at `start`,
 *  honouring quotes and escapes inside it. */
function urlEnd(css, start) {
  let quote = null;
  for (let i = start + 4; i < css.length; i++) {
    const c = css[i];
    if (quote) {
      if (c === '\\') i += 1;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === '\\') i += 1;
    else if (c === ')') return i + 1;
  }
  return css.length;
}

/** Remove CSS comments without touching comment-like text inside quotes or
 *  url() tokens (an unquoted url may carry braces, quotes and comment-like
 *  characters that are part of the URL, not CSS structure). */
function stripComments(css) {
  let out = '';
  let quote = null;
  for (let i = 0; i < css.length; i++) {
    const c = css[i];
    if (quote) {
      out += c;
      if (c === '\\' && i + 1 < css.length) {
        out += css[i + 1];
        i += 1;
      } else if (c === quote) {
        quote = null;
      }
      continue;
    }
    if (isUrlOpen(css, i)) {
      const end = urlEnd(css, i);
      out += css.slice(i, end);
      i = end - 1;
    } else if (c === '"' || c === "'") {
      quote = c;
      out += c;
    } else if (c === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 1;
    } else {
      out += c;
    }
  }
  return out;
}

/**
 * The component's style text as one normalized CSS string: comments stripped
 * (a comment may hold a brace, which would cut a rule's body short) and every
 * style block joined. Quoted strings are preserved verbatim.
 */
function styleBlock(source) {
  return stripComments(styleBlocks(source).join('\n'));
}

/**
 * The top-level <template> element of a component source (its markup only —
 * a string in the script cannot satisfy a template gate).
 */
function templateOf(source) {
  const open = source.indexOf('<template');
  const close = source.lastIndexOf('</template>');
  if (open !== -1 && close > open) return source.slice(open, close + '</template>'.length);
  const start = source.indexOf('<style');
  return start === -1 ? source : source.slice(0, start);
}

/** The selector text immediately before a rule's opening brace; leading
 *  at-statements (`@import ...;`) are not part of it. */
function selectorBefore(text) {
  const semi = text.lastIndexOf(';');
  return (semi === -1 ? text : text.slice(semi + 1)).trim();
}

/**
 * Every style rule in the style text, at any depth (a rule nested in a media
 * query is a rule too). At-rule frames (`@media`, `@supports`, ...) are
 * containers only and are not returned. Braces inside quoted strings do not
 * open or close a rule.
 */
function allRules(style) {
  const css = stripComments(style);
  const out = [];
  const stack = [];
  let selStart = 0;
  let quote = null;
  for (let i = 0; i < css.length; i++) {
    const c = css[i];
    if (quote) {
      if (c === '\\') i += 1;
      else if (c === quote) quote = null;
      continue;
    }
    if (isUrlOpen(css, i)) {
      i = urlEnd(css, i) - 1;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '{') {
      stack.push({ selector: selectorBefore(css.slice(selStart, i)), bodyStart: i + 1 });
      selStart = i + 1;
    } else if (c === '}') {
      const frame = stack.pop();
      if (frame && !frame.selector.startsWith('@')) {
        out.push({ selector: frame.selector, body: css.slice(frame.bodyStart, i) });
      }
      selStart = i + 1;
    }
  }
  return out;
}

/**
 * Split a selector list on top-level commas: a comma inside `:is()`, `:not()`
 * or `:has()` belongs to that pseudo-class, not to the list.
 */
function splitSelectors(selectorList) {
  const parts = [];
  let start = 0;
  let depth = 0;
  let quote = null;
  for (let i = 0; i < selectorList.length; i++) {
    const c = selectorList[i];
    if (quote) {
      if (c === '\\') i += 1;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === '(') depth += 1;
    else if (c === ')' && depth > 0) depth -= 1;
    else if (c === ',' && depth === 0) {
      parts.push(selectorList.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(selectorList.slice(start));
  return parts.map((s) => s.trim()).filter(Boolean);
}

/**
 * A selector's identity: the text before its first top-level pseudo-class
 * suffix, so `.a:has(.b)` and `.a:hover` both describe the `.a` target.
 */
function selectorIdentity(selector) {
  let depth = 0;
  let quote = null;
  for (let i = 0; i < selector.length; i++) {
    const c = selector[i];
    if (quote) {
      if (c === '\\') i += 1;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === '(') depth += 1;
    else if (c === ')' && depth > 0) depth -= 1;
    else if (c === ':' && depth === 0) return selector.slice(0, i).trim();
  }
  return selector.trim();
}

/**
 * The declarations of the rule that describes `selector`: an exact selector
 * match wins; otherwise the first rule whose selector identity matches (so
 * `.a` still answers with `.a:has(.b)` when there is no plain `.a` rule, but
 * a `.a:hover` rule can never shadow the base `.a` rule). A modifier class
 * (`.a--b`) never answers for its base, and a grouped selector list
 * (`.a, .b {`) answers for both. Resolved over allRules(), so a rule nested
 * in an at-rule is found like any other.
 */
function rule(style, selector) {
  const rules = allRules(style);
  const exact = rules.find((r) => splitSelectors(r.selector).includes(selector));
  if (exact) return exact.body;
  const byIdentity = rules.find((r) => splitSelectors(r.selector).map(selectorIdentity).includes(selector));
  return byIdentity ? byIdentity.body : null;
}

/**
 * The declaration parts of a rule body, split on top-level semicolons only:
 * a semicolon inside a quoted string, inside parentheses (a data URI, a
 * quoted value) or inside a url() token does not end a declaration.
 */
function splitDeclarations(body) {
  const parts = [];
  let start = 0;
  let depth = 0;
  let quote = null;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (quote) {
      if (c === '\\') i += 1;
      else if (c === quote) quote = null;
      continue;
    }
    if (isUrlOpen(body, i)) {
      i = urlEnd(body, i) - 1;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '(') depth += 1;
    else if (c === ')' && depth > 0) depth -= 1;
    else if (c === ';' && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts;
}

/**
 * Every declaration of `prop` in a rule body, value trimmed, in source order.
 * Matched by whole property name so `overflow` never answers with
 * `text-overflow`'s value.
 */
function declarations(body, prop) {
  if (body == null) return [];
  const wanted = prop.toLowerCase();
  const out = [];
  for (const part of splitDeclarations(body)) {
    const colon = part.indexOf(':');
    if (colon === -1) continue;
    if (part.slice(0, colon).trim().toLowerCase() === wanted) {
      out.push(part.slice(colon + 1).trim());
    }
  }
  return out;
}

/**
 * True when the EFFECTIVE (last-wins) declaration of `prop` in the rule body
 * is exactly `value` (whitespace normalized): `flex-wrap: wrap` never matches
 * `wrap-reverse`, `overflow: hidden` never matches `overflow: hidden auto`, and
 * a later `max-width: none` defeats an earlier `max-width: 100%`.
 */
function declares(body, prop, value) {
  const normalize = (s) => s.replace(/\s+/g, ' ').trim();
  const values = declarations(body, prop);
  return values.length > 0 && normalize(values[values.length - 1]) === normalize(value);
}

module.exports = { styleBlocks, styleBlock, templateOf, rule, allRules, declarations, declares };
