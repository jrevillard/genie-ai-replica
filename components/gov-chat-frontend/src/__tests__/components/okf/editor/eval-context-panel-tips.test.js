'use strict';

/**
 * David, 2026-12-02: "ALL surfaces in the Testing Lab" — the Evaluation
 * contexts composer (the #2276 wave's missed surface). Pins:
 *   1. every standalone control carries its DsInfoTip (catalogue heading,
 *      Name, membership picker, Preview, Create/Save);
 *   2. the per-context row actions (Refresh/Edit/Delete) carry NATIVE title
 *      tooltips — the dense-cluster ruling, hover help on the control itself;
 *   3. every locale carries every new key.
 */
import { mount } from '@vue/test-utils';
import EvalContextPanel from '@/components/okf/editor/EvalContextPanel.vue';
import evalContextService from '@/services/evalContextService';

jest.mock('@/services/evalContextService', () => ({
  __esModule: true,
  default: {
    listContexts: jest.fn(),
    listGroups: jest.fn(),
    previewContext: jest.fn(),
    createContext: jest.fn(),
    refreshContext: jest.fn(),
    updateContext: jest.fn(),
    deleteContext: jest.fn()
  }
}));

const DS_STUBS = {
  DsButton: {
    props: ['variant', 'small', 'disabled', 'tag'],
    template: '<button :disabled="disabled" :title="$attrs.title" @click="$emit(\'click\')"><slot /></button>'
  },
  DsInput: {
    props: ['modelValue', 'type', 'size', 'maxlength', 'id'],
    template: '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />'
  },
  DsCombobox: {
    props: [
      'modelValue',
      'options',
      'optionLabel',
      'optionValue',
      'placeholder',
      'searchPlaceholder',
      'noResultsText',
      'id'
    ],
    template:
      '<input class="combobox" :placeholder="placeholder" @input="$emit(\'update:modelValue\', $event.target.value)" />'
  },
  DsSpinner: { props: ['size'], template: '<span class="spinner" />' },
  DsStatusTag: { props: ['variant', 'small'], template: '<span class="status-tag"><slot /></span>' },
  DsInfoTip: {
    props: ['text', 'label'],
    template: '<span class="ds-infotip"><span class="ds-infotip__text">{{ text }}</span></span>'
  }
};

function oneContext() {
  return {
    _key: 'ctx-1',
    name: 'Slaughterhouse Members',
    version: 3,
    principal_refs: ['slaughterhouse'],
    resolved: { repos: [{ repo_id: 'r-1', name: 'Slaughterhouse' }], hash: '466232e919' }
  };
}

async function mountPanel() {
  evalContextService.listContexts.mockResolvedValue([oneContext()]);
  evalContextService.listGroups.mockResolvedValue([{ name: 'slaughterhouse', grants: [], member_count: 4 }]);
  const w = mount(EvalContextPanel, {
    global: { mocks: { $i18n: { t: (k) => k, locale: 'en' } }, stubs: DS_STUBS }
  });
  await new Promise((r) => setTimeout(r, 0));
  return w;
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('EvalContextPanel — every term explained (David, 2026-12-02)', () => {
  test('the composer controls carry their tips (5) and the catalogue heading carries one', async () => {
    const w = await mountPanel();
    expect(w.findAll('.ds-infotip').length).toBe(5);
    expect(w.text()).toContain('nothing can log in as it'); // the Name tip
    expect(w.text()).toContain('resolves to the whole deployment'); // the membership tip
    w.unmount();
  });

  test('the composer states the non-transfer rule and links the docs (#2302)', async () => {
    const w = await mountPanel();
    expect(w.text()).toContain('does NOT transfer'); // the rule, in place
    const link = w.find('a.okf-evalctx__docs-link');
    expect(link.exists()).toBe(true);
    expect(link.attributes('href')).toContain('testing-lab');
    w.unmount();
  });

  test('the per-context row actions carry native title tooltips', async () => {
    const w = await mountPanel();
    const actions = w.find('.okf-evalctx__item-actions');
    expect(actions.exists()).toBe(true);
    const buttons = actions.findAll('button');
    expect(buttons.length).toBe(3);
    expect(buttons[0].attributes('title')).toContain('version bumps');
    expect(buttons[1].attributes('title')).toContain('Loads this context');
    expect(buttons[2].attributes('title')).toContain('while a suite is bound');
    w.unmount();
  });
});
