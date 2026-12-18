'use strict';
// The evaluation-pairing DOMAIN factory — the tier ladder over an injected
// logger (#2901: the module reads nothing of the world itself). The tier
// behavior is pinned by __tests__/evaluation-pairing-service.test.js
// through the shim; this seam pins the injection + the log contract.
const { createEvaluationPairing, MIN_POOL_COVERAGE } = require('../../src/domain/ragas/evaluation-pairing');

function makePairing() {
  const logs = [];
  const pairing = createEvaluationPairing({
    logger: { info: (...a) => logs.push(a) }
  });
  return { pairing, logs };
}

const ctx = (id, repos) => ({
  id,
  repos: repos.map((r) => ({ repo_id: r })),
  repo_set_hash: 'rs1',
  head_version_hash: 'hv1'
});

describe('evaluation-pairing domain — the injection', () => {
  test('MIN_POOL_COVERAGE is the module constant (0.5)', () => {
    expect(MIN_POOL_COVERAGE).toBe(0.5);
  });

  test('pair() runs the ladder with the logger injected', () => {
    const { pairing, logs } = makePairing();
    const r = pairing.pair({
      suiteContext: ctx('c1', ['a', 'b']),
      suiteRepoId: 'a',
      runContext: ctx('c1', ['a', 'b']),
      runCarrier: { repo_ids: ['a', 'b'] },
      runKeys: { repo_set_hash: 'rs1', head_version_hash: 'hv1' },
      rows: []
    });
    expect(r.status).toBe('ok');
    expect(r.comparable).toBe(true);
    expect(logs).toHaveLength(0); // no reasons -> no log
  });

  test('a reason logs once through the injected logger', () => {
    const { pairing, logs } = makePairing();
    const r = pairing.pair({
      suiteContext: ctx('c1', ['a', 'b']),
      suiteRepoId: 'a',
      runContext: ctx('c1', ['a', 'b']),
      runCarrier: { repo_ids: ['a', 'b', 'extra'] },
      runKeys: { repo_set_hash: 'rs1', head_version_hash: 'hv1' },
      rows: []
    });
    expect(r.comparable).toBe(false); // the carrier grew
    expect(r.reasons).toContain('carrier_grew');
    expect(logs).toHaveLength(1);
    expect(logs[0][0]).toBe('eval_pairing.paired');
    expect(logs[0][1]).toMatchObject({ suite_context: 'c1', status: 'ok' });
  });

  test('rowDependencies resolves a rival name through the snapshot', () => {
    const { pairing } = makePairing();
    const snapshot = { repos: [{ name: 'analytics', repo_id: 'r2' }] };
    expect(pairing.rowDependencies({ expected_repo: 'analytics' }, snapshot)).toEqual(['r2']);
    expect(pairing.rowDependencies({ source_repo_id: 'r9' }, snapshot)).toEqual(['r9']);
    expect(pairing.rowDependencies({ intended_carrier: 'out' }, snapshot)).toEqual([]);
    expect(pairing.rowDependencies(null, snapshot)).toEqual([]);
  });
});
