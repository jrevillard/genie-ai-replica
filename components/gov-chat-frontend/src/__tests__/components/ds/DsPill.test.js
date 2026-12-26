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

  it('mirrors its label text in a title by default, so truncation stays recoverable', () => {
    // #3196 — `.ds-pill__label` ellipsizes; without a title the hidden tail
    // would be unreachable.
    const wrapper = mount(DsPill, { slots: { default: 'A very long   pill label' } });
    expect(wrapper.find('.ds-pill__label').attributes('title')).toBe('A very long pill label');
  });

  it('keeps an explicit title on the pill root instead of the label fallback', () => {
    const wrapper = mount(DsPill, { slots: { default: 'Serving' }, attrs: { title: 'What Serving means' } });
    expect(wrapper.attributes('title')).toBe('What Serving means');
    expect(wrapper.find('.ds-pill__label').attributes('title')).toBeUndefined();
  });

  it('keeps an explicit title on a slotted element instead of the label fallback', () => {
    const wrapper = mount(DsPill, {
      slots: { default: '<span title="Full detail">short</span>' }
    });
    expect(wrapper.find('.ds-pill__label').attributes('title')).toBeUndefined();
    expect(wrapper.find('span[title]').attributes('title')).toBe('Full detail');
  });

  it('keeps the fallback title current when a slotted child updates its own text', async () => {
    const Counter = {
      template: '<span>{{ n }}</span>',
      data() {
        return { n: 'one' };
      }
    };
    const wrapper = mount(DsPill, { slots: { default: Counter } });
    expect(wrapper.find('.ds-pill__label').attributes('title')).toBe('one');
    wrapper.findComponent(Counter).vm.n = 'two';
    await nextTick();
    expect(wrapper.find('.ds-pill__label').text()).toBe('two');
    await nextTick();
    expect(wrapper.find('.ds-pill__label').attributes('title')).toBe('two');
  });
});
