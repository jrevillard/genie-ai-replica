'use strict';

/**
 * REAL-I18N TEST RIG (round 26, #83614) — the ONE builder for the real
 * vue-i18n instance over the SHIPPED en catalogue, plus the `$i18n`
 * delegation mock component suites mount with. Extracted from the two
 * verbatim copies in AdminDashboard.test.js (the translate-semantics pin
 * and the servingWarn render pin): the rigs used to drift independently
 * (locale, legacy flag, delegation shape), and a drift silently stopped
 * mirroring the real path — the exact failure these pins exist to catch.
 * A FRESH instance per call keeps suites isolated.
 *
 * The app runs in Composition API mode (legacy: false, globalInjection:
 * true): components translate through the injected `$t` / `$tm` global
 * properties, and `$i18n` carries only the reactive locale fields.
 */

const { createI18n } = require('vue-i18n');

/** A real Composition API mode vue-i18n instance over the shipped en.js catalogue. */
function createRealEnI18n() {
  const en = require('../../i18n/locales/en.js').default;
  return createI18n({
    legacy: false,
    globalInjection: true,
    locale: 'en',
    fallbackLocale: 'en',
    messages: { en }
  });
}

/**
 * The `$i18n` component mock mirroring the injected Composition shape:
 * locale / fallbackLocale / availableLocales are live views over the real
 * instance, and t() delegates to it. Pass an instance only to share one build.
 */
function realI18nMock(i18n) {
  const instance = i18n || createRealEnI18n();
  return {
    get locale() {
      return instance.global.locale.value;
    },
    set locale(value) {
      instance.global.locale.value = value;
    },
    get fallbackLocale() {
      return instance.global.fallbackLocale.value;
    },
    get availableLocales() {
      return instance.global.availableLocales;
    },
    t: (...args) => instance.global.t(...args)
  };
}

/**
 * The injected `$t` and `$tm` global property mocks backed by the real
 * Composition instance.
 */
function realI18nGlobals(i18n) {
  const instance = i18n || createRealEnI18n();
  return {
    $t: (...args) => instance.global.t(...args),
    $tm: (key) => instance.global.tm(key)
  };
}

/**
 * Ready-to-spread VTU `mocks` for the real Composition path: `$i18n`
 * (locale fields only) plus the `$t` / `$tm` global properties, all backed
 * by one real instance over the shipped en catalogue.
 */
function realI18nMocks(i18n) {
  const instance = i18n || createRealEnI18n();
  return { $i18n: realI18nMock(instance), ...realI18nGlobals(instance) };
}

/**
 * The shipped en catalogue, raw.
 */
function enMessages() {
  return { en: require('../../i18n/locales/en.js').default };
}

/**
 * A `$tm` global-property mock resolving a raw message tree by dotted path
 * — the shape translateMixin reads in Composition API mode.
 */
function rawTm(messages) {
  const resolve = (msgs, path) =>
    path.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), msgs);
  return (key) => {
    const hit = resolve(messages, key);
    return hit === undefined ? {} : hit;
  };
}

module.exports = { createRealEnI18n, realI18nMock, realI18nGlobals, realI18nMocks, enMessages, rawTm };
