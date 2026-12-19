'use strict';

require('../../setup-env');

jest.mock(
  '../../../shared-lib',
  () => ({
    // The real helpers, not copies: the knob readers keep the deployed
    // parser's semantics (the same pattern the agentic-translation-leg
    // suite uses for the shared barrel).
    ...jest.requireActual('../../../../shared/lib/validation-utils'),
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }
  }),
  { virtual: true }
);

const { createStreamUnitRelay } = require('../../../services/translation/stream-unit-relay');

// The relay commits complete units (sentence boundaries) to the translator;
// 'Bonjour. ' and 'Au revoir. ' each carry one, 'Bonjour, je' carries none.
// The write mock records every frame so a test can assert what reached the
// client.
const liveRes = () => {
  const frames = [];
  return { writableEnded: false, write: jest.fn((s) => frames.push(s)), frames };
};

describe('stream-unit-relay abort signal (#2940)', () => {
  it('hands the caller abort signal to the translator it schedules', async () => {
    // The signal threads through to the translate call verbatim: the
    // translation service joins it into the signal its backend receives, so
    // the model call dies with the leg instead of running to completion on a
    // dead response.
    const controller = new AbortController();
    const translate = jest.fn(async () => 'Bonjour.');
    const relay = createStreamUnitRelay({
      res: liveRes(),
      translator: { translate },
      targetLanguage: 'FR',
      queryId: 'q1',
      signal: controller.signal
    });

    relay.onChunk('Bonjour. ');
    await relay.flush();

    expect(translate).toHaveBeenCalledTimes(1);
    expect(translate.mock.calls[0][1]).toEqual({ signal: controller.signal });
  });

  it('units scheduled after the abort never reach the translator', async () => {
    // A stream that breaks mid-unit leaves the relay with one in-flight
    // translation and possibly more queued behind it: every unit scheduled
    // after the break must skip the model call entirely, not spend one on a
    // response nobody reads anymore.
    const controller = new AbortController();
    let settleFirst;
    const translate = jest
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            settleFirst = resolve;
          })
      )
      .mockResolvedValue('Au revoir.');
    const res = liveRes();
    const relay = createStreamUnitRelay({
      res,
      translator: { translate },
      targetLanguage: 'FR',
      queryId: 'q1',
      signal: controller.signal
    });

    relay.onChunk('Bonjour. '); // unit 1 scheduled, in flight
    await Promise.resolve(); // let the chain's first callback start the translate call
    expect(translate).toHaveBeenCalledTimes(1);
    controller.abort();
    relay.onChunk('Au revoir. '); // unit 2 scheduled behind unit 1 — after the break
    settleFirst('Bonjour.');
    await relay.flush();

    expect(translate).toHaveBeenCalledTimes(1);
    // The unit scheduled after the break is not dropped: it goes out in
    // English while the response still accepts frames — the answer keeps
    // its tail, no model call spent on it.
    expect(res.frames.some((frame) => frame.includes('Au revoir.'))).toBe(true);
  });

  it('flush after the abort writes the buffered tail, never a model call', async () => {
    // The deadline-abort terminal flushes with the response still open and
    // an uncommitted remainder in the buffer (the stream stopped
    // mid-sentence). Scheduling the remainder through the chain would skip
    // it on the aborted guard and the client would lose every byte after
    // the last committed sentence — the flush writes it out instead.
    const controller = new AbortController();
    const translate = jest.fn(async () => 'never');
    const res = liveRes();
    const relay = createStreamUnitRelay({
      res,
      translator: { translate },
      targetLanguage: 'FR',
      queryId: 'q1',
      signal: controller.signal
    });

    relay.onChunk('Sentence one. '); // commits, written translated
    await relay.flush();
    controller.abort();
    relay.onChunk('Sentence two'); // no boundary yet: buffered
    await relay.flush();

    expect(translate).toHaveBeenCalledTimes(1);
    expect(res.frames.some((frame) => frame.includes('Sentence two'))).toBe(true);
  });

  it('an abort that rejects the in-flight unit does not latch the relay failed', async () => {
    // The deadline (or a client disconnect) aborts the leg while unit 1's
    // translation is still in flight: the backend rejects the aborted call,
    // and the relay must treat that rejection as the abort it is — the unit
    // goes out in English and the latch stays untouched. Latching would
    // carry translationFailed=true on a turn whose delivered units were all
    // translated, and suppress the streaming verdict.
    const { logger } = require('../../../shared-lib');
    const controller = new AbortController();
    let rejectFirst;
    const translate = jest.fn(
      () =>
        new Promise((resolve, reject) => {
          rejectFirst = reject;
        })
    );
    const res = liveRes();
    const relay = createStreamUnitRelay({
      res,
      translator: { translate },
      targetLanguage: 'FR',
      queryId: 'q1',
      signal: controller.signal
    });

    relay.onChunk('Bonjour. '); // unit 1 scheduled, in flight
    await Promise.resolve(); // let the chain's first callback start the translate call
    controller.abort(); // the leg dies while the call is in flight
    rejectFirst(new Error('vLLM service request aborted'));
    const latch = await relay.flush();

    expect(latch).toBe(false);
    expect(res.frames.some((frame) => frame.includes('Bonjour.'))).toBe(true);
    expect(logger.warn).not.toHaveBeenCalledWith(
      expect.stringContaining('stream_translation_unit_failed'),
      expect.anything()
    );
  });
});
