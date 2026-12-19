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
const liveRes = () => ({ writableEnded: false, write: jest.fn() });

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
    const relay = createStreamUnitRelay({
      res: liveRes(),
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
  });
});
