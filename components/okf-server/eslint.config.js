// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// ESLint 10 flat config — mirrors gov-chat-backend/eslint.config.js.
const js = require('@eslint/js');
const prettierConfig = require('eslint-config-prettier');
const globals = require('globals');
const sharedRules = require('../shared/eslint-rules-base');
const sharedPlugins = require('../shared/eslint-plugins');

module.exports = [
  js.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'script',
      globals: {
        ...globals.node,
        AbortController: 'readonly'
      }
    },
    plugins: { local: sharedPlugins },
    rules: {
      ...sharedRules,
      // The shared-lib three-path contract (components/CLAUDE.md): a
      // `shared/lib` spelling resolves under Jest and vanishes in the image.
      'local/no-runtime-unresolvable-shared-path': 'error'
    }
  },
  {
    files: ['**/__tests__/**/*.js', '**/*.test.js'],
    // Under Jest the source tree is what resolves, so `shared/lib/...`
    // is correct in a spec. The guard only applies to shipped code.
    rules: { 'local/no-runtime-unresolvable-shared-path': 'off' },
    languageOptions: {
      globals: {
        ...globals.jest
      }
    }
  },
  {
    // Checkout-side tooling runs under plain node, where only the source-tree
    // spelling exists (scripts/check-okf-repo.js, scripts/republish-with-tags.js).
    files: ['scripts/**/*.js'],
    rules: { 'local/no-runtime-unresolvable-shared-path': 'off' }
  },
  {
    ignores: ['node_modules/', 'logs/', '*.log', 'coverage/', 'dist/', '.env', '.env.*']
  },
  prettierConfig
];
