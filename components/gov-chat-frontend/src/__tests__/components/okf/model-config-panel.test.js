// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Story 8-7 — ModelConfigPanel behavior: the lifecycle David specified
// (create/copy/activate-exactly-one/deactivate/delete/rename), key masking
// in the UI (the masked hint renders, the key never does), and the live
// model dropdown falling back to free text when the listing fails.

import { mount } from '@vue/test-utils';
import ModelConfigPanel from '@/components/okf/editor/ModelConfigPanel.vue';

jest.mock('@/services/modelConfigService', () => ({
  __esModule: true,
  default: {
    list: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    copy: jest.fn(),
    activate: jest.fn(),
    deactivate: jest.fn(),
    remove: jest.fn(),
    models: jest.fn(),
    modelsPreview: jest.fn(),
    test: jest.fn()
  }
}));

const dispatch = jest.fn();

function configs() {
  return [
    {
      _key: 'mc1',
      name: 'LiteLLM gateway',
      provider: 'openai',
      base_url: 'http://gw:4000/v1',
      default_model: 'gpt-4o',
      active: true,
      has_api_key: true,
      api_key_hint: '••••1234',
      created_at: '2026-10-19T07:00:00Z',
      updated_at: '2026-10-19T07:00:00Z'
    },
    {
      _key: 'mc2',
      name: 'Anthropic direct',
      provider: 'anthropic',
      base_url: 'https://api.anthropic.com',
      default_model: null,
      active: false,
      has_api_key: true,
      api_key_hint: '••••abcd',
      created_at: '2026-10-19T07:10:00Z',
      updated_at: '2026-10-19T07:10:00Z'
    }
  ];
}

function mountPanel() {
  return mount(ModelConfigPanel, {
    global: {
      mocks: {
        $store: { dispatch: (a, p) => dispatch(a, p), state: { okf: {} } }
      },
      stubs: {
        // DsPill is NOT stubbed: it takes its text from the default slot, and a
        // stub accepting a `label` prop hid that the panel passed none.
        DsButton: { template: '<button @click="$emit(\'click\')"><slot /></button>' },
        DsInfoTip: { props: ['text', 'label'], template: '<span class="infotip" :title="text">ⓘ</span>' }
      }
    }
  });
}

// The list envelope the mock answers with — the tests below vary it.
let listEnvelope;

beforeEach(() => {
  jest.clearAllMocks();
  dispatch.mockReset();
  listEnvelope = { configs: configs() };
  dispatch.mockImplementation(async (action) => {
    if (action === 'okf/modelConfigList') return { ok: true, ...listEnvelope };
    if (action === 'okf/modelConfigModels' || action === 'okf/modelConfigModelsPreview')
      return { ok: true, models: ['claude-opus', 'claude-sonnet'] };
    return { ok: true, result: {} };
  });
});

describe('ModelConfigPanel — the deployment opt-in warning', () => {
  const mountWith = async (envelope) => {
    listEnvelope = envelope;
    const w = mountPanel();
    await new Promise((r) => setTimeout(r, 0));
    return w;
  };

  test('warns when a configuration is active while the OKF LLM legs are OFF', async () => {
    const w = await mountWith({ configs: configs(), deployment_opt_in: false });
    const warning = w.find('[data-test-id="okf-models-gate-warning"]');
    expect(warning.exists()).toBe(true);
    expect(warning.text()).toContain('VLLM_ENDPOINT');
  });

  test('no warning when the deployment opted in', async () => {
    const w = await mountWith({ configs: configs(), deployment_opt_in: true });
    expect(w.find('[data-test-id="okf-models-gate-warning"]').exists()).toBe(false);
  });

  test('no warning when NO configuration is active (nothing could be mistaken for an engine)', async () => {
    const inactive = configs().map((c) => ({ ...c, active: false }));
    const w = await mountWith({ configs: inactive, deployment_opt_in: false });
    expect(w.find('[data-test-id="okf-models-gate-warning"]').exists()).toBe(false);
  });

  test('no warning when the server did not say (an older backend omits the field)', async () => {
    const w = await mountWith({ configs: configs() });
    expect(w.find('[data-test-id="okf-models-gate-warning"]').exists()).toBe(false);
  });
});

describe('ModelConfigPanel', () => {
  test('renders the list with masked keys — the api_key hint shows, no key material', async () => {
    const w = mountPanel();
    await new Promise((r) => setTimeout(r, 0));
    expect(w.text()).toContain('LiteLLM gateway');
    expect(w.text()).toContain('Anthropic direct');
    expect(w.text()).toContain('••••1234'); // the EDIT form shows the hint
    expect(w.text()).not.toContain('sk-');
  });

  test('each row states whether its configuration is active', async () => {
    const w = mountPanel();
    await new Promise((r) => setTimeout(r, 0));
    expect(w.findAll('tbody .ds-pill').map((pill) => pill.text())).toEqual(['active', 'inactive']);
  });

  test('activate / deactivate / copy / delete dispatch through the store', async () => {
    const w = mountPanel();
    await new Promise((r) => setTimeout(r, 0));
    await w.vm.onActivate(configs()[1]);
    expect(dispatch).toHaveBeenCalledWith('okf/modelConfigActivate', { key: 'mc2' });
    await w.vm.onDeactivate(configs()[0]);
    expect(dispatch).toHaveBeenCalledWith('okf/modelConfigDeactivate', { key: 'mc1' });
    await w.vm.onCopy(configs()[0]);
    expect(dispatch).toHaveBeenCalledWith('okf/modelConfigCopy', { key: 'mc1' });
    window.confirm = () => true;
    await w.vm.onDelete(configs()[1]);
    expect(dispatch).toHaveBeenCalledWith('okf/modelConfigDelete', { key: 'mc2' });
  });

  test('services checkboxes: create defaults to benchmarks; edit loads and re-saves the doc list; anthropic disables the openai-only boxes', async () => {
    const w = mountPanel();
    await new Promise((r) => setTimeout(r, 0));
    // create form default — create-activate-judge just works
    w.vm.openCreate();
    await w.vm.$nextTick();
    expect(w.vm.form.services).toEqual(['ragas_judge']);
    expect(w.find('input[type="checkbox"][value="okf_curation"]').exists()).toBe(true);
    w.vm.form.name = 'N';
    w.vm.form.base_url = 'https://x/v1';
    await w.vm.save();
    expect(dispatch).toHaveBeenCalledWith(
      'okf/modelConfigCreate',
      expect.objectContaining({ services: ['ragas_judge'] })
    );
    // edit carries the DOC's list (not the default) and re-saves changes
    w.vm.openEdit({ ...configs()[0], services: ['okf_curation', 'okf_tagging'] });
    expect(w.vm.form.services).toEqual(['okf_curation', 'okf_tagging']);
    w.vm.form.services = ['okf_tagging'];
    await w.vm.save();
    expect(dispatch).toHaveBeenCalledWith(
      'okf/modelConfigUpdate',
      expect.objectContaining({ key: 'mc1', payload: expect.objectContaining({ services: ['okf_tagging'] }) })
    );
    // an anthropic provider form disables the openai-wire-only boxes
    w.vm.openEdit({ ...configs()[1], services: [] });
    await w.vm.$nextTick();
    const curation = w.find('input[type="checkbox"][value="okf_curation"]');
    expect(curation.attributes('disabled')).toBeDefined();
    const judge = w.find('input[type="checkbox"][value="ragas_judge"]');
    expect(judge.attributes('disabled')).toBeUndefined();
  });

  test('pipeline groups: Test Lab boxes are live (incl. benchmark answers); Data Prep and Inference boxes are disabled mocks', async () => {
    const w = mountPanel();
    await new Promise((r) => setTimeout(r, 0));
    w.vm.openCreate();
    await w.vm.$nextTick();
    // the live benchmark-answers box exists and is enabled for an openai form
    const answers = w.find('input[type="checkbox"][value="ragas_answers"]');
    expect(answers.exists()).toBe(true);
    expect(answers.attributes('disabled')).toBeUndefined();
    // the five mock boxes render DISABLED with no value binding (never stored)
    const boxes = w.findAll('input[type="checkbox"]');
    const disabled = boxes.filter((b) => b.attributes('disabled') !== undefined);
    expect(disabled.length).toBe(5); // 3 data-prep + 2 inference
    expect(disabled.map((b) => b.attributes('value'))).toEqual([undefined, undefined, undefined, undefined, undefined]);
    // group titles render (asserted with the form OPEN — save closes it)
    expect(w.text()).toContain('Test Lab Pipelines');
    expect(w.text()).toContain('Data Prep Pipeline');
    expect(w.text()).toContain('Inference Pipeline');
    // the verified-endpoint info tips ride the provider + base-URL fields
    const titles = w.findAll('.infotip').map((t) => t.attributes('title') || '');
    expect(titles.length).toBeGreaterThanOrEqual(2);
    expect(titles.some((s) => s.includes('https://api.openai.com/v1'))).toBe(true);
    expect(titles.some((s) => s.includes('+ /v1/models'))).toBe(true);
    // saving carries only live keys — a mock can never leak into the payload
    w.vm.form.services = ['ragas_answers'];
    w.vm.form.name = 'N2';
    w.vm.form.base_url = 'https://y/v1';
    await w.vm.save();
    const call = dispatch.mock.calls.find((c) => c[0] === 'okf/modelConfigCreate');
    expect(call[1].services).toEqual(['ragas_answers']);
  });

  test('create posts the form; edit keeps an absent key (payload carries no api_key)', async () => {
    const w = mountPanel();
    await new Promise((r) => setTimeout(r, 0));
    w.vm.openCreate();
    w.vm.form = { name: 'New gw', provider: 'openai', base_url: 'https://x/v1', api_key: 'k1', default_model: 'm' };
    await w.vm.save();
    expect(dispatch).toHaveBeenCalledWith(
      'okf/modelConfigCreate',
      expect.objectContaining({ name: 'New gw', api_key: 'k1', default_model: 'm' })
    );
    // edit without typing a key → payload omits api_key entirely (keep-old)
    w.vm.openEdit(configs()[0]);
    w.vm.form = {
      name: 'Renamed',
      provider: 'openai',
      base_url: 'http://gw:4000/v1',
      api_key: '',
      default_model: 'gpt-4o'
    };
    await w.vm.save();
    expect(dispatch).toHaveBeenCalledWith(
      'okf/modelConfigUpdate',
      expect.objectContaining({ key: 'mc1', payload: expect.not.objectContaining({ api_key: expect.anything() }) })
    );
  });

  test('the model dropdown populates from the live listing on edit', async () => {
    const w = mountPanel();
    await new Promise((r) => setTimeout(r, 0));
    await w.vm.openEdit(configs()[1]);
    await new Promise((r) => setTimeout(r, 0));
    expect(dispatch).toHaveBeenCalledWith('okf/modelConfigModels', { key: 'mc2' });
    expect(w.vm.modelChoices).toEqual(['claude-opus', 'claude-sonnet']);
  });

  test('a listing failure falls back honestly to free text with the error shown', async () => {
    dispatch.mockImplementation(async (action) => {
      if (action === 'okf/modelConfigList') return { ok: true, configs: configs() };
      if (action === 'okf/modelConfigModels') return { ok: false, message: '401 unauthorized' };
      return { ok: true, result: {} };
    });
    const w = mountPanel();
    await new Promise((r) => setTimeout(r, 0));
    await w.vm.openEdit(configs()[1]);
    await new Promise((r) => setTimeout(r, 0));
    expect(w.vm.modelChoices).toEqual([]);
    expect(w.vm.modelsError).toContain('401');
  });

  test('CREATE form lists models with the TYPED credentials (preview) once URL + key are set', async () => {
    const w = mountPanel();
    await new Promise((r) => setTimeout(r, 0));
    w.vm.openCreate();
    expect(w.vm.canFetchModels).toBe(false); // nothing typed yet
    w.vm.form = { name: 'N', provider: 'openai', base_url: 'https://gw/v1', api_key: 'sk-new', default_model: '' };
    expect(w.vm.canFetchModels).toBe(true);
    await w.vm.fetchModels();
    expect(dispatch).toHaveBeenCalledWith('okf/modelConfigModelsPreview', {
      provider: 'openai',
      base_url: 'https://gw/v1',
      api_key: 'sk-new'
    });
    expect(w.vm.modelChoices).toEqual(['claude-opus', 'claude-sonnet']);
  });

  test('an EDIT with a freshly typed key previews with the typed key, not the stored one', async () => {
    const w = mountPanel();
    await new Promise((r) => setTimeout(r, 0));
    w.vm.openEdit(configs()[0]);
    await new Promise((r) => setTimeout(r, 0));
    dispatch.mockClear();
    w.vm.form.api_key = 'sk-retyped';
    await w.vm.fetchModels();
    expect(dispatch).toHaveBeenCalledWith('okf/modelConfigModelsPreview', {
      provider: 'openai',
      base_url: 'http://gw:4000/v1',
      api_key: 'sk-retyped'
    });
  });

  test('test from the form sends typed creds + model; the result line renders the diagnosis', async () => {
    dispatch.mockImplementation(async (action) => {
      if (action === 'okf/modelConfigList') return { ok: true, configs: configs() };
      if (action === 'okf/modelConfigTest')
        return {
          ok: true,
          result: {
            ok: true,
            endpoint_ok: true,
            generation_ok: true,
            model_listed: true,
            latency_ms: 312,
            models_n: 2,
            model: 'gpt-4o'
          }
        };
      return { ok: true, result: {} };
    });
    const w = mountPanel();
    await new Promise((r) => setTimeout(r, 0));
    w.vm.openCreate();
    w.vm.form = { name: 'N', provider: 'openai', base_url: 'https://gw/v1', api_key: 'sk-t', default_model: 'gpt-4o' };
    await w.vm.testFromForm();
    expect(dispatch).toHaveBeenCalledWith('okf/modelConfigTest', {
      provider: 'openai',
      base_url: 'https://gw/v1',
      model: 'gpt-4o',
      api_key: 'sk-t'
    });
    expect(w.vm.testOk).toBe(true);
    expect(w.vm.testMsg).toContain('312');
    expect(w.text()).toContain('312'); // rendered in the form
  });

  test('test with NO typed key falls back to the saved config key; a row test uses only the key', async () => {
    dispatch.mockImplementation(async (action, payload) => {
      if (action === 'okf/modelConfigList') return { ok: true, configs: configs() };
      if (action === 'okf/modelConfigTest')
        return {
          ok: true,
          result:
            payload && payload.key === 'mc1'
              ? {
                  ok: false,
                  endpoint_ok: false,
                  error: 'could not reach https://gw:4000/v1/models: ECONNREFUSED',
                  latency_ms: 41
                }
              : { ok: true, endpoint_ok: true, generation_ok: null, models_n: 5, model: null }
        };
      return { ok: true, result: {} };
    });
    const w = mountPanel();
    await new Promise((r) => setTimeout(r, 0));
    w.vm.openEdit(configs()[0]);
    await new Promise((r) => setTimeout(r, 0));
    dispatch.mockClear();
    await w.vm.testFromForm();
    expect(dispatch).toHaveBeenCalledWith('okf/modelConfigTest', {
      provider: 'openai',
      base_url: 'http://gw:4000/v1',
      model: 'gpt-4o',
      key: 'mc1'
    });
    expect(w.vm.testOk).toBe(false);
    expect(w.vm.testMsg).toContain('ECONNREFUSED');
    await w.vm.onTestRow(configs()[1]);
    expect(dispatch).toHaveBeenCalledWith('okf/modelConfigTest', { key: 'mc2' });
    expect(w.vm.testOk).toBe(true);
  });
});
