// Unit test of the shared seam SSE line pump (#2841): the consumption idiom
// the streaming frame writer and the non-streaming JSON consumer ran
// hand-copied. The consumers' own suites (routes/agent-frame-writer.test.js,
// routes/agent-json-result.test.js) pin the projected behavior; this suite
// pins the pump mechanics once.

jest.mock(
  '../../shared-lib',
  () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }),
  { virtual: true }
);

const { logger } = require('../../shared-lib');
const { createSeamStreamConsumer } = require('../../services/agent-seam-stream');

function makeConsumer(overrides = {}) {
  const seen = { events: [], usageRecords: [] };
  const consumer = createSeamStreamConsumer({
    logPrefix: 'TestConsumer',
    queryId: 'q-1',
    onEvent: (event) => seen.events.push(event),
    onUsageRecord: (record) => seen.usageRecords.push(record),
    ...overrides
  });
  return { consumer, seen };
}

describe('services/agent-seam-stream', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('buffers a line split across chunks and dispatches it once complete', () => {
    const { consumer, seen } = makeConsumer();
    consumer.push('data: {"run_id":"r","seq":0,"kind":"run_');
    consumer.push('started","payload":{}}\n');
    expect(seen.events).toHaveLength(1);
    expect(seen.events[0].kind).toBe('run_started');
    expect(consumer.spoke()).toBe(true);
  });

  it('dispatches multiple data lines in one chunk and drops non-data lines', () => {
    const { consumer, seen } = makeConsumer();
    consumer.push(
      ': keep-alive comment\n\n' +
        'data: {"run_id":"r","seq":0,"kind":"run_started","payload":{}}\n' +
        'event: whatever\n' +
        'data: {"run_id":"r","seq":1,"kind":"verdict","payload":{}}\n'
    );
    expect(seen.events).toHaveLength(2);
    expect(seen.events.map((e) => e.kind)).toEqual(['run_started', 'verdict']);
  });

  it('flushes a trailing data line that never got its newline', () => {
    const { consumer, seen } = makeConsumer();
    consumer.push('data: {"usage_record":{"run_id":"r","outcome":"answered"}}');
    // Held in the remainder buffer until the flush — the chunk handler only
    // dispatches NEWLINE-TERMINATED lines.
    expect(seen.usageRecords).toHaveLength(0);
    consumer.flushRemainder();
    expect(seen.usageRecords).toHaveLength(1);
    expect(consumer.spoke()).toBe(true);
  });

  it('drops a trailing SSE comment on flush instead of logging a spurious parse error', () => {
    const { consumer } = makeConsumer();
    consumer.push(': trailing comment');
    consumer.flushRemainder();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('flushRemainder on an empty buffer is a no-op', () => {
    const { consumer, seen } = makeConsumer();
    consumer.flushRemainder();
    expect(seen.events).toHaveLength(0);
    expect(seen.usageRecords).toHaveLength(0);
    expect(consumer.spoke()).toBe(false);
  });

  it('logs a bounded seam_parse_error under the consumer log prefix', () => {
    const { consumer } = makeConsumer();
    const raw = 'x'.repeat(500);
    consumer.push(`data: ${raw}\n`);
    expect(logger.warn).toHaveBeenCalledWith(
      'TestConsumer.seam_parse_error',
      expect.objectContaining({ queryId: 'q-1', rawLength: 500 })
    );
    const loggedRaw = logger.warn.mock.calls[0][1].raw;
    expect(loggedRaw).toHaveLength(200);
  });

  it('counts an unparseable-only stream as silent', () => {
    const { consumer } = makeConsumer();
    consumer.push('data: not-json\n');
    expect(consumer.spoke()).toBe(false);
  });

  it('drops the unread remainder on stop so a later push never splices dead and live bytes', () => {
    let stopped = false;
    const { consumer, seen } = makeConsumer({ shouldStop: () => stopped });
    stopped = true;
    // The latch is already set: the entry check drops the whole chunk. A
    // pump that kept the trailing partial line would splice the next chunk
    // onto it and dispatch a mangled event.
    consumer.push('junk\ndata: {"run_id":"r","seq":1,"kind":"verdict"');
    stopped = false;
    consumer.push(',"payload":{}}\n');
    expect(seen.events).toHaveLength(0);
  });

  it('drops a newline-less chunk pushed behind the latch', () => {
    let stopped = false;
    const { consumer, seen } = makeConsumer({ shouldStop: () => stopped });
    stopped = true;
    // No newline: the per-line check alone would keep this partial in the
    // buffer and splice the next chunk onto it.
    consumer.push('data: {"run_id":"r","seq":1,"kind":"verdict"');
    stopped = false;
    consumer.push(',"payload":{}}\n');
    expect(seen.events).toHaveLength(0);
  });

  it('flushRemainder honours the stop latch', () => {
    let stopped = false;
    const { consumer, seen } = makeConsumer({ shouldStop: () => stopped });
    consumer.push('data: {"run_id":"r","seq":1,"kind":"verdict","payload":{}}');
    stopped = true;
    consumer.flushRemainder();
    expect(seen.events).toHaveLength(0);
  });

  it('stops mid-chunk once shouldStop turns truthy — lines behind it are dead input', () => {
    // The latch flips DURING the chunk (from the first event's handler), so
    // this pins the per-line check, not the entry check.
    const events = [];
    let stopped = false;
    const consumer = createSeamStreamConsumer({
      logPrefix: 'TestConsumer',
      queryId: 'q-1',
      onEvent: (event) => {
        events.push(event);
        stopped = true;
      },
      onUsageRecord: () => {},
      shouldStop: () => stopped
    });
    consumer.push(
      'data: {"run_id":"r","seq":0,"kind":"run_started","payload":{}}\n' +
        'data: {"run_id":"r","seq":1,"kind":"verdict","payload":{}}\n' +
        'data: {"run_id":"r","seq":2,"kind":"run_finished","payload":{}}\n'
    );
    // The event that flipped the latch still arrived; the two behind it
    // never did.
    expect(events.map((e) => e.kind)).toEqual(['run_started']);
  });
});
