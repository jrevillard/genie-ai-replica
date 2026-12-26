import { createI18n } from 'vue-i18n';

/**
 * Build the app's vue-i18n instance in Composition API mode.
 *
 * vue-i18n 11 deprecates the Legacy API mode (`legacy: true`) and v12 removes
 * it. `globalInjection: true` exposes $t, $tm, $te, ... on every component
 * and injects a `$i18n` object carrying only the reactive locale fields
 * (locale / fallbackLocale / availableLocales) — there is no `$i18n.t` and no
 * `$i18n.messages`.
 */
export function createAppI18n(messages) {
  return createI18n({
    legacy: false,
    globalInjection: true,
    locale: 'en', // Default locale
    fallbackLocale: 'en',
    messages
  });
}
