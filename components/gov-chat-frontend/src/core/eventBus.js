// src/core/eventBus.js
//
// The application-wide event bus: a tiny pub/sub singleton.
//
// It lives in its own leaf module on purpose. The bus is emitted on from
// the services and listened to from wherever something renders (the app
// shell, the components); the shell imports the services, so a bus
// reachable only from the shell would close a dependency cycle between the
// two. A module below every layer that uses it cannot close one.
const handlers = {};

export const eventBus = {
  $on(event, handler) {
    if (!handlers[event]) {
      handlers[event] = [];
    }
    handlers[event].push(handler);
  },

  $off(event, handler) {
    if (!handlers[event]) return;

    if (!handler) {
      handlers[event] = [];
      return;
    }

    const index = handlers[event].indexOf(handler);
    if (index !== -1) {
      handlers[event].splice(index, 1);
    }
  },

  $emit(event, payload) {
    if (!handlers[event] || handlers[event].length === 0) {
      console.log(`No handlers for event: ${event}`);
      return;
    }

    for (const handler of handlers[event]) {
      try {
        handler(payload);
      } catch (error) {
        console.error(`Error in event handler for ${event}:`, error);
      }
    }
  }
};
