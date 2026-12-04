'use strict';

/**
 * #2335 WI-4a — saveFrontmatter/applyForbiddenToRepo forward the caller's
 * ledger evidence envelope into the repo PATCH body (ledger_meta). The
 * plain editor save omits it — the server defaults the rationale.
 */

jest.mock('@/services/conceptService', () => ({
  __esModule: true,
  default: { get: jest.fn().mockResolvedValue({ frontmatter: { topic: ['a'] }, body: 'B' }) }
}));
jest.mock('@/services/safeMatter', () => ({
  __esModule: true,
  safeStringify: jest.fn(() => 'MD')
}));
jest.mock('@/services/frontmatterMerge', () => ({
  __esModule: true,
  mergeFrontmatterIntoIndexMarkdown: jest.fn(() => 'MERGED')
}));
jest.mock('@/services/frontmatterService', () => ({
  __esModule: true,
  patchFrontmatter: jest.fn().mockResolvedValue({ ok: true }),
  headLedger: jest.fn().mockResolvedValue({ repo_id: 'r1', rows: [] })
}));

const okfModule = require('@/store/modules/okf').default;
const frontmatterService = require('@/services/frontmatterService');

beforeEach(() => jest.clearAllMocks());

function ctx() {
  const commit = jest.fn();
  const dispatch = jest.fn(async (action) => {
    if (action === 'okf/patchConcept') return { ok: true };
    return { ok: true };
  });
  return { commit, dispatch };
}

it('saveFrontmatter forwards ledgerMeta as ledger_meta in the doc PATCH', async () => {
  const { commit, dispatch } = ctx();
  const out = await okfModule.actions.saveFrontmatter(
    { commit, dispatch },
    { repoId: 'r1', shape: { topic: ['a', 'cancer'] }, ledgerMeta: { rationale: 'teach-tag', run_key: 'run-42' } }
  );
  expect(out.ok).toBe(true);
  expect(frontmatterService.patchFrontmatter).toHaveBeenCalledWith(
    'r1',
    { topic: ['a', 'cancer'] },
    {
      rationale: 'teach-tag',
      run_key: 'run-42'
    }
  );
});

it('saveFrontmatter WITHOUT ledgerMeta calls the patch without one (editor save)', async () => {
  const { commit, dispatch } = ctx();
  await okfModule.actions.saveFrontmatter({ commit, dispatch }, { repoId: 'r1', shape: { topic: ['a'] } });
  expect(frontmatterService.patchFrontmatter).toHaveBeenCalledWith('r1', { topic: ['a'] });
});

it('applyForbiddenToRepo forwards ledgerMeta through the shared save', async () => {
  const { commit, dispatch } = ctx();
  await okfModule.actions.applyForbiddenToRepo(
    { commit, dispatch },
    { repoId: 'r1', tags: ['nutrition'], ledgerMeta: { rationale: 'teach-rival', run_key: 'run-9' } }
  );
  const save = dispatch.mock.calls.find(([a]) => a === 'saveFrontmatter');
  expect(save).toBeTruthy();
  expect(save[1].ledgerMeta).toMatchObject({ rationale: 'teach-rival', run_key: 'run-9' });
});
