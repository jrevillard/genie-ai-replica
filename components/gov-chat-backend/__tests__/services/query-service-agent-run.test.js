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

const queryService = require('../../src/host/chat/query-service');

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

describe('persistRelayOutcome (ADR-017 D5, #2409)', () => {
  // The relay facts are the BFF's OWN authorship (the disconnect/cancel/
  // deadline classifications the stream surface made), and they live at
  // the METADATA ROOT beside the block — the agent_run block is the
  // verbatim read model of the seam events, and the BFF never authors
  // into it.
  const expectRootMerge = (arg) => {
    const statement = arg.strings.join('');
    expect(statement).toContain('MERGE(doc.metadata || {}');
    // The block is NOT merged into: no agent_run MERGE in this statement.
    expect(statement).not.toContain('agent_run');
    expect(arg.values[0]).toBe('q1');
    // The relay keys ride the patch bind object.
    expect(arg.values[1]).toEqual({
      relay_outcome: expect.any(String),
      relay_finished_at: expect.any(String)
    });
    return arg;
  };

  it('writes relay_outcome + relay_finished_at at the metadata root, never inside the block', async () => {
    await queryService.persistRelayOutcome('q1', 'timed_out');

    const arg = expectRootMerge(queryArg());
    expect(arg.values[1].relay_outcome).toBe('timed_out');
  });

  it('writes the relay vocabulary verbatim (timed_out / cancelled / interrupted)', async () => {
    for (const relayOutcome of ['timed_out', 'cancelled', 'interrupted']) {
      jest.clearAllMocks();
      dbQuery = jest.fn().mockResolvedValue({ forEach: jest.fn().mockResolvedValue(undefined) });
      queryService.db = { query: dbQuery };

      await queryService.persistRelayOutcome('q1', relayOutcome);

      const arg = expectRootMerge(queryArg());
      expect(arg.values[1].relay_outcome).toBe(relayOutcome);
    }
  });

  it('refuses an agent outcome: the outcome has one author, and it is the agent', async () => {
    // The agent's own outcomes live in the agent's store record and the
    // verbatim read model — a relay write carrying one is the authorship
    // violation D5 exists to close, so the write refuses by name instead
    // of laundering the fact through the relay channel.
    for (const agentOutcome of ['answered', 'error', 'budget_exhausted', 'paused']) {
      await expect(queryService.persistRelayOutcome('q1', agentOutcome)).rejects.toThrow(/not a relay outcome/);
    }
    expect(dbQuery).not.toHaveBeenCalled();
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
    messages: [
      { role: 'user', content: 'What rooms are free?' },
      { role: 'assistant', content: 'Alpha and beta are free.' },
      { role: 'user', content: 'Book me a slot Tuesday' }
    ],
    // The original request's narrowing (basicQueryDoc.context) — replayed
    // into the resume body so the resumed run keeps its scope.
    context: { categoryLabel: 'Rooms', serviceLabels: ['booking'], language: 'EN' },
    metadata: { agent_run: { pause: { ...PAUSE_BLOCK } } },
    ...overrides
  };
}

describe('resolveAgentPause', () => {
  // The ownership-filtered read (#2423): the database answers with the
  // CALLER'S OWN doc, or with nothing at all — a foreign doc and a missing
  // one are the same empty result, so both cost the same behind the same
  // 404.
  let ownedRow;

  beforeEach(() => {
    ownedRow = pauseDoc();
    // The owned read goes through the query-store: its owner-filtered read
    // answers the caller's row, its failure is the read's failure.
    queryService.queryStore = {
      findOwnedQuery: jest.fn(async () => {
        if (ownedRow instanceof Error) throw ownedRow;
        // The store's absent read is the domain 404 (findQueryDocument).
        if (!ownedRow) {
          const { NotFoundError } = require('../../src/domain/errors');
          throw new NotFoundError('Query q1 not found');
        }
        return ownedRow;
      })
    };
  });

  it('returns the pause and the facts the resumed run needs — including the persisted request messages', async () => {
    const resolved = await queryService.resolveAgentPause('q1', 'user-1', 'pause-123');

    expect(resolved).toEqual({
      sessionId: 'session-1',
      question: 'Book me a slot Tuesday',
      plan: 'errand',
      // The ORIGINAL request's messages (basicQueryDoc.messages): the resume
      // body replays them so the resumed segment keeps the prior dialogue.
      messages: [
        { role: 'user', content: 'What rooms are free?' },
        { role: 'assistant', content: 'Alpha and beta are free.' },
        { role: 'user', content: 'Book me a slot Tuesday' }
      ],
      // The original request's narrowing: the resumed run's CallerContext
      // derives requested_labels from it.
      context: { categoryLabel: 'Rooms', serviceLabels: ['booking'], language: 'EN' },
      pause: PAUSE_BLOCK
    });
  });

  it('a doc that predates the persisted messages resolves with messages null (the resume falls back to the question alone)', async () => {
    ownedRow = pauseDoc({ messages: undefined });

    const resolved = await queryService.resolveAgentPause('q1', 'user-1', 'pause-123');
    expect(resolved.messages).toBeNull();
  });

  it('a doc that predates the persisted context resolves with context null (the route falls back to {})', async () => {
    ownedRow = pauseDoc({ context: undefined });

    const resolved = await queryService.resolveAgentPause('q1', 'user-1', 'pause-123');
    expect(resolved.context).toBeNull();
  });

  it('an ARRAY context is not a context: resolves null, never replayed as numeric keys', async () => {
    // typeof [] === 'object' would let a malformed persisted context
    // through; normalizeQueryContext would then spread it into numeric
    // keys and the resumed run would silently lose its narrowing.
    ownedRow = pauseDoc({ context: ['booking'] });

    const resolved = await queryService.resolveAgentPause('q1', 'user-1', 'pause-123');
    expect(resolved.context).toBeNull();
  });

  it('answers an empty owned read with the SAME 404 a missing query gets (existence never revealed)', async () => {
    // The read asks the database for the CALLER'S OWN doc: a foreign doc
    // and a missing one both come back empty, so the route cannot tell
    // them apart.
    ownedRow = null;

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
    ownedRow = outage;

    await expect(queryService.resolveAgentPause('q1', 'user-1', 'pause-123')).rejects.toBe(outage);
  });

  it('answers a turn without a pause block 404 PAUSE_NOT_FOUND', async () => {
    ownedRow = pauseDoc({ metadata: { agent_run: { outcome: 'answered' } } });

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
    queryService.queryStore = { findOwnedQuery: jest.fn() };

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
    expect(queryService.queryStore.findOwnedQuery).not.toHaveBeenCalled();
  });

  it('classifies a zero count with decided:true on the doc as already decided (the 409 source)', async () => {
    dbQuery = jest.fn().mockResolvedValue({ all: jest.fn().mockResolvedValue([]) });
    queryService.db = { query: dbQuery };
    queryService.queryStore = {
      findQuery: jest
        .fn()
        .mockResolvedValue(pauseDoc({ metadata: { agent_run: { pause: { ...PAUSE_BLOCK, decided: true } } } }))
    };

    const result = await queryService.recordAgentPauseDecision('q1', 'pause-123', { call_index: 0, approve: true });

    expect(result).toEqual({ status: 'already_decided' });
  });

  it('classifies a zero count on an undecided, lifetime-spent pause as expired, naming the lifetime (the 410 source)', async () => {
    dbQuery = jest.fn().mockResolvedValue({ all: jest.fn().mockResolvedValue([]) });
    queryService.db = { query: dbQuery };
    // minted_at 1000s epoch + 3600s lifetime is decades in the past.
    queryService.queryStore = {
      findQuery: jest
        .fn()
        .mockResolvedValue(
          pauseDoc({ metadata: { agent_run: { pause: { ...PAUSE_BLOCK, minted_at: 1000, lifetime_s: 3600 } } } })
        )
    };

    const result = await queryService.recordAgentPauseDecision('q1', 'pause-123', { call_index: 0, approve: true });

    expect(result).toEqual({ status: 'expired', lifetime_s: 3600 });
  });
});

describe('revertAgentPauseDecision', () => {
  it('reverts the recorded decision in ONE conditional UPDATE — the record shape, reversed', async () => {
    // The consumed-before-started case: the decision endpoint recorded the
    // single use, then the resumed run failed to start (a proxy 502, a
    // posture throw, a user abort — all before any SSE header). The revert
    // is the record's mirror: the same gates (the pause this id names, the
    // decided fact), flipping the block back to undecidable-no-more — a
    // retry after the service recovers is possible again.
    dbQuery = jest.fn().mockResolvedValue({ all: jest.fn().mockResolvedValue(['q1']) });
    queryService.db = { query: dbQuery };

    const result = await queryService.revertAgentPauseDecision('q1', 'pause-123');

    expect(result).toEqual({ status: 'reverted' });

    const arg = queryArg();
    const statement = arg.strings.join('');
    // The gates: the pause this id names, currently decided. NO lifetime
    // gate — a decision recorded just before expiry must revert regardless
    // of when the start failure surfaced.
    expect(statement).toContain('doc.metadata.agent_run.pause.pause_id == ');
    expect(statement).toContain('doc.metadata.agent_run.pause.decided == true');
    // The merge reaches the pause block and un-decides it: the record's
    // three keys, reversed.
    expect(statement).toContain('MERGE(doc.metadata.agent_run.pause || {}');
    expect(statement).toContain('decided: false');
    expect(statement).toContain('decision: null');
    expect(statement).toContain('decided_at: null');
    expect(statement).toContain('RETURN OLD._key');

    expect(arg.values[0]).toBe('q1');
    expect(arg.values[1]).toBe('pause-123');
  });

  it('a zero count (nothing recorded under that id) is reported absent, never thrown', async () => {
    dbQuery = jest.fn().mockResolvedValue({ all: jest.fn().mockResolvedValue([]) });
    queryService.db = { query: dbQuery };

    const result = await queryService.revertAgentPauseDecision('q1', 'pause-123');

    expect(result).toEqual({ status: 'absent' });
  });
});
