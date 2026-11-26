// src/__tests__/core/eventBus.test.js
//
// The bus is reached through two public paths: the components import
// '@/eventBus', the services import '@/core/eventBus'. They must be the
// same bus — otherwise a notification the service emits never reaches the
// handler the component registered, and the failure is silent.
import { eventBus } from '@/eventBus';
import notificationService from '@/services/notificationService';

describe('the event bus', () => {
  it('carries a notification from the service to a handler registered through the public path', () => {
    const handler = jest.fn();
    eventBus.$on('notification:show', handler);

    notificationService.show('saved', 'info', 1500);

    expect(handler).toHaveBeenCalledWith({ message: 'saved', type: 'info', duration: 1500 });

    eventBus.$off('notification:show', handler);
  });
});
