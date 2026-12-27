import { mount } from '@vue/test-utils';
import DsDialog from '@/components/ds/Dialog.vue';
import { SIZES } from '@/components/ds/Modal.vue';

const mountAndOpen = async (attrs = {}, props = {}) => {
  const wrapper = mount(DsDialog, {
    props: { visible: false, title: 'T', ...props },
    attrs,
    slots: { default: '<p>body</p>' },
    attachTo: document.body
  });
  await wrapper.setProps({ visible: true });
  await wrapper.vm.$nextTick();
  return wrapper;
};

describe('DsDialog', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    document.body.style.overflow = '';
  });

  describe('Fallthrough attrs reach the teleported backdrop', () => {
    // DsDialog is single-root (its root is DsModal), so a caller's class
    // falls through into DsModal's $attrs — and DsModal binds $attrs onto
    // the rendered .ds-modal-backdrop (a Teleport root does not forward
    // attrs on its own; see Modal.vue). Every gated dialog instance in
    // the app relies on that whole chain: if any hop drops the class, the
    // dialog silently paints flat while this file's DsModal test alone
    // still passes. This test pins the DsDialog→DsModal hop.
    it('renders a caller class onto the backdrop', async () => {
      const wrapper = await mountAndOpen({ class: 'genie-living-intelligence' });
      const backdrop = document.body.querySelector('.ds-modal-backdrop');
      expect(backdrop).not.toBeNull();
      expect(backdrop.classList).toContain('genie-living-intelligence');
      wrapper.unmount();
    });

    it('carries the caller class alongside the backdrop class, never instead of it', async () => {
      const wrapper = await mountAndOpen({ class: 'genie-living-intelligence' });
      const backdrop = document.body.querySelector('.ds-modal-backdrop');
      expect(backdrop.classList).toContain('ds-modal-backdrop');
      wrapper.unmount();
    });
  });

  describe('Size prop', () => {
    // DsDialog wraps DsModal and must accept every size DsModal declares —
    // the two read the same SIZES list. A size the wrapper's validator
    // rejects still reaches DsModal, so the dialog renders — but Vue logs a
    // prop-validator warning on every open (the Testing Lab passes
    // size="auto").
    const mountSpied = async (props) => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const wrapper = await mountAndOpen({}, props);
        return { wrapper, warnings: warn.mock.calls.flat().join(' ') };
      } finally {
        warn.mockRestore();
      }
    };

    it.each(SIZES)('accepts the size "%s" DsModal declares', async (size) => {
      expect(DsDialog.props.size.validator(size)).toBe(true);
      const { wrapper, warnings } = await mountSpied({ size });
      try {
        expect(warnings).not.toMatch(/Invalid prop/);
      } finally {
        wrapper.unmount();
      }
    });

    // `auto` is named on purpose: the loop above is derived from SIZES, so
    // it cannot catch `auto` being dropped from that list — the exact
    // regression #3220 fixed (the Testing Lab's warning would return).
    it('accepts auto and renders its size class on the modal', async () => {
      expect(SIZES).toContain('auto');
      expect(DsDialog.props.size.validator('auto')).toBe(true);
      const { wrapper, warnings } = await mountSpied({ size: 'auto' });
      try {
        expect(warnings).not.toMatch(/Invalid prop/);
        expect(document.body.querySelector('.ds-modal').classList).toContain('ds-modal--auto');
      } finally {
        wrapper.unmount();
      }
    });

    it('still rejects an undeclared size', async () => {
      expect(typeof DsDialog.props.size.validator).toBe('function');
      expect(DsDialog.props.size.validator('huge')).toBe(false);
      const { wrapper, warnings } = await mountSpied({ size: 'huge' });
      try {
        expect(warnings).toMatch(/Invalid prop/);
      } finally {
        wrapper.unmount();
      }
    });
  });
});
