// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Controller-surface coverage for model-config-controller (Story 8-7): every
// handler's status code, service passthrough (the SHARED actor shape —
// {sub, name, source_ip} from controllers/actor-from.js, issue #1188) and
// the next(err) contract. Policy lives in the service — these tests pin the THIN
// layer only, including the admin-only key hint on list.

jest.mock('../services/model-config-service', () => ({
  listConfigs: jest.fn(),
  createConfig: jest.fn(),
  updateConfig: jest.fn(),
  copyConfig: jest.fn(),
  activateConfig: jest.fn(),
  deactivateConfig: jest.fn(),
  deleteConfig: jest.fn(),
  listModels: jest.fn(),
  listModelsPreview: jest.fn(),
  testConnection: jest.fn()
}));

const svc = require('../services/model-config-service');
<<<<<<< HEAD
const ctrl = require('../controllers/model-config-controller');
const { createDriver } = require('./helpers/controller-driver');
=======
const ctrl = require('../src/host/http/controllers/model-config-controller');
>>>>>>> origin/main

// The req/res/next driver is the shared controller-driver helper (#2413,
// #2470): this suite used to carry the fourth pasted fakeReq/fakeRes pair.
const { drive } = createDriver({
  extra: { ip: '9.9.9.9' },
  user: { sub: 'user-1', preferred_username: 'alice', realm_access: { roles: ['tools-admin'] } }
});

beforeEach(() => jest.clearAllMocks());

describe('model-config-controller surface', () => {
  it('list: any OKF user may read; the key hint rides only tools-admin', async () => {
    svc.listConfigs.mockResolvedValueOnce({ configs: [], env_judge: null, env_pick: null });
    const { res } = await drive(ctrl.list);
    expect(res.statusCode).toBe(200);
    expect(svc.listConfigs).toHaveBeenCalledWith({ includeKeyHint: true });

    svc.listConfigs.mockResolvedValueOnce({ configs: [] });
    await drive(ctrl.list, { user: { sub: 'u2', realm_access: { roles: ['okf-user'] } } });
    expect(svc.listConfigs).toHaveBeenLastCalledWith({ includeKeyHint: false });

    // no user at all (internal call) → still readable, no hint
    svc.listConfigs.mockResolvedValueOnce({ configs: [] });
    await drive(ctrl.list, { user: null });
    expect(svc.listConfigs).toHaveBeenLastCalledWith({ includeKeyHint: false });
  });

  it('create → 201 with actor + source_ip; update → 200 on the key param', async () => {
    svc.createConfig.mockResolvedValueOnce({ key: 'k' });
    const { res } = await drive(ctrl.create, { body: { provider: 'z' } });
    expect(res.statusCode).toBe(201);
    expect(svc.createConfig).toHaveBeenCalledWith(
      { provider: 'z' },
      { actor: { sub: 'user-1', user_id: 'user-1', name: 'alice', source_ip: '9.9.9.9' } }
    );

    svc.updateConfig.mockResolvedValueOnce({ key: 'k' });
    const { res: res2 } = await drive(ctrl.update, { params: { key: 'k' }, body: { label: 'L' } });
    expect(res2.statusCode).toBe(200);
    expect(svc.updateConfig).toHaveBeenCalledWith(
      'k',
      { label: 'L' },
      { actor: { sub: 'user-1', user_id: 'user-1', name: 'alice', source_ip: '9.9.9.9' } }
    );
  });

  it('pins the shared actor display-name precedence (name before preferred_username)', async () => {
    // A Keycloak token carries both: `name` is the display name, the login is
    // `preferred_username`. The shared helper takes `name` first — model-config
    // audit rows follow the shared contract, not a private one.
    svc.createConfig.mockResolvedValueOnce({ key: 'k' });
    await drive(ctrl.create, {
      body: { provider: 'z' },
      user: { sub: 'user-1', name: 'Alice Smith', preferred_username: 'alice' }
    });
    expect(svc.createConfig).toHaveBeenCalledWith(
      { provider: 'z' },
      { actor: { sub: 'user-1', user_id: 'user-1', name: 'Alice Smith', source_ip: '9.9.9.9' } }
    );
  });

  it('copy → 201; activate/deactivate/remove → 200, all keyed on req.params.key', async () => {
    const actor = { actor: { sub: 'user-1', user_id: 'user-1', name: 'alice', source_ip: '9.9.9.9' } };
    svc.copyConfig.mockResolvedValueOnce({ key: 'k2' });
    const { res: r1 } = await drive(ctrl.copy, { params: { key: 'k' } });
    expect(r1.statusCode).toBe(201);
    expect(svc.copyConfig).toHaveBeenCalledWith('k', actor);

    svc.activateConfig.mockResolvedValueOnce({});
    const { res: r2 } = await drive(ctrl.activate, { params: { key: 'k' } });
    expect(r2.statusCode).toBe(200);
    expect(svc.activateConfig).toHaveBeenCalledWith('k', actor);

    svc.deactivateConfig.mockResolvedValueOnce({});
    const { res: r3 } = await drive(ctrl.deactivate, { params: { key: 'k' } });
    expect(r3.statusCode).toBe(200);

    svc.deleteConfig.mockResolvedValueOnce({ ok: true });
    const { res: r4 } = await drive(ctrl.remove, { params: { key: 'k' } });
    expect(r4.statusCode).toBe(200);
    expect(svc.deleteConfig).toHaveBeenCalledWith('k', actor);
  });

  it('models / modelsPreview / test pass the payload through with 200', async () => {
    svc.listModels.mockResolvedValueOnce(['m1']);
    const { res: r1 } = await drive(ctrl.models, { params: { key: 'k' } });
    expect(r1.statusCode).toBe(200);
    expect(svc.listModels).toHaveBeenCalledWith('k');

    svc.listModelsPreview.mockResolvedValueOnce(['m2']);
    const { res: r2 } = await drive(ctrl.modelsPreview, { body: { provider: 'z', api_key: 'once' } });
    expect(r2.statusCode).toBe(200);
    expect(svc.listModelsPreview).toHaveBeenCalledWith({ provider: 'z', api_key: 'once' });

    svc.testConnection.mockResolvedValueOnce({ ok: true, latency_ms: 40 });
    const { res: r3 } = await drive(ctrl.test, { body: { provider: 'z' } });
    expect(r3.statusCode).toBe(200);
    expect(svc.testConnection).toHaveBeenCalledWith({ provider: 'z' });
  });

  it('every handler routes a service throw to next(err) without a body', async () => {
    const boom = new Error('dup key');
    const handlers = [
      [ctrl.list, svc.listConfigs],
      [ctrl.create, svc.createConfig],
      [ctrl.update, svc.updateConfig],
      [ctrl.copy, svc.copyConfig],
      [ctrl.activate, svc.activateConfig],
      [ctrl.deactivate, svc.deactivateConfig],
      [ctrl.remove, svc.deleteConfig],
      [ctrl.models, svc.listModels],
      [ctrl.modelsPreview, svc.listModelsPreview],
      [ctrl.test, svc.testConnection]
    ];
    for (const [handler, fn] of handlers) {
      fn.mockRejectedValueOnce(boom);
      const { res, next } = await drive(handler, { params: { key: 'k' }, body: {} });
      expect(next).toHaveBeenCalledWith(boom);
      expect(res.body).toBeUndefined();
    }
  });
});
