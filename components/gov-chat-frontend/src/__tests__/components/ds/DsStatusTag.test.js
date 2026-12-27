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
// renders its text from the default slot; what the component cannot honor
// is read from the consumers' templates (why: the shared reader's header).
// The reader mechanics are the owner suite's (helpers/consumerScan.test.js,
// #3237). This gate's own pins: the inert `small` attribute — undeclared and
// unread fallthrough hiding no text and no surface; #3228 stripped it from
// the consumers, and the gate still does not read it — this component's four
// tag spellings, and the extended-reader reach from #3232.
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

  it("pins this gate's scan configuration: the extended-reader reach, its spellings, and the `small` refusal", () => {
    // The reader mechanics are the owner suite's (helpers/consumerScan.test.js);
    // what is pinned here is this gate's own wiring — that statusTagOffences
    // reads the EXTENDED reader (#3232: an undeclared variant computed in the
    // template is flagged too), scans this component's spellings, and refuses
    // no clean tag (#3228: the inert `small` attribute is not an offence).
    const scan = (body) => statusTagOffences(`<template><div>${body}</div></template>`).flatMap(([, what]) => what);
    // the extended-reader reach is pinned on a ternary (both arms listed);
    // the whole-value and ?? / || / && fallback readings are the owner
    // suite's, through DsPill's configuration
    expect(scan("<DsStatusTag :variant=\"row.x ? 'good' : 'warn'\" />")).toEqual(['variant="good"', 'variant="warn"']);
    // the kebab-case spelling names the same component
    expect(scan('<ds-status-tag variant="danger" label="x" />')).toEqual(['variant="danger"', 'label attribute']);
    // the two further spellings Vue resolves the same way are scanned too
    expect(scan('<dsStatusTag variant="danger" label="x" />')).toEqual(['variant="danger"', 'label attribute']);
    expect(scan('<Ds-Status-Tag variant="danger" />')).toEqual(['variant="danger"']);
    // an undeclared-but-inert attribute is not an offence (the `small` note
    // above): the gate refuses text-hiding and unstyled variants only
    expect(scan('<DsStatusTag variant="error" small />')).toEqual([]);
  });
});
