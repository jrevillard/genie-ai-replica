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

const { templateOf, elementsOf, attributesOf, tagNameOf, escapeRe, VOID_CLOSE_TAG } = require('./cssSource');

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

/** True when the element's markup carries neither text nor a <template>
 *  child past its open tag, so it renders empty (#3221 — the second blind
 *  spot). All checks read the BODY only (past the open tag), and HTML
 *  comments are stripped first: a commented-out slot or a comment's own
 *  text is no more content than an attribute value holding the text
 *  `<template>`. Interpolated text (`{{ x }}`) is text; a suffix-only
 *  element carries a (live, uncommented) <template> child and is not
 *  empty. The explicit <template> early return is redundant with the
 *  closing `\S` scan (any body matching `/<template[\s>]/` carries `<`,
 *  which `/\S/` matches) — kept as the contract statement: a <template>
 *  child means content, so a future change to the body normalization
 *  cannot silently flip the verdict (#3240).
 *
 *  The close tag is read with cssSource's tag grammar (a colon-namespaced
 *  name is a name, #3256), escaped (a tag name may carry a `.`) and
 *  matched case-insensitively (Vue's parser matches a close tag against the
 *  open stack case-insensitively, #3257). The close of a VOID element is
 *  dropped before that: Vue ignores it — it closes nothing — so it is never
 *  content, and a component left with nothing else renders empty (#3257). */
function isEmptyElement(openTag, html) {
  const name = tagNameOf(openTag);
  let body = html.slice(openTag.length);
  if (name !== null) {
    body = body.replace(new RegExp(`</${escapeRe(name)}\\s*>\\s*$`, 'i'), '');
  }
  body = body.replace(VOID_CLOSE_TAG, '').replace(/<!--[\s\S]*?-->/g, '');
  if (/<template[\s>]/.test(body)) return false;
  return !/\S/.test(body);
}

/** What one tag writes that `component` cannot honor: every variant
 *  spelling its validator refuses, a `label` attribute (the text the
 *  component will never read), and — when `options.emptyContent` is set —
 *  an element that carries no content at all. */
function tagOffences(component, tag, html, options = {}) {
  const attrs = attributesOf(tag);
  const offences = variantSpellings(attrs)
    .filter((spelling) => !component.props.variant.validator(spelling))
    .map((spelling) => `variant="${spelling}"`);
  if (attrNamed(attrs, 'label')) offences.push('label attribute');
  if (options.emptyContent && isEmptyElement(tag, html)) {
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
    elementsOf(markup, spell).map((el) => [el.tag, tagOffences(component, el.tag, el.html, options)])
  );
}

module.exports = { consumerOffences };
