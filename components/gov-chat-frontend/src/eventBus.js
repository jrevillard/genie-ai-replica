// src/eventBus.js
//
// The bus itself lives in src/core/eventBus.js: the app shell imports the
// services, so a service reaching into the shell for the bus would close a
// dependency cycle between the two.
//
// This module stays the path the components import, so no component had to
// change where it gets the bus from.
export { eventBus } from './core/eventBus.js';
