'use strict';
// The pure model's own unit tests (MR 2, #2711). The moved functions were
// already pinned through the service suites; these pin the NEW seams the
// hexagonal boundary introduced — the parameterized availability verdict,
// the injected ledger id mint, and the cursor codec's refusal shapes.
const {
  LIFECYCLE_STATES,
  RepoError,
  encodeCursor,
  decodeCursor,
  toResponse,
  toSummary,
  ledgerRowsFor
} = require('../../src/domain/repository/model');

describe('repository model: the pure seams', () => {
  test('the cursor codec round-trips and refuses malformed payloads', () => {
    const enc = encodeCursor('2026-12-14T00:00:00.000Z', 'repo-1');
    expect(decodeCursor(enc)).toEqual({ ts: '2026-12-14T00:00:00.000Z', id: 'repo-1' });
    expect(() => decodeCursor('not-base64url!!')).toThrow(RepoError);
<<<<<<< HEAD
    // The degenerate-cursor refusal (#2900): an empty ts or id is INVALID, not
    // "no filter" — a cursor carrying '' would replay page 1 forever.
    expect(() => decodeCursor(Buffer.from(JSON.stringify({ ts: '', id: 'x' })).toString('base64url'))).toThrow(
      RepoError
    );
    expect(() => decodeCursor(Buffer.from(JSON.stringify({ ts: 'x', id: '' })).toString('base64url'))).toThrow(
      RepoError
    );
=======
>>>>>>> origin/main
    try {
      decodeCursor(Buffer.from(JSON.stringify({ ts: 3, id: 'x' })).toString('base64url'));
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(RepoError);
      expect(e.code).toBe('VALIDATION_ERROR');
      expect(e.message).toBe('Invalid cursor payload');
    }
  });

<<<<<<< HEAD
=======
  test('an empty ts or id is INVALID, not "no filter" (the replay-page-1 guard)', () => {
    // A cursor carrying '' would make the adapter skip its cursor predicate
    // and replay page 1 forever (the !1491 review round).
    for (const payload of [
      { ts: '', id: 'repo-1' },
      { ts: '2026-12-14T00:00:00.000Z', id: '' }
    ]) {
      try {
        decodeCursor(Buffer.from(JSON.stringify(payload)).toString('base64url'));
        throw new Error('should have thrown');
      } catch (e) {
        expect(e).toBeInstanceOf(RepoError);
        expect(e.code).toBe('VALIDATION_ERROR');
        expect(e.message).toBe('Invalid cursor payload');
      }
    }
  });

>>>>>>> origin/main
  test('toResponse strips arango internals and the topic-link cursor/lease (#2196)', () => {
    const doc = {
      _id: 'okf_repositories/1',
      _rev: '_abc',
      _key: '1',
      repo_id: '1',
      name: 'N',
      topic_links: { cursor: 'internal', done: 3 },
      topic_links_heartbeat: 'container-xyz'
    };
    const out = toResponse(doc);
    expect(out._id).toBeUndefined();
    expect(out._rev).toBeUndefined();
    expect(out._key).toBeUndefined();
    expect(out.topic_links).toEqual({ done: 3 });
    expect(out.topic_links_heartbeat).toBeUndefined();
    expect(toResponse(null)).toBeNull();
  });

  test('toSummary projects the allowlist, replaces the head vector with its length (#2191), and carries the injected availability verdict (#2202)', () => {
    const doc = {
      repo_id: '1',
      name: 'N',
      head: { dim: 1024, vector: new Array(1024).fill(0.1), per_field: { a: { vector: [1] } }, computed_at: 'now' },
      documents: ['the heavy payload stays behind GET /:id'],
      pii_scan_status: 'scanned'
    };
    const out = toSummary(doc, (row) => ({ verdict: 'available', repo: row.repo_id }));
    expect(out.name).toBe('N');
    expect(out.documents).toBeUndefined(); // not on the allowlist
    expect(out.head.vector).toBe(1024); // truthy ⟺ a vector exists; the number carries the dim
    expect(out.head.per_field).toBeUndefined(); // the ~143 KB per-field map no list consumer reads
    expect(out.head.dim).toBe(1024); // the scalars survive
    expect(out.availability).toEqual({ verdict: 'available', repo: '1' }); // injected — the model imports nothing
    expect(toSummary(null, () => 'x')).toBeNull();
  });

  test('ledgerRowsFor diffs arrays element-wise and scalars directly (#2335 WI-4a)', () => {
    const ids = [];
    const mintId = () => 'minted-' + ids.push(1);
    const rows = ledgerRowsFor(
      'r1',
      { topic: ['a', 'b'], scope: 'old' },
      { topic: ['b', 'c'], scope: 'new', summary: 'fresh' },
      { run_key: 'rk', query: 'q', rationale: 'lab-run' },
      'steward',
      '2026-12-14T00:00:00Z',
      mintId
    );
    const byField = Object.fromEntries(rows.map((r) => [r.field, r]));
    expect(byField.topic.action).toBe('reword'); // gained c, lost a
    expect(byField.topic.was).toEqual(['a', 'b']);
    expect(byField.topic.now).toEqual(['b', 'c']);
    expect(byField.scope.action).toBe('reword');
    expect(byField.summary.action).toBe('add');
    expect(byField.summary.was).toBeNull();
    expect(rows.every((r) => r._key.startsWith('minted-'))).toBe(true); // the injected mint
    expect(rows.every((r) => r.rationale === 'lab-run' && r.evidence.run_key === 'rk')).toBe(true);
    // the default rationale is 'editor-save' (the plain editor save omits ledger_meta)
    const plain = ledgerRowsFor('r1', {}, { topic: ['x'] }, null, 's', 't', mintId);
    expect(plain[0].rationale).toBe('editor-save');
    expect(plain[0].evidence).toEqual({ run_key: null, query: null });
    // no diff → no rows
    expect(ledgerRowsFor('r1', { topic: ['a'] }, { topic: ['a'] }, null, 's', 't', mintId)).toEqual([]);
    // a scalar removed → action 'remove', now null
    const removed = ledgerRowsFor('r1', { scope: 'gone' }, {}, null, 's', 't', mintId);
    expect(removed[0].action).toBe('remove');
    expect(removed[0].now).toBeNull();
  });

  test('the lifecycle vocabulary travels intact (#978 retracted lane)', () => {
    expect(LIFECYCLE_STATES).toContain('draft');
    expect(LIFECYCLE_STATES).toContain('retracted');
    expect(new RepoError('X', 'm', 409)).toMatchObject({ code: 'X', status: 409 });
  });
});
