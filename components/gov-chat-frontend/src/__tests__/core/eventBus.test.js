// src/__tests__/core/eventBus.test.js
//
// The bus is reached through two public paths: the components import
// '../eventBus.js' (the shim), the services import '../core/eventBus'. They
// must be the same bus — otherwise a notification the service emits never
// reaches the handler the component registered, and the failure is silent.
//
// The shim is imported by its relative path on purpose: in the test
// resolver the alias '@/eventBus' names the core module, so importing it
// would bypass the very path this spec is about.
import { eventBus } from '../../eventBus';
import notificationService from '@/services/notificationService';

describe('the event bus', () => {
  const events = [];
  const listen = (event, handler) => {
    eventBus.$on(event, handler);
    events.push(event);
  };

  afterEach(() => {
    for (const event of events) eventBus.$off(event);
    events.length = 0;
  });

  it('carries a notification from the service to a handler registered through the public path', () => {
    const handler = jest.fn();
    listen('notification:show', handler);

    notificationService.show('saved', 'info', 1500);

    expect(handler).toHaveBeenCalledWith({ message: 'saved', type: 'info', duration: 1500 });
  });
});
