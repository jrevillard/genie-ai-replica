// src/__tests__/core/eventBusAlias.test.js
//
// Pins the jest.config.js alias that maps '@/eventBus' to src/core/eventBus:
// with the mapping in place, a mock taken on the public path reaches the
// service that emits on the bus. moduleNameMapper is first-match-wins, so
// reordering it — or dropping the specific key — silently flips '@/eventBus'
// to the shim: every component still sees the mock (components import the
// shim), the service keeps the real module, and this is the one spec that
// goes red.
import { eventBus } from '@/eventBus';
import notificationService from '@/services/notificationService';

jest.mock('@/eventBus', () => ({
  __esModule: true,
  eventBus: { $emit: jest.fn(), $on: jest.fn(), $off: jest.fn() }
}));

describe('the @/eventBus alias', () => {
  it('lets a mock on the public path intercept the service', () => {
    notificationService.show('pinned', 'info', 1000);

    expect(eventBus.$emit).toHaveBeenCalledWith('notification:show', {
      message: 'pinned',
      type: 'info',
      duration: 1000
    });
  });
});
