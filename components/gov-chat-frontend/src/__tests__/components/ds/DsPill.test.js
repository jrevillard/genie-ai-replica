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
    // (max-width/overflow) applies to the label's whole line.
    const wrapper = mount(DsPill, { slots: { default: 'Active' } });
    const label = wrapper.find('.ds-pill__label');
    expect(label.exists()).toBe(true);
    expect(label.text()).toBe('Active');
    expect(wrapper.element.children).toHaveLength(1);
    expect(wrapper.element.children[0]).toBe(label.element);
  });

  it('keeps markup slots inside the label (icons, remove buttons)', () => {
    const wrapper = mount(DsPill, {
      slots: { default: '<span class="chip-text">svc</span><button class="chip-remove">x</button>' }
    });
    const label = wrapper.find('.ds-pill__label');
    expect(label.find('.chip-text').text()).toBe('svc');
    expect(label.find('.chip-remove').exists()).toBe(true);
  });

  it('falls attributes through to the pill root', () => {
    // consumers target the pill's root with title/data-testid/data-state
    const wrapper = mount(DsPill, { attrs: { title: 'Full label', 'data-testid': 'chip-1' } });
    expect(wrapper.attributes('title')).toBe('Full label');
    expect(wrapper.attributes('data-testid')).toBe('chip-1');
  });
});
