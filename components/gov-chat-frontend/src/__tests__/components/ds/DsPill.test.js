import { nextTick } from 'vue';
import { mount } from '@vue/test-utils';
import DsPill from '@/components/ds/Pill.vue';

describe('DsPill (AC8)', () => {
  it('renders accent variant by default', () => {
    const wrapper = mount(DsPill);
    expect(wrapper.classes()).toContain('ds-pill--accent');
  });

  it('renders success variant', () => {
    const wrapper = mount(DsPill, { props: { variant: 'success' } });
    expect(wrapper.classes()).toContain('ds-pill--success');
  });

  it('renders warning variant', () => {
    const wrapper = mount(DsPill, { props: { variant: 'warning' } });
    expect(wrapper.classes()).toContain('ds-pill--warning');
  });

  it('renders danger variant', () => {
    const wrapper = mount(DsPill, { props: { variant: 'danger' } });
    expect(wrapper.classes()).toContain('ds-pill--danger');
  });

  it('renders info variant', () => {
    const wrapper = mount(DsPill, { props: { variant: 'info' } });
    expect(wrapper.classes()).toContain('ds-pill--info');
  });

  it('renders slot content', () => {
    const wrapper = mount(DsPill, {
      slots: { default: 'Active' }
    });
    expect(wrapper.text()).toBe('Active');
  });

  it('has base ds-pill class', () => {
    const wrapper = mount(DsPill);
    expect(wrapper.classes()).toContain('ds-pill');
  });

  it('wraps the slot in a single label element', () => {
    // #3196 — the label is the element that carries the ellipsis inside the
    // capped pill; the root must hold exactly that one child so the cap
    // (max-width: 100%; min-width: 0) applies to the label's whole line.
    const wrapper = mount(DsPill, { slots: { default: 'Active' } });
    const label = wrapper.find('.ds-pill__label');
    expect(label.exists()).toBe(true);
    expect(label.text()).toBe('Active');
    expect(wrapper.element.children).toHaveLength(1);
    expect(wrapper.element.children[0]).toBe(label.element);
  });

  it('renders the suffix slot beside the label, never inside it', () => {
    // #3196 — trailing controls (icons, remove buttons) stay visible when the
    // capped label ellipsizes, so they sit outside the clipping label as a
    // sibling flex item of the pill root.
    const wrapper = mount(DsPill, {
      slots: {
        default: '<span class="chip-text">a very long service name</span>',
        suffix: '<button class="chip-remove">x</button>'
      }
    });
    expect(wrapper.find('.ds-pill__label .chip-text').text()).toBe('a very long service name');
    expect(wrapper.find('.ds-pill__label .chip-remove').exists()).toBe(false);
    expect(wrapper.find('.ds-pill__suffix .chip-remove').exists()).toBe(true);
    // label and suffix are the pill root's children, so its flex gap and
    // align-items: center apply between them
    expect(Array.from(wrapper.element.children).map((c) => c.className)).toEqual(['ds-pill__label', 'ds-pill__suffix']);
  });

  it('renders no suffix wrapper when no suffix slot is given', () => {
    const wrapper = mount(DsPill, { slots: { default: 'Active' } });
    expect(wrapper.find('.ds-pill__suffix').exists()).toBe(false);
  });

  it('renders no label wrapper when the default slot is empty (suffix-only)', () => {
    const wrapper = mount(DsPill, { slots: { suffix: '<button class="only-suffix">x</button>' } });
    expect(wrapper.find('.ds-pill__label').exists()).toBe(false);
    expect(Array.from(wrapper.element.children).map((c) => c.className)).toEqual(['ds-pill__suffix']);
  });

  it('falls attributes through to the pill root', () => {
    // consumers target the pill's root with title/data-testid/data-state
    const wrapper = mount(DsPill, { attrs: { title: 'Full label', 'data-testid': 'chip-1' } });
    expect(wrapper.attributes('title')).toBe('Full label');
    expect(wrapper.attributes('data-testid')).toBe('chip-1');
  });

  function setLabelOverflow(wrapper, { scrollWidth, clientWidth }) {
    const label = wrapper.find('.ds-pill__label').element;
    Object.defineProperty(label, 'scrollWidth', { configurable: true, value: scrollWidth });
    Object.defineProperty(label, 'clientWidth', { configurable: true, value: clientWidth });
    return label;
  }

  it('adds no title when the label is not truncated, so an ancestor tooltip is not shadowed', async () => {
    const Host = {
      components: { DsPill },
      template: '<button title="Set label"><DsPill>my label</DsPill></button>'
    };
    const wrapper = mount(Host);
    const pill = wrapper.findComponent(DsPill);
    setLabelOverflow(pill, { scrollWidth: 40, clientWidth: 40 });
    await pill.trigger('mouseenter');
    expect(pill.find('.ds-pill__label').attributes('title')).toBeUndefined();
    expect(wrapper.find('button').attributes('title')).toBe('Set label');
  });

  it('mirrors its full label text in a title only when the label overflows', async () => {
    // #3196 — `.ds-pill__label` ellipsizes; without a title the hidden tail
    // would be unreachable.
    const wrapper = mount(DsPill, { slots: { default: 'A very long   pill label' } });
    expect(wrapper.find('.ds-pill__label').attributes('title')).toBeUndefined();
    setLabelOverflow(wrapper, { scrollWidth: 200, clientWidth: 50 });
    await wrapper.trigger('mouseenter');
    expect(wrapper.find('.ds-pill__label').attributes('title')).toBe('A very long pill label');
    // the layout can change between hovers — a label that fits loses the fallback title
    setLabelOverflow(wrapper, { scrollWidth: 50, clientWidth: 50 });
    await wrapper.trigger('mouseenter');
    expect(wrapper.find('.ds-pill__label').attributes('title')).toBeUndefined();
  });

  it('adds an explicit root title to a truncated label instead of replacing it', async () => {
    // A root title may explain something else (a status tip, a file name)
    // rather than repeat the label; the label's tooltip carries BOTH, so
    // neither the hidden tail nor the explanation is lost. The root keeps
    // its own title for the rest of the pill.
    const wrapper = mount(DsPill, {
      slots: { default: 'already in an OKF repo' },
      attrs: { title: 'What this means' }
    });
    setLabelOverflow(wrapper, { scrollWidth: 200, clientWidth: 50 });
    await wrapper.trigger('mouseenter');
    expect(wrapper.attributes('title')).toBe('What this means');
    expect(wrapper.find('.ds-pill__label').attributes('title')).toBe('already in an OKF repo — What this means');
    await wrapper.trigger('mouseleave');
    expect(wrapper.attributes('title')).toBe('What this means');
    expect(wrapper.find('.ds-pill__label').attributes('title')).toBeUndefined();
  });

  it('shows the containing title alone when one already names the other', async () => {
    const same = mount(DsPill, { slots: { default: 'Active' }, attrs: { title: 'Active' } });
    setLabelOverflow(same, { scrollWidth: 200, clientWidth: 50 });
    await same.trigger('mouseenter');
    expect(same.find('.ds-pill__label').attributes('title')).toBe('Active');

    // the root title already names the label: it is shown whole, so the
    // explanation is not lost over the label
    const longer = mount(DsPill, { slots: { default: 'Active' }, attrs: { title: 'Active — the repository is live' } });
    setLabelOverflow(longer, { scrollWidth: 200, clientWidth: 50 });
    await longer.trigger('mouseenter');
    expect(longer.find('.ds-pill__label').attributes('title')).toBe('Active — the repository is live');

    // the root title is a part of the label: the label text alone says it
    const shorter = mount(DsPill, { slots: { default: 'PII detected' }, attrs: { title: 'PII' } });
    setLabelOverflow(shorter, { scrollWidth: 200, clientWidth: 50 });
    await shorter.trigger('mouseenter');
    expect(shorter.find('.ds-pill__label').attributes('title')).toBe('PII detected');
  });

  it('still exposes a truncated label under a slotted element title', async () => {
    const wrapper = mount(DsPill, {
      slots: { default: '<span title="Full detail">short</span>' }
    });
    setLabelOverflow(wrapper, { scrollWidth: 200, clientWidth: 50 });
    await wrapper.trigger('mouseenter');
    expect(wrapper.find('.ds-pill__label').attributes('title')).toBe('short');
    expect(wrapper.find('.ds-pill__label span[title]').attributes('title')).toBe('Full detail');
  });

  it('removes the fallback title when the pointer leaves', async () => {
    // a title left on the label would go stale when the text or the layout
    // changes while the pointer is elsewhere
    const wrapper = mount(DsPill, { slots: { default: 'A very long pill label' } });
    setLabelOverflow(wrapper, { scrollWidth: 200, clientWidth: 50 });
    await wrapper.trigger('mouseenter');
    expect(wrapper.find('.ds-pill__label').attributes('title')).toBe('A very long pill label');
    await wrapper.trigger('mouseleave');
    expect(wrapper.find('.ds-pill__label').attributes('title')).toBeUndefined();
  });

  it('does not let a suffix control title suppress the label fallback', async () => {
    const wrapper = mount(DsPill, {
      slots: { default: 'A very long pill label', suffix: '<button title="Remove item">x</button>' }
    });
    setLabelOverflow(wrapper, { scrollWidth: 200, clientWidth: 50 });
    await wrapper.trigger('mouseenter');
    expect(wrapper.find('.ds-pill__label').attributes('title')).toBe('A very long pill label');
    expect(wrapper.find('.ds-pill__suffix button').attributes('title')).toBe('Remove item');
  });

  it('updates the fallback title when the slot text changes while hovered', async () => {
    const Host = {
      components: { DsPill },
      data() {
        return { text: 'one' };
      },
      template: '<DsPill>{{ text }}</DsPill>'
    };
    const wrapper = mount(Host);
    const pill = wrapper.findComponent(DsPill);
    setLabelOverflow(pill, { scrollWidth: 200, clientWidth: 50 });
    await pill.trigger('mouseenter');
    expect(pill.find('.ds-pill__label').attributes('title')).toBe('one');
    wrapper.vm.text = 'two';
    await nextTick();
    expect(pill.find('.ds-pill__label').text()).toBe('two');
    expect(pill.find('.ds-pill__label').attributes('title')).toBe('two');
  });

  it('reads updated slotted text on the next hover', async () => {
    const Counter = {
      template: '<span>{{ n }}</span>',
      data() {
        return { n: 'one' };
      }
    };
    const wrapper = mount(DsPill, { slots: { default: Counter } });
    setLabelOverflow(wrapper, { scrollWidth: 200, clientWidth: 50 });
    await wrapper.trigger('mouseenter');
    expect(wrapper.find('.ds-pill__label').attributes('title')).toBe('one');
    wrapper.findComponent(Counter).vm.n = 'two';
    await nextTick();
    expect(wrapper.find('.ds-pill__label').text()).toBe('two');
    await wrapper.trigger('mouseenter');
    expect(wrapper.find('.ds-pill__label').attributes('title')).toBe('two');
  });
});

// ---------------------------------------------------------------------------
// The consumers' contract. DsPill declares ONE prop (`variant`) and renders
// its text from the default slot. What the component cannot honor is read
// from the consumers' templates (why: the shared reader's header) — here,
// a `label="RAGAS"` renders an EMPTY pill, an undeclared variant renders
// an unstyled one, and a pill with no slot content renders nothing at all.
// ---------------------------------------------------------------------------
const fs = require('fs');
const path = require('path');
const { consumerOffences } = require('../../helpers/consumerScan');
const { sourceFiles } = require('../../helpers/sourceFiles');

const SRC = path.join(__dirname, '..', '..', '..');

/** Every DsPill element of one template — Vue resolves all four spellings
 *  to the same component (#3221), so every spelling is scanned — with what
 *  it writes that DsPill cannot honor: [open tag, offences]. The reading
 *  machinery is the shared consumerScan helper; the empty-pill offence is
 *  this gate's opt-in (the component renders its text from the default
 *  slot, so an empty pill renders nothing at all). */
const PILL_SPELLINGS = ['DsPill', 'ds-pill', 'dsPill', 'Ds-Pill'];
function pillOffences(template) {
  return consumerOffences(template, DsPill, PILL_SPELLINGS, { emptyContent: true });
}

describe('DsPill consumers', () => {
  it('every variant spelling a <DsPill> under src writes in its variant attribute is declared, no tag carries a label attribute, and no pill renders empty', () => {
    const consumers = [];
    const offences = [];
    for (const file of sourceFiles(SRC, ['.vue'], ['__tests__'])) {
      const pills = pillOffences(fs.readFileSync(file, 'utf8'));
      if (pills.length) consumers.push(file);
      for (const [tag, what] of pills) {
        for (const offence of what) {
          offences.push(`${path.relative(SRC, file)}: ${offence} in ${tag.replace(/\s+/g, ' ').trim()}`);
        }
      }
    }
    // the walk reaches the consumers: an empty scan passes for the wrong reason
    expect(consumers).toContain(path.join(SRC, 'components', 'okf', 'editor', 'VersionsDialog.vue'));
    expect(offences).toEqual([]);
  });

  it('the consumer scan names an undeclared variant, a label attribute and an empty pill, nothing else', () => {
    // The scan over the tree is green once the tree is clean, so the reading
    // itself is proven on sources written to carry (or not carry) each case.
    const scan = (body) => pillOffences(`<template><div>${body}</div></template>`).flatMap(([, what]) => what);
    expect(scan('<DsPill variant="secondary">x</DsPill>')).toEqual(['variant="secondary"']);
    // a single-quoted value is read like a double-quoted one
    expect(scan("<DsPill variant='warn'>x</DsPill>")).toEqual(['variant="warn"']);
    // a static value is read as written: quotes are part of it
    expect(scan('<DsPill variant="\'success\'">x</DsPill>')).toEqual(['variant="\'success\'"']);
    // a bound expression that is one literal names the same spelling,
    // whatever its text holds
    expect(scan('<DsPill v-bind:variant="\'oops\'">x</DsPill>')).toEqual(['variant="oops"']);
    expect(scan('<DsPill :variant="`warn`">x</DsPill>')).toEqual(['variant="warn"']);
    expect(scan('<DsPill :variant="\'in-review\'">x</DsPill>')).toEqual(['variant="in-review"']);
    // every string literal the expression can return is read, quote-aware:
    // a ternary arm, a ?? / || / && fallback (#3221)
    expect(scan("<DsPill :variant=\"serving ? 'succes' : 'warning'\">x</DsPill>")).toEqual(['variant="succes"']);
    expect(scan('<DsPill :variant="row.kind ?? \'strict\'">x</DsPill>')).toEqual(['variant="strict"']);
    expect(scan('<DsPill :variant="ready && \'oops\'">x</DsPill>')).toEqual(['variant="oops"']);
    expect(scan("<DsPill :variant=\"a ? 'success' : b ? 'info' : 'oops'\">x</DsPill>")).toEqual(['variant="oops"']);
    // a literal compared in the condition is not a returned one
    expect(scan("<DsPill :variant=\"label === 'what?' ? 'success' : 'warning'\">x</DsPill>")).toEqual([]);
    expect(scan("<DsPill :variant=\"translate('q:') === x ? 'success' : 'warning'\">x</DsPill>")).toEqual([]);
    // a literal handed to a helper belongs to the helper, not to this tag
    expect(scan('<DsPill :variant="variantFor(row.kind, x || \'strict\')">x</DsPill>')).toEqual([]);
    // an interpolated template is chosen at runtime and is not read
    expect(scan('<DsPill :variant="`warn-${kind}`">x</DsPill>')).toEqual([]);
    // a `${` inside a quoted literal is plain text, and the literal is read
    expect(scan('<DsPill :variant="\'cost ${n} USD\'">x</DsPill>')).toEqual(['variant="cost ${n} USD"']);
    // a variant a script helper computes is chosen outside the template and
    // stays outside the scan (documented limit #3221 — reading it needs a JS parser)
    expect(scan('<DsPill :variant="confidenceVariant(score)">x</DsPill>')).toEqual([]);
    // a valueless variant attribute passes "" — undeclared (#3221)
    expect(scan('<DsPill variant>x</DsPill>')).toEqual(['variant=""']);
    // text inside another attribute's value is not this tag's markup (#3221)
    expect(scan('<DsPill variant="info" title="see label=foo">x</DsPill>')).toEqual([]);
    expect(scan('<DsPill :title="\'<DsPill variant=\\\'secondary\\\' />\'" variant="info">x</DsPill>')).toEqual([]);
    // a quoted literal may carry an escaped quote
    expect(scan("<DsPill :variant=\"cond ? 'success' : 'it\\'s'\">x</DsPill>")).toEqual(['variant="it\\\'s"']);
    // an empty pill renders no text at all and is flagged (#3221)
    expect(scan('<DsPill variant="info" />')).toEqual(['empty element (no slot content)']);
    expect(scan('<DsPill />')).toEqual(['empty element (no slot content)']);
    // an attribute value holding the text <template> is not content
    expect(scan('<DsPill title="<template>" />')).toEqual(['empty element (no slot content)']);
    // a comment's own text is not content — a comment-only pill renders empty.
    // These two pins are kept green by cssSource's scanElements strip (it runs
    // before any element is matched); isEmptyElement's own strip is
    // defense-in-depth for the helper's standalone contract.
    expect(scan('<DsPill variant="info"><!-- todo --></DsPill>')).toEqual(['empty element (no slot content)']);
    // a commented-out <template> child is not content either
    expect(scan('<DsPill variant="info"><!-- <template #suffix>x</template> --></DsPill>')).toEqual([
      'empty element (no slot content)'
    ]);
    // an escaped quote inside a single-quoted value does not truncate the tag
    expect(scan("<DsPill :title='it\\'s' variant=\"secondary\">x</DsPill>")).toEqual(['variant="secondary"']);
    // interpolated text and a <template> child (suffix-only) are content
    expect(scan('<DsPill variant="info">{{ label }}</DsPill>')).toEqual([]);
    expect(scan('<DsPill variant="info"><template #suffix>x</template></DsPill>')).toEqual([]);
    // the label text rides the default slot
    expect(scan('<DsPill label="RAGAS">x</DsPill>')).toEqual(['label attribute']);
    expect(scan("<DsPill :label=\"c.active ? 'a' : 'b'\">x</DsPill>")).toEqual(['label attribute']);
    expect(scan('<DsPill v-bind:label="\'a\'">x</DsPill>')).toEqual(['label attribute']);
    // one tag can carry three, and a multi-line tag is read whole
    expect(scan('<DsPill\n  variant="secondary"\n  label="y"\n/>')).toEqual([
      'variant="secondary"',
      'label attribute',
      'empty element (no slot content)'
    ]);
    // every spelling Vue resolves to DsPill is scanned (#3221)
    expect(scan('<ds-pill variant="secondary" label="x">y</ds-pill>')).toEqual([
      'variant="secondary"',
      'label attribute'
    ]);
    expect(scan('<dsPill variant="secondary">y</dsPill>')).toEqual(['variant="secondary"']);
    expect(scan('<Ds-Pill variant="secondary">y</Ds-Pill>')).toEqual(['variant="secondary"']);
    // a declared spelling carries no offence
    expect(scan('<DsPill variant="success">x</DsPill>')).toEqual([]);
    // a pill written inside a script string is not markup
    expect(scan('<script>const t = \'<DsPill label="x" />\';</script>')).toEqual([]);
    // a commented-out pill is not markup
    expect(scan('<!-- <DsPill variant="secondary" label="x" /> -->')).toEqual([]);
  });
});
