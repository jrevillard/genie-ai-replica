import { mount } from '@vue/test-utils';
import DsStatusTag from '@/components/ds/StatusTag.vue';

describe('DsStatusTag (AC10)', () => {
  it('renders info variant by default', () => {
    const wrapper = mount(DsStatusTag);
    expect(wrapper.classes()).toContain('ds-status-tag--info');
  });

  it('renders success variant', () => {
    const wrapper = mount(DsStatusTag, { props: { variant: 'success' } });
    expect(wrapper.classes()).toContain('ds-status-tag--success');
  });

  it('renders error variant', () => {
    const wrapper = mount(DsStatusTag, { props: { variant: 'error' } });
    expect(wrapper.classes()).toContain('ds-status-tag--error');
  });

  it('renders warning variant', () => {
    const wrapper = mount(DsStatusTag, { props: { variant: 'warning' } });
    expect(wrapper.classes()).toContain('ds-status-tag--warning');
  });

  it('renders pending variant', () => {
    const wrapper = mount(DsStatusTag, { props: { variant: 'pending' } });
    expect(wrapper.classes()).toContain('ds-status-tag--pending');
  });

  it('renders slot content', () => {
    const wrapper = mount(DsStatusTag, {
      slots: { default: 'Completed' }
    });
    expect(wrapper.text()).toBe('Completed');
  });

  it('has base ds-status-tag class', () => {
    const wrapper = mount(DsStatusTag);
    expect(wrapper.classes()).toContain('ds-status-tag');
  });
});

// ---------------------------------------------------------------------------
// The consumers' contract. DsStatusTag declares ONE prop (`variant`) and
// renders its text from the default slot. This gate reads what the component
// cannot honor when a consumer writes it anyway: a variant the component
// does not define has no stylesheet rule behind it (an unstyled tag —
// #3223: 'good', 'warn', 'danger', 'neutral'), and a `label` attribute
// carries the tag's TEXT, which the component never reads — the text stays
// out of the slot and the tag renders EMPTY. (A `small` attribute was also
// undeclared and unread — inert fallthrough hiding no text and no surface;
// #3228 stripped it from the consumers, and the gate still does not read it.)
// Neither offence is visible to a mount: the validator
// only warns, and a stub standing in for DsStatusTag decides on its own
// what `label` means. So the contract is read from the consumers' templates.
// ---------------------------------------------------------------------------
const fs = require('fs');
const path = require('path');
const { consumerOffences } = require('../../helpers/consumerScan');
const { sourceFiles } = require('../../helpers/sourceFiles');

const SRC = path.join(__dirname, '..', '..', '..');

/** Every DsStatusTag element of one template with what it writes that the
 *  component cannot honor: [open tag, offences]. The reading machinery is
 *  the shared consumerScan helper. */
function statusTagOffences(template) {
  return consumerOffences(template, DsStatusTag, ['DsStatusTag', 'ds-status-tag', 'dsStatusTag', 'Ds-Status-Tag']);
}

describe('DsStatusTag consumers', () => {
  it('every variant spelling a <DsStatusTag> under src writes in its variant attribute is declared, and no tag carries a label attribute', () => {
    const consumers = [];
    const offences = [];
    for (const file of sourceFiles(SRC, ['.vue'], ['__tests__'])) {
      const tags = statusTagOffences(fs.readFileSync(file, 'utf8'));
      if (tags.length) consumers.push(file);
      for (const [tag, what] of tags) {
        for (const offence of what) {
          offences.push(`${path.relative(SRC, file)}: ${offence} in ${tag.replace(/\s+/g, ' ').trim()}`);
        }
      }
    }
    // the walk reaches the consumers: an empty scan passes for the wrong reason
    expect(consumers).toContain(path.join(SRC, 'components', 'okf', 'editor', 'StealMatrixPanel.vue'));
    expect(offences).toEqual([]);
  });

  it('the consumer scan names an undeclared variant and a label attribute, nothing else', () => {
    // The scan over the tree is green once the tree is clean, so the reading
    // itself is proven on sources written to carry (or not carry) each case.
    const scan = (body) => statusTagOffences(`<template><div>${body}</div></template>`).flatMap(([, what]) => what);
    expect(scan('<DsStatusTag variant="good" />')).toEqual(['variant="good"']);
    // a single-quoted value is read like a double-quoted one
    expect(scan("<DsStatusTag variant='warn' />")).toEqual(['variant="warn"']);
    // every string literal a bound expression can return is read: the whole
    // value, a ternary arm, a ?? / || / && fallback — an undeclared variant
    // computed in the template is as unstyled as a static one
    expect(scan("<DsStatusTag :variant=\"row.x ? 'good' : 'warn'\" />")).toEqual(['variant="good"', 'variant="warn"']);
    expect(scan('<DsStatusTag :variant="row.ok ?? \'warn\'" />')).toEqual(['variant="warn"']);
    // a variant a script helper computes is chosen outside the template and
    // stays outside the scan (documented limit #3221 — reading it needs a JS parser)
    expect(scan('<DsStatusTag :variant="stateVariant(row)" />')).toEqual([]);
    expect(scan('<DsStatusTag v-bind:variant="\'oops\'" />')).toEqual(['variant="oops"']);
    expect(scan('<DsStatusTag :variant="`warn`" />')).toEqual(['variant="warn"']);
    // the label text rides the default slot
    expect(scan('<DsStatusTag label="in carrier" />')).toEqual(['label attribute']);
    expect(scan("<DsStatusTag :label=\"row.ok ? 'a' : 'b'\" />")).toEqual(['label attribute']);
    expect(scan('<DsStatusTag v-bind:label="\'a\'" />')).toEqual(['label attribute']);
    // one tag can carry both, and a multi-line tag is read whole
    expect(scan('<DsStatusTag\n  variant="neutral"\n  label="y"\n/>')).toEqual([
      'variant="neutral"',
      'label attribute'
    ]);
    // the kebab-case spelling names the same component
    expect(scan('<ds-status-tag variant="danger" label="x" />')).toEqual(['variant="danger"', 'label attribute']);
    // the two further spellings Vue resolves the same way are scanned too
    expect(scan('<dsStatusTag variant="danger" label="x" />')).toEqual(['variant="danger"', 'label attribute']);
    expect(scan('<Ds-Status-Tag variant="danger" />')).toEqual(['variant="danger"']);
    // a declared spelling carries no offence
    expect(scan('<DsStatusTag variant="error" />')).toEqual([]);
    // an undeclared-but-inert attribute is not an offence (the `small` note
    // above): the gate refuses text-hiding and unstyled variants only
    expect(scan('<DsStatusTag variant="error" small />')).toEqual([]);
    // a tag written inside a script string is not markup
    expect(scan('<script>const t = \'<DsStatusTag label="x" />\';</script>')).toEqual([]);
    // a commented-out tag is not markup
    expect(scan('<!-- <DsStatusTag variant="danger" label="x" /> -->')).toEqual([]);
  });
});
