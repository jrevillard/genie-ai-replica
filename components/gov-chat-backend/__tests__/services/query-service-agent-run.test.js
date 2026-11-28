'use strict';

// The two attribution writes on the `queries` doc: the
// run-start block (metadata.agent_run = {run_id, execution_versions,
// started_at}) and the honest-outcome patch (outcome + finished_at). The
// contract under test: the merge runs SERVER-SIDE (one AQL UPDATE over the
// doc's current state) — a fire-and-forget patch must never write back a
// stale pre-finalize metadata over the assembled answer, and a patch
// replaces only the keys it names, never the siblings.

require('../setup-env');
const { EXECUTION_VERSIONS } = require('../fixtures/agent-run-attribution');

jest.mock('dotenv', () => ({ config: jest.fn() }));

jest.mock(
  '../../shared-lib',
  () => ({
    ...require('../mocks/shared-lib'),
    logger: {
      info: jest.fn(),
      error: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn()
    },
    dbService: { getConnection: jest.fn() }
  }),
  { virtual: true }
);
jest.mock('../../shared-lib/validation-utils', () => require('../mocks/shared-lib'), { virtual: true });
jest.mock('arangojs', () => ({ aql: (strings, ...values) => ({ _aql: true, strings, values }) }));

const queryService = require('../../services/query-service');

let dbQuery;

const queryArg = () => {
  expect(dbQuery).toHaveBeenCalledTimes(1);
  const arg = dbQuery.mock.calls[0][0];
  expect(arg._aql).toBe(true);
  return arg;
};

// The merged statement: agent_run MERGES into the doc's current metadata —
// the siblings survive, the patch replaces only the keys it names.
const expectServerSideMerge = (arg) => {
  const statement = arg.strings.join('');
  expect(statement).toContain('MERGE(doc.metadata || {}');
  expect(statement).toContain('MERGE(doc.metadata.agent_run || {}');
  // The bound values carry the target key and the patch (in template order).
  expect(arg.values[0]).toBe('q1');
  return arg.values[1];
};

beforeEach(() => {
  jest.clearAllMocks();
  dbQuery = jest.fn().mockResolvedValue({ forEach: jest.fn().mockResolvedValue(undefined) });
  queryService.db = { query: dbQuery };
});

describe('persistAgentRunStart (story 2.11)', () => {
  it('persists the consumer-minted block verbatim: the patch carries exactly its keys', async () => {
    await queryService.persistAgentRunStart('q1', {
      run_id: 'run-abc',
      execution_versions: EXECUTION_VERSIONS,
      started_at: '2026-11-22T00:00:00.000Z'
    });

    const patch = expectServerSideMerge(queryArg());
    // The block's own timestamp — minted ONCE at the consumer, the same
    // bytes the success finalize later completes.
    expect(patch).toEqual({
      run_id: 'run-abc',
      execution_versions: EXECUTION_VERSIONS,
      started_at: '2026-11-22T00:00:00.000Z'
    });
  });

  it('records run_id + started_at when the payload carried no execution_versions (older agent service)', async () => {
    await queryService.persistAgentRunStart('q1', {
      run_id: 'run-abc',
      execution_versions: null,
      started_at: '2026-11-22T00:00:00.000Z'
    });

    const patch = expectServerSideMerge(queryArg());
    expect(patch).toEqual({ run_id: 'run-abc', started_at: '2026-11-22T00:00:00.000Z' });
  });

  it('degrades a garbage block to the null-run_id fallback, never a thrown write', async () => {
    await queryService.persistAgentRunStart('q1', 'garbage');

    const patch = expectServerSideMerge(queryArg());
    expect(patch).toEqual({ run_id: null, started_at: expect.any(String) });
  });
});

describe('persistAgentRunOutcome (story 2.11)', () => {
  it('merges outcome + finished_at server-side into the block the start write created', async () => {
    await queryService.persistAgentRunOutcome('q1', 'timed_out');

    const patch = expectServerSideMerge(queryArg());
    expect(patch).toEqual({ outcome: 'timed_out', finished_at: expect.any(String) });
  });

  it('writes the outcome vocabulary verbatim (cancelled / interrupted / budget_exhausted)', async () => {
    for (const outcome of ['cancelled', 'interrupted', 'budget_exhausted', 'error', 'timed_out']) {
      jest.clearAllMocks();
      dbQuery = jest.fn().mockResolvedValue({ forEach: jest.fn().mockResolvedValue(undefined) });
      queryService.db = { query: dbQuery };

      await queryService.persistAgentRunOutcome('q1', outcome);

      const patch = expectServerSideMerge(queryArg());
      expect(patch.outcome).toBe(outcome);
      expect(patch.finished_at).toEqual(expect.any(String));
    }
  });
});

// ============================================================
// The agent pause's decision state: the read-side resolution
// (ownership, existence, id match — the 404s) and the single-use
// write (ONE conditional AQL UPDATE whose filter carries
// decided != true and the minted lifetime — the count decides
// recorded vs already-decided vs expired).
// ============================================================

const PAUSE_BLOCK = {
  pause_id: 'pause-123',
  kind: 'choice',
  items: [{ tool: 'book_slot', label: 'Book the slot', argument_summary: '{"slot_id": "slot-b"}' }],
  minted_at: 1764300000.5,
  lifetime_s: 3600,
  continuation: 'v1.opaque-signed-continuation.not-opened-by-the-bff',
  decided: false
};

function pauseDoc(overrides = {}) {
  return {
    _key: 'q1',
    userId: 'user-1',
    sessionId: 'session-1',
    text: 'Book me a slot Tuesday',
    plan: 'errand',
    metadata: { agent_run: { pause: { ...PAUSE_BLOCK } } },
    ...overrides
  };
}

describe('resolveAgentPause', () => {
  let documentFn;

  beforeEach(() => {
    documentFn = jest.fn().mockResolvedValue(pauseDoc());
    queryService.queries = { document: documentFn };
  });

  it('returns the pause and the facts the resumed run needs', async () => {
    const resolved = await queryService.resolveAgentPause('q1', 'user-1', 'pause-123');

    expect(resolved).toEqual({
      sessionId: 'session-1',
      question: 'Book me a slot Tuesday',
      plan: 'errand',
      pause: PAUSE_BLOCK
    });
  });

  it('answers a foreign caller with the SAME 404 a missing query gets (existence never revealed)', async () => {
    documentFn.mockResolvedValue(pauseDoc({ userId: 'someone-else' }));

    await expect(queryService.resolveAgentPause('q1', 'user-1', 'pause-123')).rejects.toMatchObject({
      statusCode: 404,
      code: 'QUERY_NOT_FOUND'
    });

    // The driver's own not-found — the ONLY read failure that is a
    // genuine miss — shares the same 404.
    const notFound = new Error('document not found');
    notFound.name = 'ArangoError';
    notFound.errorNum = 1202;
    documentFn.mockRejectedValue(notFound);
    await expect(queryService.resolveAgentPause('q1', 'user-1', 'pause-123')).rejects.toMatchObject({
      statusCode: 404,
      code: 'QUERY_NOT_FOUND'
    });
  });

  it('propagates a read failure that is NOT a not-found — an outage never reads as 404', async () => {
    // Production bug flipped red: the bare catch mapped an ArangoDB
    // outage (connection refused, 503 from the coordinator, a timeout) to
    // QUERY_NOT_FOUND — a client reading 404 concludes the turn never
    // existed. A transport-class failure travels unchanged (the route's
    // error mapping answers 5xx); the 404 stays reserved for a genuine
    // not-found.
    const outage = new Error('connection refused');
    documentFn.mockRejectedValue(outage);

    await expect(queryService.resolveAgentPause('q1', 'user-1', 'pause-123')).rejects.toBe(outage);
  });

  it('answers a turn without a pause block 404 PAUSE_NOT_FOUND', async () => {
    documentFn.mockResolvedValue(pauseDoc({ metadata: { agent_run: { outcome: 'answered' } } }));

    await expect(queryService.resolveAgentPause('q1', 'user-1', 'pause-123')).rejects.toMatchObject({
      statusCode: 404,
      code: 'PAUSE_NOT_FOUND'
    });
  });

  it('answers a pauseId that names no pause on the turn the SAME 404 (ids cannot be enumerated)', async () => {
    await expect(queryService.resolveAgentPause('q1', 'user-1', 'pause-other')).rejects.toMatchObject({
      statusCode: 404,
      code: 'PAUSE_NOT_FOUND'
    });
  });
});

describe('recordAgentPauseDecision', () => {
  beforeEach(() => {
    queryService.queries = { document: jest.fn().mockResolvedValue(pauseDoc()) };
  });

  it('records the decision in ONE conditional UPDATE and reports it recorded on a non-zero count', async () => {
    dbQuery = jest.fn().mockResolvedValue({ all: jest.fn().mockResolvedValue(['q1']) });
    queryService.db = { query: dbQuery };

    const decision = { call_index: 0, approve: true };
    const result = await queryService.recordAgentPauseDecision('q1', 'pause-123', decision);

    expect(result).toEqual({ status: 'recorded' });

    const arg = queryArg();
    const statement = arg.strings.join('');
    // The filter carries the whole single-use contract, doc-driven:
    // the pause this id names, not yet decided, within its minted lifetime.
    expect(statement).toContain('doc.metadata.agent_run.pause.pause_id == ');
    expect(statement).toContain('doc.metadata.agent_run.pause.decided != true');
    expect(statement).toContain('doc.metadata.agent_run.pause.minted_at * 1000');
    expect(statement).toContain('doc.metadata.agent_run.pause.lifetime_s * 1000');
    expect(statement).toContain('DATE_NOW()');
    // The merge reaches the pause block and flips it decided — the block is
    // the truth, never a client flag.
    expect(statement).toContain('MERGE(doc.metadata.agent_run.pause || {}');
    expect(statement).toContain('decided: true');
    // The count that decides the outcome comes from the statement itself.
    expect(statement).toContain('RETURN OLD._key');

    // Bound values, in template order: the key, the pause id, the decision
    // verbatim, the decision timestamp.
    expect(arg.values[0]).toBe('q1');
    expect(arg.values[1]).toBe('pause-123');
    expect(arg.values[2]).toEqual({ call_index: 0, approve: true });
    expect(arg.values[3]).toEqual(expect.any(String));

    // A successful write never re-reads.
    expect(queryService.queries.document).not.toHaveBeenCalled();
  });

  it('classifies a zero count with decided:true on the doc as already decided (the 409 source)', async () => {
    dbQuery = jest.fn().mockResolvedValue({ all: jest.fn().mockResolvedValue([]) });
    queryService.db = { query: dbQuery };
    queryService.queries.document.mockResolvedValue(
      pauseDoc({ metadata: { agent_run: { pause: { ...PAUSE_BLOCK, decided: true } } } })
    );

    const result = await queryService.recordAgentPauseDecision('q1', 'pause-123', { call_index: 0, approve: true });

    expect(result).toEqual({ status: 'already_decided' });
  });

  it('classifies a zero count on an undecided, lifetime-spent pause as expired, naming the lifetime (the 410 source)', async () => {
    dbQuery = jest.fn().mockResolvedValue({ all: jest.fn().mockResolvedValue([]) });
    queryService.db = { query: dbQuery };
    // minted_at 1000s epoch + 3600s lifetime is decades in the past.
    queryService.queries.document.mockResolvedValue(
      pauseDoc({ metadata: { agent_run: { pause: { ...PAUSE_BLOCK, minted_at: 1000, lifetime_s: 3600 } } } })
    );

    const result = await queryService.recordAgentPauseDecision('q1', 'pause-123', { call_index: 0, approve: true });

    expect(result).toEqual({ status: 'expired', lifetime_s: 3600 });
  });
});
