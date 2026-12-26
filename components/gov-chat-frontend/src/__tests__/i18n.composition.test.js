'use strict';

// The app's vue-i18n instance must stay in Composition API mode with global
// injection: vue-i18n 11 deprecates the Legacy API mode and v12 removes it.
// This mounts the actual factory `src/i18n/index.js` uses, so dropping
// `globalInjection` or switching back to `legacy: true` fails here instead of
// only at runtime.
import { mount } from '@vue/test-utils';
import { createAppI18n } from '../i18n/instance';

const en = require('../i18n/locales/en.js').default;
const fr = require('../i18n/locales/fr.js').default;

describe('app i18n instance (Composition API mode)', () => {
  it('is in composition mode and injects $t / $tm', () => {
    const i18n = createAppI18n({ en, fr });
    expect(i18n.mode).toBe('composition');

    const Probe = { template: '<div>{{ $t("nav.settings") }}|{{ $tm("countries.FR") }}</div>' };
    const wrapper = mount(Probe, { global: { plugins: [i18n] } });

    expect(wrapper.text()).toBe(`${en.nav.settings}|${en.countries.FR}`);
  });

  it('exposes a reactive $i18n.locale getter/setter and re-renders on change', async () => {
    const i18n = createAppI18n({ en, fr });
    const seen = [];
    const Probe = {
      template: '<div>{{ $t("nav.settings") }}</div>',
      created() {
        this.$watch('$i18n.locale', (locale) => seen.push(locale));
      }
    };
    const wrapper = mount(Probe, { global: { plugins: [i18n] } });

    expect(wrapper.vm.$i18n.locale).toBe('en');
    expect(wrapper.vm.$i18n.availableLocales).toEqual(['en', 'fr']);
    // The injected $i18n carries only the locale fields — not the methods or
    // the message tree (Legacy API surfaces removed in Composition mode).
    expect(wrapper.vm.$i18n.t).toBeUndefined();
    expect(wrapper.vm.$i18n.messages).toBeUndefined();

    wrapper.vm.$i18n.locale = 'fr';
    await wrapper.vm.$nextTick();

    expect(wrapper.text()).toBe(fr.nav.settings);
    expect(seen).toEqual(['fr']);
    expect(i18n.global.locale.value).toBe('fr');
  });
});
