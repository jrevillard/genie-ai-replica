/**
 * Coverage suite for the OKF service clients (David's standing rule,
 * 2026-10-30: coverage must INCREASE with every feature MR). These four
 * services shipped with MR2's Testing Lab / RAGAS panel work and had
 * near-zero direct coverage (headTestService 1.5%, ragasService 10%,
 * frontmatterService 11%, modelConfigService 13%) — every method is driven
 * here against a mocked apiClient, asserting verb + URL + payload and
 * the response-mapping branches (null-safety, array guards, poll paths).
 */
jest.mock('../../adapters/http', () => ({
  __esModule: true,
  default: {
    read: jest.fn(),
    create: jest.fn(),
    replace: jest.fn(),
    amend: jest.fn(),
    remove: jest.fn()
  },
  urlFor: (path) => '/api' + path
}));

import apiClient from '../../adapters/http';
import headTestService from '../../services/headTestService';
import ragasService from '../../services/ragasService';
import modelConfigService from '../../services/modelConfigService';
import {
  getFrontmatter,
  suggestFrontmatter,
  patchFrontmatter,
  isFrontmatterPublishReady
} from '../../services/frontmatterService';

const ok = (data) => ({ data });
beforeEach(() => {
  jest.clearAllMocks();
});

// ─── headTestService ────────────────────────────────────────────────────────
describe('headTestService — the Testing Lab client', () => {
  it('rebuildHead POSTs and unwraps data', async () => {
    apiClient.create.mockResolvedValue(ok({ head: {} }));
    const out = await headTestService.rebuildHead('r1');
    expect(apiClient.create).toHaveBeenCalledWith('/okf/repos/r1/head/rebuild');
    expect(out).toEqual({ head: {} });
  });

  it('routingTest / explainRouting POST the query body', async () => {
    apiClient.create.mockResolvedValue(ok({ verdict: {} }));
    await headTestService.routingTest('r1', { query: 'q' });
    expect(apiClient.create).toHaveBeenCalledWith('/okf/repos/r1/routing-test', { query: 'q' });
    await headTestService.explainRouting('r1', 'why');
    expect(apiClient.create).toHaveBeenCalledWith('/okf/repos/r1/routing-explain', { query: 'why' });
  });

  it('suite CRUD: generate / addQueries / get / rename / delete / rows / probe / run', async () => {
    apiClient.create.mockResolvedValue(ok({ suite_key: 's1' }));
    apiClient.read.mockResolvedValue(ok({}));
    apiClient.remove.mockResolvedValue(ok({ ok: true }));
    await headTestService.generateSuite('r1', { n: 5 });
    expect(apiClient.create).toHaveBeenCalledWith('/okf/repos/r1/routing-testsuite', { n: 5 });
    await headTestService.addSuiteQueries('r1', 's1', [{ query: 'q', kind: 'positive' }]);
    expect(apiClient.create).toHaveBeenCalledWith('/okf/repos/r1/routing-testsuite/s1/queries', {
      queries: [{ query: 'q', kind: 'positive' }]
    });
    await headTestService.getSuite('r1', 's1');
    expect(apiClient.read).toHaveBeenCalledWith('/okf/repos/r1/routing-testsuite/s1');
    await headTestService.renameSuite('r1', 's1', 'better');
    expect(apiClient.create).toHaveBeenCalledWith('/okf/repos/r1/routing-testsuite/s1/rename', { name: 'better' });
    await headTestService.deleteSuite('r1', 's1');
    expect(apiClient.remove).toHaveBeenCalledWith('/okf/repos/r1/routing-testsuite/s1');
    await headTestService.updateSuiteRows('r1', 's1', { removes: [] });
    expect(apiClient.create).toHaveBeenCalledWith('/okf/repos/r1/routing-testsuite/s1/rows', { removes: [] });
    await headTestService.probeSuiteQuery('r1', 's1', 'q');
    expect(apiClient.create).toHaveBeenCalledWith('/okf/repos/r1/routing-testsuite/s1/probe', { query: 'q' });
    await headTestService.runSuite('r1', 's1');
    expect(apiClient.create).toHaveBeenCalledWith('/okf/repos/r1/routing-testsuite/s1/run', {});
    await headTestService.runSuite('r1', 's1', 'ec-1');
    expect(apiClient.create).toHaveBeenCalledWith('/okf/repos/r1/routing-testsuite/s1/run', { context_id: 'ec-1' });
  });

  it('run + explain polls GET the keyed endpoints', async () => {
    apiClient.read.mockResolvedValue(ok({ status: 'done' }));
    await headTestService.getRun('r1', 's1', 'run-9');
    expect(apiClient.read).toHaveBeenCalledWith('/okf/repos/r1/routing-testsuite/s1/runs/run-9');
    await headTestService.getExplainFailures('r1', 's1', 'run-9');
    expect(apiClient.read).toHaveBeenCalledWith('/okf/repos/r1/routing-testsuite/s1/explain/run-9');
    await headTestService.explainSuiteFailures('r1', 's1');
    expect(apiClient.create).toHaveBeenCalledWith('/okf/repos/r1/routing-testsuite/s1/explain');
    await headTestService.getRecommendJob('r1', 'job-2');
    expect(apiClient.read).toHaveBeenCalledWith('/okf/repos/r1/routing-advisor/jobs/job-2');
  });

  it('listRuns maps body.runs and degrades to [] on a non-array body', async () => {
    apiClient.read.mockResolvedValueOnce(ok({ runs: [{}, {}] }));
    expect(await headTestService.listRuns('r1', { limit: 5, kind: 'run' })).toHaveLength(2);
    expect(apiClient.read).toHaveBeenCalledWith('/okf/repos/r1/routing-testsuite/runs?limit=5&kind=run');
    apiClient.read.mockResolvedValueOnce(ok({ runs: null }));
    expect(await headTestService.listRuns('r1')).toEqual([]);
    expect(apiClient.read).toHaveBeenLastCalledWith('/okf/repos/r1/routing-testsuite/runs');
  });

  it('frontmatterHistory maps entries; revertFrontmatter POSTs saved_at', async () => {
    apiClient.read.mockResolvedValueOnce(ok({ entries: [{}] }));
    expect(await headTestService.frontmatterHistory('r1')).toHaveLength(1);
    apiClient.read.mockResolvedValueOnce(ok(null));
    expect(await headTestService.frontmatterHistory('r1')).toEqual([]);
    apiClient.create.mockResolvedValue(ok({ reverted_to: 'x' }));
    await headTestService.revertFrontmatter('r1', 'T1');
    expect(apiClient.create).toHaveBeenCalledWith('/okf/repos/r1/frontmatter/revert', { saved_at: 'T1' });
  });

  describe('recommendTags — the async advisor poll', () => {
    afterEach(() => jest.useRealTimers());

    it('a synchronous server answer (no job_key) returns as-is', async () => {
      apiClient.create.mockResolvedValueOnce(ok({ changes: { add: [] } }));
      const out = await headTestService.recommendTags('r1', {});
      expect(out).toEqual({ changes: { add: [] } });
    });

    it('polls until done and returns the payload', async () => {
      jest.useFakeTimers();
      apiClient.create.mockResolvedValueOnce(ok({ job_key: 'j1' }));
      apiClient.read
        .mockResolvedValueOnce(ok({ status: 'running' }))
        .mockResolvedValueOnce(ok({ status: 'done', payload: { note: 'advice' } }));
      const p = headTestService.recommendTags('r1');
      await jest.advanceTimersByTimeAsync(2000); // first poll: running
      await jest.advanceTimersByTimeAsync(2000); // second poll: done
      await expect(p).resolves.toEqual({ note: 'advice' });
    });

    it('a failed job throws with the server code', async () => {
      jest.useFakeTimers();
      apiClient.create.mockResolvedValueOnce(ok({ job_key: 'j1' }));
      apiClient.read.mockResolvedValueOnce(ok({ status: 'failed', error: { message: 'LLM down', code: 'E_LLM' } }));
      const p = headTestService.recommendTags('r1');
      // Attach the rejection handler BEFORE advancing so the poll's throw is
      // never an unhandled rejection for a tick.
      const assertion = expect(p).rejects.toThrow('LLM down');
      await jest.advanceTimersByTimeAsync(2000).then(
        () => {},
        () => {}
      );
      await assertion;
    });

    // Round 18, #80482: ONE failed GET mid-wait (a 502 during a 12-minute
    // advisor run — the 2026-10-18 gateway-restart class) must not reject
    // the whole wait while the server-side job completes fine. The poll
    // tolerates transient misses (same 60-miss cap as the store's pollJob)
    // instead of surfacing a bogus 'advisor failed'.
    it('a single transient GET failure is tolerated and the poll continues', async () => {
      jest.useFakeTimers();
      apiClient.create.mockResolvedValueOnce(ok({ job_key: 'j1' }));
      apiClient.read
        .mockRejectedValueOnce(new Error('502 Bad Gateway'))
        .mockResolvedValueOnce(ok({ status: 'running' }))
        .mockResolvedValueOnce(ok({ status: 'done', payload: { note: 'recovered' } }));
      const p = headTestService.recommendTags('r1');
      await jest.advanceTimersByTimeAsync(2000); // poll 1: 502 — tolerated
      await jest.advanceTimersByTimeAsync(2000); // poll 2: running
      await jest.advanceTimersByTimeAsync(2000); // poll 3: done
      await expect(p).resolves.toEqual({ note: 'recovered' });
    });

    // Round 21 (#80916): the SERVICE hop of the ADVISOR_TIMEOUT chain — the
    // code is what the Lab's error arm keys off, and until now nothing owned
    // it (dropping the e.code assignment left the whole suite green).
    it('a job still running past the 15-minute deadline throws ADVISOR_TIMEOUT', async () => {
      jest.useFakeTimers();
      apiClient.create.mockResolvedValueOnce(ok({ job_key: 'j1' }));
      apiClient.read.mockResolvedValue(ok({ status: 'running' }));
      const p = headTestService.recommendTags('r1');
      const assertion = expect(p).rejects.toMatchObject({ code: 'ADVISOR_TIMEOUT' });
      await jest.advanceTimersByTimeAsync(2000); // poll 1: running
      jest.setSystemTime(jest.now() + 15 * 60 * 1000 + 2000); // past the deadline
      await jest.advanceTimersByTimeAsync(2000);
      await assertion;
    });
  });
});

// ─── ragasService ───────────────────────────────────────────────────────────
describe('ragasService — the benchmark client', () => {
  it('generate / get / cancels / rows / queries / rename / delete / run / rescore', async () => {
    apiClient.create.mockResolvedValue(ok({ suite_key: 'k' }));
    apiClient.read.mockResolvedValue(ok({}));
    apiClient.remove.mockResolvedValue(ok({ ok: true }));
    await ragasService.generateSuite('r1', { testset_size: 10 });
    expect(apiClient.create).toHaveBeenCalledWith('/okf/repos/r1/ragas-testsuite', { testset_size: 10 });
    await ragasService.getSuite('r1', 'k');
    expect(apiClient.read).toHaveBeenCalledWith('/okf/repos/r1/ragas-testsuite/k');
    await ragasService.cancelSuiteGeneration('r1', 'k');
    expect(apiClient.create).toHaveBeenCalledWith('/okf/repos/r1/ragas-testsuite/k/cancel');
    await ragasService.cancelRun('r1', 'k', 'run-1');
    expect(apiClient.create).toHaveBeenCalledWith('/okf/repos/r1/ragas-testsuite/k/runs/run-1/cancel');
    await ragasService.updateSuiteRows('r1', 'k', { modifications: [] });
    expect(apiClient.create).toHaveBeenCalledWith('/okf/repos/r1/ragas-testsuite/k/rows', { modifications: [] });
    await ragasService.addQueries('r1', 'k', [{ query: 'q' }]);
    expect(apiClient.create).toHaveBeenCalledWith('/okf/repos/r1/ragas-testsuite/k/queries', {
      queries: [{ query: 'q' }]
    });
    await ragasService.renameSuite('r1', 'k', 'n');
    expect(apiClient.create).toHaveBeenCalledWith('/okf/repos/r1/ragas-testsuite/k/rename', { name: 'n' });
    await ragasService.deleteSuite('r1', 'k');
    expect(apiClient.remove).toHaveBeenCalledWith('/okf/repos/r1/ragas-testsuite/k');
    await ragasService.runSuite('r1', 'k', { metrics: ['faithfulness'] });
    expect(apiClient.create).toHaveBeenCalledWith('/okf/repos/r1/ragas-testsuite/k/run', { metrics: ['faithfulness'] });
    await ragasService.getRun('r1', 'k', 'run-1');
    expect(apiClient.read).toHaveBeenCalledWith('/okf/repos/r1/ragas-testsuite/k/runs/run-1');
    await ragasService.deleteRun('r1', 'k', 'run-1');
    expect(apiClient.remove).toHaveBeenCalledWith('/okf/repos/r1/ragas-testsuite/k/runs/run-1');
    await ragasService.rescoreRun('r1', 'k', 'run-1', { judge_model: 'm' });
    expect(apiClient.create).toHaveBeenCalledWith('/okf/repos/r1/ragas-testsuite/k/runs/run-1/rescore', {
      judge_model: 'm'
    });
    await ragasService.probeEntry('r1', 'k', 'e1');
    expect(apiClient.create).toHaveBeenCalledWith('/okf/repos/r1/ragas-testsuite/k/probe', { id: 'e1' });
    await ragasService.explainFailures('r1', 'k', { run_key: 'run-1' });
    expect(apiClient.create).toHaveBeenCalledWith('/okf/repos/r1/ragas-testsuite/k/explain', { run_key: 'run-1' });
  });

  it('listRuns builds the query string and guards the body shape', async () => {
    apiClient.read.mockResolvedValueOnce(ok({ runs: [{}] }));
    expect(await ragasService.listRuns('r1', { kind: 'ragas_run' })).toHaveLength(1);
    expect(apiClient.read).toHaveBeenCalledWith('/okf/repos/r1/ragas-testsuite/runs?kind=ragas_run');
    apiClient.read.mockResolvedValueOnce(ok({}));
    expect(await ragasService.listRuns('r1')).toEqual([]);
  });

  it('getExplain: the silent flag is an axios OPTION, never a query param', async () => {
    apiClient.read.mockResolvedValue(ok({}));
    await ragasService.getExplain('r1', 'k', 'run-1', { silent: true });
    expect(apiClient.read).toHaveBeenCalledWith('/okf/repos/r1/ragas-testsuite/k/explain/run-1', {}, { silent: true });
    await ragasService.getExplain('r1', 'k', 'run-1');
    expect(apiClient.read).toHaveBeenLastCalledWith('/okf/repos/r1/ragas-testsuite/k/explain/run-1', {}, undefined);
  });

  it('xlsx import/export ride the right options', async () => {
    apiClient.read.mockResolvedValue(ok(new ArrayBuffer(8)));
    apiClient.create.mockResolvedValue(ok({ suite: {} }));
    await ragasService.exportSuite('r1', 'k');
    expect(apiClient.read).toHaveBeenCalledWith(
      '/okf/repos/r1/ragas-testsuite/k/export',
      {},
      { responseType: 'arraybuffer' }
    );
    const buf = new ArrayBuffer(4);
    await ragasService.importSuite('r1', buf);
    expect(apiClient.create).toHaveBeenCalledWith('/okf/repos/r1/ragas-testsuite/import', buf, {
      headers: { 'Content-Type': 'application/octet-stream' }
    });
    await ragasService.exportResults('r1', { suite_key: 'k', run_keys: ['run-1'] });
    expect(apiClient.create).toHaveBeenCalledWith(
      '/okf/repos/r1/ragas-testsuite/k/results-export',
      { suite_key: 'k', run_keys: ['run-1'] },
      { responseType: 'arraybuffer' }
    );
    // #2322 — the fill-in template rides the read-scope template route
    await ragasService.downloadTemplate('r1');
    expect(apiClient.read).toHaveBeenCalledWith(
      '/okf/repos/r1/ragas-testsuite/template',
      {},
      { responseType: 'arraybuffer' }
    );
  });
});

// ─── #2322 — the headTestService xlsx wrappers ──────────────────────────────
describe('headTestService — the suite xlsx wrappers (#2322)', () => {
  it('export/import/template ride the routing-testsuite routes with the same options as their ragas siblings', async () => {
    apiClient.read.mockResolvedValue(ok(new ArrayBuffer(8)));
    apiClient.create.mockResolvedValue(ok({ suite_key: 's9', unbound: true }));
    await headTestService.exportSuiteXlsx('r1', 's1');
    expect(apiClient.read).toHaveBeenCalledWith(
      '/okf/repos/r1/routing-testsuite/s1/export',
      {},
      { responseType: 'arraybuffer' }
    );
    const buf = new ArrayBuffer(4);
    await headTestService.importSuiteXlsx('r1', buf);
    expect(apiClient.create).toHaveBeenCalledWith('/okf/repos/r1/routing-testsuite/import', buf, {
      headers: { 'Content-Type': 'application/octet-stream' }
    });
    await headTestService.downloadSuiteTemplate('r1');
    expect(apiClient.read).toHaveBeenCalledWith(
      '/okf/repos/r1/routing-testsuite/template',
      {},
      { responseType: 'arraybuffer' }
    );
  });
});

// ─── frontmatterService ─────────────────────────────────────────────────────
describe('frontmatterService — the publish-gate data source', () => {
  it('getFrontmatter expands the doc field into rows with approval stamps', async () => {
    apiClient.read.mockResolvedValue(
      ok({
        data: {
          frontmatter: {
            topic: ['a', 'b'],
            forbidden: ['x'],
            scope: 'cardio',
            summary: 's',
            _approved: [{ field: 'topic', value: 'a', approved_at: 'T1', approved_by: 'u1' }]
          }
        }
      })
    );
    const { frontmatter } = await getFrontmatter('r1');
    const approved = frontmatter.find((r) => r.value === 'a');
    expect(approved.approved_at).toBe('T1');
    expect(approved.approved_by).toBe('u1');
    expect(frontmatter.find((r) => r.value === 'b').approved_at).toBeNull();
    expect(frontmatter.find((r) => r.field === 'scope')).toMatchObject({ value: 'cardio' });
    expect(frontmatter.find((r) => r.field === 'summary')).toMatchObject({ value: 's' });
  });

  it('getFrontmatter without a frontmatter field degrades to empty rows', async () => {
    apiClient.read.mockResolvedValue(ok({ data: {} }));
    expect(await getFrontmatter('r1')).toEqual({ repo_id: 'r1', frontmatter: [] });
  });

  it('patchFrontmatter PATCHes the doc field', async () => {
    apiClient.amend.mockResolvedValue(ok({ ok: true }));
    expect(await patchFrontmatter('r1', { topic: ['a'] })).toEqual({ ok: true });
    expect(apiClient.amend).toHaveBeenCalledWith('/okf/repos/r1', { frontmatter: { topic: ['a'] } });
  });

  it('isFrontmatterPublishReady: ≥3 topics AND ≥1 forbidden', () => {
    expect(isFrontmatterPublishReady()).toBe(false);
    expect(isFrontmatterPublishReady([])).toBe(false);
    const rows = (f) => [{ field: f, value: 'v' }];
    expect(isFrontmatterPublishReady([...rows('topic'), ...rows('topic'), ...rows('topic')])).toBe(false); // no forbidden
    expect(isFrontmatterPublishReady([...rows('topic'), ...rows('forbidden')])).toBe(false); // <3 topics
    expect(
      isFrontmatterPublishReady([...rows('topic'), ...rows('topic'), ...rows('topic'), ...rows('forbidden')])
    ).toBe(true);
  });

  describe('suggestFrontmatter — the async job', () => {
    afterEach(() => jest.useRealTimers());

    it('a synchronous server answer returns directly', async () => {
      apiClient.create.mockResolvedValueOnce(ok({ suggested: { topic: [] } }));
      expect(await suggestFrontmatter('r1')).toEqual({ suggested: { topic: [] } });
    });

    it('polls the job until done', async () => {
      jest.useFakeTimers();
      apiClient.create.mockResolvedValueOnce(ok({ job_id: 'j9' }));
      apiClient.read
        .mockResolvedValueOnce(ok({ status: 'running' }))
        .mockResolvedValueOnce(ok({ status: 'done', suggested: {} }));
      const p = suggestFrontmatter('r1');
      await jest.advanceTimersByTimeAsync(2000);
      await jest.advanceTimersByTimeAsync(2000);
      await expect(p).resolves.toMatchObject({ status: 'done' });
      expect(apiClient.read).toHaveBeenCalledWith('/okf/repos/r1/frontmatter/suggest/jobs/j9');
    });

    it('a failed job throws the server message', async () => {
      jest.useFakeTimers();
      apiClient.create.mockResolvedValueOnce(ok({ job_id: 'j9' }));
      apiClient.read.mockResolvedValueOnce(ok({ status: 'failed', error: 'no frontmatter' }));
      const p = suggestFrontmatter('r1');
      const assertion = expect(p).rejects.toThrow('no frontmatter');
      await jest.advanceTimersByTimeAsync(2000).then(
        () => {},
        () => {}
      );
      await assertion;
    });
  });
});

// ─── modelConfigService ─────────────────────────────────────────────────────
describe('modelConfigService — the 8-7 judge configuration client', () => {
  it('list normalizes the envelope (arrays stay arrays, junk degrades)', async () => {
    apiClient.read.mockResolvedValueOnce(
      ok({ configs: [{ key: 'a' }], env_judge: { model: 'g' }, env_pick: { config_key: 'a' } })
    );
    expect(await modelConfigService.list()).toEqual({
      configs: [{ key: 'a' }],
      env_judge: { model: 'g' },
      env_pick: { config_key: 'a' },
      deployment_opt_in: null
    });
    apiClient.read.mockResolvedValueOnce(ok({ configs: 'garbage' }));
    expect(await modelConfigService.list()).toEqual({
      configs: [],
      env_judge: null,
      env_pick: null,
      deployment_opt_in: null
    });
  });

  it('CRUD verbs hit the keyed endpoints', async () => {
    apiClient.create.mockResolvedValue(ok({}));
    apiClient.amend.mockResolvedValue(ok({}));
    apiClient.remove.mockResolvedValue(ok({}));
    await modelConfigService.create({ provider: 'z' });
    expect(apiClient.create).toHaveBeenCalledWith('/okf/model-configs', { provider: 'z' });
    await modelConfigService.update('k1', { api_key: 'x' });
    expect(apiClient.amend).toHaveBeenCalledWith('/okf/model-configs/k1', { api_key: 'x' });
    await modelConfigService.copy('k1');
    expect(apiClient.create).toHaveBeenCalledWith('/okf/model-configs/k1/copy');
    await modelConfigService.activate('k1');
    expect(apiClient.create).toHaveBeenCalledWith('/okf/model-configs/k1/activate');
    await modelConfigService.deactivate('k1');
    expect(apiClient.create).toHaveBeenCalledWith('/okf/model-configs/k1/deactivate');
    await modelConfigService.remove('k1');
    expect(apiClient.remove).toHaveBeenCalledWith('/okf/model-configs/k1');
  });

  it('model listings and the connection test ride silent options', async () => {
    apiClient.read.mockResolvedValueOnce(ok({ models: ['m1'] }));
    expect(await modelConfigService.models('k1')).toEqual(['m1']);
    expect(apiClient.read).toHaveBeenCalledWith('/okf/model-configs/k1/models', {}, { silent: true });
    apiClient.read.mockResolvedValueOnce(ok({ models: null }));
    expect(await modelConfigService.models('k1')).toEqual([]);
    apiClient.create.mockResolvedValue(ok({ models: ['m2'] }));
    expect(await modelConfigService.modelsPreview({ base_url: 'u' })).toEqual(['m2']);
    expect(apiClient.create).toHaveBeenCalledWith(
      '/okf/model-configs/models-preview',
      { base_url: 'u' },
      { silent: true }
    );
    apiClient.create.mockResolvedValueOnce(ok({ ok: false, error: 'auth' }));
    expect(await modelConfigService.test({ provider: 'z' })).toMatchObject({ ok: false });
    expect(apiClient.create).toHaveBeenCalledWith('/okf/model-configs/test', { provider: 'z' }, { silent: true });
  });
});
