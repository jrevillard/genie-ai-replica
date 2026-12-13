// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// The model-configuration LIST envelope.
//
// David 2026-10-25: "you removed the model selection from the RAGAS
// generation and benchmarking ... make sure it INCLUDES the default
// configured model from the .env as an OPTION."
//
// The service used to return `body.configs` — the array alone — dropping
// `env_judge` and `env_pick`. The store action spread that array into an
// object, so the result had neither `configs` nor `env_judge`: the RAGAS
// judge dropdown rendered nothing at all (for the admin too), and the
// Admin Dashboard's Models tab was blank.
//
// The panel tests could not see this: they mock the STORE with the full
// envelope, so they asserted against a shape the real service never
// produced. The seam has to be pinned where the defect was.

import modelConfigService from '@/services/modelConfigService';
import apiClient from '@/adapters/http';

jest.mock('@/adapters/http', () => ({
  __esModule: true,
  default: { read: jest.fn(), create: jest.fn(), amend: jest.fn(), remove: jest.fn() },
  replace: jest.fn(),
  urlFor: (path) => '/api' + path
}));

const ENVELOPE = {
  configs: [
    { _key: 'mc1', name: 'GLM-5.3 Flash ITU - OpenAI', active: true },
    { _key: 'mc2', name: 'Minimax David OpenAI', active: false }
  ],
  env_judge: { base_url: 'https://ai.assembly.govstack.global:444/llm/v1', model: 'ibm-granite/granite-4.1-8b' },
  env_pick: '__env__'
};

beforeEach(() => {
  jest.clearAllMocks();
  apiClient.read.mockResolvedValue({ data: ENVELOPE });
});

describe('modelConfigService.list', () => {
  it('returns the WHOLE envelope — the array alone is what blanked the UI', async () => {
    const out = await modelConfigService.list();
    expect(out.configs).toEqual(ENVELOPE.configs);
    expect(out.env_judge).toEqual(ENVELOPE.env_judge);
    expect(out.env_pick).toBe('__env__');
  });

  it('never loses the env judge when the configuration list is empty', async () => {
    apiClient.read.mockResolvedValue({ data: { configs: [], env_judge: ENVELOPE.env_judge, env_pick: '__env__' } });
    const out = await modelConfigService.list();
    expect(out.configs).toEqual([]);
    expect(out.env_judge.model).toBe('ibm-granite/granite-4.1-8b');
  });

  it('carries the deployment opt-in through — the panel warns on it', async () => {
    apiClient.read.mockResolvedValue({ data: { ...ENVELOPE, deployment_opt_in: false } });
    expect((await modelConfigService.list()).deployment_opt_in).toBe(false);
    apiClient.read.mockResolvedValue({ data: { ...ENVELOPE, deployment_opt_in: true } });
    expect((await modelConfigService.list()).deployment_opt_in).toBe(true);
  });

  it('degrades to an empty envelope, never to undefined fields', async () => {
    apiClient.read.mockResolvedValue({});
    const out = await modelConfigService.list();
    expect(out).toEqual({ configs: [], env_judge: null, env_pick: null, deployment_opt_in: null });
  });
});
