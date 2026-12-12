'use strict';

// The port-shape check for injected connectors: a connector missing a member
// is a wiring defect and must surface at construction, never at the first
// request. Other services still carry local copies (consolidation: #2612).
function assertPort(connector, portName, methods) {
  for (const method of methods) {
    if (typeof connector?.[method] !== 'function') {
      throw new TypeError(`${portName} does not implement the port (${method})`);
    }
  }
}

module.exports = { assertPort };
