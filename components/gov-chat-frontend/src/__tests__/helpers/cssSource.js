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

/** Drop <script> blocks (and HTML comments) so a template literal in a
 *  component's script can never masquerade as a <style> block or a
 *  <template> element (FileDetailsDialog embeds a `<style>` string). */
function withoutScriptsAndComments(source) {
  return source.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '').replace(/<!--[\s\S]*?-->/g, '');
}

/** Every top-level <style> block of one component source, in document order. */
function styleBlocks(source) {
  return Array.from(withoutScriptsAndComments(source).matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi), (m) => m[1]);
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
 * script blocks and HTML comments are dropped first, so a string in the
 * script cannot satisfy a template gate).
 */
function templateOf(source) {
  const markup = withoutScriptsAndComments(source);
  const open = markup.indexOf('<template');
  const close = markup.lastIndexOf('</template>');
  if (open !== -1 && close > open) return markup.slice(open, close + '</template>'.length);
  const start = markup.indexOf('<style');
  return start === -1 ? markup : markup.slice(0, start);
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
 * containers only and are not returned. Braces inside quoted strings or
 * url() tokens do not open or close a rule. Each rule carries its `depth`
 * (0 = top-level), so `rule()` can prefer the base rule over a responsive
 * override.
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
      stack.push({
        selector: selectorBefore(css.slice(selStart, i)),
        bodyStart: i + 1,
        depth: stack.length
      });
      selStart = i + 1;
    } else if (c === '}') {
      const frame = stack.pop();
      if (frame && !frame.selector.startsWith('@')) {
        out.push({ selector: frame.selector, body: css.slice(frame.bodyStart, i), depth: frame.depth });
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
 * A pseudo-element (`::before`) keeps its identity, so it never answers for
 * the base selector.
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
    else if (c === ':' && depth === 0) {
      if (selector[i + 1] === ':') return selector.trim();
      return selector.slice(0, i).trim();
    }
  }
  return selector.trim();
}

/** The subject compound of one selector: the last compound selector with its
 *  pseudo-classes/elements (and their arguments) removed. */
function subjectCompound(selector) {
  let depth = 0;
  let brackets = 0;
  let quote = null;
  let start = 0;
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
    else if (c === '[') brackets += 1;
    else if (c === ']' && brackets > 0) brackets -= 1;
    else if (
      depth === 0 &&
      brackets === 0 &&
      (c === ' ' || c === '\t' || c === '\n' || c === '>' || c === '+' || c === '~')
    ) {
      start = i + 1;
    }
  }
  let out = '';
  for (let i = start; i < selector.length; i++) {
    const c = selector[i];
    if (c !== ':') {
      out += c;
      continue;
    }
    let j = i + 1;
    while (j < selector.length && /[\w-]/.test(selector[j])) j += 1;
    if (selector[j] === '(') {
      let d = 1;
      let q = null;
      j += 1;
      while (j < selector.length && d > 0) {
        const ch = selector[j];
        if (q) {
          if (ch === '\\') j += 1;
          else if (ch === q) q = null;
        } else if (ch === '"' || ch === "'") q = ch;
        else if (ch === '(') d += 1;
        else if (ch === ')') d -= 1;
        j += 1;
      }
    }
    i = j - 1;
  }
  return out.trim();
}

/**
 * True when any selector in `selectorList` targets the element `target`
 * (one simple selector such as `.ds-pill`) as its subject. Prefixes
 * (`.row .ds-pill`) are ignored and pseudo-class arguments (`:has(.x)`) are
 * not part of the subject compound, so `.row--meta:has(.ds-pill)` does not
 * answer for `.ds-pill`.
 */
function selectorTargets(selectorList, target) {
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(escaped + '(?![\\w-])');
  return splitSelectors(selectorList).some((selector) => re.test(subjectCompound(selector)));
}

/**
 * The declarations of the rule that describes `selector`: top-level rules
 * win over rules nested in an at-rule, exact selector matches win over
 * pseudo-class identity matches, and the LAST matching top-level rule wins
 * (CSS cascade). So `.a` still answers with `.a:has(.b)` when there is no
 * plain `.a` rule, but a `.a:hover` rule can never shadow the base `.a` rule
 * and a responsive `@media` override never stands in for it. A modifier class
 * (`.a--b`) never answers for its base, and a grouped selector list
 * (`.a, .b {`) answers for both.
 */
function rule(style, selector) {
  const rules = allRules(style);
  const matchExact = (r) => splitSelectors(r.selector).includes(selector);
  const matchIdentity = (r) => splitSelectors(r.selector).map(selectorIdentity).includes(selector);
  const topLevel = rules.filter((r) => r.depth === 0);
  const exactTop = topLevel.filter(matchExact).pop();
  if (exactTop) return exactTop.body;
  const identityTop = topLevel.filter(matchIdentity).pop();
  if (identityTop) return identityTop.body;
  const exact = rules.filter(matchExact).pop();
  if (exact) return exact.body;
  const byIdentity = rules.filter(matchIdentity).pop();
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
 * Every declaration of `prop` in a rule body, value trimmed (a trailing
 * `!important` is stripped so the value is the one the browser applies), in
 * source order. Matched by whole property name so `overflow` never answers
 * with `text-overflow`'s value.
 */
function declarations(body, prop) {
  if (body == null) return [];
  const wanted = prop.toLowerCase();
  const out = [];
  for (const part of splitDeclarations(body)) {
    const colon = part.indexOf(':');
    if (colon === -1) continue;
    if (part.slice(0, colon).trim().toLowerCase() === wanted) {
      out.push(
        part
          .slice(colon + 1)
          .trim()
          .replace(/\s*!important\s*$/i, '')
          .trim()
      );
    }
  }
  return out;
}

/**
 * True when the EFFECTIVE (last-wins) declaration of `prop` in the rule body
 * is exactly `value` (whitespace normalized, unquoted keyword case folded):
 * `flex-wrap: wrap` never matches `wrap-reverse`, `overflow: hidden` never
 * matches `overflow: hidden auto`, and a later `max-width: none` defeats an
 * earlier `max-width: 100%`.
 */
function declares(body, prop, value) {
  const normalize = (s) => s.replace(/\s+/g, ' ').trim();
  const fold = (s) => (/["']/.test(s) ? s : s.toLowerCase());
  const values = declarations(body, prop);
  return values.length > 0 && fold(normalize(values[values.length - 1])) === fold(normalize(value));
}

/** Every <DsPill> element in a template: its open tag and its full markup.
 *  The open-tag scan respects quoted attribute values (a `>` inside an
 *  expression does not end the tag) and the closing-tag scan accepts the
 *  multiline `</DsPill >` Prettier produces. */
function dsPillElements(template) {
  const out = [];
  const re = /<DsPill\b/g;
  let m;
  while ((m = re.exec(template)) !== null) {
    let i = m.index + m[0].length;
    let quote = null;
    for (; i < template.length; i++) {
      const c = template[i];
      if (quote) {
        if (c === quote) quote = null;
      } else if (c === '"' || c === "'") {
        quote = c;
      } else if (c === '>') {
        i += 1;
        break;
      }
    }
    const tag = template.slice(m.index, i);
    if (tag.trimEnd().endsWith('/>')) {
      out.push({ tag, html: tag });
      re.lastIndex = i;
      continue;
    }
    const close = /<\/DsPill\s*>/.exec(template.slice(i));
    const end = close ? i + close.index + close[0].length : i;
    out.push({ tag, html: template.slice(m.index, end) });
    re.lastIndex = end;
  }
  return out;
}

module.exports = {
  styleBlocks,
  styleBlock,
  templateOf,
  rule,
  allRules,
  splitSelectors,
  selectorIdentity,
  selectorTargets,
  declarations,
  declares,
  dsPillElements
};
