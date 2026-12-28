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

/** One source with every <script> block removed, block by block. A
 *  one-line block closes on its opener's own line; anything else closes at
 *  the first line-anchored </script>, so a `</script>` inside a JS string
 *  does not end the block early. No anchored close: keep the text (a false
 *  positive beats a swallowed template). */
function stripScripts(src) {
  const CLOSE = '</script>';
  let out = '';
  let i = 0;
  while (i < src.length) {
    const open = src.indexOf('<script', i);
    if (open === -1) {
      out += src.slice(i);
      break;
    }
    out += src.slice(i, open);
    const lineEnd = src.indexOf('\n', open);
    const sameLine = src.indexOf(CLOSE, open);
    let close = -1;
    if (sameLine !== -1 && (lineEnd === -1 || sameLine < lineEnd)) {
      close = sameLine + CLOSE.length;
    } else {
      const anchored = /^[ \t]*<\/script>/m.exec(src.slice(open));
      if (anchored) close = open + anchored.index + anchored[0].length;
    }
    if (close === -1) {
      out += src.slice(open);
      break;
    }
    i = close;
  }
  return out;
}

/** Drop <script> blocks (and HTML comments) so a template literal in a
 *  component's script can never masquerade as a <style> block or a
 *  <template> element (FileDetailsDialog embeds a `<style>` string). */
function withoutScriptsAndComments(source) {
  return stripScripts(source).replace(/<!--[\s\S]*?-->/g, '');
}

/** Every top-level <style> block of one component source, in document order.
 *  Pass `{ stripped: true }` when the caller already ran
 *  withoutScriptsAndComments() on the source. */
function styleBlocks(source, options = {}) {
  const markup = options.stripped ? source : withoutScriptsAndComments(source);
  return Array.from(markup.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi), (m) => m[1]);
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
  if (css.indexOf('/*') === -1) return css;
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
      const prev = out[out.length - 1] || '';
      const next = css[end + 2] || '';
      if (prev && next && !/\s/.test(prev) && !/\s/.test(next)) out += ' ';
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
 * script cannot satisfy a template gate). Pass `{ stripped: true }` when
 * the caller has already dropped them (as `styleBlocks` does).
 */
function templateOf(source, options = {}) {
  const markup = options.stripped ? source : withoutScriptsAndComments(source);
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
        out.push({
          selector: frame.selector,
          selectors: splitSelectors(frame.selector),
          body: css.slice(frame.bodyStart, i),
          depth: frame.depth
        });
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

/** Vue's scoped escapes, as its compiler reads them: `:deep(X)`, its legacy
 *  alias `::v-deep(X)` and `:slotted(X)` keep X where the escape stood, and
 *  `:global(X)` (alias `::v-global(X)`) keeps X ALONE — the compiler drops
 *  the selector around it. A quoted string is copied as it is. An argument
 *  may hold one level of parentheses (`:deep(.a:nth-child(2))`); a deeper
 *  one is not recognised, and X is then not read. */
const SCOPED_ESCAPE = /(["'])(?:\\.|(?!\1)[^\\])*\1|(::?v?-?(?:deep|global|slotted))\(((?:[^()]|\([^()]*\))*)\)/g;
const CUT = '\u0000';

/** The HTML (and CSS) whitespace: space, tab, newline, line feed, form
 *  feed. One declaration, so the class-token split, the class-name guard
 *  and the compound reader cannot drift apart. */
const HTML_SPACE = ' \t\n\f\r';
const HTML_SPACE_RE = new RegExp(`[${HTML_SPACE}]`);
const HTML_SPACE_RUN_RE = new RegExp(`[${HTML_SPACE}]+`);

/** The two tests the tag scanner runs per character, hoisted so its hot
 *  loop allocates no regex. Neither carries state. */
const WS = /\s/;
const NOT_NAME = /[^\s=/>]/;

/** `selector` with every scoped escape replaced by what Vue's compiler
 *  keeps of it. The escape names no element of its own: it lifts the scope
 *  of X. */
function unscoped(selector) {
  const text = selector.replace(SCOPED_ESCAPE, (match, quote, name, inner) => {
    if (quote) return match;
    // the compiler drops what follows `:global(X)`: the marker is where the cut lands
    return ` ${inner}${/global$/.test(name) ? CUT : ''}`;
  });
  const cut = text.indexOf(CUT);
  return cut === -1 ? text : text.slice(0, cut);
}

/** The raw subject compound of one selector: its last compound selector
 *  (prefixes and combinators dropped). A scoped escape is read as what its
 *  compiler keeps (see `unscoped`). */
function subjectText(selector) {
  const text = unscoped(selector);
  let depth = 0;
  let brackets = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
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
    else if (depth === 0 && brackets === 0 && (HTML_SPACE_RE.test(c) || c === '>' || c === '+' || c === '~')) {
      start = i + 1;
    }
  }
  return text.slice(start).trim();
}

/** True when the selector's subject compound carries a `::pseudo-element`.
 *  A colon inside parentheses, square brackets or quotes is not one. */
function hasPseudoElement(compound) {
  let depth = 0;
  let bracket = 0;
  let quote = null;
  for (let i = 0; i < compound.length; i++) {
    const c = compound[i];
    if (quote) {
      if (c === '\\') i += 1;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === '(') depth += 1;
    else if (c === ')' && depth > 0) depth -= 1;
    else if (c === '[') bracket += 1;
    else if (c === ']' && bracket > 0) bracket -= 1;
    else if (c === ':' && depth === 0 && bracket === 0 && compound[i + 1] === ':') return true;
  }
  return false;
}

/** Strip pseudo-classes (and their arguments) from a subject compound.
 *  A colon inside parentheses, square brackets or quotes is left alone. */
function stripPseudoClasses(compound) {
  let out = '';
  let depth = 0;
  let bracket = 0;
  let quote = null;
  for (let i = 0; i < compound.length; i++) {
    const c = compound[i];
    if (quote) {
      out += c;
      if (c === '\\') {
        out += compound[i + 1] || '';
        i += 1;
      } else if (c === quote) {
        quote = null;
      }
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      out += c;
      continue;
    }
    if (c === '(') depth += 1;
    else if (c === ')') depth = Math.max(0, depth - 1);
    else if (c === '[') bracket += 1;
    else if (c === ']') bracket = Math.max(0, bracket - 1);
    else if (c === ':' && depth === 0 && bracket === 0) {
      let j = i + 1;
      while (j < compound.length && /[\w-]/.test(compound[j])) j += 1;
      if (compound[j] === '(') {
        let d = 1;
        let q = null;
        j += 1;
        while (j < compound.length && d > 0) {
          const ch = compound[j];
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
      continue;
    }
    out += c;
  }
  return out.trim();
}

/**
 * A selector's identity: its subject compound with its first top-level
 * pseudo-class suffix removed (`.a:has(.b)` and `.a:hover` both describe
 * `.a`; `.a:hover .b` describes `.b`); a colon inside an attribute
 * selector is not a pseudo-class. A pseudo-element (`::before`) keeps
 * its whole subject compound, so it never answers for the base selector,
 * and a bare pseudo-class (`:root`) is its own identity instead of ''.
 */
function selectorIdentity(selector) {
  const compound = subjectText(selector);
  if (!compound) return selector.trim();
  if (hasPseudoElement(compound)) return compound;
  let depth = 0;
  let bracket = 0;
  let quote = null;
  for (let i = 0; i < compound.length; i++) {
    const c = compound[i];
    if (quote) {
      if (c === '\\') i += 1;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === '(') depth += 1;
    else if (c === ')' && depth > 0) depth -= 1;
    else if (c === '[') bracket += 1;
    else if (c === ']' && bracket > 0) bracket -= 1;
    else if (c === ':' && depth === 0 && bracket === 0) {
      if (i === 0) return compound;
      return compound.slice(0, i).trim();
    }
  }
  return compound;
}

/** A literal string with its regex metacharacters escaped, for interpolation
 *  into a RegExp source. */
function escapeRe(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The close tag of `name` as a regex source: `</name\\s*>`. One
 *  construction, so the element scanner and the consumer's own-close strip
 *  cannot drift (#3256). */
function closeTagPattern(name) {
  return `</${escapeRe(name)}\\s*>`;
}

/** A literal tag or class name as a whole-token regex source: escaped, then
 *  `(?![\w-])` — NOT `\b`, which fires before a hyphen and lets a
 *  hyphen-suffixed sibling (`ds-pill-group`, `<button-group>`) match (#3238).
 *  One helper so the escape and anchor idiom cannot drift between the
 *  selector matcher and the element scanners (#3244). The element scanners
 *  use `tagNamePattern` instead (a stricter anchor, #3253); this one serves
 *  the SELECTOR matcher, whose target is a compound the rule may reach
 *  rather than a whole tag name. */
function namePattern(name) {
  return `${escapeRe(name)}(?![\\w-])`;
}

/** A literal TAG name as a whole-tag regex source: escaped, then
 *  `(?![\w.:-])` — the anchor also rejects `.` and `:`, so `ds-pill` never
 *  matches the distinct tag `ds-pill.foo` (#3253).
 *
 *  `namePattern` keeps the looser `(?![\w-])` anchor, and the two are
 *  deliberately different: the selector matcher asks "does this rule reach
 *  the element", and a compound `.a.b` (two classes) does reach a `.a`
 *  element; the element scanners ask "is this the whole tag name", and
 *  `.a.b` is not the tag `a`. */
function tagNamePattern(name) {
  return `${escapeRe(name)}(?![\\w.:-])`;
}

/** One tag-name grammar shared by the scanner's open-tag parse and
 *  elementsOf's validation: a letter first, then word chars, `.`, `:` and
 *  `-` (custom elements, namespaced tags). */
const TAG_NAME_SRC = '[A-Za-z][\\w.:-]*';
const OPEN_TAG_NAME = new RegExp(`^<(${TAG_NAME_SRC})`);
const TAG_NAME = new RegExp(`^${TAG_NAME_SRC}$`);

/** The tag name of an open tag, read with the shared grammar — or null when
 *  the text does not open a tag. The one reader for the grammar, so a
 *  sibling scanner cannot drift from it (#3256). */
function tagNameOf(openTag) {
  const m = OPEN_TAG_NAME.exec(openTag);
  return m ? m[1] : null;
}

/** The characters that introduce a CSS selector: a class, an id, an
 *  attribute, a pseudo-class, the universal selector. */
const SELECTOR_INTRODUCERS = '.#[*:';

/** True when `target` is one SIMPLE selector: one compound, so no combinator
 *  (`.a .b`, `.a>.b`), no selector list (`.a,.b`), and not empty. The
 *  compound's own text may hold a quoted space (`[title="a b"]`) or a
 *  functional pseudo-class (`:not(.a .b)`) — those are still one selector.
 *
 *  A target that is not a simple selector is refused loudly: an empty one
 *  matched every compound that starts with a non-word character (`.`, `:`…),
 *  so a gate driven by a missing constant answered TRUE instead of failing
 *  (#3252). A well-formed target the stylesheet lacks is not an error: it
 *  answers false.
 *
 *  A scoped escape (`:deep(.chip)`) is not a simple selector either — it
 *  names no element of its own — so it is refused too. */
function isSimpleSelector(target) {
  if (typeof target !== 'string') return false;
  const text = target.trim();
  if (text === '') return false;
  // the split must be LOSSLESS: `splitSelectors` drops an empty member, so
  // `,.a` would look like one selector
  const parts = splitSelectors(text);
  return parts.length === 1 && parts[0] === text && subjectText(text) === text;
}

/** True when `name` is a class name: one token of the class attribute, so no
 *  ASCII whitespace (the attribute splits on it — the HTML whitespace, not
 *  the Unicode one) and not empty. Any other token is a legal class name:
 *  the HTML class attribute holds arbitrary tokens, so `:hover`, `.foo` and
 *  `[hidden]` are class names like any other. */
function isClassName(name) {
  if (typeof name !== 'string' || name === '') return false;
  return !HTML_SPACE_RE.test(name);
}

/**
 * True when any selector in `selectorList` targets the element `target`
 * (one simple selector such as `.ds-pill`) as its subject. Prefixes
 * (`.row .ds-pill`) are ignored and pseudo-class arguments (`:has(.x)`) are
 * not part of the subject compound, so `.row--meta:has(.ds-pill)` does not
 * answer for `.ds-pill`; a pseudo-element rule (`.ds-pill::before`) styles
 * the pseudo-element, not the pill itself, so it never matches. A subject
 * that is only pseudo-classes (`> :last-child`, `:is(.ds-pill)`) may be any
 * element, so it answers for every target. A scoped escape (`.row :deep(.x)`)
 * is read as what its compiler keeps. `target` may also be a RegExp, for a
 * family of spellings such as a component's variant classes; it is rebuilt on
 * every call, so a global one keeps no state from one call to the next.
 *
 * A target that is not a simple selector throws: an empty one matched every
 * compound that starts with a non-word character (`.`, `:`…), so a gate
 * driven by a missing constant answered TRUE instead of failing loudly
 * (#3252). A well-formed target the stylesheet lacks is not an error: it
 * answers false.
 *
 * A string target is matched against the subject compound with the
 * boundaries of its own shape: a target that carries an introducer (`.`,
 * `#`, `[`, `:`, `*`) is found anywhere in the compound, and a bare
 * type-selector name must match the compound's START — so
 * `selectorTargets('.ds-pill', 'pill')` — a target that names no class —
 * answers false instead of matching the tail of `.ds-pill` (#3252). The
 * RIGHT boundary stays loose: a compound `.a.b` does reach a `.a` element.
 * The match is TEXTUAL: a `*` target finds a rule whose subject compound
 * carries a `*` that no word character or hyphen follows (`ab*` carries
 * one, `a*b` does not) — it is not the universal selector, so a caller
 * that wants every element asks with a RegExp.
 * A RegExp target is left unanchored: it names a family of spellings, and
 * its own pattern carries its boundaries.
 *
 * The subject compound is read with its pseudo-classes stripped, so the
 * TARGET's own pseudo-classes are stripped too: a rule `.ds-pill:hover`
 * targets the `.ds-pill` element, and a target `.ds-pill:hover` must answer
 * for it. A target that is nothing BUT a pseudo-class (`:hover`) keeps its
 * text — it names no element of its own, and the stripped subject would
 * match anything. A target that names a PSEUDO-ELEMENT (`.ds-pill::before`)
 * names no element either, and no rule reaches it — the rule side skips a
 * pseudo-element rule the same way.
 */
function selectorTargets(selectorList, target) {
  if (!(target instanceof RegExp) && !isSimpleSelector(target)) {
    throw new TypeError(`selectorTargets: target must be a simple selector or a RegExp, got ${JSON.stringify(target)}`);
  }
  const isRegExp = target instanceof RegExp;
  const text = isRegExp ? null : target.trim();
  if (!isRegExp && hasPseudoElement(text)) return false;
  const subject = isRegExp ? null : stripPseudoClasses(text) || text;
  const re = isRegExp
    ? new RegExp(target.source, target.flags)
    : new RegExp(SELECTOR_INTRODUCERS.includes(subject[0]) ? namePattern(subject) : `^${namePattern(subject)}`);
  return splitSelectors(selectorList).some((selector) => {
    const compound = subjectText(selector);
    if (hasPseudoElement(compound)) return false;
    const name = stripPseudoClasses(compound);
    return name === '' || re.test(name);
  });
}

/**
 * The declarations of the rule that describes `selector`: top-level rules
 * win over rules nested in an at-rule, exact selector matches win over
 * pseudo-class identity matches (single-compound selectors only), and the LAST matching top-level rule wins
 * (CSS cascade). So `.a` still answers with `.a:has(.b)` when there is no
 * plain `.a` rule, but a `.a:hover` rule can never shadow the base `.a` rule
 * and a responsive `@media` override never stands in for it. A modifier class
 * (`.a--b`) never answers for its base, and a grouped selector list
 * (`.a, .b {`) answers for both.
 */
function rule(style, selector) {
  const rules = allRules(style);
  const matchExact = (r) => r.selectors.includes(selector);
  // The identity fallback answers only from a selector whose whole text is
  // the subject compound (`.a:has(.b)`, `.a:hover`), never from a prefixed
  // one: `.parent .a` styles `.a` inside `.parent` only.
  const matchIdentity = (r) => r.selectors.some((s) => subjectText(s) === s.trim() && selectorIdentity(s) === selector);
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

/** Every declaration of `prop` in a rule body, with the value trimmed and a
 *  trailing `!important` removed (the flag is kept for `declares()`), in
 *  source order. Matched by whole property name so `overflow` never answers
 *  with `text-overflow`'s value. */
function declarationEntries(body, prop) {
  if (body == null) return [];
  const wanted = prop.toLowerCase();
  const out = [];
  for (const part of splitDeclarations(body)) {
    const colon = part.indexOf(':');
    if (colon === -1) continue;
    if (part.slice(0, colon).trim().toLowerCase() === wanted) {
      const raw = part.slice(colon + 1).trim();
      const important = /\s*!important\s*$/i.test(raw);
      out.push({ value: raw.replace(/\s*!important\s*$/i, '').trim(), important });
    }
  }
  return out;
}

/**
 * Every declaration of `prop` in a rule body, value trimmed and `!important`
 * stripped, in source order. Matched by whole property name so `overflow`
 * never answers with `text-overflow`'s value.
 */
function declarations(body, prop) {
  return declarationEntries(body, prop).map((entry) => entry.value);
}

/**
 * True when the EFFECTIVE declaration of `prop` in the rule body is exactly
 * `value` (whitespace normalized, unquoted keyword case folded): `!important`
 * declarations beat normal ones (and the last important wins), otherwise the
 * last declaration wins. `flex-wrap: wrap` never matches `wrap-reverse`,
 * `overflow: hidden` never matches `overflow: hidden auto`, and a later
 * `max-width: none` defeats an earlier `max-width: 100%`.
 */
function declares(body, prop, value) {
  const normalize = (s) => s.replace(/\s+/g, ' ').trim();
  const fold = (s) => (/["']/.test(s) ? s : s.toLowerCase());
  const entries = declarationEntries(body, prop);
  if (!entries.length) return false;
  const important = entries.filter((entry) => entry.important);
  const pool = important.length ? important : entries;
  const effective = pool[pool.length - 1].value;
  return fold(normalize(effective)) === fold(normalize(value));
}

/** HTML void elements: they carry no close tag, so their markup span is the
 *  open tag alone — the unclosed-element fallback in `scanElements` must not
 *  apply to them. */
const VOID_ELEMENTS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr'
]);

/** The close tag of a void element, as it is written (lowercase): Vue
 *  ignores it — it closes nothing — so it never carries content (#3257).
 *  The two common spellings are covered (`</link>` and `</link/>`); a void
 *  close written with attributes (`</link foo>`) is not, and the reader
 *  stays conservative there — it reads such a close as content, where Vue
 *  ignores it. Built from the void set, so the two cannot drift. */
const VOID_CLOSE_TAG = `</(?:${[...VOID_ELEMENTS].join('|')})\\s*/?\\s*>`;
const VOID_CLOSE_RE = new RegExp(VOID_CLOSE_TAG, 'g');

/** `text` without the close tags of void elements: they close nothing, so
 *  they are never content (#3257). The pattern is shared with the other
 *  module-level ones; `String.replace` rewinds a global pattern, so the
 *  shared instance keeps no state between calls. */
function stripVoidCloses(text) {
  return text.replace(VOID_CLOSE_RE, '');
}

/** The tag name of a candidate tag text, open or close: `link` for `<link>`
 *  and for `</link>`. It reads the SHARED tag-name grammar, so the void skip
 *  below cannot drift from the scanner's own parse (#3256). */
const CANDIDATE_NAME = new RegExp(`^</?(${TAG_NAME_SRC})`);

/** True when the `=` at `eqIndex` terminates an ATTRIBUTE name — the rule
 *  for opening a value.
 *
 *  A `=` separates a value only after an attribute NAME — HTML5's rule,
 *  APPROXIMATED: the name must start after whitespace. The tag name is not
 *  an attribute name (`<div ="x">` opens no value), and the `=` of
 *  `<div '</='>` belongs to the name, not to a separator.
 *
 *  KNOWN DIVERGENCE (malformed markup only): HTML5 tolerates a name that
 *  directly follows another attribute, or a `/` — a parse error in both
 *  cases, but the value still opens — and Vue's tokenizer opens one on two
 *  shapes this rule does not — `<div a/b="x>y">` (the name `b` follows a
 *  `/`, which Vue flags with error 22) and `<div a="x"b="y>z">` (the name
 *  `b` follows a quoted value, which Vue accepts). The reader then ends
 *  the tag at the `>` INSIDE the value and LOSES every attribute after it:
 *  a dropped `class` drops the element from a class-scoped scan, a dropped
 *  `variant` hides the offence it carries — a MISSED detection, not only a
 *  bogus one. The pre-diff reader read those two families correctly, so
 *  this rule TRADES them for the tag-name case; no shipped template
 *  carries either shape. It also does not track an UNQUOTED value —
 *  `<div a=b="x>y">` ends the tag where HTML5 ends it, right for the wrong
 *  reason. The exact rule needs Vue's attribute state machine. */
function hasAttributeNameBefore(src, at, eqIndex) {
  let k = eqIndex - 1;
  while (k > at && WS.test(src[k])) k -= 1;
  let s = k;
  while (s > at && NOT_NAME.test(src[s])) s -= 1;
  return WS.test(src[s]);
}

/** The scanning rules shared by `elementsOf` and `elementsWithClass`: HTML
 *  comments are dropped, a `<` that does not open a tag (an expression such
 *  as `{{ a < b }}`) is skipped on its own, the open-tag scan respects
 *  quoted attribute values (a `>` inside an expression does not end the
 *  tag), the closing-tag scan accepts the multiline `</Tag >` Prettier
 *  produces and counts nested same-name elements, a nested element is
 *  returned as well, and a `<` inside an interpolation (`{{ a<b }}`) is an
 *  operator, not a tag. */
function scanElements(template, matches) {
  const raw = template.replace(/<!--[\s\S]*?-->/g, '');
  // same length as `raw`, so offsets hold; `<` inside an interpolation is blanked
  const src = raw.replace(/\{\{[\s\S]*?\}\}/g, (m) => m.replace(/</g, '\u0000'));
  const startsTag = (at) => /[A-Za-z/]/.test(src[at + 1] || '');
  const tagEnd = (at) => {
    let quote = null;
    let afterEquals = false;
    for (let j = at + 1; j < src.length; j++) {
      const c = src[j];
      if (quote) {
        // A quoted value ends at the next matching quote: HTML has NO
        // escape character, so a backslash is value text (`title="a\"` is a
        // normally closed attribute) — Vue's tokenizer reads it the same way.
        // The escape of a BOUND value's expression belongs to the
        // expression, not to the markup.
        if (c === quote) quote = null;
      } else if (c === '=') {
        afterEquals = hasAttributeNameBefore(src, at, j);
      } else if (c === '"' || c === "'") {
        // A VALUE opens only right after an `=` — elsewhere a quote is an
        // attribute-name character (HTML5) and opens nothing. Opening one
        // there would swallow the '>' that ends the tag.
        if (!afterEquals) continue;
        quote = c;
        afterEquals = false;
      } else if (c === '>') {
        return j + 1;
      } else if (afterEquals && !WS.test(c)) {
        afterEquals = false;
      }
    }
    return src.length;
  };
  const out = [];
  let i = 0;
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt === -1) break;
    if (!startsTag(lt)) {
      i = lt + 1;
      continue;
    }
    const j = tagEnd(lt);
    const tag = raw.slice(lt, j);
    const open = OPEN_TAG_NAME.exec(tag);
    if (!open) {
      // A close-shaped tag is not an element (e.g. `</foo class="a">`): skip
      // it before the predicate runs, so predicates only ever see open tags.
      i = j;
      continue;
    }
    if (!matches(src.slice(lt, j))) {
      i = j;
      continue;
    }
    let end = j;
    const name = open[1];
    // Vue SFC templates are case-sensitive — `<DIV>` is a component, not a
    // native tag — so the void check compares the exact lowercase name: a
    // component named like a void element (`<Link>`) has a close tag. A
    // void element's span is the open tag alone.
    if (!VOID_ELEMENTS.has(name) && !tag.trimEnd().endsWith('/>')) {
      // The nesting counter compares names case-INSENSITIVELY, like Vue's
      // parser: it matches a close tag against the open stack without regard
      // to case (`<div>x</DIV>` is a closed div, `<DsPill>x</dspill>` a
      // closed component) (#3257). The TOP-LEVEL selection stays
      // case-sensitive: `<DIV>` is a component named DIV, not a native tag.
      const openRe = new RegExp(`^<${tagNamePattern(name)}`, 'i');
      const closeRe = new RegExp(`^${closeTagPattern(name)}`, 'i');
      let depth = 1;
      let k = j;
      while (k < src.length && depth > 0) {
        const n = src.indexOf('<', k);
        if (n === -1) break;
        if (!startsTag(n)) {
          k = n + 1;
          continue;
        }
        const e = tagEnd(n);
        const text = src.slice(n, e);
        // A void element carries no content and has no close tag: Vue
        // ignores both (`</link>` closes nothing, and `<link>` nests
        // nothing), so neither may move the depth (#3257). The name is read
        // as written: `<Link>` is a component named Link, the void element
        // is `<link>`.
        const candidate = CANDIDATE_NAME.exec(text);
        if (candidate && VOID_ELEMENTS.has(candidate[1])) {
          k = e;
          continue;
        }
        if (closeRe.test(text)) depth -= 1;
        else if (openRe.test(text) && !text.trimEnd().endsWith('/>')) depth += 1;
        k = e;
        if (depth === 0) end = e;
      }
      // The element never closed (the template ran out, or a close tag the
      // close-syntax rejects): span to the template end instead of silently
      // truncating to the open tag — a truncated html would make a
      // downstream empty-content verdict fire against cut-off evidence
      // (#3242). Malformed markup has no exact span; over-inclusion is the
      // honest direction.
      if (depth > 0) end = src.length;
    }
    out.push({ tag, html: raw.slice(lt, end) });
    // keep scanning inside the element, so a nested one is returned too
    i = j;
  }
  return out;
}

/** Every `<tagName>` element in a template: its open tag and its full markup.
 *  The name is anchored through `tagNamePattern` (#3238, #3253), so a
 *  hyphen-suffixed sibling (`ds-pill-group`) and a dotted custom element
 *  (`ds-pill.foo`) never match.
 *  An empty name matched the close tags (crashing the scan on the first one)
 *  or answered [] on a close-tag-free template; a typo'd name answered []
 *  silently — either way the consuming gate went green over a component it
 *  never checked (#3241). A name that cannot anchor a tag at all (empty, or
 *  not a tag-name shape) now throws; a well-formed name the template lacks
 *  is not an error: absence checks are a legitimate consumer. */
function elementsOf(template, tagName) {
  if (typeof tagName !== 'string' || !TAG_NAME.test(tagName)) {
    throw new TypeError(`elementsOf: tagName must be a tag name, got ${JSON.stringify(tagName)}`);
  }
  const openRe = new RegExp(`^<${tagNamePattern(tagName)}`);
  return scanElements(template, (open) => openRe.test(open));
}

/** The open tag's attributes, read quote-aware: a quoted value ends at its
 *  quote (HTML has no escape character), and a value opens only right after
 *  an `=`. A `title="see label=foo"` value is one value, and a valueless
 *  attribute (`<DsPill variant>`, which Prettier keeps and Vue passes as "")
 *  is seen. Values lose their quotes; `hasValue` is false when the
 *  attribute carries none.
 *
 *  This reader's `=` rule is its own: the `=` must follow the attribute
 *  name directly. scanElements applies HTML5's rule instead — the `=` may
 *  sit after whitespace, as long as a name precedes it — because there the
 *  value's end decides where the TAG ends. The two agree on `title="a"`
 *  and differ on the padded `title = "a"`: here the value lands on an
 *  empty attribute name (#3261). */
function attributesOf(tag) {
  const attrs = [];
  const head = /^<[^\s/>]+/.exec(tag);
  let i = head ? head[0].length : 1;
  while (i < tag.length) {
    while (i < tag.length && /\s/.test(tag[i])) i += 1;
    if (i >= tag.length || tag[i] === '>') break;
    if (tag[i] === '/') {
      i += 1;
      continue;
    }
    const start = i;
    while (i < tag.length && !/[\s=>]/.test(tag[i])) i += 1;
    const name = tag.slice(start, i);
    let hasValue = false;
    let value = '';
    if (tag[i] === '=') {
      i += 1;
      if (tag[i] === '"' || tag[i] === "'") {
        const quote = tag[i];
        i += 1;
        const vstart = i;
        // A quoted value ends at the next matching quote: HTML has NO
        // escape character, so a backslash is value text (`title="a\"` is a
        // normally closed attribute) — Vue's tokenizer reads it the same way.
        while (i < tag.length && tag[i] !== quote) {
          i += 1;
        }
        value = tag.slice(vstart, i);
        i += 1;
      } else {
        const vstart = i;
        while (i < tag.length && !/[\s>]/.test(tag[i])) i += 1;
        value = tag.slice(vstart, i);
      }
      hasValue = true;
    }
    attrs.push({ name, value, hasValue });
  }
  return attrs;
}

/** Every element whose static `class="…"` attribute lists `className`: its
 *  open tag and its full markup.
 *
 *  The class attribute is read quote-aware (a single-quoted `class='…'` is a
 *  class attribute too, #3255) and the name must be one WHOLE token of it:
 *  `ds-pill.foo` is one token, not `ds-pill` (#3253). A bound class
 *  (`:class`, `v-bind:class`) is not a static one and never matches. The
 *  tokens are the HTML ones — the attribute splits on ASCII whitespace
 *  only, so a non-breaking space is part of the token.
 *
 *  The value is read RAW: a character reference is not decoded, so
 *  `class="a&#32;b"` is ONE token here and two in the browser (#3260).
 *
 *  A class name that is empty or malformed throws: an empty one matched
 *  every element whose class attribute started with whitespace or was
 *  empty, and a typo'd one answered [] silently — the consuming gate went
 *  green over a component it never checked (#3252). A well-formed name the
 *  template lacks is not an error: absence checks are a legitimate
 *  consumer.
 *
 *  The class attribute NAME is matched case-sensitively: `<div CLASS="x">`
 *  is missed, while the browser lowercases the name (jsdom's classList
 *  holds it) — the attribute-name grammar is #3261's. */
function elementsWithClass(template, className) {
  if (!isClassName(className)) {
    throw new TypeError(`elementsWithClass: className must be a class name, got ${JSON.stringify(className)}`);
  }
  return scanElements(template, (open) => {
    const attr = attributesOf(open).find((a) => a.name === 'class');
    return Boolean(attr && attr.hasValue && attr.value.split(HTML_SPACE_RUN_RE).includes(className));
  });
}

module.exports = {
  styleBlocks,
  styleBlock,
  templateOf,
  withoutScriptsAndComments,
  stripComments,
  rule,
  allRules,
  splitSelectors,
  selectorIdentity,
  selectorTargets,
  isSimpleSelector,
  declarations,
  declares,
  elementsOf,
  elementsWithClass,
  scanElements,
  attributesOf,
  tagNameOf,
  closeTagPattern,
  stripVoidCloses
};
