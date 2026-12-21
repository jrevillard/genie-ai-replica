// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// #2225 — the sibling scan's bind variables must match its query text.
//
// ArangoDB refuses a bind variable the query never declares:
//   ArangoError: bind parameter 'ids' was not declared in the query
// The scan builds its AQL CONDITIONALLY (the @ids filter appears only for
// a scoped scan) and bound the variable UNCONDITIONALLY — so every
// UNSCOPED generation failed with a 500, while the scoped one worked.
// The existing coverage exercised only the scoped branch.
//
// The contract this pins: the bind variables a query carries are exactly
// the ones its text declares.

jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }
}));
jest.mock('axios');
jest.mock('../shared-lib/tracing', () => ({
  withSpan: jest.fn(async (name, fn) => fn({ setAttribute: jest.fn() }))
}));
jest.mock('../shared-lib/db-connection-service', () => {
  const mockDb = require('./mocks/arango-mock').createMockDb();
  return { getConnection: jest.fn(() => Promise.resolve(mockDb)), __mockDb: mockDb };
});
jest.mock('../src/domain/frontmatter/service', () => {
  const real = jest.requireActual('../src/domain/frontmatter/service');
  return {
    ...real,
    FrontmatterError: real.FrontmatterError,
    createFrontmatterService: () => ({
      ...jest.requireActual('../src/domain/frontmatter/service'),
      readFrontmatterFromRepoDoc: jest.fn(),
      vllmChatCompletions: jest.fn(),
      teiEmbed: jest.fn()
    })
  };
});
jest.mock('../src/domain/repository/service', () => ({
  createRepositoryService: () => ({
    getById: jest.fn()
  })
}));
jest.mock('../src/domain/head-test/service', () => ({
  createHeadTest: () => ({
    routingTest: jest.fn(),
    guardSuggestions: jest.fn(),
    loadSiblings: jest.fn(async () => [])
  })
}));
jest.mock('../src/domain/evaluation-context/service', () => {
  const real = jest.requireActual('../src/domain/evaluation-context/service');
  return {
    EvalContextError: real.EvalContextError,
    createEvaluationContextService: () => ({
      getContext: jest.fn(),
      bindingFor: jest.fn()
    })
  };
});

const svc = require('../src/host/composition').headSuiteService;
const frontmatterService = require('../src/host/composition').frontmatterService;
const repositoryService = require('../src/host/composition').repoService;
const { __mockDb } = require('../shared-lib/db-connection-service');

const FM = {
  topic: ['cancer-screening'],
  entity: ['breast-cancer'],
  scope: 'healthcare',
  forbidden: ['mental-health'],
  summary: 'Cancer screening guidance.',
  keyword: ['who']
};

const BINDING = {
  context: { id: 'ctx-open', name: 'Open', version: 1, hash: 'openh' },
  carrier: { context: { id: 'ctx-open', name: 'Open', version: 1, hash: 'openh' }, repo_ids: ['me'], repos: [] },
  repos: [{ repo_id: 'me', name: 'NCD Information', graph_name: 'OKF_ncd_v3', head_version: 42 }],
  out_set: [],
  repo_set_hash: 'pool-hash',
  head_version_hash: 'heads-hash'
};

/** The sibling scan's query calls — the ones over okf_repositories. */
function siblingScans() {
  return __mockDb.query.mock.calls.filter(([text]) => typeof text === 'string' && text.includes('okf_repositories'));
}

/** The bind variables a query text DECLARES (@name) — the engine's rule. */
function declaredVars(text) {
  return [...String(text).matchAll(/@([A-Za-z_][A-Za-z0-9_]*)/g)]
    .map((m) => m[1])
    .filter((n) => !String(text).includes(`@@${n}`));
}

beforeEach(() => {
  jest.clearAllMocks();
  __mockDb._reset();
  __mockDb.query.mockResolvedValue({ all: async () => [] });
  repositoryService.getById.mockResolvedValue({
    _key: 'me',
    name: 'NCD Information',
    version: 3,
    head: { version: 42 },
    frontmatter: FM
  });
  frontmatterService.readFrontmatterFromRepoDoc.mockResolvedValue(FM);
  frontmatterService.vllmChatCompletions.mockResolvedValue({
    data: {
      choices: [
        {
          message: { content: JSON.stringify({ positive: [{ query: 'q', reason: 'r' }], negative: [], keywords: [] }) }
        }
      ]
    }
  });
});

describe('#2225 — the sibling scan binds what its query declares', () => {
  it('binds NO ids variable when the scan is UNSCOPED (the query declares none)', async () => {
    await svc.generateSuite('me', {}, {});

    const scans = siblingScans();
    expect(scans.length).toBeGreaterThan(0);
    const [text, bindVars] = scans[0];
    // The query does not declare @ids...
    expect(text).not.toContain('@ids');
    // ...so the bind variables must not carry one: ArangoDB refuses a
    // bound variable the query text never declares.
    expect(Object.keys(bindVars || {})).not.toContain('ids');
    // The general form of the rule: every bound variable is declared.
    for (const name of Object.keys(bindVars || {})) {
      if (name.startsWith('@')) continue;
      expect(declaredVars(text)).toContain(name);
    }
  });

  it('still binds the ids variable when the scan IS scoped (the filter is in the text)', async () => {
    await svc.generateSuite('me', {}, { binding: BINDING });

    const scans = siblingScans();
    expect(scans.length).toBeGreaterThan(0);
    const [text, bindVars] = scans[0];
    expect(text).toContain('@ids');
    expect(bindVars.ids).toEqual(['me']);
  });
});
