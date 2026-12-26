'use strict';

// Composition API mode guard: the rating labels used to be read straight off
// the Legacy API's `$i18n.messages[locale]`, which Composition mode does not
// expose — every label silently degraded to "Rating N". This suite mounts the
// dialog with a real Composition instance over the shipped en catalogue.
import { mount } from '@vue/test-utils';
import ChatResponseFeedbackDialog from '@/components/ChatResponseFeedbackDialog.vue';
import { createRealEnI18n, realI18nMocks } from '../helpers/realI18n';

function mountDialog() {
  const instance = createRealEnI18n();
  return mount(ChatResponseFeedbackDialog, {
    props: { visible: true, message: { content: 'Hello' } },
    global: {
      mocks: realI18nMocks(instance),
      stubs: { DsButton: { template: '<button><slot /></button>' } }
    }
  });
}

describe('ChatResponseFeedbackDialog rating labels', () => {
  it('renders the shipped labels through the Composition API $t', () => {
    const wrapper = mountDialog();
    const labels = wrapper.findAll('.rating-label').map((node) => node.text());
    expect(labels).toEqual(['Useless', 'Slightly Helpful', 'Moderately Helpful', 'Very Helpful', 'Life Changing']);
  });

  it('falls back to "Rating N" when the key does not resolve', () => {
    const wrapper = mountDialog();
    wrapper.vm.$t = (key) => key;
    expect(wrapper.vm.getRatingLabel(3)).toBe('Rating 3');
  });
});
