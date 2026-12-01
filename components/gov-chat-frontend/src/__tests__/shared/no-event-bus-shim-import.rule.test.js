/**
 * @jest-environment node
 */

// src/__tests__/shared/no-event-bus-shim-import.rule.test.js
//
// Pins the behaviour of local/no-event-bus-shim-import so it cannot quietly
// regress into a no-op: the failure mode it guards is silent by construction
// (the cycle re-closes while lint and the test suite stay green), so the
// suite is the only thing that turns red when the rule stops matching.
// Same shape as the backend's shared-path-eslint-rule.test.js, which pins
// the sibling rule for the same reason.
const { RuleTester } = require('eslint');
const rule = require('../../../../shared/eslint-rules/no-event-bus-shim-import');

const ruleTester = new RuleTester({
  languageOptions: { ecmaVersion: 'latest', sourceType: 'module' }
});

const inLayer = (dir, file) => `/repo/components/gov-chat-frontend/src/${dir}/${file}`;

ruleTester.run('no-event-bus-shim-import', rule, {
  valid: [
    // The layer's bus is src/core/eventBus, in every spelling.
    {
      code: "import { eventBus } from '../core/eventBus';",
      filename: inLayer('services', 'a.js')
    },
    {
      code: "import { eventBus } from '../core/eventBus.js';",
      filename: inLayer('services', 'a.js')
    },
    {
      code: "import { eventBus } from '@/core/eventBus';",
      filename: inLayer('services', 'a.js')
    },
    // The components keep the shim path — the rule never covers them.
    {
      code: "import { eventBus } from '../eventBus.js';",
      filename: inLayer('components', 'Widget.vue.js')
    },
    // A file at the src root is the shell, not a layer.
    {
      code: "import { eventBus } from './eventBus';",
      filename: inLayer('.', 'main.js').replace('/src/./', '/src/')
    },
    // Specs are exempt: they reach the shim by relative path on purpose.
    {
      code: "import { eventBus } from '../../eventBus';",
      filename: inLayer('__tests__/core', 'eventBus.test.js')
    },
    // Names that merely contain the words are not the shim.
    {
      code: "import { poll } from './eventBusService';",
      filename: inLayer('services', 'a.js')
    },
    {
      code: "import { useBus } from './useEventBus';",
      filename: inLayer('composables', 'a.js')
    },
    {
      code: "import { table } from '../eventBus/helpers';",
      filename: inLayer('store', 'a.js')
    },
    // Non-literal and non-require calls are out of scope (documented).
    {
      code: 'const mod = require(path);',
      filename: inLayer('store', 'a.js')
    },
    {
      code: "obj.require('../eventBus');",
      filename: inLayer('store', 'a.js')
    }
  ],
  invalid: [
    // Every layer flags every module form of the shim spelling.
    {
      code: "import { eventBus } from '../eventBus';",
      filename: inLayer('services', 'a.js'),
      errors: [{ messageId: 'busShimImport' }]
    },
    {
      code: "import { eventBus } from '../eventBus.js';",
      filename: inLayer('services', 'a.js'),
      errors: [{ messageId: 'busShimImport' }]
    },
    {
      code: "import { eventBus } from '@/eventBus';",
      filename: inLayer('services', 'a.js'),
      errors: [{ messageId: 'busShimImport' }]
    },
    {
      code: "const bus = require('@/eventBus');",
      filename: inLayer('store', 'a.js'),
      errors: [{ messageId: 'busShimImport' }]
    },
    {
      code: "export { eventBus } from '../eventBus.js';",
      filename: inLayer('composables', 'a.js'),
      errors: [{ messageId: 'busShimImport' }]
    },
    {
      code: "export * from '../eventBus';",
      filename: inLayer('composables', 'a.js'),
      errors: [{ messageId: 'busShimImport' }]
    },
    {
      code: "export const load = () => import('../eventBus.js');",
      filename: inLayer('utils', 'a.js'),
      errors: [{ messageId: 'busShimImport' }]
    },
    {
      code: "import { eventBus } from '../../eventBus';",
      filename: inLayer('utils', 'nested/a.js'),
      errors: [{ messageId: 'busShimImport' }]
    },
    // Under core but not THE core module: rejected too — nothing by that
    // name exists, and the safe direction is to name src/core/eventBus.
    {
      code: "import { eventBus } from '../core/sub/eventBus.js';",
      filename: inLayer('services', 'a.js'),
      errors: [{ messageId: 'busShimImport' }]
    },
    // Windows separators in the reported filename.
    {
      code: "import { eventBus } from '../eventBus';",
      filename: 'C:\\repo\\components\\gov-chat-frontend\\src\\services\\a.js',
      errors: [{ messageId: 'busShimImport' }]
    }
  ]
});
