'use strict';

// The shared poller's contract arms (services/pollJob.js). This file owns the
// OPT-IN tolerate(err) arm (#2791): a caller's own transient predicate.
//   - when it accepts an error, the poll retries (bounded by the deadline);
//   - when it rejects one, the error rethrows AT ONCE (the caller declared
//     exactly what it tolerates — no 60-miss grace for the rest);
//   - when no predicate is passed, the historical 60-miss tolerance applies
//     unchanged (one rejection is a miss, the poll continues).

const { pollJob } = require('@/services/pollJob');

const envelopes = () => ({
  timeout: { code: 'TEST_TIMEOUT', message: 'timed out' },
  failed: { code: 'TEST_FAILED', message: 'failed' },
  done: (doc) => ({ ok: true, doc })
});

describe('pollJob', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('a TOLERATED rejection is retried until the job answers', async () => {
    jest.useFakeTimers();
    const fetchDoc = jest.fn().mockRejectedValueOnce({ status: 404 }).mockResolvedValueOnce({ status: 'done', n: 1 });
    const p = pollJob({ fetchDoc, pollMs: 400, tolerate: (e) => e.status === 404, ...envelopes() });
    await jest.advanceTimersByTimeAsync(400 * 2);
    await expect(p).resolves.toMatchObject({ ok: true, doc: { status: 'done', n: 1 } });
    expect(fetchDoc).toHaveBeenCalledTimes(2);
  });

  it('a NON-tolerated rejection rethrows at once, without the 60-miss grace', async () => {
    jest.useFakeTimers();
    const err500 = { status: 500, message: 'boom' };
    const fetchDoc = jest.fn().mockRejectedValueOnce(err500);
    const p = pollJob({ fetchDoc, pollMs: 400, tolerate: (e) => e.status === 404, ...envelopes() });
    const assertion = expect(p).rejects.toBe(err500);
    await jest.advanceTimersByTimeAsync(400);
    await assertion;
    expect(fetchDoc).toHaveBeenCalledTimes(1);
  });

  it('a tolerated error does not count as a miss, and a later success still ends', async () => {
    jest.useFakeTimers();
    const fetchDoc = jest
      .fn()
      .mockRejectedValueOnce({ status: 404 })
      .mockRejectedValueOnce({ status: 404 })
      .mockResolvedValueOnce({ status: 'done' });
    const p = pollJob({ fetchDoc, pollMs: 400, tolerate: (e) => e.status === 404, ...envelopes() });
    await jest.advanceTimersByTimeAsync(400 * 3);
    await expect(p).resolves.toMatchObject({ ok: true });
    expect(fetchDoc).toHaveBeenCalledTimes(3);
  });

  it('the deadline is a budget: the poll at the boundary is the last one', async () => {
    // deadlineMs is what the caller budgeted, so a poll AT the deadline is
    // already past it: 800 ms at a 400 ms cadence is two polls, not three.
    // (#2791's port expresses the scan's 150 x 400 ms budget through this.)
    jest.useFakeTimers();
    const fetchDoc = jest.fn().mockResolvedValue({ status: 'running' });
    const p = pollJob({ fetchDoc, pollMs: 400, deadlineMs: 800, ...envelopes() });
    await jest.advanceTimersByTimeAsync(400 * 5);
    await expect(p).resolves.toMatchObject({ ok: false, code: 'TEST_TIMEOUT' });
    expect(fetchDoc).toHaveBeenCalledTimes(2);
  });

  it('WITHOUT tolerate a single rejection stays a tolerated miss (the default arm unchanged)', async () => {
    jest.useFakeTimers();
    const fetchDoc = jest.fn().mockRejectedValueOnce(new Error('blip')).mockResolvedValueOnce({ status: 'done' });
    const p = pollJob({ fetchDoc, pollMs: 400, ...envelopes() });
    await jest.advanceTimersByTimeAsync(400 * 2);
    await expect(p).resolves.toMatchObject({ ok: true });
    expect(fetchDoc).toHaveBeenCalledTimes(2);
  });
});
