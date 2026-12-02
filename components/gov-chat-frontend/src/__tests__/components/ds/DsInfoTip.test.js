import { mount } from '@vue/test-utils';
import DsInfoTip from '@/components/ds/InfoTip.vue';

/**
 * #2256 — DsInfoTip bubbles are clipped by ancestor overflow panes (the OKF
 * surfaces are full of bounded scroll containers, dialogs and wizard rails),
 * and a low z-index loses to every pane around them. The contract now:
 *
 *   1. the bubble TELEPORTS to document.body — no ancestor can clip it;
 *   2. it positions itself FIXED from the icon's rect, CLAMPED to the
 *      viewport (a tip near the right/left edge stays fully visible);
 *   3. it flips BELOW the icon when there is no room above, and says so
 *      (data-placement);
 *   4. it REPOSITIONS on scroll/resize while open;
 *   5. the hover survives the teleport gap — moving the pointer from the
 *      icon to the (now non-descendant) bubble does not close it;
 *      leaving the bubble closes it after the delay;
 *   6. the pre-existing behavior is kept: focus opens, click pins, a
 *      mousedown outside unpins, a mousedown ON the bubble does not
 *      (the teleported bubble must not look like "outside").
 *
 * jsdom has no layout: every test feeds rects through a class-keyed
 * getBoundingClientRect override; the fixed viewport is jsdom's
 * window.innerWidth.
 */

const TIP_TEXT = 'Frontmatter is the file header.';

const origRect = Element.prototype.getBoundingClientRect;
const RECTS = { icon: null, bubble: null };

const rect = (left, top, width = 16, height = 16) => ({
  left,
  top,
  width,
  height,
  right: left + width,
  bottom: top + height,
  x: left,
  y: top
});

const BUBBLE_RECT = rect(0, 0, 300, 80);

const flush = async (wrapper) => {
  await wrapper.vm.$nextTick();
  await wrapper.vm.$nextTick();
};

const mountTip = (extraProps = {}) =>
  mount(DsInfoTip, {
    props: { text: TIP_TEXT, ...extraProps },
    attachTo: document.body
  });

const openByHover = async (wrapper) => {
  // the hover listener lives on the root span; mouseenter does not bubble,
  // so the pointer ENTERING the component fires it on the span itself
  await wrapper.find('.ds-infotip').trigger('mouseenter');
  await flush(wrapper);
};

const bubble = () => document.querySelector('body > .ds-infotip__bubble');

describe('DsInfoTip — the bubble cannot be clipped (#2256)', () => {
  beforeEach(() => {
    RECTS.icon = null;
    RECTS.bubble = BUBBLE_RECT;
    Element.prototype.getBoundingClientRect = function () {
      if (this.classList.contains('ds-infotip__icon') && RECTS.icon) return RECTS.icon;
      if (this.classList.contains('ds-infotip__bubble') && RECTS.bubble) return RECTS.bubble;
      return origRect.call(this);
    };
  });

  afterEach(() => {
    Element.prototype.getBoundingClientRect = origRect;
    document.body.innerHTML = '';
  });

  it('teleports the bubble to document.body — no ancestor overflow can clip it', async () => {
    const wrapper = mountTip();
    await openByHover(wrapper);
    const b = bubble();
    expect(b).not.toBeNull();
    // the bubble is a SIBLING of the component tree, not a descendant
    expect(wrapper.element.contains(b)).toBe(false);
    wrapper.unmount();
    expect(bubble()).toBeNull();
  });

  it('renders the tip text and role on the teleported bubble', async () => {
    const wrapper = mountTip();
    await openByHover(wrapper);
    const b = bubble();
    expect(b.getAttribute('role')).toBe('tooltip');
    expect(b.textContent).toContain(TIP_TEXT);
    wrapper.unmount();
  });

  it('positions fixed from the icon rect and CLAMPS inside the viewport', async () => {
    RECTS.icon = rect(1880, 300); // far right of jsdom's 1024px viewport
    const wrapper = mountTip();
    await openByHover(wrapper);
    const b = bubble();
    expect(b.style.position).toBe('fixed');
    // 1880 + 8 - 150 = 1738 overflows → clamped to 1024 - 300 - 8 = 716
    expect(b.style.left).toBe('716px');
    expect(b.style.top).toBe('214px'); // 300 - 6 - 80, above the icon
    wrapper.unmount();
  });

  it('flips BELOW the icon when there is no room above', async () => {
    RECTS.icon = rect(100, 20);
    const wrapper = mountTip();
    await openByHover(wrapper);
    const b = bubble();
    expect(b.getAttribute('data-placement')).toBe('below');
    expect(b.style.top).toBe('42px'); // icon bottom 36 + gap 6
    expect(b.style.left).toBe('8px'); // 100 + 8 - 150 clamped to the margin
    wrapper.unmount();
  });

  it('sits ABOVE the icon when there is room', async () => {
    RECTS.icon = rect(400, 300);
    const wrapper = mountTip();
    await openByHover(wrapper);
    const b = bubble();
    expect(b.getAttribute('data-placement')).toBe('above');
    expect(b.style.top).toBe('214px');
    expect(b.style.left).toBe('258px');
    wrapper.unmount();
  });

  it('repositions when the viewport changes while open', async () => {
    RECTS.icon = rect(1880, 300);
    const wrapper = mountTip();
    await openByHover(wrapper);
    expect(bubble().style.left).toBe('716px');
    RECTS.icon = rect(60, 300);
    window.dispatchEvent(new Event('resize'));
    await new Promise((r) => (window.requestAnimationFrame || setTimeout)(r));
    await flush(wrapper);
    // 60 + 8 - 150 < margin → clamped to 8
    expect(bubble().style.left).toBe('8px');
    wrapper.unmount();
  });

  describe('the hover survives the teleport gap', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    const native = (el, type) => el.dispatchEvent(new MouseEvent(type, { bubbles: false, cancelable: true }));

    it('keeps the bubble open from icon-leave through bubble-enter', async () => {
      const wrapper = mountTip();
      await openByHover(wrapper);
      expect(bubble()).not.toBeNull();
      await wrapper.find('.ds-infotip').trigger('mouseleave');
      // crossing the 6px gap: the bubble must STILL be there
      expect(bubble()).not.toBeNull();
      native(bubble(), 'mouseenter');
      jest.advanceTimersByTime(400);
      await flush(wrapper);
      // and the delay expired while over the bubble — still open
      expect(bubble()).not.toBeNull();
      native(bubble(), 'mouseleave');
      jest.advanceTimersByTime(400);
      await flush(wrapper);
      expect(bubble()).toBeNull();
      wrapper.unmount();
    });
  });

  describe('the pre-existing contract is kept', () => {
    it('keyboard focus opens, blur closes', async () => {
      const wrapper = mountTip();
      await wrapper.find('.ds-infotip__icon').trigger('focus');
      await flush(wrapper);
      expect(bubble()).not.toBeNull();
      await wrapper.find('.ds-infotip__icon').trigger('blur');
      await flush(wrapper);
      expect(bubble()).toBeNull();
      wrapper.unmount();
    });

    it('click pins; a mousedown outside unpins', async () => {
      const wrapper = mountTip();
      await wrapper.find('.ds-infotip__icon').trigger('click');
      await flush(wrapper);
      expect(bubble()).not.toBeNull();
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      await flush(wrapper);
      expect(bubble()).toBeNull();
      wrapper.unmount();
    });

    it('a mousedown ON the teleported bubble does not unpin', async () => {
      const wrapper = mountTip();
      await wrapper.find('.ds-infotip__icon').trigger('click');
      await flush(wrapper);
      bubble().dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      await flush(wrapper);
      expect(bubble()).not.toBeNull();
      wrapper.unmount();
    });
  });
});
