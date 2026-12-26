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
 * reachable by rule()'s lookbehind.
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

/**
 * The declarations of the rule whose selector list CONTAINS `selector` — a
 * modifier class (`.a--b`) never answers for its base, and a grouped selector
 * list (`.a, .b {`) answers for both. A pseudo-class suffix is not part of
 * the selector's identity: `.a:has(.b)` answers for `.a`.
 */
function rule(style, selector) {
  const re = /(?<=^|\})\s*([^{};]*?)\s*\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(style)) !== null) {
    const selectors = m[1]
      .split(',')
      .map((s) => s.trim())
      .map((s) => s.split(':')[0].trim());
    if (selectors.includes(selector)) return m[2];
  }
  return null;
}

/**
 * Every rule in the style text, at any depth (a rule nested in a media query
 * is a rule too).
 */
function allRules(style) {
  const out = [];
  const stack = [];
  let selStart = 0;
  for (let i = 0; i < style.length; i++) {
    const c = style[i];
    if (c === '{') {
      stack.push({ selector: style.slice(selStart, i).trim(), bodyStart: i + 1 });
      selStart = i + 1;
    } else if (c === '}') {
      const frame = stack.pop();
      if (frame) out.push({ selector: frame.selector, body: style.slice(frame.bodyStart, i) });
      selStart = i + 1;
    }
  }
  return out;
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
  for (const part of body.split(';')) {
    const colon = part.indexOf(':');
    if (colon === -1) continue;
    if (part.slice(0, colon).trim().toLowerCase() === wanted) {
      out.push(part.slice(colon + 1).trim());
    }
  }
  return out;
}

/**
 * True when a rule body declares `prop` with exactly `value` (whitespace
 * normalized): `flex-wrap: wrap` never matches `wrap-reverse` and
 * `overflow: hidden` never matches `overflow: hidden auto`.
 */
function declares(body, prop, value) {
  const normalize = (s) => s.replace(/\s+/g, ' ').trim();
  return declarations(body, prop).some((v) => normalize(v) === normalize(value));
}

module.exports = { styleBlocks, styleBlock, templateOf, rule, allRules, declarations, declares };
