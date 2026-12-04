// src/__tests__/core/eventBus.contract.test.js
//
// The bus's own contract: what $on, $off and $emit do with the handlers an
// event carries. The spec for the public paths the components and the
// services use is src/__tests__/core/eventBus.test.js.
//
// The bus is a module-level singleton. Every case registers through listen()
// — which records the event — and afterEach drops every recorded handler and
// restores every console spy, so a failing expect cannot leak either into the
// cases that follow.
import { eventBus } from '../../core/eventBus';

describe('the event bus', () => {
  // The bus reports an event it has no handler for on the console. The
  // cases below emit on purpose-emptied events, so the report is expected
  // here — one case asserts on it, the rest just keep the output readable.
  let logged;
  let errors;
  const events = [];
  const listen = (event, handler) => {
    eventBus.$on(event, handler);
    events.push(event);
  };

  beforeEach(() => {
    logged = jest.spyOn(console, 'log').mockImplementation(() => {});
    errors = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    for (const event of events) eventBus.$off(event);
    events.length = 0;
    logged.mockRestore();
    errors.mockRestore();
  });

  it('calls every handler of an event with the emitted payload', () => {
    const first = jest.fn();
    const second = jest.fn();
    listen('bus:contract:many', first);
    listen('bus:contract:many', second);

    eventBus.$emit('bus:contract:many', { message: 'hello' });

    expect(first).toHaveBeenCalledWith({ message: 'hello' });
    expect(second).toHaveBeenCalledWith({ message: 'hello' });
  });

  it('stops calling a handler that was removed', () => {
    const handler = jest.fn();
    listen('bus:contract:removed', handler);

    eventBus.$off('bus:contract:removed', handler);
    eventBus.$emit('bus:contract:removed', { message: 'hello' });

    expect(handler).not.toHaveBeenCalled();
  });

  it('leaves the other handlers of an event alone when one is removed', () => {
    const kept = jest.fn();
    const stranger = jest.fn();
    listen('bus:contract:stranger', kept);

    eventBus.$off('bus:contract:stranger', stranger);
    eventBus.$emit('bus:contract:stranger', { message: 'hello' });

    expect(kept).toHaveBeenCalledWith({ message: 'hello' });
    expect(stranger).not.toHaveBeenCalled();
  });

  it('drops every handler of an event when $off names none', () => {
    const handler = jest.fn();
    listen('bus:contract:dropped', handler);

    eventBus.$off('bus:contract:dropped');
    eventBus.$emit('bus:contract:dropped', { message: 'hello' });

    expect(handler).not.toHaveBeenCalled();
  });

  it('ignores the removal of a handler from an event nobody listened to', () => {
    expect(() => eventBus.$off('bus:contract:unknown', jest.fn())).not.toThrow();
  });

  it('reports an event that has no handler instead of failing', () => {
    expect(() => eventBus.$emit('bus:contract:unheard', { message: 'hello' })).not.toThrow();
    expect(logged).toHaveBeenCalledWith('No handlers for event: bus:contract:unheard');
  });

  it('keeps the other handlers running when one of them throws', () => {
    const failure = new Error('handler failed');
    const after = jest.fn();
    listen('bus:contract:throwing', () => {
      throw failure;
    });
    listen('bus:contract:throwing', after);

    eventBus.$emit('bus:contract:throwing', { message: 'hello' });

    expect(after).toHaveBeenCalledWith({ message: 'hello' });
    expect(errors).toHaveBeenCalledWith('Error in event handler for bus:contract:throwing:', failure);
  });
});
