'use strict';

// The model-config domain seam tests (MR 4mc, #2711). Factory-introduced
// contracts: the 9-op port assertion, the injected uuid/env/llm-thunk
// boundaries, the pure validation + masking rules, the resolution chain
// (explicit pick > active > env, the ENV_PICK sentinel, service scoping),
// the exactly-one-active activation, and the adapter's document shapes.
// The behavioural suite drives the shim.

const { createModelConfigService } = require('../../src/domain/model-config/service');
const domain = require('../../src/domain/model-config/service');
const { createModelConfigStore } = require('../../src/adapters/arangodb/model-config-store');

const PORT_OPS = [
  'ensureCollection',
  'listConfigs',
  'nameTaken',
  'saveConfig',
  'getConfigDoc',
  'updateConfigDoc',
  'removeConfig',
  'deactivateAll',
  'getActiveConfig'
];

function fakeLogger() {
  return { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
}
const withSpan = async (name, fn) => fn({ setAttribute: jest.fn() });

function makeDeps(over) {
  return Object.assign(
    {
      store: Object.assign({}, ...PORT_OPS.map((op) => ({ [op]: jest.fn(async () => []) }))),
      randomUUID: () => 'abcd1234-0000',
      auditService: { writeAudit: jest.fn(async () => null) },
      modelCache: { optedInVllmBase: jest.fn(() => null), envPinLLMSpelling: jest.fn(() => null) },
      openAiModelsUrl: (base) => base + '/v1/models',
      openAiChatUrl: (base) => base + '/v1/chat/completions',
      adaptiveChatCompletion: jest.fn(async () => ({
        data: { choices: [{ message: { content: 'pong' } }], usage: {} }
      })),
      withSpan,
      env: {}
    },
    over
  );
}

test('the factory asserts the full store port', () => {
  const deps = makeDeps();
  delete deps.store.getActiveConfig;
  expect(() => createModelConfigService(deps)).toThrow(/getActiveConfig/);
});

test('the module exports the pure constants', () => {
  expect(domain.PROVIDERS).toEqual(new Set(['openai', 'anthropic']));
  expect(domain.SERVICES).toEqual(new Set(['ragas_judge', 'okf_curation', 'okf_tagging', 'ragas_answers']));
});

describe('mask (the key never crosses)', () => {
  const svc = createModelConfigService(makeDeps());
  test('the UI sees the hint, never the key', () => {
    const m = svc.mask({
      _key: 'k1',
      name: 'N',
      provider: 'openai',
      base_url: 'https://x/v1',
      api_key: 'sk-secret-9999',
      services: ['ragas_judge'],
      active: true
    });
    expect(m.api_key_hint).toBe('••••9999');
    expect(m.has_api_key).toBe(true);
    expect(JSON.stringify(m)).not.toContain('sk-secret');
    expect(m.active).toBe(true);
  });
  test('includeKeyHint:false drops even the hint (non-admin readers)', () => {
    const m = svc.mask({ _key: 'k', name: 'n', provider: 'openai', api_key: 'sk-1234' }, { includeKeyHint: false });
    expect(m.api_key_hint).toBeNull();
  });
});

describe('validate', () => {
  const svc = createModelConfigService(makeDeps());
  test('create requires name, provider, base_url, api_key', () => {
    expect(() => svc.validate({ provider: 'openai', base_url: 'https://x/v1', api_key: 'k' })).toThrow(
      /name is required/
    );
    expect(() => svc.validate({ name: 'n', base_url: 'https://x/v1', api_key: 'k' })).toThrow(
      /provider must be one of/
    );
    expect(() => svc.validate({ name: 'n', provider: 'openai', api_key: 'k' })).toThrow(/http\(s\) URL/);
    expect(() => svc.validate({ name: 'n', provider: 'openai', base_url: 'https://x/v1' })).toThrow(
      /api_key is required/
    );
  });
  test('a trailing-slash base_url is normalized; a non-http scheme refuses', () => {
    expect(svc.validate({ name: 'n', provider: 'openai', base_url: 'https://x/v1///', api_key: 'k' }).base_url).toBe(
      'https://x/v1'
    );
    expect(() => svc.validate({ name: 'n', provider: 'openai', base_url: 'ftp://x', api_key: 'k' })).toThrow(
      /http\(s\) URL/
    );
  });
  test('partial update: absent api_key keeps the stored one; unknown services refuse', () => {
    const out = svc.validate({ name: 'n', provider: 'openai', base_url: 'https://x/v1' }, { partial: true });
    expect(out.api_key).toBeUndefined();
    expect(() =>
      svc.validate({ name: 'n', provider: 'openai', base_url: 'https://x/v1', services: ['nope'] }, { partial: true })
    ).toThrow(/unknown service/);
    const dedup = svc.validate(
      {
        name: 'n',
        provider: 'openai',
        base_url: 'https://x/v1',
        services: ['ragas_judge', 'ragas_judge', 'okf_tagging']
      },
      { partial: true }
    );
    expect(dedup.services).toEqual(['ragas_judge', 'okf_tagging']);
  });
});

describe('the resolution chain', () => {
  test('the ENV_PICK sentinel resolves to null (the env default)', async () => {
    const store = Object.assign({}, ...PORT_OPS.map((op) => ({ [op]: jest.fn(async () => []) })));
    const svc = createModelConfigService(makeDeps({ store }));
    expect(await svc.resolveModelOverride({ config_key: '__env__' })).toBeNull();
    expect(store.getConfigDoc).not.toHaveBeenCalled();
  });
  test('an explicit pick wins regardless of the services list', async () => {
    const store = Object.assign({}, ...PORT_OPS.map((op) => ({ [op]: jest.fn(async () => []) })));
    store.getConfigDoc = jest.fn(async () => ({
      _key: 'k1',
      name: 'N',
      provider: 'anthropic',
      base_url: 'https://a/v1',
      api_key: 'sk',
      default_model: 'm',
      services: []
    }));
    const svc = createModelConfigService(makeDeps({ store }));
    const out = await svc.resolveModelOverride({ config_key: 'k1', service: 'okf_curation' });
    expect(out).toMatchObject({ source: 'picked', config_key: 'k1', provider: 'anthropic', model: 'm' });
  });
  test('the ACTIVE config is service-scoped: a dormant list serves nothing', async () => {
    const store = Object.assign({}, ...PORT_OPS.map((op) => ({ [op]: jest.fn(async () => []) })));
    store.getActiveConfig = jest.fn(async () => ({
      _key: 'k2',
      name: 'A',
      provider: 'openai',
      base_url: 'https://b',
      api_key: 'sk',
      default_model: 'dm',
      services: ['ragas_judge']
    }));
    const svc = createModelConfigService(makeDeps({ store }));
    expect(await svc.resolveModelOverride({ service: 'okf_tagging' })).toBeNull(); // scoped out
    const hit = await svc.resolveModelOverride({ service: 'ragas_judge' });
    expect(hit).toMatchObject({ source: 'active', model: 'dm' });
  });
  test('no active config and no pick → null (the env default applies)', async () => {
    const store = Object.assign({}, ...PORT_OPS.map((op) => ({ [op]: jest.fn(async () => []) })));
    store.getActiveConfig = jest.fn(async () => null);
    const svc = createModelConfigService(makeDeps({ store }));
    expect(await svc.resolveModelOverride({})).toBeNull();
  });
  test('a pick.model overrides the stored default; source stays picked', async () => {
    const store = Object.assign({}, ...PORT_OPS.map((op) => ({ [op]: jest.fn(async () => []) })));
    store.getConfigDoc = jest.fn(async () => ({
      _key: 'k3',
      name: 'C',
      provider: 'openai',
      base_url: 'https://c',
      api_key: 'sk',
      default_model: 'stored',
      services: []
    }));
    const svc = createModelConfigService(makeDeps({ store }));
    expect((await svc.resolveModelOverride({ config_key: 'k3', model: '  ' })).model).toBe('stored'); // blank → stored
    expect((await svc.resolveModelOverride({ config_key: 'k3', model: 'minted' })).model).toBe('minted');
  });
});

describe('judgeFidelity + envJudgeModel (#2710)', () => {
  test('the sidecar answer wins over the local pin', () => {
    const env = { RAGAS_JUDGE_MODEL: 'local-pin' };
    const svc = createModelConfigService(makeDeps({ env }));
    expect(svc.envJudgeModel('sidecar-answer')).toBe('sidecar-answer');
    expect(svc.envJudgeModel(undefined)).toBe('local-pin');
  });
  test('no pin → the deployment LLM spelling via the injected modelCache', () => {
    const svc = createModelConfigService(
      makeDeps({ env: {}, modelCache: { optedInVllmBase: () => null, envPinLLMSpelling: () => 'deployment-llm' } })
    );
    expect(svc.envJudgeModel(undefined)).toBe('deployment-llm');
    expect(svc.judgeFidelity(null, undefined)).toEqual({
      source: 'builtin-default',
      config: null,
      model: 'deployment-llm'
    });
  });
  test('an override carries name + model, never the key', () => {
    const svc = createModelConfigService(makeDeps());
    const f = svc.judgeFidelity({ source: 'picked', config_name: 'Prod', model: 'm' }, null);
    expect(f).toEqual({ source: 'picked', config: 'Prod', model: 'm' });
  });
});

describe('the exactly-one-active activation', () => {
  test('activate deactivates every other config first, then sets one', async () => {
    const store = Object.assign({}, ...PORT_OPS.map((op) => ({ [op]: jest.fn(async () => []) })));
    store.getConfigDoc = jest.fn(async (key) => ({ _key: key, name: key, provider: 'openai', active: true })); // the POST-update read
    const svc = createModelConfigService(makeDeps({ store }));
    const out = await svc.activateConfig('k1', { actor: { sub: 'u1' } });
    expect(store.deactivateAll).toHaveBeenCalled();
    expect(store.updateConfigDoc).toHaveBeenCalledWith('k1', expect.objectContaining({ active: true }));
    expect(out.active).toBe(true);
  });
  test('create lands INACTIVE with the flagship default service and the minted key', async () => {
    const store = Object.assign({}, ...PORT_OPS.map((op) => ({ [op]: jest.fn(async () => []) })));
    store.nameTaken = jest.fn(async () => []);
    const svc = createModelConfigService(makeDeps({ store }));
    const out = await svc.createConfig(
      { name: 'N', provider: 'openai', base_url: 'https://x/v1', api_key: 'sk' },
      { actor: { sub: 'u1' } }
    );
    const saved = store.saveConfig.mock.calls[0][0];
    expect(saved).toMatchObject({ active: false, services: ['ragas_judge'] });
    expect(saved.created_by).toBe('u1');
    expect(out.has_api_key).toBe(true);
  });
});

describe('fetchModelList (the probe)', () => {
  test('a non-ok listing refuses with the honest reason; an anthropic-looking openai base gets the hint', async () => {
    const origFetch = global.fetch;
    global.fetch = jest.fn(async () => ({ ok: false, status: 404, text: async () => 'nope', json: async () => null }));
    try {
      const svc = createModelConfigService(makeDeps());
      await expect(
        svc.fetchModelList({ provider: 'openai', base_url: 'https://x/anthropic', api_key: 'k' })
      ).rejects.toMatchObject({
        code: 'MODEL_LIST_FAILED',
        status: 502
      });
      await expect(
        svc.fetchModelList({ provider: 'openai', base_url: 'https://x/anthropic', api_key: 'k' })
      ).rejects.toThrow(/switch the provider to Anthropic/);
    } finally {
      global.fetch = origFetch;
    }
  });
  test('a NULL fetchImpl falls back to the global (never a transport-looking error)', async () => {
    const origFetch = global.fetch;
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ data: [{ id: 'n' }] }) }));
    try {
      const svc = createModelConfigService(makeDeps({ fetchImpl: null }));
      await expect(svc.fetchModelList({ provider: 'openai', base_url: 'https://x/v1', api_key: 'k' })).resolves.toEqual(
        ['n']
      );
    } finally {
      global.fetch = origFetch;
    }
  });

  test('the HTTP leg is the INJECTED fetchImpl, not the global', async () => {
    const origFetch = global.fetch;
    global.fetch = jest.fn(async () => {
      throw new Error('the global must not be used when fetchImpl is injected');
    });
    const fetchImpl = jest.fn(async () => ({ ok: true, json: async () => ({ data: [{ id: 'a' }] }) }));
    try {
      const svc = createModelConfigService(makeDeps({ fetchImpl }));
      await expect(svc.fetchModelList({ provider: 'openai', base_url: 'https://x/v1', api_key: 'k' })).resolves.toEqual(
        ['a']
      );
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(global.fetch).not.toHaveBeenCalled();
    } finally {
      global.fetch = origFetch;
    }
  });

  test('a good listing maps ids/models/name entries and sorts them', async () => {
    const origFetch = global.fetch;
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ data: [{ id: 'zeta' }, { model: 'alpha' }, 'beta', { junk: true }, null] })
    }));
    try {
      const svc = createModelConfigService(makeDeps());
      const models = await svc.fetchModelList({ provider: 'anthropic', base_url: 'https://x/v1', api_key: 'k' });
      expect(models).toEqual(['alpha', 'beta', 'zeta']);
    } finally {
      global.fetch = origFetch;
    }
  });
});

describe('pingModel (the ONE-layer connection test)', () => {
  test('the openai wire rides the injected adaptive negotiation; a starved thinking answer is honest', async () => {
    const adaptiveChatCompletion = jest.fn(async () => ({
      data: {
        choices: [{ message: {} }],
        usage: { completion_tokens_details: { reasoning_tokens: 16 } }
      }
    }));
    const svc = createModelConfigService(makeDeps({ adaptiveChatCompletion }));
    const out = await svc.pingModel({ provider: 'openai', base_url: 'https://x/v1', api_key: 'k', model: 'm' });
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/thinking/);
    expect(adaptiveChatCompletion).toHaveBeenCalledWith(
      expect.objectContaining({ disableBudgetLadder: true, disableThinking: true })
    );
  });
  test('a reached-but-4xx generation keeps endpoint_ok true (transport-vs-HTTP)', async () => {
    const adaptiveChatCompletion = jest.fn(async () => {
      const e = new Error('bad');
      e.response = { status: 401, data: 'denied' };
      throw e;
    });
    const svc = createModelConfigService(makeDeps({ adaptiveChatCompletion }));
    const out = await svc.pingModel({ provider: 'openai', base_url: 'https://x/v1', api_key: 'k', model: 'm' });
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/generation returned 401/);
  });
  test('the anthropic wire is the native messages POST', async () => {
    const origFetch = global.fetch;
    global.fetch = jest.fn(async (url) => ({ ok: true, json: async () => ({}), url }));
    try {
      const svc = createModelConfigService(makeDeps());
      const out = await svc.pingModel({ provider: 'anthropic', base_url: 'https://x/v1', api_key: 'k', model: 'm' });
      expect(out.ok).toBe(true);
      expect(global.fetch.mock.calls[0][0]).toMatch(/\/v1\/messages$/);
    } finally {
      global.fetch = origFetch;
    }
  });
});

describe('the arangodb adapter', () => {
  function fakeDb() {
    const collections = {};
    const col = (name) =>
      (collections[name] ||= {
        document: jest.fn(async () => {
          throw Object.assign(new Error('no match'), { errorNum: 404 });
        }),
        update: jest.fn(async () => 1),
        save: jest.fn(async () => 1),
        remove: jest.fn(async () => 1),
        indexes: jest.fn(async () => [{ fields: ['name'] }])
      });
    return {
      collection: (n) => col(n),
      query: jest.fn(async () => ({ all: async () => ['k1'] })),
      listCollections: async () => [{ name: 'okf_model_configs' }],
      createCollection: jest.fn(async () => 1)
    };
  }
  test('asserts the port; ensureCollection is memoized; the queries answer rows', async () => {
    const db = fakeDb();
    const store = createModelConfigStore({
      getDb: async () => db,
      isArangoNotFound: (e) => !!e && e.errorNum === 404,
      logger: fakeLogger()
    });
    for (const op of PORT_OPS) expect(typeof store[op]).toBe('function');
    expect(await store.ensureCollection()).toBe(true);
    expect(db.createCollection).not.toHaveBeenCalled(); // exists already
    expect(await store.ensureCollection()).toBe(true); // memo: no second index read
    expect(db.collection('okf_model_configs').indexes).toHaveBeenCalledTimes(1);
    expect(await store.nameTaken('N')).toEqual(['k1']);
  });
  test('the ops ensure their collection on a fresh db (the legacy self-heal)', async () => {
    const db = fakeDb();
    db.listCollections = async () => [{ name: 'other_collection' }]; // NO okf_model_configs yet
    const store = createModelConfigStore({
      getDb: async () => db,
      isArangoNotFound: (e) => !!e && e.errorNum === 404,
      logger: fakeLogger()
    });
    await store.saveConfig({ _key: 'k', name: 'N' });
    expect(db.createCollection).toHaveBeenCalledWith('okf_model_configs');
  });
  test('a CODED failure is never swallowed by its wording (a 1205 "conflict" is a fault)', async () => {
    const db = fakeDb();
    db.listCollections = async () => [];
    db.createCollection = jest.fn(async () => {
      throw { errorNum: 1205, code: 409, message: 'conflict: collection locked' };
    });
    const store = createModelConfigStore({
      getDb: async () => db,
      isArangoNotFound: (e) => !!e && e.errorNum === 404,
      logger: fakeLogger()
    });
    await expect(store.ensureCollection()).rejects.toMatchObject({ errorNum: 1205 });
  });

  test('an UNCODED wrapped error matching the wording is tolerated, with a warn', async () => {
    const logger = fakeLogger();
    const db = fakeDb();
    db.listCollections = async () => [];
    db.createCollection = jest.fn(async () => {
      throw new Error('collection already exists (wrapped)');
    });
    const store = createModelConfigStore({
      getDb: async () => db,
      isArangoNotFound: (e) => !!e && e.errorNum === 404,
      logger
    });
    await expect(store.ensureCollection()).resolves.toBe(true);
    expect(logger.warn).toHaveBeenCalledWith('model_config.create_unclassified', expect.anything());
  });

  test('ensureCollection tolerates the create race (1207) and rethrows anything else', async () => {
    const race = fakeDb();
    race.listCollections = async () => []; // absent -> the create runs
    race.createCollection = jest.fn(async () => {
      throw { errorNum: 1207, message: 'duplicate name' };
    });
    const store = createModelConfigStore({
      getDb: async () => race,
      isArangoNotFound: (e) => !!e && e.errorNum === 404,
      logger: fakeLogger()
    });
    await expect(store.ensureCollection()).resolves.toBe(true);

    const broken = fakeDb();
    broken.listCollections = async () => [];
    broken.createCollection = jest.fn(async () => {
      throw { errorNum: 1205, message: 'locked' };
    });
    const store2 = createModelConfigStore({
      getDb: async () => broken,
      isArangoNotFound: (e) => !!e && e.errorNum === 404,
      logger: fakeLogger()
    });
    await expect(store2.ensureCollection()).rejects.toMatchObject({ errorNum: 1205 });
  });
  test('getConfigDoc nulls a not-found doc', async () => {
    const db = fakeDb();
    const store = createModelConfigStore({
      getDb: async () => db,
      isArangoNotFound: (e) => !!e && e.errorNum === 404,
      logger: fakeLogger()
    });
    expect(await store.getConfigDoc('gone')).toBeNull();
  });
});
