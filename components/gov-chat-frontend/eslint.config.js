const js = require('@eslint/js');
const pluginVue = require('eslint-plugin-vue');
const prettierConfig = require('eslint-config-prettier');
const globals = require('globals');
const sharedRules = require('../shared/eslint-rules-base');
const sharedPlugins = require('../shared/eslint-plugins');

module.exports = [
  js.configs.recommended,
  ...pluginVue.configs['flat/recommended'],
  {
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: {
        ...globals.browser,
        ...globals.node,
      },
    },
    plugins: { local: sharedPlugins },
    rules: {
      ...sharedRules,
      'local/no-runtime-unresolvable-shared-path': 'error',
      // The rule self-scopes to src/services, src/store, src/utils and
      // src/composables: the layers that must depend downward on src/core
      // for the bus. The components keep the src/eventBus.js shim path.
      'local/no-event-bus-shim-import': 'error',
    },
  },
  {
    files: ['**/__tests__/**/*.js', '**/*.test.js'],
    // Under Jest the source tree is what resolves, so `shared/lib/...`
    // is correct in a spec. The guard only applies to shipped code.
    rules: {
      'local/no-runtime-unresolvable-shared-path': 'off',
      // The bus is reachable under two module paths: src/eventBus.js (the
      // shim the components import) and src/core/eventBus.js (the module the
      // services import). Only the second one is what a service emits on, so
      // a mock taken on the shim silently misses the service that emits —
      // the spec then asserts against a bus nobody writes to.
      //
      // '@/eventBus' is the one spelling that names the core module: the
      // jest moduleNameMapper rewrites it there, so the mock lands on the
      // module the service holds. The other spellings resolve to the shim
      // and are rejected; a core spelling — with or without the '.js'
      // suffix — names the same module and is allowed.
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "CallExpression[callee.object.name='jest'][callee.property.name=/^(mock|doMock)$/][arguments.0.type='Literal'][arguments.0.value=/(^|\\/)eventBus(\\.js)?$/]:not([arguments.0.value=/core\\/eventBus(\\.js)?$/]):not([arguments.0.value='@/eventBus'])",
          message:
            "Mock the bus through '@/eventBus' — it names the module the services import, so the mock reaches the service that emits.",
        },
      ],
    },
    languageOptions: {
      globals: {
        ...globals.jest,
      },
    },
  },
  {
    ignores: ['node_modules/', 'dist/', '*.config.js', 'vue.config.js'],
  },
  prettierConfig,
];
