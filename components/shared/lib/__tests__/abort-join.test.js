'use strict';

const { getEventListeners } = require('events');
const { joinAbortSignal } = require('../abort-join');

describe('joinAbortSignal', () => {
  it('wires nothing when there is no signal', () => {
    const onAbort = jest.fn();
    const dispose = joinAbortSignal(null, onAbort);

    dispose(); // must be a safe no-op
    expect(onAbort).not.toHaveBeenCalled();
  });

  it('fires onAbort immediately for an already-aborted signal', () => {
    const controller = new AbortController();
    controller.abort();
    const onAbort = jest.fn();

    const dispose = joinAbortSignal(controller.signal, onAbort);

    expect(onAbort).toHaveBeenCalledTimes(1);
    dispose(); // nothing was wired — safe no-op
    expect(onAbort).toHaveBeenCalledTimes(1);
  });

  it('fires onAbort once when the signal aborts later', () => {
    const controller = new AbortController();
    const onAbort = jest.fn();

    joinAbortSignal(controller.signal, onAbort);
    expect(onAbort).not.toHaveBeenCalled();

    controller.abort();
    controller.abort(); // a second abort event never re-fires the listener
    expect(onAbort).toHaveBeenCalledTimes(1);
  });

  it('the disposer removes the listener: a later abort is not observed', () => {
    const controller = new AbortController();
    const onAbort = jest.fn();

    const dispose = joinAbortSignal(controller.signal, onAbort);
    dispose();

    controller.abort();
    expect(onAbort).not.toHaveBeenCalled();
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('the disposer is idempotent', () => {
    const controller = new AbortController();
    const onAbort = jest.fn();

    const dispose = joinAbortSignal(controller.signal, onAbort);
    dispose();
    dispose();

    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    expect(onAbort).not.toHaveBeenCalled();
  });
});
