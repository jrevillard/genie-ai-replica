'use strict';

/**
 * The consumer-contract scan shared by the DS gate specs (#3223).
 *
 * Each DS gate reads its component's contract from the consumers' templates:
 * a variant the component does not define has no stylesheet rule behind it
 * (an unstyled element), and an attribute carrying the element's TEXT is one
 * the component never reads — the text stays out of the slot and the element
 * renders EMPTY. Neither offence is visible to a mount: a prop validator only
 * warns, and a stub standing in for the component decides on its own what the
 * attribute means. The reading machinery lives here once, exactly like the
 * CSS reader in cssSource.js (#3195): two per-spec copies of this reader had
 * already drifted in proof coverage before this file existed. Each gate spec
 * keeps only what is genuinely its own — its component, its tag spellings,
 * its canary file and its self-test cases.
 */

const { templateOf, elementsOf } = require('./cssSource');

/** The variant spellings a tag writes in its variant attribute: a static
 *  value as written, or a bound expression that is one literal. A variant an
 *  expression computes (a ternary arm, a `??` fallback, an interpolated
 *  template, a script helper) is chosen at runtime and is not read. */
function variantSpellings(tag) {
  const attr = /\s(:|v-bind:)?variant\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(tag);
  if (!attr) return [];
  const value = attr[2] ?? attr[3];
  if (!attr[1]) return [value];
  const literal = /^\s*(['"`])([^'"`]*)\1\s*$/.exec(value);
  return literal && !literal[2].includes('${') ? [literal[2]] : [];
}

/** What one tag writes that `component` cannot honor: every static variant
 *  spelling its validator refuses, plus a `label` attribute (the text the
 *  component will never read). */
function tagOffences(component, tag) {
  const offences = variantSpellings(tag)
    .filter((spelling) => !component.props.variant.validator(spelling))
    .map((spelling) => `variant="${spelling}"`);
  if (/\s(?::|v-bind:)?label\s*=/.test(tag)) offences.push('label attribute');
  return offences;
}

/** Every element of one template whose tag matches one of `tagSpellings` —
 *  Vue resolves the kebab-case spelling to the same component — with what it
 *  writes that `component` cannot honor: [open tag, offences]. */
function consumerOffences(template, component, tagSpellings) {
  const markup = templateOf(template);
  return tagSpellings.flatMap((spell) =>
    elementsOf(markup, spell).map((el) => [el.tag, tagOffences(component, el.tag)])
  );
}

module.exports = { variantSpellings, tagOffences, consumerOffences };
