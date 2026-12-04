'use strict';

/**
 * #2332 review round — headRivalScope's failure mapping. The steal-matrix
 * drawer branches on the CODE: REPO_NOT_FOUND is the access fence (the
 * honest restricted note); anything else is a retryable error that must
 * never be dressed up as the fence.
 */

jest.mock('@/services/headTestService', () => ({
  __esModule: true,
  default: { rivalScope: jest.fn() }
}));

const headTestService = require('@/services/headTestService').default;
const okfModule = require('@/store/modules/okf').default;

beforeEach(() => {
  jest.clearAllMocks();
});

it('passes a real failure code through — the UI branches fence vs blip on it', async () => {
  headTestService.rivalScope.mockRejectedValue(Object.assign(new Error('boom'), { code: 'RIVAL_SCOPE_FAILED' }));
  const out = await okfModule.actions.headRivalScope({}, { repoId: 'r9' });
  expect(out.ok).toBe(false);
  expect(out.code).toBe('RIVAL_SCOPE_FAILED');
});

it('an error with NO code degrades to a generic failure code — never the fence', async () => {
  headTestService.rivalScope.mockRejectedValue(new Error('socket hang up'));
  const out = await okfModule.actions.headRivalScope({}, { repoId: 'r9' });
  expect(out.ok).toBe(false);
  expect(out.code).toBe('RIVAL_SCOPE_FAILED');
  expect(out.code).not.toBe('REPO_NOT_FOUND');
});

it('success returns {ok:true,result} untouched', async () => {
  headTestService.rivalScope.mockResolvedValue({ name: 'R', frontmatter: { topic: ['t'] } });
  const out = await okfModule.actions.headRivalScope({}, { repoId: 'r9' });
  expect(out).toEqual({ ok: true, result: { name: 'R', frontmatter: { topic: ['t'] } } });
});
