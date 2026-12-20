'use strict';

// The port-shape check for injected connectors: a connector missing a member
// is a wiring defect and must surface at construction, never at the first
// request. Each port file exports its PORT_MEMBERS list (#2998); the domain
// factory and the adapter both call assertPort with that identifier.
function assertPort(connector, portName, methods) {
  for (const method of methods) {
    if (typeof connector?.[method] !== 'function') {
      throw new TypeError(`${portName} does not implement the port (${method})`);
    }
  }
}

module.exports = { assertPort };
