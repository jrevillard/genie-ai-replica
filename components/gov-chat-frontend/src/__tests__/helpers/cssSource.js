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
 *
 * WHY THIS READER IS HAND-ROLLED WHEN THE COMPILER IS INSTALLED
 *
 * `@vue/compiler-dom` is in node_modules and the element spans this reader
 * produces were verified IDENTICAL to its parser's on every template in
 * src/. It is not used AS the reader, on purpose:
 *
 * - the reader's contract is SOURCE TEXT, not an AST: it answers with the
 *   open tag, the markup span, the element's own text and its child count,
 *   read out of a template whose markup comments are dropped (they stay the
 *   text of an RCDATA/RAWTEXT body, where Vue parses no comment — #3299)
 *   and whose interpolations are blanked. Those are derivable from the
 *   compiler's spans, but the mapping is an adapter layer of its own;
 * - using it would declare a devDependency this helper does not carry
 *   (today it is transitive) — the same reason the entity decoder below is
 *   the DOM's own rather than `entities/decode`;
 * - the price is the drift this file's history records: every tokenizer
 *   behaviour lands as a rule here plus a pin (`tagEnd` carries HTML5's
 *   attribute states for that reason). The pin suite in cssSource.test.js
 *   is the guard.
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

/** The CSS text with every quoted string removed, quotes and content both: a
 *  `var(--x, #hex)` or any other lookalike inside a string is display text,
 *  not CSS structure (#3278 — the same class the spacing reader stops
 *  counting, #3279). Run it AFTER `stripComments`: the comment reader
 *  preserves strings (a `/*` inside a string is string content, not a
 *  comment), and a quote inside a comment would otherwise open one here. A
 *  QUOTED url token is a string in url position — its content is URL text
 *  the browser never substitutes, so it drops with every other string; the
 *  UNQUOTED url form is copied verbatim (its quotes are part of the URL, not
 *  CSS structure): the token — quotes included — is copied up to its `)`
 *  (or to EOF when its quote never closes), so a lookalike INSIDE it can
 *  count; the tree carries none. An unbalanced quote drops the rest of the
 *  text, the way `stripComments` drops an unclosed comment. */
function withoutStrings(css) {
  let out = '';
  let quote = null;
  for (let i = 0; i < css.length; i++) {
    const c = css[i];
    if (quote) {
      if (c === '\\') i += 1;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (isUrlOpen(css, i)) {
      // `url(` then optional whitespace, then a quote: the quoted string
      // form of the url token — drop its content like any string
      let k = i + 4;
      while (k < css.length && HTML_SPACE_RE.test(css[k])) k += 1;
      if (css[k] === '"' || css[k] === "'") {
        quote = css[k];
        i = k;
        continue;
      }
      const end = urlEnd(css, i);
      out += css.slice(i, end);
      i = end - 1;
    } else {
      out += c;
    }
  }
  return out;
}

/** The CSS text as the browser would PARSE it: comments and quoted strings
 *  removed, in that order — the order is load-bearing (a quote inside a
 *  comment would otherwise open a string here and eat the rest of the
 *  text), so every consumer composes the two through this one entry instead
 *  of re-encoding the order at each call site. */
function cssText(css) {
  return withoutStrings(stripComments(css));
}

/** Every style block of the already-stripped markup, read as live CSS: one
 *  `cssText` per block, in document order. The one composition the
 *  block-level scans (references, definitions, fallbacks) share. */
function cleanStyleBlocks(markup) {
  return styleBlocks(markup, { stripped: true }).map((block) => cssText(block));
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
/** The attribute-name enders of the attribute reader — `=`, `>`, `/` and
 *  the ASCII five, not `\s`: Vue's stateInAttrName ends the name on `=` or
 *  the end-of-tag-section (`/` included, so `a/b="x"` is the two attributes
 *  `a` and `b`), and a lookalike byte is a name character (#3305). The
 *  unquoted-value enders are the ASCII five and `>` (#3305). */
const ATTR_NAME_END_RE = new RegExp(`[${HTML_SPACE}/=>]`);
const UNQUOTED_VALUE_END_RE = new RegExp(`[${HTML_SPACE}>]`);
/** The NAME REGION of a tag text, for the attribute reader: everything up
 *  to the first end-of-tag-section byte (`/`, `>` or the ASCII five — the
 *  class the open-tag grammar folds on, #3305). A name that folded a byte
 *  runs to the tag's `>` and carries no attributes. Hoisted beside the two
 *  enders above so the hot loop allocates no regex. */
const TAG_HEAD_RE = new RegExp(`^<[^${HTML_SPACE}/>]+`);

/** The whitespace test of the SELECTOR-side readers (`valueRanges`'s
 *  unquoted-attribute-value ranges): the CSS side carries no tokenizer
 *  contract with Vue's, so it keeps the loose `\s`. Every tag-side reader
 *  uses the ASCII five (`HTML_SPACE_RE`, #3305). */
const WS = /\s/;
const HAS_TEXT = /\S/;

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

/** A literal TAG name as a whole-tag regex source: escaped, then anchored on
 *  the END OF THE TAG SECTION the name must sit at — `/`, `>` or the ASCII
 *  five, the same class the name grammar folds on (#3305). The anchor
 *  rejects `.`, `:`, `-` and every word char, so `ds-pill` never matches the
 *  distinct tag `ds-pill.foo` (#3253), AND every byte the name would fold —
 *  a lookalike whitespace, `=` — so `ds-pill` never matches a tag whose
 *  name is really `ds-pill<lookalike>…`, the way Vue names it.
 *
 *  `namePattern` keeps the looser `(?![\w-])` anchor, and the two are
 *  deliberately different: the selector matcher asks "does this rule reach
 *  the element", and a compound `.a.b` (two classes) does reach a `.a`
 *  element; the element scanners ask "is this the whole tag name", and
 *  `.a.b` is not the tag `a`. */
function tagNamePattern(name) {
  return `${escapeRe(name)}(?=[${HTML_SPACE}/>]|$)`;
}

/** The tag-name grammar a CALLER's name must satisfy (elementsOf's
 *  validation): a letter first, then word chars, `.`, `:` and `-`
 *  (custom elements, namespaced tags). The scanner's own open-tag name read
 *  is the looser one below (`OPEN_TAG_NAME`), the way Vue folds the bytes
 *  (#3305). */
const TAG_NAME_SRC = '[A-Za-z][\\w.:-]*';
/** The close tag's name grammar: a letter first, then EVERY byte that is
 *  neither the ASCII-five whitespace nor `>` — Vue's `stateInClosingTagName`
 *  folds all of them into the name (#3301, of which #3291's `/` is one
 *  case), so `</div/>` names `div/` and `</div!>` names `div!`; both match
 *  nothing on the open stack and are dropped. The class is built from
 *  `HTML_SPACE`, so the file's one whitespace declaration carries here too.
 *  Declared BESIDE the shared grammar so a grammar change revisits both
 *  (#3256). */
const CLOSE_TAG_NAME_SRC = `[A-Za-z][^${HTML_SPACE}>]*`;
/** The OPEN tag's name grammar, read the way Vue's `stateInTagName` reads
 *  it: the name ends on `/`, `>` or the ASCII five ONLY — every other byte
 *  (a lookalike whitespace, `=`, `"`, …) folds INTO the name (#3305), so
 *  `<div\u00a0class="x">` is the ONE name `div\u00a0class="x"` with no
 *  attributes. Built from `HTML_SPACE` like the close-tag grammar above;
 *  TAG_NAME below stays the CONSUMER-side validation grammar, which the
 *  folded spellings can never satisfy. */
const OPEN_TAG_NAME = new RegExp(`^<([A-Za-z][^${HTML_SPACE}/>]*)`);
const TAG_NAME = new RegExp(`^${TAG_NAME_SRC}$`);

/** The tag name of an open tag, read with the open-tag grammar above — or
 *  null when the text does not open a tag. The one reader for the grammar,
 *  so a sibling scanner cannot drift from it (#3256). */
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

/** The ranges of `text` that hold an attribute VALUE's content: the text
 *  between the quotes of an attribute selector, or after the `=` of an
 *  unquoted one. A class name inside one of those ranges is a VALUE, not a
 *  selector (#3266).
 *
 *  The ranges are read, not blanked: blanking the content would make two
 *  values of the same length collide, so a rule for `[data-x="a"]` would
 *  claim to style `[data-x="b"]`. The reader asks WHERE a match lands
 *  instead — a match that starts inside a value names no element. */
function valueRanges(text) {
  if (!text.includes('[')) return [];
  const ranges = [];
  let bracket = 0;
  let quote = null;
  let start = -1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      // a `\` escapes the next character inside the value: the CSS string
      // `"a\"b"` ends at its LAST quote, not at the escaped one — the same
      // grammar every other quote scanner in this file reads
      if (c === '\\') {
        i += 1;
        continue;
      }
      if (c === quote) {
        if (start !== -1) ranges.push([start, i]);
        quote = null;
        start = -1;
      }
      continue;
    }
    if (c === '[') {
      bracket += 1;
      continue;
    }
    if (c === ']' && bracket > 0) {
      bracket -= 1;
      if (start !== -1) {
        ranges.push([start, i]);
        start = -1;
      }
      continue;
    }
    if (bracket > 0 && (c === '"' || c === "'")) {
      quote = c;
      start = i + 1;
      continue;
    }
    if (bracket > 0 && c === '=') {
      start = i + 1;
      continue;
    }
    if (bracket > 0 && start !== -1 && WS.test(c)) {
      ranges.push([start, i]);
      start = -1;
    }
  }
  if (start !== -1) ranges.push([start, text.length]);
  return ranges;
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
  // the scan walks EVERY match, so it always carries the `g` flag; it is
  // built once per call, and its `lastIndex` is reset per selector. The
  // reset is belt-and-suspenders today: the loop leaves a selector only
  // through a failed `exec` — which resets `lastIndex` to 0 — or through
  // the `return true` on a match outside a value, so the line states the
  // invariant instead of relying on that reasoning surviving a future edit
  // to the loop.
  const scan = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  return splitSelectors(selectorList).some((selector) => {
    const compound = subjectText(selector);
    if (hasPseudoElement(compound)) return false;
    const name = stripPseudoClasses(compound);
    if (name === '') return true;
    // A match that starts INSIDE an attribute value names no element: the
    // text there is a value, not a selector (#3266). Every match is tried,
    // not only the first one: a compound that names the class twice — once
    // in a value, once in the open — is named by the open one.
    scan.lastIndex = 0;
    const ranges = valueRanges(name);
    let match = scan.exec(name);
    while (match) {
      const inValue = ranges.some(([from, to]) => match.index >= from && match.index < to);
      if (!inValue) return true;
      if (match[0].length === 0) scan.lastIndex += 1;
      match = scan.exec(name);
    }
    return false;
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
 * quoted value), inside a url() token or inside a NESTED RULE's braces does
 * not end a declaration. The brace test keeps a nested rule's body from
 * fragmenting into declaration-shaped ghosts of the enclosing rule (CSS
 * nesting): `.a { color: red; .b { margin: 2px; gap: 6px } }` yields
 * `color: red` and one unparseable remainder, never `.b`'s declarations as
 * `.a`'s own.
 */
function splitDeclarations(body) {
  const parts = [];
  let start = 0;
  let depth = 0;
  let braces = 0;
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
    else if (c === '{') braces += 1;
    else if (c === '}' && braces > 0) braces -= 1;
    else if (c === ';' && depth === 0 && braces === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts;
}

/** One declaration part (`prop: value`) parsed: `prop` lowercased, `value`
 *  trimmed, the trailing `!important` split off (the flag is kept for
 *  `declares()`). The one parse of the declaration grammar, so the
 *  value-side rules cannot drift between the per-property and the
 *  family-aware readers. Null when the part carries no colon. */
function parseDeclarationPart(part) {
  const colon = part.indexOf(':');
  if (colon === -1) return null;
  const prop = part.slice(0, colon).trim().toLowerCase();
  const raw = part.slice(colon + 1).trim();
  const important = /\s*!important\s*$/i.test(raw);
  return { prop, value: raw.replace(/\s*!important\s*$/i, '').trim(), important };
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
    const parsed = parseDeclarationPart(part);
    if (parsed && parsed.prop === wanted) {
      out.push({ value: parsed.value, important: parsed.important });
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

/** The spacing properties the design-token guard gates (#3279): the gap
 *  family, and padding/margin with EVERY longhand — the LOGICAL ones
 *  included (`padding-block-start`, `margin-inline-end`, …), which the
 *  guard's former local regex carried and a per-name reader list missed.
 *  One declaration, so the family cannot drift between consumers. */
const SPACING_PROPERTY = /^(gap|grid-gap|grid-(?:row|column)-gap|row-gap|column-gap|(?:padding|margin)(?:-[a-z-]+)?)$/;

/**
 * Every spacing declaration inside a RULE of the style text — at any rule
 * depth — as `{ prop, value }`, in source order, `prop` lowercased and
 * `value` trimmed with a trailing `!important` removed. Read through the
 * shared parser (`allRules` + `splitDeclarations`), so a spacing-lookalike
 * inside a quoted string (`content: "gap: 6px"`) is not a declaration and a
 * logical longhand is (#3279). At-rule frames are containers (allRules drops
 * them), so a declaration written directly in an at-rule body
 * (`@page { margin: 20mm }`) is NOT scanned — the guard's former local regex
 * matched it, and the tree carries none; widen the reader before relying on
 * that shape. Nested CSS counts each declaration once: splitDeclarations
 * never fragments a nested rule's body into declaration-shaped ghosts, and
 * the brace-skip below refuses any fragment that still carries braces — a
 * declaration written AFTER a nested rule in the same enclosing body is the
 * documented miss (its remainder joins the brace-carrying part; the
 * cssSource.test pin records it).
 */
function spacingDeclarations(style) {
  const out = [];
  for (const r of allRules(style)) {
    for (const part of splitDeclarations(r.body)) {
      // Belt for a fragment that still carries braces (e.g. the whole of a
      // nested rule read as one part): its property text is a selector, so
      // it can never be a spacing declaration. A spacing VALUE legitimately
      // carrying a brace does not exist.
      if (part.includes('{') || part.includes('}')) continue;
      const parsed = parseDeclarationPart(part);
      if (parsed && SPACING_PROPERTY.test(parsed.prop)) {
        out.push({ prop: parsed.prop, value: parsed.value });
      }
    }
  }
  return out;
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
 *  open tag alone — the unclosed-element fallback in `parseElements` must not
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

/** The tag name of a CLOSE tag: `link` for `</link>`. The name is read with
 *  `CLOSE_TAG_NAME_SRC` (beside the shared grammar, for the junk bytes it
 *  folds and why), so the void skip below cannot drift from the scanner's
 *  own parse (#3256). The whitespace VUE's tokenizer allows between `</` and
 *  the name is the ASCII five — the same class `HTML_SPACE` carries
 *  (#3302): HTML5 would treat `</ div>` as a bogus comment; Vue's
 *  `stateBeforeClosingTagName` skips those five and reads the name, and a
 *  lookalike byte (U+000B, U+00A0) falls to the bogus-comment state, so
 *  `</\u000bdiv>` closes nothing here either. */
const CLOSE_TAG_NAME = new RegExp(`^</[${HTML_SPACE}]*(${CLOSE_TAG_NAME_SRC})`);

/** The index just past the `>` that ends the tag opening at `at`, read with
 *  HTML5's attribute state machine (#3269).
 *
 *  HTML5 decides, character by character, whether a `=` opens a value: only
 *  after an attribute NAME. The reader's previous rule (a look-back for a
 *  name that starts after whitespace) APPROXIMATED it and diverged on two
 *  malformed families — a name that follows another attribute
 *  (`<div a="x"b="y>z">`) and a name that follows a `/`
 *  (`<div a/b="x>y">`) — where HTML5 and Vue both open the value and the
 *  reader ended the tag at the `>` INSIDE it, losing every attribute after
 *  it: a lost `class` drops the element from a class-scoped scan, a lost
 *  `variant` hides the offence it carries — a MISSED detection, not only a
 *  bogus one.
 *
 *  The states are HTML5's: before-attribute-name, attribute-name,
 *  after-attribute-name, before-attribute-value, the three value states,
 *  after-attribute-value and self-closing. A quote away from a value is an
 *  attribute-NAME character (it opens nothing), and an `=` that follows no
 *  name STARTS one — so `<div ="x>y">` opens no value and the tag ends at
 *  its own `>`, as HTML5 and Vue read it. The whitespace of every state is
 *  the ASCII five (`HTML_SPACE_RE`), not `\s`: a lookalike byte
 *  (`\u00a0`, `\u000b`) is a name/value character, the way Vue's states —
 *  whose `isWhitespace` is the ASCII five — fold it (#3305, as #3300 was
 *  for the self-closing state and #3302 for the close-tag path).
 *
 *  The return carries the tag's end AND the self-closing verdict — the
 *  machine's own answer, not a suffix test on the tag text (#3289): an
 *  UNQUOTED value ending in `/` (`<div a=1/>`) rides the `/` as value text,
 *  so the `>` closes a plain open tag where the old `endsWith('/>')` read a
 *  self-closing one. The verdict is true only when the `>` is reached IN
 *  the self-closing state; a `/` followed by anything else is HTML5's
 *  unexpected solidus and continues as an attribute. */
function tagEnd(src, at) {
  let state = 'name';
  let j = at + 1;
  while (j < src.length) {
    const c = src[j];
    switch (state) {
      case 'name':
        // the whitespace is the ASCII five (HTML_SPACE_RE, not WS — #3305):
        // a lookalike byte is a NAME character, the way Vue's
        // stateInTagName folds it
        if (HTML_SPACE_RE.test(c)) {
          state = 'before-attr-name';
          j += 1;
        } else if (c === '>') return { end: j + 1, selfClosed: false };
        else if (c === '/') {
          state = 'self-closing';
          j += 1;
        } else j += 1;
        continue;
      case 'before-attr-name':
        if (HTML_SPACE_RE.test(c)) {
          j += 1;
          continue;
        }
        if (c === '>') return { end: j + 1, selfClosed: false };
        if (c === '/') {
          state = 'self-closing';
          j += 1;
          continue;
        }
        // `=` here starts an attribute NAME (HTML5's "anything else"), so it
        // opens no value
        state = 'attr-name';
        j += 1;
        continue;
      case 'attr-name':
        // a lookalike byte is a name character (#3305)
        if (HTML_SPACE_RE.test(c)) {
          state = 'after-attr-name';
          j += 1;
        } else if (c === '/') {
          state = 'self-closing';
          j += 1;
        } else if (c === '>') return { end: j + 1, selfClosed: false };
        else if (c === '=') {
          state = 'before-attr-value';
          j += 1;
        } else j += 1;
        continue;
      case 'after-attr-name':
        if (HTML_SPACE_RE.test(c)) {
          j += 1;
          continue;
        }
        if (c === '/') {
          state = 'self-closing';
          j += 1;
          continue;
        }
        if (c === '=') {
          state = 'before-attr-value';
          j += 1;
          continue;
        }
        if (c === '>') return { end: j + 1, selfClosed: false };
        // a name may follow another attribute directly — HTML5 opens a new
        // attribute here, with no whitespace between them
        state = 'attr-name';
        continue;
      case 'before-attr-value':
        if (HTML_SPACE_RE.test(c)) {
          j += 1;
          continue;
        }
        if (c === '"') {
          state = 'value-dq';
          j += 1;
          continue;
        }
        if (c === "'") {
          state = 'value-sq';
          j += 1;
          continue;
        }
        if (c === '>') return { end: j + 1, selfClosed: false };
        state = 'value-unquoted';
        continue;
      case 'value-dq':
        if (c === '"') {
          state = 'after-attr-value';
          j += 1;
          continue;
        }
        j += 1;
        continue;
      case 'value-sq':
        if (c === "'") {
          state = 'after-attr-value';
          j += 1;
          continue;
        }
        j += 1;
        continue;
      case 'value-unquoted':
        // a lookalike byte is value text (#3305): the unquoted value ends on
        // the ASCII five or `>` only
        if (HTML_SPACE_RE.test(c)) {
          state = 'before-attr-name';
          j += 1;
          continue;
        }
        if (c === '>') return { end: j + 1, selfClosed: false };
        j += 1;
        continue;
      case 'after-attr-value':
        state = 'before-attr-name';
        continue;
      case 'self-closing':
        if (c === '>') return { end: j + 1, selfClosed: true };
        if (HTML_SPACE_RE.test(c)) {
          // Vue's stateInSelfClosingTag stays in the state on whitespace,
          // so `<div / >` self-closes at its `>` (#3300) — the HTML5 rule
          // (any non-`>` falls back to attribute reading) would read an
          // open tag there. The test is the ASCII five: a lookalike byte is
          // an attribute-NAME character, the way Vue reads it.
          j += 1;
          continue;
        }
        state = 'before-attr-name';
        continue;
      default:
        // unreachable: every state the machine can hold carries a case
        // label above, so the sole truncation path is the loop-exit return
        // below. This arm is the forgotten-state guard: a state added
        // without its case lands HERE (falling through the switch without
        // advancing `j` would spin the loop forever), and the answer is
        // LOUD — a silently dropped tag would leave every element after it
        // unscanned and the gates green over components they never checked
        // (the #3241 class).
        throw new Error(`tagEnd: no case for state "${state}" — add the state's case to the machine`);
    }
  }
  // EOF before the tag's own `>`: the tag is truncated. The flag decides
  // (#3309), NOT a suffix test — a `>` swallowed by an unterminated quoted
  // value (`<div a=">` at EOF) is consumed as value text, so the tag TEXT
  // ends with `>` while the machine never reached a return state. This
  // return is the truncation path that actually fires; the `default:` arm
  // above is only the forgotten-state guard.
  return { end: src.length, selfClosed: false, truncated: true };
}

/** The raw-text body mode an open tag's name `name` puts Vue's tokenizer
 *  in: `'rcdata'` for `title`/`textarea`, `'rawtext'` for `style`/`script`,
 *  null for a normal element. Each entry is spelled with the LOWERCASE
 *  first two bytes the tokenizer's dispatch compares raw (`name[0]` and
 *  `name[1]` ARE those bytes, the open-tag name is read raw-case), the rest
 *  of the name case-insensitively. So `<Title>`, `<TEXTAREA>` and `<tItle>`
 *  are normal elements — their bodies ARE parsed for markup, the way the
 *  oracle parses them — while `<tiTle>` and `<teXtarea>` enter RCDATA
 *  (#3290); `<Style>`, `<STYLE>`, `<sTyle>` and `<Script>` fail the byte
 *  test the same way while `<style>` and `<script>` enter RAWTEXT (#3298).
 *  A longer name (`<title2>`, `<title.foo>`) fails the sequence's end check
 *  and is a normal element. RCDATA and RAWTEXT differ exactly in
 *  entity/interpolation handling: the reader decodes no text and reads no
 *  interpolation, so the only mechanical difference is WHERE the body scan
 *  reads from (see `parseElements`). */
const BODY_MODES = Object.assign(Object.create(null), {
  title: ['t', 'i', 'rcdata'],
  textarea: ['t', 'e', 'rcdata'],
  style: ['s', 't', 'rawtext'],
  script: ['s', 'c', 'rawtext']
});
function bodyMode(name) {
  const entry = BODY_MODES[name.toLowerCase()];
  return entry && name[0] === entry[0] && name[1] === entry[1] ? entry[2] : null;
}

/** The start of the close tag an RCDATA/RAWTEXT body ends on: `</name`
 *  matched case-insensitively (Vue's `(c | 32)` comparison against the
 *  already lowered sequence), with the HTML whitespace or `>` right after
 *  the sequence — Vue's `isWhitespace` is the ASCII five exactly
 *  (`HTML_SPACE_RE`, not `WS`, whose `\s` also matches a U+00A0 or U+000B
 *  byte; a lookalike there resets to text, the way Vue's stateInRCDATA
 *  resets its sequence index, #3290). -1 when the close never comes: the
 *  body runs to the end of the template, the way Vue reads an unterminated
 *  RCDATA region. The caller picks WHICH copy of the template the scan
 *  reads (same length either way): the blanked one for RCDATA, whose
 *  tokenizer protects a close sequence inside `{{ }}`, the raw one for
 *  RAWTEXT, which tracks no interpolation (#3298). */
function rcdataCloseStart(src, from, name) {
  const seq = `</${name.toLowerCase()}`;
  let k = from;
  while ((k = src.indexOf('<', k)) !== -1) {
    let n = 1;
    while (n < seq.length && (src.charCodeAt(k + n) | 32) === seq.charCodeAt(n)) n += 1;
    if (n === seq.length) {
      const d = src[k + n];
      if (d === '>' || HTML_SPACE_RE.test(d)) return k;
    }
    k += 1;
  }
  return -1;
}

/** The comment spans of one template, read the way the scan consumes them:
 *  a comment opens at `<!--` and closes at the FIRST `-->` after it — the
 *  abrupt `<!-->`/`<!--->` included, which a lazy-strip regex can never see
 *  (its `-->` overlaps the opener) — and with no close it runs to the end
 *  of the text. ONE reader for the grammar: the scan's skip and the
 *  pairing-suppression spans below both consume this Map (start → end), so
 *  a comment-grammar change cannot land in one place and not the other. */
function commentSpans(text) {
  const ends = new Map();
  let i = 0;
  let at;
  while ((at = text.indexOf('<!--', i)) !== -1) {
    const close = text.indexOf('-->', at + 2);
    const end = close === -1 ? text.length : close + 3;
    ends.set(at, end);
    i = end;
  }
  return ends;
}

/** The end of the `<!`/`<?` region (not a comment) opening at `lt` — the ONE
 *  reader for the declaration / processing-instruction / CDATA grammar, so
 *  the scan's skip and the pairing guard cannot drift (#3304): a CDATA
 *  section (`<![CDATA[…]]>`) ends at its own `]]>`, a `>` inside being
 *  section text, and is dropped whole in HTML mode; every other `<!` and a
 *  `<?` end at their first `>`. `textFrom` is where the trailing-data text
 *  emit starts when the region never terminates (the bytes after the
 *  `!`/`?` become the element's text to the end of the template); an
 *  unterminated CDATA section is dropped whole, with no text. */
function declarationRegion(text, lt) {
  if (text.startsWith('<![CDATA[', lt)) {
    const term = text.indexOf(']]>', lt + 9);
    const end = term === -1 ? text.length : term + 3;
    return { end, textFrom: end };
  }
  const gt = text.indexOf('>', lt + 2);
  const end = gt === -1 ? text.length : gt + 1;
  return { end, textFrom: gt === -1 ? lt + 2 : end };
}

/** True when a `{{` at `at` sits inside a tag's markup: the tokenizer is in
 *  a tag state there and the `{{` is name/attribute text, where the
 *  interpolation dispatch never fires (it lives in the text states only —
 *  a `{{` in an attribute opens no pairing, whether the pairing it would
 *  form is closed or unclosed). The regions are read FORWARD, the way the
 *  loop consumes them: an open tag ends where `tagEnd` says, a close tag at
 *  its first `>` (#3268), a bogus comment / declaration / processing
 *  instruction at its `>` (the one `declarationRegion` reader), a CDATA
 *  section at its `]]>`, a comment at the one comment reader's close. A `<`
 *  INTERIOR to a region (a tag shape inside a quoted value, inside a
 *  comment or a CDATA section) is never classified — the walk jumps past
 *  the region it sits in, so an unterminated tag shape inside a section
 *  cannot extend the section past it, and an interior close cannot end the
 *  enclosing tag's region early (a backward nearest-`<` walk answered both
 *  wrongly). Only a `<` the pairing did not blank can open a region — a CUT
 *  is invisible to the loop the same way. */
function inTagMarkup(text, chars, at, commentEnds) {
  let i = 0;
  for (;;) {
    let lt = i;
    while (lt < at && !(text[lt] === '<' && chars[lt] !== CUT)) lt += 1;
    if (lt >= at) return false; // no region opens at or before `at`
    const c = text[lt + 1] || '';
    let end;
    if (text.startsWith('<!--', lt)) {
      end = commentEnds.get(lt);
      if (end === undefined) {
        const close = text.indexOf('-->', lt + 2);
        end = close === -1 ? text.length : close + 3;
      }
    } else if (c === '!' || c === '?') {
      end = declarationRegion(text, lt).end;
    } else if (c === '/') {
      const gt = text.indexOf('>', lt);
      end = gt === -1 ? text.length : gt + 1;
    } else if (/[A-Za-z]/.test(c)) {
      end = tagEnd(text, lt).end;
    } else {
      // a `<` that opens no tag is text: no region starts here
      i = lt + 1;
      continue;
    }
    if (at < end) return true;
    i = end;
  }
}

/** CUT-blank every `<` inside a `{{`…`}}` pairing that opens at or after
 *  `from` — inside a pairing the tokenizer tracks the expression and reads
 *  no tag — returning `text` unchanged when no pairing carries a `<`. An
 *  UNTERMINATED pairing (no `}}` after the `{{`) is a pairing too: Vue's
 *  tracking has no closing requirement, the interpolation runs to EOF and
 *  the trailing-data emit makes the rest text, so every `<` from the `{{` on
 *  is protected (#3306). A `{{` that OPENS inside one of `spans` (the
 *  comment spans, sorted) starts no pairing — the markup tokenizer's comment
 *  state consumes it, so a lookalike inside a comment can never pair with a
 *  real `}}` after it and blank the real markup between — and a `{{` inside
 *  a TAG's markup starts none either (the guard fires only when
 *  `commentEnds` is passed: the RCDATA body's pairing passes no spans and
 *  reads no tag states — its `<` bytes are body text, never tags). Same
 *  length either way, so offsets hold. */
function blankInterpolations(text, from, spans = [], commentEnds = null) {
  let i = text.indexOf('{{', from);
  if (i === -1) return text;
  let s = 0; // the monotonic cursor over the sorted spans
  const chars = text.split('');
  let changed = false;
  while (i !== -1) {
    while (s < spans.length && spans[s][1] <= i) s += 1;
    if (s < spans.length && i >= spans[s][0]) {
      // inside a comment span: no pairing starts here — the next candidate
      // is the next `{{` after the lookalike
      i = text.indexOf('{{', i + 2);
      continue;
    }
    if (commentEnds && inTagMarkup(text, chars, i, commentEnds)) {
      // tag state: no pairing starts here — the next candidate is the next
      // `{{` after the lookalike
      i = text.indexOf('{{', i + 2);
      continue;
    }
    const close = text.indexOf('}}', i + 2);
    // the blanking window is the pairing itself: a closed pairing protects
    // the `<`s up to its `}}`, an unterminated one the rest of the text —
    // the interpolation runs to EOF and no `<` after the `{{` can open a
    // tag (#3306). ONE walk for both.
    const limit = close === -1 ? text.length : close + 2;
    let p = text.indexOf('<', i);
    while (p !== -1 && p < limit) {
      chars[p] = CUT;
      changed = true;
      p = text.indexOf('<', p + 1);
    }
    if (close === -1) break;
    i = text.indexOf('{{', close + 2);
  }
  return changed ? chars.join('') : text;
}

/** Every element of `template`, with the span Vue's parser gives it.
 *
 *  The reading FOLLOWS Vue's parser (compiler-dom), it does not approximate
 *  it:
 *
 *  - a close tag closes the element it matches on the open stack,
 *    case-insensitively (`<div>x</DIV>` is a closed div, `<DsPill>x</dspill>`
 *    a closed component) (#3257); the elements opened inside it close with
 *    it, at the close tag's own start — Vue's IMPLIED close;
 *  - a close tag that matches nothing is DROPPED (Vue's "Invalid end tag"),
 *    so it is neither markup nor content (#3262);
 *  - the close of a void element closes nothing (`</link>`), and a void
 *    element nests nothing (`<link>` is a leaf) (#3257);
 *  - a close tag may carry attributes: HTML5 ignores end-tag attributes and
 *    so does Vue (`</div foo>` closes the div) (#3268), and the tag ends at
 *    its FIRST `>` — Vue's after-closing-tag-name state ignores everything
 *    else, quotes included;
 *  - an element whose own close never comes is closed at the close tag of
 *    the element that encloses it — an implied close, at that close tag's
 *    start (#3259) — or, with no enclosing close either, at the end of the
 *    template (#3242);
 *  - a `/` right after a close tag's name folds INTO the name, the way
 *    Vue's `stateInClosingTagName` keeps it: `</div/>` names `div/`,
 *    matches nothing and is dropped as an invalid end tag, so the element
 *    stays open (#3291). Every other junk byte folds the same way —
 *    `</div!>` names `div!` and is dropped too (#3301) — and the skip
 *    after `</` accepts the ASCII five only, so `</\u000bdiv>` is a bogus
 *    comment in Vue and closes nothing here (#3302);
 *  - after an open `<textarea>`/`<title>` (the lowercase-first-two-bytes
 *    spelling the tokenizer's dispatch requires — `bodyMode`) the tokenizer
 *    is in RCDATA: the body is ONE text node, read to the matching
 *    case-insensitive close and never parsed for elements (#3290), and a
 *    self-closing `<textarea/>` enters no RCDATA;
 *  - after an open `<style>`/`<script>` (the same byte dispatch —
 *    `bodyMode`) the body is ONE text node the same way (#3298): the
 *    production path strips `<script>` blocks before this scan
 *    (`templateOf`), so the RAWTEXT reading answers for the direct-call
 *    case; RAWTEXT tracks no interpolation, so its body scan reads the
 *    RAW text — a close sequence inside `{{ }}` still ends the body —
 *    where the RCDATA scan reads its own pairing-blanked copy;
 *  - whitespace inside the self-closing state stays there, the way Vue's
 *    `stateInSelfClosingTag` keeps it: `<div / >` self-closes at its `>`
 *    (#3300);
 *  - an HTML comment in a MARKUP region is no content: skipped by the scan
 *    (so no element hides inside one), attributed to no text region, and
 *    its bytes stay in the span the way the oracle's span carries them —
 *    while a comment inside an RCDATA/RAWTEXT body is the body's own text
 *    (#3299), because Vue parses no comment there. The one comment reader
 *    (`commentSpans`) also closes the abrupt `<!-->` at its `>`; the
 *    pairing suppression consumes the same spans;
 *  - a `<!` that does not open a comment (`<!foo>`, `<!DOCTYPE html>`,
 *    `<!-x>`), a `<?…>` processing instruction and a `<![CDATA[…]]>`
 *    section are consumed to their terminator and emit NOTHING — no text,
 *    no element — the way Vue's declaration / processing-instruction /
 *    CDATA states drop them (#3304); with no terminator the bytes after
 *    the `!`/`?` are the trailing-data text emit, and an unterminated
 *    CDATA section is dropped whole;
 *  - self-closing is the attribute machine's own verdict (`tagEnd`, #3289):
 *    an unquoted value ending in `/` (`<div a=1/>`) rides the `/` as value
 *    text and the element stays open, the way Vue reads it;
 *  - a truncated open tag is no element and no text — Vue's trailing-data
 *    emit skips the tag states (#3309). The verdict is `tagEnd`'s own
 *    exhaustion flag, never a suffix test on the tag text: a `>` swallowed
 *    by an unterminated quoted value (`<div a=">` at EOF) ends the TAG TEXT
 *    yet truncates. The text before the truncated tag stays attributed, and
 *    a truncated CLOSE tag still closes.
 *
 *  Each element carries its own text and its child elements, so a consumer
 *  can ask what Vue would render inside it without a second parse.
 *
 *  A text region is attributed ONCE, to the innermost open element, when the
 *  next real tag closes it: a `<` that opens no tag is text, and it belongs
 *  to the region it sits in — the text after the LAST tag of a template
 *  belongs to the element that is still open there. */
function parseElements(template) {
  // `raw` is the template as written; `src` is the MARKUP scan copy — same
  // length as `raw`, so offsets hold. A markup comment is NOT pre-stripped
  // anywhere: the scan skips it in markup regions only (the spans it reads
  // are the ones `blankInterpolations` suppresses pairings with), so an
  // RCDATA/RAWTEXT body keeps the comment bytes that are its own text
  // (#3299)
  const raw = template;
  const commentEnds = commentSpans(raw);
  const spans = Array.from(commentEnds);
  const src = blankInterpolations(raw, 0, spans, commentEnds);
  const startsTag = (at) => /[A-Za-z/]/.test(src[at + 1] || '');
  const elements = [];
  const stack = []; // the open elements, the most recent first
  /** The close-tag handling the loop and the RAWTEXT body share: match the
   *  name against the open stack case-insensitively, implied-close the
   *  elements opened inside it at the close tag's start, and drop a close
   *  that matches nothing (or a void's). */
  const applyClose = (at, closeEnd, closeName) => {
    if (!closeName || VOID_ELEMENTS.has(closeName)) return;
    const wanted = closeName.toLowerCase();
    const k = stack.findIndex((el) => el.name.toLowerCase() === wanted);
    if (k === -1) return;
    // the elements opened inside it close with it, at the close tag's own
    // start — Vue's implied close
    for (let s = 0; s < k; s += 1) stack[s].end = at;
    stack[k].end = closeEnd;
    stack.splice(0, k + 1);
  };
  /** The text region before `upTo`, attributed to the innermost open
   *  element — the one rule every site (tag, comment, body close, tail)
   *  shares. */
  const attributeText = (upTo) => {
    const between = raw.slice(textEnd, upTo);
    if (stack.length && HAS_TEXT.test(between)) stack[0].text += between;
  };
  /** The close-tag step the loop and the body branch share, read from
   *  `copy`: the tag ends at its FIRST `>` (#3268), the name is read with
   *  `CLOSE_TAG_NAME`, and a close that matches nothing (or a void's) is
   *  dropped — the close's end is returned for the text bookkeeping. */
  const applyCloseFrom = (copy, at) => {
    const gt = copy.indexOf('>', at);
    const closeEnd = gt === -1 ? copy.length : gt + 1;
    const close = CLOSE_TAG_NAME.exec(copy.slice(at, closeEnd));
    applyClose(at, closeEnd, close ? close[1] : '');
    return closeEnd;
  };
  let i = 0;
  let textEnd = 0; // the end of the last tag: the text before the next one
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt === -1) break;
    if (commentEnds.has(lt) || src.startsWith('<!--', lt)) {
      // a markup comment is no content: skipped the way Vue's tokenizer
      // drops it, and attributed to no text region. The text before it is
      // attributed first, then `textEnd` moves past the comment — unlike a
      // `<` that opens no tag (which stays text), a comment's bytes vanish.
      // The loop never runs inside an RCDATA/RAWTEXT body — the body scan
      // jumped over it — so the comment bytes there stay the body's own
      // text (#3299). The span comes from the one comment reader
      // (`commentSpans`): the first `-->` after the opener, the abrupt
      // `<!-->` included; with none, to the template end. A `<!--` whose
      // opener the pairing blanked is a map miss (its span was never
      // reached) — the branch still fires on the bytes and reads the first
      // close the loop's own way, so an interior comment never leaks as
      // text.
      attributeText(lt);
      let end = commentEnds.get(lt);
      if (end === undefined) {
        const close = src.indexOf('-->', lt + 2);
        end = close === -1 ? src.length : close + 3;
      }
      i = end;
      textEnd = i;
      continue;
    }
    const opener = src[lt + 1];
    if (opener === '!' || opener === '?') {
      // A `<!` that does not open a comment (`<!foo>`, `<!DOCTYPE html>`,
      // `<!-x>` — one dash followed by a non-`-` byte falls out of the
      // comment opener) sits in Vue's declaration state, and a `<?…>` in the
      // processing-instruction state (an error in HTML, XML-only): the bytes
      // are consumed to their terminator and emit NOTHING — no node, no text
      // (#3304); the one `declarationRegion` reader carries the terminators
      // (the pairing guard reads the same regions). The text before is
      // attributed first, the way a comment's is, the trailing-data text
      // emit (`textFrom`) starts where the region says, and the bytes stay
      // in the span.
      attributeText(lt);
      const region = declarationRegion(src, lt);
      i = region.end;
      textEnd = region.textFrom;
      continue;
    }
    if (!startsTag(lt)) {
      // a `<` that opens no tag is TEXT (an expression such as `a < b`),
      // and it belongs to the region the next tag closes
      i = lt + 1;
      continue;
    }
    // the text between the last tag and this one belongs to the innermost
    // open element
    attributeText(lt);
    const { end: j, selfClosed, truncated } = tagEnd(src, lt);
    const tagText = src.slice(lt, j);
    textEnd = j;
    const name = tagNameOf(tagText);
    if (name === null) {
      // a close tag: its name is read with the shared grammar, and the tag
      // ends at its FIRST `>` — Vue's after-closing-tag-name state ignores
      // everything else, so an attribute value holding a `>` ends the tag
      // there, the way Vue reads it (#3268). tagEnd's attribute-value
      // machine serves OPEN tags only.
      const closeEnd = applyCloseFrom(src, lt);
      textEnd = closeEnd;
      // a close tag that matches nothing is dropped: Vue's "Invalid end tag".
      // the close of a void element closes nothing
      i = closeEnd;
      continue;
    }
    // A truncated open tag is NOTHING — no element, no text (#3309): the
    // verdict is tagEnd's own exhaustion flag (its comment carries the
    // rationale, incl. the unterminated-value case). The text BEFORE the
    // tag was attributed above; a truncated CLOSE tag still closes — the
    // branch above ran first, the way the oracle reads it.
    if (truncated) break;
    // an open tag
    const el = {
      name,
      tag: raw.slice(lt, j),
      start: lt,
      openEnd: j,
      end: j,
      text: '',
      children: 0
    };
    elements.push(el);
    const parent = stack[0];
    if (parent) parent.children += 1;
    // A void element carries no content and has no close tag, and a
    // self-closing tag closes itself: neither stays on the stack. The
    // self-closing verdict is tagEnd's own (#3289) — the machine's answer,
    // not the tag text's suffix.
    if (VOID_ELEMENTS.has(name) || selfClosed) {
      i = j;
      continue;
    }
    stack.unshift(el);
    // Vue's tokenizer enters RCDATA after a `<textarea>`/`<title>` open tag
    // and RAWTEXT after a `<style>`/`<script>` one (#3298): the body is ONE
    // text node, never parsed for elements (#3290). The scan jumps to the
    // matching close; the loop's own text attribution and close handling
    // take it from there. With no close the body runs to the end of the
    // template, as Vue reads an unterminated region. WHICH copy the body
    // scan reads is the one behavioral difference (#3298): RAWTEXT tracks
    // nothing (the raw text); RCDATA tracks interpolations — but from the
    // BODY start only, the way the tokenizer's state machine reads them: a
    // `{{` inside the open tag's attribute region is tag-state text and
    // opens no pairing, while a `{{` in the body still protects a close
    // sequence inside it (the body's pairing copy reads no comment state —
    // the oracle spans `<textarea><!-- {{ x --> </textarea> y }} z</textarea>`
    // over the whole input). The copies are the same length as `raw`, so
    // the index answers for the loop.
    const mode = bodyMode(name);
    if (mode) {
      const rawtext = mode === 'rawtext';
      const bodySrc = rawtext ? raw : blankInterpolations(raw, j);
      const m = rcdataCloseStart(bodySrc, j, name);
      if (m === -1) {
        i = src.length;
        continue;
      }
      if (src[m] === '<') {
        // the loop's own copy has the real `<`: it takes over from here —
        // the body is attributed as the text before the close tag, and the
        // close handling runs as usual
        i = m;
        continue;
      }
      // The close sits where the MARKUP copy carries CUT for the `<` (a
      // body-internal pairing the loop could never see) — the close is
      // applied here, the way the loop would: the body is the element's own
      // text, and the close is read from the copy the body scan anchored
      // on.
      attributeText(m);
      const closeEnd = applyCloseFrom(bodySrc, m);
      textEnd = closeEnd;
      i = closeEnd;
      continue;
    }
    i = j;
  }
  // the text after the last tag belongs to the innermost open element
  attributeText(src.length);
  // the template ended with open elements: they close at the template end
  for (const el of stack) {
    el.end = src.length;
  }
  return { elements, raw, src };
}

/** The scanning rules shared by `elementsOf` and `elementsWithClass`: HTML
 *  comments are dropped, a `<` that does not open a tag (an expression such
 *  as `{{ a < b }}`) is skipped on its own, the open-tag scan respects
 *  quoted attribute values (a `>` inside an expression does not end the
 *  tag), the closing-tag scan accepts the multiline `</Tag >` Prettier
 *  produces, a nested element is returned as well, and a `<` inside an
 *  interpolation (`{{ a<b }}`) is an operator, not a tag. Where an element's
 *  markup ends is the stack-aware scan's answer, not a count of same-name
 *  tags — see `parseElements`. */
function scanElements(template, matches) {
  const { elements, raw, src } = parseElements(template);
  return elements
    .filter((el) => matches(src.slice(el.start, el.openEnd)))
    .map((el) => ({
      tag: el.tag,
      html: raw.slice(el.start, el.end),
      text: el.text,
      children: el.children
    }));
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
 *  HTML allows whitespace around the `=`, so `class = "a"` is the attribute
 *  `class` with the value `a` — the reader read the padded spelling as a
 *  valueless `class` plus two junk attributes (#3261). A name that STARTS
 *  with `=` folds the `=` in (Vue's unexpected-equals-sign-before-attribute-
 *  name rule: `<div ==x>` is one attribute named `=` with the value `x`,
 *  #3310). The NAME is kept as written: HTML lowercases an attribute name,
 *  but a Vue component PROP is case-sensitive (`<DsPill VARIANT="x">` sets
 *  no `variant` prop), so the consumer decides which spelling it reads.
 *
 *  This reader and the tag scanner now agree on the padded `=`: both read
 *  `class = "a"` as the attribute `class` with the value `a`. What they do
 *  with it differs, and that is the point: here the value is the value,
 *  while there the value's end decides where the TAG ends.
 *
 *  The whitespace everywhere is the ASCII five (`HTML_SPACE_RE`), not `\s`:
 *  a lookalike byte is a name/value character, the way Vue's attribute
 *  states fold it (#3305) — `a\u00a0class="x"` is ONE attribute, so no
 *  class gate matches an element the real parse does not have. The head is
 *  the name boundary itself (the open-tag grammar, `OPEN_TAG_NAME`): a name
 *  that folded a byte runs to the tag's `>` and carries no attributes. */
function attributesOf(tag) {
  const attrs = [];
  const head = TAG_HEAD_RE.exec(tag);
  let i = head ? head[0].length : 1;
  while (i < tag.length) {
    while (i < tag.length && HTML_SPACE_RE.test(tag[i])) i += 1;
    if (i >= tag.length || tag[i] === '>') break;
    if (tag[i] === '/') {
      i += 1;
      continue;
    }
    const start = i;
    // A leading `=` folds into the name: Vue's stateBeforeAttrName treats
    // it as the attribute's FIRST name character (error 19), and the NEXT
    // `=` closes the name and opens the value — `<div ==x>` is one
    // attribute named `=` with the value `x` (#3310), not an empty name
    // carrying the value `=x`. The fold is a pre-step, not a second loop:
    // the name scan below reads the rest the same way (a quote after the
    // fold is a NAME character, the way HTML5 reads it — `<div ="x>` names
    // `="x` with no value).
    if (tag[i] === '=') i += 1;
    while (i < tag.length && !ATTR_NAME_END_RE.test(tag[i])) i += 1;
    const name = tag.slice(start, i);
    let hasValue = false;
    let value = '';
    // the `=` may sit after whitespace: `class = "a"` is one attribute
    let sep = i;
    while (sep < tag.length && HTML_SPACE_RE.test(tag[sep])) sep += 1;
    if (tag[sep] === '=') {
      sep += 1;
      while (sep < tag.length && HTML_SPACE_RE.test(tag[sep])) sep += 1;
      i = sep;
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
        while (i < tag.length && !UNQUOTED_VALUE_END_RE.test(tag[i])) i += 1;
        value = tag.slice(vstart, i);
      }
      hasValue = true;
    }
    attrs.push({ name, value, hasValue });
  }
  return attrs;
}

/** The attribute value with its character references decoded, the way the
 *  browser decodes an attribute value: `class="a&#32;b"` carries the two
 *  tokens `a` and `b`, and `class="a&amp;b"` carries `a&b` (#3260).
 *
 *  The decoding is the DOM's own: the value is parsed as an attribute value
 *  of a throwaway element, so the HTML rules for attribute values apply —
 *  including the one for a reference WITHOUT its semicolon, which an
 *  attribute value keeps literal (`class="a&ampb"` stays `a&ampb`, exactly
 *  as Vue's compiler reads it).
 *
 *  A literal `"` in the value is escaped first: it cannot end the attribute
 *  it is put in, and the parser decodes the escape back to the same
 *  character.
 *
 *  The decoding needs a DOM: this reader is a source-text reader, and the
 *  browser's own decoding is the one it follows. Jest runs the frontend
 *  under jsdom, so the DOM is there — a reader run outside a DOM sees a
 *  `document is not defined` on a value that carries a reference, which is
 *  loud rather than a silent divergence. */
function decodeAttributeValue(value) {
  if (!value.includes('&')) return value;
  const holder = document.createElement('div');
  holder.innerHTML = `<i data-v="${value.replace(/"/g, '&quot;')}"></i>`;
  const decoded = holder.firstElementChild && holder.firstElementChild.getAttribute('data-v');
  return decoded === null || decoded === undefined ? value : decoded;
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
 *  The value is read DECODED, like the browser reads it: a character
 *  reference is resolved before the value is split, so `class="a&#32;b"` is
 *  two tokens here and two in the browser (#3260).
 *
 *  A class name that is empty or malformed throws: an empty one matched
 *  every element whose class attribute started with whitespace or was
 *  empty, and a typo'd one answered [] silently — the consuming gate went
 *  green over a component it never checked (#3252). A well-formed name the
 *  template lacks is not an error: absence checks are a legitimate
 *  consumer.
 *
 *  The class attribute NAME is matched case-insensitively: HTML lowercases
 *  it, so `<div CLASS="x">` carries the class `x` — the browser's
 *  `classList` holds it (#3261). */
function elementsWithClass(template, className) {
  if (!isClassName(className)) {
    throw new TypeError(`elementsWithClass: className must be a class name, got ${JSON.stringify(className)}`);
  }
  return scanElements(template, (open) => {
    const attr = attributesOf(open).find((a) => a.name.toLowerCase() === 'class');
    if (!attr || !attr.hasValue) return false;
    return decodeAttributeValue(attr.value).split(HTML_SPACE_RUN_RE).includes(className);
  });
}

module.exports = {
  styleBlocks,
  styleBlock,
  templateOf,
  withoutScriptsAndComments,
  stripComments,
  withoutStrings,
  cssText,
  cleanStyleBlocks,
  rule,
  allRules,
  splitSelectors,
  selectorIdentity,
  selectorTargets,
  isSimpleSelector,
  declarations,
  spacingDeclarations,
  declares,
  elementsOf,
  elementsWithClass,
  scanElements,
  attributesOf,
  tagNameOf
};
