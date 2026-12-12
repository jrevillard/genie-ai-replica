// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// 2026-10-19 field report: the advisor auto-load's silent flag was passed in
// apiClient.read's PARAMS slot — it leaked onto the wire as ?silent=true and
// never reached error.config.silent, so the expected 404 still logged
// [OKF-ERR]. This pins the wire shape: silent is an axios OPTION (third
// argument), the same convention as the crawl-job lookups.

import ragasService from '@/services/ragasService';
import apiClient from '@/adapters/http';

jest.mock('@/adapters/http', () => ({
  __esModule: true,
  default: {
    read: jest.fn(async () => ({ data: null })),
    create: jest.fn(),
    replace: jest.fn(),
    amend: jest.fn(),
    remove: jest.fn(),
    urlFor: (path) => '/api' + path
  }
}));

describe('ragasService.getExplain silent wiring', () => {
  beforeEach(() => jest.clearAllMocks());

  it('silent rides the axios OPTIONS slot, never the query params', async () => {
    await ragasService.getExplain('repo', 'suite', 'run-key', { silent: true });
    const [url, params, options] = apiClient.read.mock.calls[0];
    expect(url).toContain('/explain/run-key');
    expect(url).not.toContain('silent');
    expect(params).toEqual({});
    expect(options).toEqual({ silent: true });
  });

  it('non-silent callers pass no silent option at all', async () => {
    await ragasService.getExplain('repo', 'suite', 'run-key');
    const [, , options] = apiClient.read.mock.calls[0];
    expect(options).toBeUndefined();
  });
});
