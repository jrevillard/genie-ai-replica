/**
 * ESLint rule: forbid importing the event bus through the src/eventBus.js
 * shim from the frontend layers that must sit below the app shell.
 *
 * The bus lives in src/core/eventBus.js — a leaf module with zero imports.
 * src/eventBus.js is a one-line re-export of it: the public path the Vue
 * components import, kept so no component changed where it gets the bus
 * from. Both spellings hand back the same singleton, so a wrong-direction
 * import keeps working at runtime — src/services importing '../eventBus.js'
 * behaves identically while silently re-closing the package-level cycle
 * (services → shell → services) that the leaf-module split removed. Lint
 * and the test suite stay green; only a periodic architecture re-analysis
 * would notice. That silence is the hazard, and the reason this rule
 * exists rather than trusting the analysis to catch it later.
 *
 * The layers covered — src/services, src/store, src/utils and
 * src/composables — must depend downward on src/core. src/utils is included
 * because the shell imports it, so a utils→shim edge closes src ↔ utils the
 * same way. The components and the app shell keep the shim path and are
 * deliberately not covered.
 *
 * Every module form is inspected: import declarations, re-exports, dynamic
 * import() and require() calls. The require() form matters most —
 * no-restricted-imports reads ESM import declarations only and is silent
 * on require(), which the store uses inline. Non-literal specifiers
 * (variables, template literals) escape every spelling-based rule and are
 * accepted here too.
 *
 * Only the frontend's eslint.config.js enables this rule. It self-scopes by
 * path, so wiring it into another component is inert until that component
 * grows the same directory layout — enabling it "for consistency" elsewhere
 * installs a silent no-op.
 */

'use strict';

// The layers that must not reach up to the app shell for the bus. Spec
// directories sit under src/__tests__ and never match.
const FORBIDDEN_LAYER = /[\\/]src[\\/](services|store|utils|composables)[\\/]/;
// A specifier naming the shim: leaf `eventBus`, with or without the .js
// suffix, under any prefix — except src/core/eventBus, the module itself.
const SHIM_SPECIFIER = /(^|\/)eventBus(\.js)?$/;
const CORE_SPECIFIER = /\/core\/eventBus(\.js)?$/;

module.exports = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'disallow importing the event bus through the src/eventBus.js shim from src/services, src/store, src/utils and src/composables — their bus is src/core/eventBus'
    },
    schema: [],
    messages: {
      busShimImport:
        '{{p}} names the src/eventBus.js shim, which belongs to the components. ' +
        'From this layer the bus is src/core/eventBus — importing the shim silently re-closes the services→shell dependency cycle.'
    }
  },

  create(context) {
    if (!FORBIDDEN_LAYER.test(context.filename)) return {};

    function check(node, source) {
      if (!source || typeof source !== 'string') return;
      if (!SHIM_SPECIFIER.test(source) || CORE_SPECIFIER.test(source)) return;
      context.report({ node, messageId: 'busShimImport', data: { p: source } });
    }

    return {
      ImportDeclaration(node) {
        check(node.source, node.source.value);
      },
      ExportNamedDeclaration(node) {
        if (node.source) check(node.source, node.source.value);
      },
      ExportAllDeclaration(node) {
        check(node.source, node.source.value);
      },
      ImportExpression(node) {
        check(node.source, node.source.value);
      },
      CallExpression(node) {
        if (node.callee.type !== 'Identifier' || node.callee.name !== 'require') return;
        const arg = node.arguments[0];
        if (!arg || arg.type !== 'Literal' || typeof arg.value !== 'string') return;
        check(arg, arg.value);
      }
    };
  }
};
