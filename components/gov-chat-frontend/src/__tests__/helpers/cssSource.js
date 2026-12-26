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

/**
 * The component's style text as one normalized CSS string: comments stripped
 * (a comment may hold a brace, which would cut a rule's body short) and the
 * whitespace after a '}' collapsed so the rule that comes next is still
 * reachable by allRules().
 */
function styleBlock(source) {
  return styleBlocks(source)
    .join('\n')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/}\s+/g, '}');
}

/** The template part of a component source (everything before <style>). */
function templateOf(source) {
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
 * containers only and are not returned.
 */
function allRules(style) {
  const out = [];
  const stack = [];
  let selStart = 0;
  for (let i = 0; i < style.length; i++) {
    const c = style[i];
    if (c === '{') {
      stack.push({ selector: selectorBefore(style.slice(selStart, i)), bodyStart: i + 1 });
      selStart = i + 1;
    } else if (c === '}') {
      const frame = stack.pop();
      if (frame && !frame.selector.startsWith('@')) {
        out.push({ selector: frame.selector, body: style.slice(frame.bodyStart, i) });
      }
      selStart = i + 1;
    }
  }
  return out;
}

/** The selector tokens of a selector list. A pseudo-class suffix is not part
 *  of the selector's identity: `.a:has(.b)` answers for `.a`. */
function selectorsOf(selectorList) {
  return selectorList
    .split(',')
    .map((s) => s.trim())
    .map((s) => s.split(':')[0].trim());
}

/**
 * The declarations of the first rule whose selector list CONTAINS
 * `selector` — a modifier class (`.a--b`) never answers for its base, and a
 * grouped selector list (`.a, .b {`) answers for both. Resolved over
 * allRules(), so a rule nested in an at-rule is found like any other.
 */
function rule(style, selector) {
  const match = allRules(style).find((r) => selectorsOf(r.selector).includes(selector));
  return match ? match.body : null;
}

/**
 * The declaration parts of a rule body, split on top-level semicolons only:
 * a semicolon inside a quoted string or inside parentheses (a data URI, a
 * quoted value) does not end a declaration.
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
    if (c === '"' || c === "'") quote = c;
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
