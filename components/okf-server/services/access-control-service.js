// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// SHIM — the per-repo ACL gate's logic moved into the hexagon
// (src/domain/access/acl-gate.js, pure). The module is stateless, so the
// shim is a direct re-export — the require path stays stable for its
// callers (the controllers, authz-resolver, retrieval-config,
// evaluation-context).

module.exports = require('../src/domain/access/acl-gate');
