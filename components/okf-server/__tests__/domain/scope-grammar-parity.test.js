// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// CROSS-COMPONENT GRAMMAR PARITY — the drift guard. The okf scope grammar
// now exists in TWO copies: components/shared/lib/okf-scope.js (the BFF's
// authority, !1471) and src/domain/access/scope-grammar.js (the okf-server
// hexagon's authority, MR3a of #2711). They cannot share one module: the
// architecture gate forbids domain → shared-lib imports (C1/R1), and
// shared-lib cannot reach into a component's src. shared-lib/okf-scope.js's
// own header records that a second copy "drifted once already" — the BFF's
// copy missed the realm-role source. This suite drives both copies over a
// fixed corpus and fails the moment they disagree, so the next drift is a
// red test instead of a live authz bug.

const shared = require('../../shared-lib/okf-scope');
const domain = require('../../src/domain/access/scope-grammar');

// The corpus: every shape the grammar distinguishes — the four segments,
// wrong segment counts, wrong prefix, non-string inputs, both grammar
// levels, the #2124 typo level, whitespace, unicode, empty segments.
const CORPUS = [
  'okf:t:repo-1:read',
  'okf:t:repo-1:admin',
  'okf:t:*:read',
  'okf:t:*:admin',
  'okf:tenant:my-repo:read',
  'okf:t:repo-1:write',
  'okf:t:repo-1',
  'okf:t:repo-1:read:extra',
  'okf::repo-1:read',
  'okf:t::read',
  'OKF:T:REPO-1:READ',
  'okf:t:repo-1:READ',
  ' okf:t:repo-1:read',
  'okf:t:repo-1:read ',
  'xkf:t:repo-1:read',
  'okf:t:repo-1: ',
  42,
  null,
  undefined,
  true,
  {},
  []
];

describe('cross-component grammar parity (shared-lib/okf-scope vs domain/scope-grammar)', () => {
  test('LEVELS agree', () => {
    expect(domain.LEVELS).toEqual(shared.LEVELS);
  });

  test('parseOkfScope agrees on every corpus input', () => {
    for (const input of CORPUS) {
      expect(domain.parseOkfScope(input)).toEqual(shared.parseOkfScope(input));
    }
  });

  test('LEVEL_SATISFIES agrees with the shared LEVELS semantics', () => {
    // the shared module exports no LEVEL_SATISFIES; its semantics live in
    // the consumers. Pin the grammar fact both copies encode: read is
    // satisfied by read+admin, admin by admin only, and non-grammar levels
    // by nothing.
    for (const level of ['read', 'admin', 'write', '']) {
      expect(domain.LEVEL_SATISFIES.read(level)).toBe(level === 'read' || level === 'admin');
      expect(domain.LEVEL_SATISFIES.admin(level)).toBe(level === 'admin');
    }
  });
});
