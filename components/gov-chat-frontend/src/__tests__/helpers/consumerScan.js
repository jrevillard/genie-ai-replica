'use strict';

/**
 * The consumer-contract scan shared by the DS gate specs (#3223).
 *
 * Each DS gate reads its component's contract from the consumers' templates:
 * a variant the component does not define has no stylesheet rule behind it
 * (an unstyled element), an attribute carrying the element's TEXT is one
 * the component never reads — the text stays out of the slot and the element
 * renders EMPTY — and an element carrying neither text nor a slotted child
 * renders empty too. Neither offence is visible to a mount: a prop validator
 * only warns, and a stub standing in for the component decides on its own
 * what the attribute means. The reading machinery lives here once, exactly
 * like the CSS reader in cssSource.js (#3195): two per-spec copies of this
 * reader had already drifted in proof coverage before this file existed, and
 * the copies drifted again after it did (#3232 — the static-only first
 * version stayed behind while #3221's extended reader grew inline in the
 * DsPill gate, so this module reads at that reach now).
 *
 * The reading is the EXTENDED one (#3221): a bound variant expression is
 * read for every string literal it can return, not just a whole-literal
 * value, and the attributes are read quote-aware through cssSource's
 * `attributesOf` (text inside another attribute's value is not markup, and
 * a valueless attribute is seen). The reading's mechanics and its three
 * conservative misses are `returnedLiterals`'s docstring. The empty-element
 * offence is per-gate opt-in: pass `{ emptyContent: true }` when the gate's
 * component renders its text from the default slot and an empty element is
 * an offence. Each gate spec keeps only what is genuinely its own — its
 * component, its tag spellings, its canary file and its self-test cases.
 */

const { templateOf, elementsOf, attributesOf } = require('./cssSource');

/** The string literals a bound expression can return (#3221): the whole
 *  value, a ternary arm, a `||` / `??` / `&&` fallback. The expression is
 *  split at its top-level operator characters — outside string literals and
 *  outside any bracket, so a literal compared in the condition
 *  (`label === 'what?'`) or handed to a helper (`variantFor(kind, x ||
 *  'strict')`) is never mistaken for a returned one — and a segment that is
 *  exactly one literal contributes its content — quoted content may carry
 *  escapes (`'it\'s'` is read). A template literal carrying `${` is
 *  interpolated at runtime and is not read; a `${` inside a single- or
 *  double-quoted literal is plain text and the literal is read. Three
 *  conservative misses are documented, not fixed: a literal inside
 *  brackets (`(x ?? 'bad')`) belongs to a bracket-depth segment and is not
 *  read, a literal with a line-continuation is not read (the escape match
 *  does not cross lines), and a variant a script helper computes
 *  (`confidenceVariant(score)`) is chosen outside the template and stays
 *  outside the scan — reading that one needs a JavaScript parser, a new
 *  declared dependency (#3221). */
function returnedLiterals(expr) {
  const segments = [];
  let seg = '';
  let quote = null;
  let depth = 0;
  for (let i = 0; i < expr.length; i += 1) {
    const c = expr[i];
    if (quote) {
      seg += c;
      if (c === '\\') {
        seg += expr[i + 1] || '';
        i += 1;
      } else if (c === quote) {
        quote = null;
      }
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c;
      seg += c;
    } else if (c === '(' || c === '[' || c === '{') {
      depth += 1;
      seg += c;
    } else if (c === ')' || c === ']' || c === '}') {
      depth -= 1;
      seg += c;
    } else if (depth === 0 && '?|:&'.includes(c)) {
      segments.push(seg);
      seg = '';
    } else {
      seg += c;
    }
  }
  segments.push(seg);
  const out = [];
  for (const segment of segments) {
    const m = /^(['"`])((?:\\.|[^'"`\\])*)\1$/.exec(segment.trim());
    if (m && !(m[1] === '`' && m[2].includes('${'))) out.push(m[2]);
  }
  return out;
}

/** The attribute named `name`, bound (`:name`, `v-bind:name`) or static, of
 *  an already-parsed attribute list. */
function attrNamed(attrs, name) {
  return attrs.find((a) => a.name === name || a.name.endsWith(`:${name}`));
}

/** The variant spellings a tag writes in its variant attribute: a static
 *  value as written (a valueless attribute passes ""), or the string
 *  literals its bound expression can return. */
function variantSpellings(attrs) {
  const attr = attrNamed(attrs, 'variant');
  if (!attr) return [];
  if (!attr.hasValue) return [''];
  return attr.name === 'variant' ? [attr.value] : returnedLiterals(attr.value);
}

/** True when the element renders empty: it carries neither text nor a child
 *  element (#3221 — the second blind spot).
 *
 *  The reading is the ELEMENT's, not a per-shape approximation of it: the
 *  source reader follows Vue's parser, so the element's own text and its
 *  child elements are the ones Vue would render. A close tag is therefore
 *  never content — not the element's own close, not the close of a void
 *  element (Vue ignores it — it closes nothing, #3257), and not a close
 *  tag that matches nothing on the open stack (Vue drops it, #3262). HTML
 *  comments are no content either: the compiler drops them.
 *
 *  Interpolated text (`{{ x }}`) is text; a suffix-only element carries a
 *  (live, uncommented) <template> child and is not empty.
 *
 *  CONSERVATIVE MISS: a slot that holds ONLY an interpolation which renders
 *  empty (`<DsPill>{{ t('optional.key') }}</DsPill>`) is not flagged — the
 *  source text carries the braces, which are non-whitespace, and reading
 *  what an interpolation evaluates to needs a JavaScript parser (the same
 *  limit `returnedLiterals` documents for variant expressions). The old
 *  body scan had the same miss; it is documented here rather than fixed. */
function isEmptyElement(element) {
  return !element.children && !/\S/.test(element.text);
}

/** What one tag writes that `component` cannot honor: every variant
 *  spelling its validator refuses, a `label` attribute (the text the
 *  component will never read), and — when `options.emptyContent` is set —
 *  an element that carries no content at all. */
function tagOffences(component, element, options = {}) {
  const attrs = attributesOf(element.tag);
  const offences = variantSpellings(attrs)
    .filter((spelling) => !component.props.variant.validator(spelling))
    .map((spelling) => `variant="${spelling}"`);
  if (attrNamed(attrs, 'label')) offences.push('label attribute');
  if (options.emptyContent && isEmptyElement(element)) {
    offences.push('empty element (no slot content)');
  }
  return offences;
}

/** Every element of one template whose tag matches one of `tagSpellings` —
 *  Vue resolves the kebab-case spelling to the same component, so every
 *  spelling is scanned — with what it writes that `component` cannot
 *  honor: [open tag, offences]. */
function consumerOffences(template, component, tagSpellings, options = {}) {
  const markup = templateOf(template);
  return tagSpellings.flatMap((spell) =>
    elementsOf(markup, spell).map((el) => [el.tag, tagOffences(component, el, options)])
  );
}

module.exports = { consumerOffences };
