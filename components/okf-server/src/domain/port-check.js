'use strict';

// The port-shape check for injected connectors: a connector missing a member
// is a wiring defect and must surface at construction, never at the first
// request. Every port file owns its PORT_MEMBERS list; the domain factory
// and the adapter each assert it where wired (the missing ends are tracked
// by #3010), and the architecture gate's portMembers rule rejects an inline
// member list.
function assertPort(connector, portName, methods) {
  for (const method of methods) {
    if (typeof connector?.[method] !== 'function') {
      throw new TypeError(`${portName} does not implement the port (${method})`);
    }
  }
}

module.exports = { assertPort };
